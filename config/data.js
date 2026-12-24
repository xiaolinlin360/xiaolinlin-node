// config/data.js
import path from 'node:path'
import fs from 'node:fs'
import crypto from 'node:crypto'
import multer from 'multer'
import express from 'express'

export const DATA_DIR = path.join(import.meta.dirname, '..', 'data')
fs.mkdirSync(DATA_DIR, { recursive: true })
export const CERTIFICATE_DIR = path.join(DATA_DIR, 'certificate')

// 先按静态服务的规则解码路径，避免把受保护的证明当作普通上传文件返回。
export const createPublicData = (dir) => {
  const serve = express.static(dir, { fallthrough: false })
  return (req, res, next) => {
    let pathname
    try {
      pathname = decodeURIComponent(req.path).replaceAll('\\', '/')
    } catch {
      return res.sendStatus(400)
    }
    const root = path.posix.normalize('/' + pathname).split('/')[1]
    if (/^certificate[. ]*$/i.test(root) || (process.platform === 'win32' && root.includes('~'))) {
      return res.sendStatus(404)
    }
    serve(req, res, next)
  }
}
export const publicData = createPublicData(DATA_DIR)

// 上传配置
export const upload = multer({
  storage: multer.diskStorage({
    destination(req, file, cb) {
      req.fileId ??= crypto.randomUUID() // 生成 id，路由里用
      cb(null, fs.mkdirSync(path.join(DATA_DIR, req.fileId), { recursive: true }))
    },
    filename(req, file, cb) {
      const name =
        Buffer.from(file.originalname, 'latin1')
          .toString('utf8') // 中文修复
          .replace(/[/\\?%*:|"<>]/g, '_')
          .replace(/\.{2,}/g, '_') || 'unnamed'
      cb(null, name)
    },
  }),
  limits: { fileSize: 50 * 1024 * 1024 },
})
