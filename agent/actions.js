import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { toolRoutes } from '../routes/manifest.js'
import { canUseTool, fullName, resolveWrite } from './tools.js'

// 审批前后对比目标记录，文章浏览量和点赞变化不影响编辑。表名仅来自本地映射。
const targets = new Map([
  ['article', 'articles'],
  ['gallerys', 'gallerys'],
  ['notes', 'notes'],
  ['labels', 'labels'],
  ['subsets', 'subsets'],
  ['guestbooks', 'guestbooks'],
  ['user', 'users'],
])

/**
 * 检查审批目标是否发生变化
 * @param {*} db 数据库
 * @param {*} user 用户
 * @param {*} name 操作名称
 * @param {*} args 操作参数
 * @param {*} lock 是否加锁
 * @returns
 */
async function targetVersion(db, user, name, args, lock = false) {
  const id = name === 'user_updateProfile' ? user.id : args.id
  if (id === undefined) return null
  const table = targets.get(name.split('_')[0])
  if (!table || !z.guid().safeParse(id).success) return 'missing'
  const source =
    table === 'users'
      ? 'jsonb_build_array(t.name,t.imgurl)'
      : "to_jsonb(t) - 'views' - 'praise_count'"
  const own = table === 'articles' && user.permission === 2
  const { rows } = await db.query(
    `SELECT md5((${source})::text) AS version FROM ${table} t WHERE id=$1
     ${own ? 'AND t.user_id=$2' : ''} ${lock ? 'FOR UPDATE' : ''}`,
    own ? [id, user.id] : [id]
  )
  if (!rows.length) return 'missing'
  if (name === 'article_setArticleLabels') {
    const labels = await db.query(
      'SELECT label_id FROM article_label WHERE article_id=$1 ORDER BY label_id',
      [id]
    )
    return rows[0].version + JSON.stringify(labels.rows)
  }
  return rows[0].version
}

// 审批可能晚于权限变更，执行时仍须检查当前权限并复用控制器的数据归属校验。
// 通过 req.db 共享审批事务，避免回环 HTTP 在另一条数据库连接上提前提交。
function runController(route, body, user, db) {
  if (!canUseTool(route, user)) {
    throw new Error('此操作无法通过助手执行')
  }
  return new Promise((resolve, reject) => {
    const res = {
      status() {
        return this
      },
      json({ code, message, data }) {
        if (code === 200) resolve(data)
        else reject(new Error(message || '业务操作失败'))
      },
    }
    Promise.resolve(route.handler({ body, user, db }, res)).catch(reject)
  })
}

async function execute(db, user, row) {
  const route = toolRoutes.find((r) => r.tool.write && fullName(r) === row.tool_name)
  if (!route) throw new Error('操作已下线，请重新发起')
  const args = route.tool.schema.parse(row.args)
  if (!isDeepStrictEqual(args, row.args)) throw new Error('参数规则已变化，请重新发起')
  const version = await targetVersion(db, user, row.tool_name, args, true)
  if (version === 'missing' || version !== row.target_version) {
    throw new Error('审批期间目标已变更或不存在，请核对最新数据后重新发起')
  }
  if (!route.tool.run) return runController(route, args, user, db)

  // 文章局部更新需要先读取原文再合并，读取时锁行，写入仍在同一事务。
  if (route.path !== '/article/updateArticle') throw new Error('尚未接入事务的自定义写操作')
  const callApi = (path, body) => {
    if (path === route.path) return runController(route, body, user, db)
    if (path !== '/article/getArticleDetail') throw new Error('不支持的关联操作')
    const detail = toolRoutes.find((r) => r.path === path)
    return runController(detail, body, user, db)
  }
  return JSON.parse(await route.tool.run(args, { user, callApi }))
}

const scope = (ctx) => [ctx.user.id, ctx.sessionId]
export const actionView = (row) => ({
  actionId: row.id,
  id: row.tool_call_id,
  name: row.tool_name,
  status: row.status,
  args: row.args,
  result: row.result,
  expiresAt: row.expires_at,
})

export async function listActions(ctx, batchIds) {
  if (batchIds?.length === 0) return []
  const { rows } = await ctx.db.query(
    `SELECT * FROM agent_actions WHERE user_id=$1 AND session_id=$2
       AND ($3::text[] IS NULL OR interrupt_id = ANY($3)) ORDER BY created_at, position`,
    [...scope(ctx), batchIds ?? null]
  )
  return rows
}

/**
 * 从 LangGraph 中断状态登记审批记录。
 * @param {*} ctx 上下文
 * @param {*} snapshot 会话快照
 * @returns
 */
export async function currentBatch(ctx, snapshot) {
  const pause = snapshot.tasks?.flatMap((t) => t.interrupts ?? [])[0]
  if (!pause) return []
  // 以实际中断的调用为准，恢复时用户的权限可能已经改变。
  const calls = snapshot.values.messages.at(-1).tool_calls
    .filter((call) => pause.value.actionRequests.some(
      (request) => request.name === call.name && isDeepStrictEqual(request.args, call.args)
    ))
    .map((call) => ({ id: call.id, write: resolveWrite(call) }))
    .filter((call) => call.write)
  if (!pause.id || pause.value.actionRequests.length !== calls.length || !calls.length) {
    throw new Error('待审批操作与当前工具配置不符')
  }
  const keys = [...scope(ctx), pause.id]
  const existing = await ctx.db.query(
    'SELECT position FROM agent_actions WHERE user_id=$1 AND session_id=$2 AND interrupt_id=$3',
    keys
  )
  for (const [position, call] of calls.entries()) {
    if (existing.rows.some((row) => row.position === position)) continue
    const { name, args } = call.write
    const version = await targetVersion(ctx.db, ctx.user, name, args)
    await ctx.db.query(
      `INSERT INTO agent_actions (user_id,session_id,interrupt_id,position,tool_call_id,tool_name,args,target_version)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (user_id,session_id,interrupt_id,position) DO NOTHING`,
      [...keys, position, call.id, name, args, version]
    )
  }
  await ctx.db.query(
    `UPDATE agent_actions SET status='expired', decided_at=now()
     WHERE user_id=$1 AND session_id=$2 AND interrupt_id=$3 AND status='pending' AND expires_at<=now()`,
    keys
  )
  const { rows } = await ctx.db.query(
    'SELECT * FROM agent_actions WHERE user_id=$1 AND session_id=$2 AND interrupt_id=$3 ORDER BY position',
    keys
  )
  if (
    rows.length !== calls.length ||
    rows.some((r, i) => {
      const { name, args } = calls[i].write
      return (
        r.tool_call_id !== calls[i].id || r.tool_name !== name || !isDeepStrictEqual(args, r.args)
      )
    })
  )
    throw new Error('审批内容发生变化，请重新发起')
  return rows
}

// 行锁串行化同一个 actionId。提交前中断会回滚业务和状态，提交后重放仅取回原结果。
export async function decide(ctx, actionId, decision, batch) {
  const { db, user } = ctx
  await db.query('BEGIN')
  try {
    const {
      rows: [row],
    } = await db.query(
      `SELECT *, expires_at <= clock_timestamp() AS expired FROM agent_actions
       WHERE user_id=$1 AND session_id=$2 AND id=$3 FOR UPDATE`,
      [...scope(ctx), actionId]
    )
    if (!row) throw new Error('未找到本会话的审批记录')
    if (row.status !== 'pending') {
      await db.query('COMMIT')
      return row
    }
    if (!batch.some((item) => item.id === row.id)) throw new Error('该操作已不属于当前审批')
    let status = row.expired ? 'expired' : 'cancelled'
    let result = null
    if (!row.expired && decision === 'approve') {
      await db.query('SAVEPOINT business')
      try {
        const data = await execute(db, user, row)
        result = { ok: true, data }
        status = 'succeeded'
      } catch (err) {
        await db.query('ROLLBACK TO SAVEPOINT business')
        status = 'failed'
        result = { ok: false, message: err.code ? '数据库操作失败' : err.message }
      }
    }
    const {
      rows: [saved],
    } = await db.query(
      `UPDATE agent_actions SET status=$2,result=$3,decided_at=clock_timestamp()
       WHERE id=$1 RETURNING *`,
      [actionId, status, result]
    )
    await db.query('COMMIT')
    return saved
  } catch (err) {
    await db.query('ROLLBACK')
    throw err
  }
}

export function outcome(row) {
  if (row.status === 'succeeded') return { type: 'respond', message: JSON.stringify(row.result) }
  const reason = {
    failed: row.result?.message,
    expired: '审批已过期',
    cancelled: '用户已取消',
  }[row.status]
  return { type: 'reject', message: reason + '，未执行，请勿重试。' }
}
