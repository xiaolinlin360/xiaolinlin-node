import crypto from 'node:crypto'
import pool from '../../db/db.js'
import { ok, fail } from '../../lib/respond.js'
import { clientIp } from '../../lib/clientIp.js'
import { openSse } from '../agent/utils/sse.js'
import { detectDevice } from './utils/detectDevice.js'

/**
 * 访问统计。
 *
 * 只有一张 page_views 表：前台每切一次页就走 /stats/visit 记一行。
 * 三个后台图表都从这张表来：
 *   折线图   → 每日 PV / UV（traffic）
 *   饼图左   → 设备占比（deviceTypes）
 *   饼图右   → 内容类型占比（pageTypes）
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
 * 算 UV 只需要「区分不同访客」，不需要知道他是谁，所以存 IP 的哈希。
 * 加盐是为了防止有人拿常见的 IPv4 段反查表把哈希还原成 IP。
 */
const IP_SALT = process.env.IP_SALT

const hashIp = (ip) => {
  if (!ip) return null
  return crypto
    .createHash('sha256')
    .update(String(ip) + IP_SALT)
    .digest('hex')
}

const subscribers = new Set()

const statsController = {
  stream: (req, res) => {
    if (res.destroyed) return
    const { send } = openSse(res)
    subscribers.add(send)
    // 先订阅再取数，首次连接和断线重连都能拿到最新统计。
    send('stats_changed', {})
    const heartbeat = setInterval(() => res.write(': ping\n\n'), 25000)
    res.once('close', () => {
      clearInterval(heartbeat)
      subscribers.delete(send)
    })
  },

  // 首页按全部已发布文章统计，字数沿用详情页的正文长度口径。
  blog: async (req, res) => {
    const { rows } = await pool.query(`
      SELECT CURRENT_DATE - MIN(created_at)::date AS "runningDays",
             CURRENT_DATE - MAX(created_at)::date AS "daysSincePost",
             COALESCE(SUM(length(content)), 0)::int AS "wordCount"
      FROM articles WHERE state = true
    `)
    ok(res, rows[0])
  },

  /**
   * 记一次访问。前台每次切页调一次。
   *
   * 公开接口（访客没有登录态），所以只收 path；
   * 设备和 IP 都由服务端从请求头自己判断，IP 存的是哈希不是明文。
   */
  visit: (req, res) => {
    const path = String(req.body?.path || '').slice(0, 200)
    if (!path.startsWith('/')) return fail(res, 400, 'path 不合法')

    const device = detectDevice(req.headers['user-agent'])
    const ipHash = hashIp(clientIp(req))

    pool.query(
      'INSERT INTO page_views (path, device, ip_hash) VALUES ($1, $2, $3);',
      [path, device, ipHash],
      (err) => {
        if (err) {
          console.error('[visit]', err)
          return fail(res, 500, '记录失败')
        }
        ok(res, null, 'ok')
        for (const send of subscribers) send('stats_changed', {})
      }
    )
  },

  /**
   * 后台折线图：按天统计浏览量和访客数。
   * body: { range: 'week' | 'month' }
   *
   * 返回：[{ label: '12-08', pv: 12, uv: 3 }, ...]
   *
   * 两个要点：
   *   ① 用 generate_series 把区间里每一天都补齐 —— 否则没有访问的那天会整天消失，
   *      x 轴的日期就会跳着走（12-01 后面直接是 12-05），看起来像数据坏了；
   *   ② uv 用 COUNT(DISTINCT ip_hash)，历史数据没有 ip_hash（NULL）不计入 UV，
   *      但仍然计入 PV —— 这是诚实的：那段时间确实不知道是谁。
   */
  traffic: (req, res) => {
    const days = req.body?.range === 'month' ? 30 : 7

    const _sql = `
      WITH days AS (
        SELECT (CURRENT_DATE - (n || ' day')::interval)::date AS day
        FROM generate_series($1::int - 1, 0, -1) AS n
      )
      SELECT
        to_char(d.day, 'MM-DD')        AS label,
        COUNT(v.id)::int               AS pv,
        COUNT(DISTINCT v.ip_hash)::int AS uv
      FROM days d
      LEFT JOIN page_views v
        ON v.created_at >= d.day
       AND v.created_at <  d.day + 1
      GROUP BY d.day
      ORDER BY d.day;
    `

    pool.query(_sql, [days], (err, result) => {
      if (err) {
        console.error('[traffic]', err)
        return fail(res, 500, '统计失败')
      }
      ok(res, result.rows)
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
