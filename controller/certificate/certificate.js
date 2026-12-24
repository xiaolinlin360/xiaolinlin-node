import { createHash, createHmac } from 'node:crypto'
import { readdir } from 'node:fs/promises'
import path from 'node:path'
import jwt from 'jsonwebtoken'
import { config } from '../../config/default.js'
import { CERTIFICATE_DIR } from '../../config/data.js'
import { ok, fail } from '../../lib/respond.js'

const publicDir = path.join(import.meta.dirname, 'public')
const cookieName = 'certificate_access'
const lifetime = 15 * 60
const headers = {
  'Cache-Control': 'private, no-store',
  'X-Robots-Tag': 'noindex, nofollow, noarchive',
  'X-Content-Type-Options': 'nosniff',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'SAMEORIGIN',
}
const cookieOptions = (req) => ({
  path: '/certificate',
  sameSite: 'strict',
  httpOnly: true,
  secure: req.secure,
})

// 只使用目录中实际存在的普通文件。请求中的 id 不参与文件路径拼接。
async function listFiles(directory) {
  let entries
  try {
    entries = await readdir(directory, { withFileTypes: true })
  } catch (err) {
    if (err.code === 'ENOENT') return []
    throw err
  }
  return entries
    .filter(
      (entry) =>
        entry.isFile() &&
        !entry.name.startsWith('.') &&
        /\.(pdf|png|jpe?g|webp|gif|avif)$/i.test(entry.name)
    )
    .map(({ name }) => ({
      id: createHash('sha256').update(name).digest('hex'),
      name,
      title: path.parse(name).name,
      format: path.extname(name).slice(1).toUpperCase(),
    }))
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }))
}

export function createCertificateController(directory, name, secret) {
  // 单独派生签名密钥，证明访问凭证不能作为博客用户登录令牌。改名后旧凭证失效。
  const key =
    name &&
    secret &&
    createHmac('sha256', secret)
      .update('certificate:' + name)
      .digest()

  return {
    page(req, res) {
      res.set(headers).set('X-Frame-Options', 'DENY')
      res.sendFile('index.html', { root: publicDir })
    },

    illustration(req, res) {
      res.set(headers)
      res.sendFile('tafei.gif', { root: publicDir })
    },

    async verify(req, res) {
      res.set(headers)
      if (!key) return fail(res, 503, '证明集暂未开放')
      const input = req.body?.name
      if (typeof input !== 'string' || !input.trim()) return fail(res, 400, '请输入简历上的姓名')
      if (input.trim() !== name) return fail(res, 403, '姓名不匹配，请核对简历上的姓名')

      try {
        const files = await listFiles(directory)
        const token = jwt.sign({}, key, { expiresIn: lifetime })
        res.cookie(cookieName, token, { ...cookieOptions(req), maxAge: lifetime * 1000 })
        return ok(res, { files, expiresIn: lifetime })
      } catch (err) {
        console.error('[certificate.verify]', err.code)
        return fail(res, 500, '暂时无法读取证明，请稍后重试')
      }
    },

    async file(req, res, next) {
      res.set(headers)
      const token = req.headers.cookie
        ?.split(/;\s*/)
        .find((part) => part.startsWith(cookieName + '='))
      try {
        if (!key || !token) return fail(res, 401, '请先验证姓名')
        jwt.verify(token.slice(cookieName.length + 1), key, { algorithms: ['HS256'] })
      } catch {
        return fail(res, 401, '查看已过期，请重新验证姓名')
      }

      try {
        const file = (await listFiles(directory)).find((item) => item.id === req.params.id)
        if (!file) return fail(res, 404, '文件不存在')
        const encoded = encodeURIComponent(file.name).replace(
          /['()*]/g,
          (char) => '%' + char.charCodeAt(0).toString(16)
        )
        res.set('Content-Disposition', "inline; filename*=UTF-8''" + encoded)
        res.sendFile(file.name, { root: directory, cacheControl: false }, (err) => {
          if (!err || res.destroyed) return
          if (res.headersSent) return next(err)
          res.removeHeader('Content-Disposition')
          fail(res, err.status || 500, '文件暂时无法打开')
        })
      } catch (err) {
        console.error('[certificate.file]', err.code)
        return fail(res, 500, '暂时无法读取证明，请稍后重试')
      }
    },

    exit(req, res) {
      res.set(headers).clearCookie(cookieName, cookieOptions(req))
      return ok(res)
    },
  }
}

export default createCertificateController(
  CERTIFICATE_DIR,
  config.certificateName,
  config.jwt.secret
)
