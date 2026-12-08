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

const statsController = {
  /**
   * 记一次访问。前台每次切页调一次。
   * 公开接口（访客没有登录态），所以只收 path，不存任何个人信息。
   */
  visit: (req, res) => {
    const path = String(req.body?.path || '').slice(0, 200)
    if (!path.startsWith('/')) return fail(res, 400, 'path 不合法')

    pool.query('INSERT INTO page_views (path) VALUES ($1);', [path], (err) => {
      if (err) {
        console.error('[visit]', err)
        return fail(res, 500, '记录失败')
      }
      ok(res, null, 'ok')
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
