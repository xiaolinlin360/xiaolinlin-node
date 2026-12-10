/**
 * 从 User-Agent 判断设备类型：mobile / pc / unknown。
 *
 * 为什么在服务端判断而不是前端传：
 *   ① 前台上报接口只需要传 path，不用改一行代码；
 *   ② 判断逻辑只有一份，以后想调整（比如把平板单列）不用前后端一起改。
 *
 * 只做粗分类，不引 ua-parser 之类的库 —— 个人博客的饼图不需要那么精确。
 */
export const detectDevice = (ua) => {
  const s = String(ua || '')
  if (!s) return 'unknown'

  // 爬虫 / 脚本访问：不是真实设备，归到 unknown，别污染「移动端/电脑端」
  if (/bot|crawler|spider|slurp|bingpreview|headless|curl\/|wget|python-requests/i.test(s)) {
    return 'unknown'
  }

  // 手机 + 平板都算移动端（iPad 的 UA 里没有 Mobile 字样，但它是移动设备）
  if (/iphone|ipad|ipod|android|mobile|blackberry|windows phone|opera mini|harmonyos/i.test(s)) {
    return 'mobile'
  }

  // 桌面系统
  if (/windows nt|macintosh|x11|cros|linux/i.test(s)) return 'pc'

  return 'unknown'
}
