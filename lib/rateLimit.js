import { fail } from './respond.js'

/**
 * 极简内存限流器（零依赖）。
 *
 * 用途：给「公开、且会被脚本刷」的接口兜底 —— 匿名留言、登录试探。
 *
 * 后面做大了再来 express-rate-limit：
 *   这个项目是单实例部署，内存计数完全够用，少一个依赖少一份维护成本.
 */
const SWEEP_INTERVAL = 60 * 1000

/**
 * 真实客户端 IP。
 *
 * 站点在 Cloudflare 后面，`req.ip` 拿到的是 Cloudflare 节点的 IP ——
 * 那样所有访客会共用一个限流桶，一个人试爆了全体遭殃。
 * Cloudflare 会把真实客户端 IP 放在 cf-connecting-ip 头里，优先用它。
 */
const clientIp = (req) => req.headers['cf-connecting-ip'] || req.ip

/**
 * @param {object} options
 * @param {number} [options.windowMs] 时间窗，默认 60 秒
 * @param {number} [options.max] 时间窗内允许的次数，默认 5
 * @param {string} [options.message] 超限时返回的提示
 * @param {string} [options.keyPrefix] 计数分组前缀（不同接口用不同前缀，互不干扰）
 */
export const rateLimit = ({
  windowMs = 60 * 1000,
  max = 5,
  message = '操作太频繁了，请稍后再试',
  keyPrefix = 'rl',
} = {}) => {
  /** @type {Map<string, { count: number, resetAt: number }>} */
  const buckets = new Map()

  // 定期清掉过期桶，否则 Map 会随着 IP 数量无限增长
  const sweeper = setInterval(() => {
    const now = Date.now()
    for (const [key, bucket] of buckets) {
      if (now > bucket.resetAt) buckets.delete(key)
    }
  }, SWEEP_INTERVAL)
  // unref：别让这个定时器拖住进程退出
  sweeper.unref?.()

  return (req, res, next) => {
    const key = `${keyPrefix}|${clientIp(req)}`
    const now = Date.now()

    let bucket = buckets.get(key)
    if (!bucket || now > bucket.resetAt) {
      bucket = { count: 0, resetAt: now + windowMs }
      buckets.set(key, bucket)
    }

    bucket.count += 1

    const retryAfter = Math.ceil(Math.max(0, bucket.resetAt - now) / 1000)
    res.setHeader('X-RateLimit-Limit', String(max))
    res.setHeader('X-RateLimit-Remaining', String(Math.max(0, max - bucket.count)))
    res.setHeader('Retry-After', String(retryAfter))

    if (bucket.count > max) {
      // 429 而不是 400：语义明确，前端也能单独处理
      return fail(res, 429, message, { retryAfter })
    }

    next()
  }
}
