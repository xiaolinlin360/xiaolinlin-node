import { verifyToken } from './jwt.js'
import { fail } from './respond.js'
import pool from '../db/db.js'

// JWT 确认身份，权限以当前数据库记录为准，降级后旧 token 也立即受限。
export const auth = async (req, res, next) => {
  const header = req.headers.authorization
  const decoded = header?.startsWith('Bearer ') && verifyToken(header.slice(7).trim())
  if (!decoded?.id) return fail(res, 401, '登录凭证无效')

  const { rows } = await pool.query(
    'SELECT id, name, permission FROM users WHERE id = $1 AND NOT is_deleted AND permission BETWEEN 0 AND 3',
    [decoded.id]
  )
  if (!rows.length) return fail(res, 401, '账号不可用')
  req.user = rows[0]
  res.set('X-User-Permission', String(req.user.permission))
  next()
}

export const authOptional = (req, res, next) =>
  req.headers.authorization ? auth(req, res, next) : next()

// AI 审批直接调用控制器，和 HTTP 共用同一个等级判断。
export function requireLevel(level) {
  const allows = (user) => user.permission <= level
  const guard = (req, res, next) =>
    allows(req.user) ? next() : fail(res, 403, '没有操作权限')
  guard.allows = allows
  return guard
}
