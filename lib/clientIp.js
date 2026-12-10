/**
 * 取真实客户端 IP。
 *
 * 站点跑在 Cloudflare（+ nginx）后面，`req.ip` 拿到的是代理节点的 IP。
 * Cloudflare 会把真实客户端 IP 放在 cf-connecting-ip 头里，优先用它。
 *
 * 限流和访问统计都要用，所以抽到这里，别各写一份。
 */
export const clientIp = (req) =>
  req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.ip
