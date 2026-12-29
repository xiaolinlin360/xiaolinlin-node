import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import multer from 'multer'
import pool from '../../db/db.js'
import { DATA_DIR } from '../../config/data.js'
import { ok, fail } from '../../lib/respond.js'

/**
 * 大文件分片上传。
 *
 * 为什么要有这一套：文章附件可能是几十上百 MB 的 apk / zip / 视频，
 * 一次性 POST 有三个问题 ——
 *   1. 中途断网就前功尽弃；
 *   2. 服务端要整份读进内存才能落盘；
 *   3. 用户看不到进度，只能盯着转圈。
 * 切成 2MB 一片之后，可以并发、可以断点续传、可以按片显示进度。
 *
 * 三个接口：
 *   POST /files/uploadCheck  { hash, size }                    → 传过没 / 传到第几片
 *   POST /files/uploadChunk  multipart(chunk, hash, index)     → 收下一片
 *   POST /files/uploadMerge  { hash, name, size, type, chunks } → 合并 + 落库
 *
 * 文件指纹由前端算：首片 sha256 + 末片 sha256 + 文件大小。
 * 只读两片而不是整文件，200MB 的文件也只花几毫秒 —— 等价于八股里 SparkMD5 那个取巧。
 */

// 分片临时目录：data/tmp/<用户>/<指纹>/0.part、1.part …
const TMP_DIR = path.join(DATA_DIR, 'tmp')
fs.mkdirSync(TMP_DIR, { recursive: true })

/**
 * 注意：multer 的 diskStorage 里读不到 req.body —— 它在解析字段之前就开始写文件了。
 * 所以这里统一先落到 tmp 根目录用随机名，等 saveChunk 里字段都解析完了再改名归位。
 */
const chunkUploader = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, TMP_DIR),
    filename: (req, file, cb) => cb(null, `${crypto.randomUUID()}.part`),
  }),
  limits: { fileSize: 16 * 1024 * 1024 }, // 一片 2MB，留足余量
})

/** multipart 解析包一层，把 multer 的异常翻译成 JSON（否则前端拿到的是 HTML 错误页） */
export const receiveChunk = (req, res, next) => {
  chunkUploader.single('chunk')(req, res, (err) => {
    if (err) {
      const message =
        err.code === 'LIMIT_FILE_SIZE' ? '单片超过 16MB' : `分片上传失败：${err.message}`
      return fail(res, 400, message)
    }
    next()
  })
}

/**
 * 指纹只允许十六进制：首片 sha256(64) + 末片 sha256(64) + 文件大小(最多 20 位) = 最长 148
 * 限死字符集是为了防止被拼出 ../ 造成目录穿越
 */
const isSafeHash = (hash) => typeof hash === 'string' && /^[a-f0-9]{8,160}$/i.test(hash)

/** 文件名清洗：和 uploadFile 用的是同一套规则 */
const cleanName = (name) =>
  String(name || '')
    .replace(/[/\\?%*:|"<>]/g, '_')
    .replace(/\.{2,}/g, '_') || 'unnamed'

/** 上传失败时把刚落盘的临时分片删掉，别留垃圾 */
const dropTemp = (file) => {
  if (file?.path) fs.rmSync(file.path, { force: true })
}

const uploadController = {
  // ---------- 1) 问一句：这个文件传过没有？传到第几片了？ ----------
  check: async (req, res) => {
    const { hash, size } = req.body || {}
    if (!isSafeHash(hash)) return fail(res, 400, 'hash 不合法')

    try {
      // 秒传：库里已经有同样指纹、同样大小、且没被删的文件，直接把记录还回去
      const dup = await pool.query(
        'SELECT id, url, file_name, size, type FROM files WHERE hash = $1 AND size = $2 AND user_id = $3 AND article_id IS NULL LIMIT 1;',
        [hash, String(size), req.user.id]
      )
      if (dup.rows.length > 0) {
        return ok(res, { uploaded: true, file: dup.rows[0] })
      }

      // 断点续传：临时目录里已有哪几片。返回数组而不是单个 index，
      // 因为并发上传时中间可能有空洞（比如 0/2/5 传完了，1/3/4 没传）
      const dir = path.join(TMP_DIR, req.user.id, hash)
      const uploadedIndexes = fs.existsSync(dir)
        ? fs
            .readdirSync(dir)
            .filter((name) => name.endsWith('.part'))
            .map((name) => Number(name.replace('.part', '')))
            .filter((index) => Number.isInteger(index))
        : []

      ok(res, { uploaded: false, uploadedIndexes })
    } catch (err) {
      console.error('[uploadCheck]', err)
      fail(res, 500, '数据库查询错误')
    }
  },

  // ---------- 2) 收下一片：字段解析完再改名归位 ----------
  saveChunk: (req, res) => {
    if (!req.file) return fail(res, 400, '没有收到分片')

    const { hash, index } = req.body || {}
    if (!isSafeHash(hash) || index === undefined || Number.isNaN(Number(index))) {
      dropTemp(req.file)
      return fail(res, 400, 'hash 或分片序号不合法')
    }

    try {
      const dir = path.join(TMP_DIR, req.user.id, hash)
      fs.mkdirSync(dir, { recursive: true })
      fs.renameSync(req.file.path, path.join(dir, `${Number(index)}.part`))
      ok(res, { hash, index: Number(index) }, '分片已收到')
    } catch (err) {
      console.error('[uploadChunk]', err)
      dropTemp(req.file)
      fail(res, 500, '分片保存失败')
    }
  },

  // ---------- 3) 合并所有分片，落成正式文件 + 写 files 表 ----------
  merge: async (req, res) => {
    const { hash, name, size, type, chunks } = req.body || {}
    const total = Number(chunks)

    if (!isSafeHash(hash)) return fail(res, 400, 'hash 不合法')
    if (!name) return fail(res, 400, '缺少文件名')
    if (!Number.isInteger(total) || total <= 0) return fail(res, 400, '分片数量不正确')

    const tmpDir = path.join(TMP_DIR, req.user.id, hash)
    const parts = []
    for (let i = 0; i < total; i++) {
      const part = path.join(tmpDir, `${i}.part`)
      if (!fs.existsSync(part)) return fail(res, 400, `缺少第 ${i} 片，请重新上传`)
      parts.push(part)
    }

    const fileId = crypto.randomUUID()
    const fileName = cleanName(name)
    const outDir = path.join(DATA_DIR, fileId)
    const target = path.join(outDir, fileName)
    const url = `/data/${fileId}/${encodeURIComponent(fileName)}`

    try {
      fs.mkdirSync(outDir, { recursive: true })
      fs.writeFileSync(target, '')

      // 按序号顺序追加。每片读完就写、写完就丢，内存里始终只有 2MB
      for (const part of parts) {
        await fs.promises.appendFile(target, await fs.promises.readFile(part))
      }

      await pool.query(
        `INSERT INTO files (id, user_id, file_name, type, size, url, hash)
         VALUES ($1, $2, $3, $4, $5, $6, $7);`,
        [fileId, req.user.id, fileName, type || '', String(size ?? ''), url, hash]
      )

      // 合并成功才删临时目录；失败留着，下次还能续传
      fs.rmSync(tmpDir, { recursive: true, force: true })

      ok(
        res,
        { id: fileId, url, file_name: fileName, size: Number(size) || 0, type: type || '' },
        '上传成功'
      )
    } catch (err) {
      console.error('[uploadMerge]', err)
      fs.rmSync(outDir, { recursive: true, force: true }) // 别留半截文件
      fail(res, 500, '合并分片失败')
    }
  },
}

export default uploadController
