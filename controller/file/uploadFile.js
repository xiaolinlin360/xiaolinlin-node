import fs from 'node:fs'
import path from 'node:path'
import pool from '../../db/db.js'
import { DATA_DIR, upload } from '../../config/data.js'
import { ok, fail } from '../../lib/respond.js'

/**
 * 小文件上传（一次 POST 传完）。
 * 大文件分片上传在 controller/file/upload.js。
 *
 * 原来这段代码内联在 controller/serve.js 的聚合对象里，搬迁时抽出来独立成文件，
 * 让 routes/manifest.js 能直接引用它（manifest 不应该内含业务逻辑）。
 */

/**
 * multer 中间件包一层，把它的异常转成 JSON。
 * 否则前端拿到的是 multer 默认的错误页（HTML），axios 那条统一响应拦截器就失效了。
 */
export const receiveFile = (req, res, next) => {
  upload.single('file')(req, res, (err) => {
    if (err) {
      const message =
        err.code === 'LIMIT_FILE_SIZE' ? '文件超过 50MB 限制' : `文件上传失败：${err.message}`
      return fail(res, 400, message)
    }
    next()
  })
}

export const handleUpload = async (req, res) => {
  if (!req.file) return fail(res, 400, '没有收到文件')

  // 文件已由 config/data.js 的 diskStorage 落到 data/<fileId>/<filename>
  const { fileId, file } = req
  const url = `/data/${fileId}/${encodeURIComponent(file.filename)}`

  // 落库：articles.cover_file_id 是指向 files(id) 的外键，
  // 没有这条记录就无法作为封面引用；顺带也让文件出现在「本地文件」页。
  try {
    await pool.query(
      `INSERT INTO files (id, user_id, file_name, type, size, url)
       VALUES ($1, $2, $3, $4, $5, $6);`,
      [fileId, req.user.id, file.filename, file.mimetype, String(file.size), url]
    )
  } catch (err) {
    console.error('[uploadFile] 入库失败:', err)
    // 入库失败就把刚落盘的文件删掉，避免留下没有记录的孤儿文件
    fs.rmSync(path.join(DATA_DIR, fileId), { recursive: true, force: true })
    return fail(res, 500, '文件入库失败')
  }

  ok(
    res,
    {
      id: fileId, // 给文章的 cover_file_id 用
      url,
      file_name: file.filename,
      size: file.size,
      type: file.mimetype,
    },
    '上传成功'
  )
}
