import jwt from 'jsonwebtoken'
import { config } from '../config/default.js'

// 密钥从 config 里取，config 会先把 .env 读进 process.env
const { secret, expires } = config.jwt

//生成一个token
export const generateToken = (id, name, permission) => {
  return jwt.sign({ id, name, permission }, secret, { expiresIn: expires })
}

//验证token是否有效
export const verifyToken = (token) => {
  try {
    return jwt.verify(token, secret)
  } catch (err) {
    console.warn(`[jwt] 验签失败：${err.message}（token 长度 ${String(token).length}）`)
    return null
  }
}
