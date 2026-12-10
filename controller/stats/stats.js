import pool from '../../db/db.js'
import { ok, fail } from '../../lib/respond.js'

/**
 * 访问统计。
 *
 * 只有一张 page_views 表：前台每切一次页就走 /stats/visit 记一行。
 * 现在只用到「内容类型占比」，但同一张表以后还能算每日趋势、设备分布，
 * 不用改表结构。
 */

/** 把 path 归类成「内容类型」。想加类型就在这里加一行 CASE。 */
const TYPE_CASE = `
  CASE
    WHEN path LIKE '/article%'   THEN '文章'
    WHEN path LIKE '/gallery%'   THEN '图库'
    WHEN path LIKE '/notes%'     THEN '随笔'
    WHEN path LIKE '/guestbook%' THEN '留言板'
    WHEN path = '/blog' OR path = '/' THEN '首页'
    ELSE '其他'
  END
`

/**
 * 从 User-Agent 判断设备类型：mobile / pc / unknown。
 *
 * 为什么在服务端判断而不是前端传：
 *   ① 前台上报接口只需要传 path，不用改一行代码；
 *   ② 判断逻辑只有一份，以后想调整（比如把平板单列）不用前后端一起改。
 *
 * 只做粗分类，不引 ua-parser 之类的库 —— 个人博客的饼图不需要那么精确。
 */
const detectDevice = (ua) => {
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

const statsController = {
  /**
   * 记一次访问。前台每次切页调一次。
   * 公开接口（访客没有登录态），所以只收 path，设备从请求头自己判断，
   * 不落库任何能定位到个人的信息（不存 IP、不存 UA 原文）。
   */
  visit: (req, res) => {
    const path = String(req.body?.path || '').slice(0, 200)
    if (!path.startsWith('/')) return fail(res, 400, 'path 不合法')

    const device = detectDevice(req.headers['user-agent'])

    pool.query('INSERT INTO page_views (path, device) VALUES ($1, $2);', [path, device], (err) => {
      if (err) {
        console.error('[visit]', err)
        return fail(res, 500, '记录失败')
      }
      ok(res, null, 'ok')
    })
  },

  /**
   * 后台饼图：按设备类型汇总浏览量。
   * body: { range: 'week' | 'month' }
   */
  deviceTypes: (req, res) => {
    const days = req.body?.range === 'month' ? 30 : 7

    const _sql = `
      SELECT
        CASE device
          WHEN 'mobile' THEN '移动端'
          WHEN 'pc'     THEN '电脑端'
          ELSE '未知端'
        END AS name,
        COUNT(*)::int AS value
      FROM page_views
      WHERE created_at >= NOW() - ($1::int * INTERVAL '1 day')
      GROUP BY 1
      ORDER BY value DESC;
    `

    pool.query(_sql, [days], (err, result) => {
      if (err) {
        console.error('[deviceTypes]', err)
        return fail(res, 500, '统计失败')
      }
      ok(res, result.rows)
    })
  },

  /**
   * 后台饼图：按内容类型汇总浏览量。
   * body: { range: 'week' | 'month' }
   */
  pageTypes: (req, res) => {
    const days = req.body?.range === 'month' ? 30 : 7

    const _sql = `
      SELECT ${TYPE_CASE} AS name, COUNT(*)::int AS value
      FROM page_views
      WHERE created_at >= NOW() - ($1::int * INTERVAL '1 day')
      GROUP BY 1
      ORDER BY value DESC;
    `

    pool.query(_sql, [days], (err, result) => {
      if (err) {
        console.error('[pageTypes]', err)
        return fail(res, 500, '统计失败')
      }
      ok(res, result.rows)
    })
  },
}

export default statsController
