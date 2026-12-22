import crypto from 'node:crypto'
import { z } from 'zod'
import pool from '../../db/db.js'
import { ok, fail } from '../../lib/respond.js'
import {
  deleteCheckpoint,
  runAgentStream,
  snapshotOf,
  viewOf,
  withSession,
} from '../../agent/runAgentStream.js'
import { legacyMessages } from '../../agent/utils/messages.js'
import { openSse } from './utils/sse.js'
import { saveMessages } from './utils/saveMessages.js'

const sid = z.guid().toLowerCase()
const request = z.union([
  z.strictObject({ sessionId: sid.optional(), message: z.string().trim().min(1) }),
  z.strictObject({ sessionId: sid, actionId: sid, decision: z.enum(['approve', 'reject']) }),
  z.strictObject({ sessionId: sid, retry: z.literal(true) }),
])

// 新会话以 checkpoint 为准，chat_msg 只做展示索引。旧会话首次续聊时从服务端导入。
// 老版本没有审批凭据的悬空调用只保留文字，绝不把它当作新审批。
async function load(ctx) {
  const state = await snapshotOf(ctx)
  const params = [ctx.sessionId, ctx.user.id]
  if (!state.snapshot.values.messages) {
    const { rows } = await ctx.db.query(
      `SELECT type,content,tool_calls,tool_call_id FROM chat_msg
       WHERE session_id=$1 AND user_id=$2 ORDER BY created_at,id`,
      params
    )
    state.messages = legacyMessages(rows)
  } else {
    const { rows } = await ctx.db.query(
      'SELECT COUNT(*)::int AS total FROM chat_msg WHERE session_id=$1 AND user_id=$2',
      params
    )
    await saveMessages(...params, state.messages.slice(rows[0].total))
  }
  return state
}

const agentController = {
  chat: async (req, res) => {
    const { send } = openSse(res)
    try {
      //检验格式准确性，并且拿到请求体中的会话id：sessionId
      const parsed = request.safeParse(req.body)
      if (!parsed.success) return send('error', { message: '请求格式无效，请刷新页面后重试' })
      const body = parsed.data
      //如果前端带了会话id就是旧会话，否则就生成一个新会话id
      const sessionId = body.sessionId ?? crypto.randomUUID()
      //给前端一个开始流的消息传递回去会话id
      send('start', { sessionId })
      const payload = await withSession(req.user, sessionId, async (ctx) => {
        const state = await load(ctx)
        const warning = await runAgentStream(ctx, body, state, send)
        const latest = await load(ctx)
        const view = await viewOf(ctx, latest, state)
        for (const tool of view.pendingActions) send('approval', { tool })
        return {
          sessionId,
          ...view,
          warning,
          status: view.pendingActions.length ? 'approval_required' : 'done',
        }
      })
      send('done', payload)
    } catch (err) {
      console.error('[agentChat]', err.message)
      send('error', { message: err.code ? '会话处理失败，请重新加载查看执行结果' : err.message })
    } finally {
      res.end()
    }
  },

  // 会话列表：标题取第一条 human 消息，时间取最后一条
  sessions: async (req, res) => {
    try {
      const { rows } = await pool.query(
        `SELECT
           m.session_id,
           MAX(m.created_at) AS updated_at,
           COUNT(*)::int     AS total,
           COALESCE(
             (SELECT content FROM chat_msg t
              WHERE t.user_id = m.user_id AND t.session_id = m.session_id AND t.type = 'human'
              ORDER BY t.created_at LIMIT 1),
             '新会话'
           ) AS title
         FROM chat_msg m
         WHERE m.user_id = $1
         GROUP BY m.user_id, m.session_id
         ORDER BY updated_at DESC
         LIMIT 50;`,
        [req.user.id]
      )
      ok(res, { sessions: rows })
    } catch (err) {
      console.error('[agentSessions]', err)
      fail(res, 500, '查询会话列表失败')
    }
  },

  messages: async (req, res) => {
    const parsed = sid.safeParse(req.body?.sessionId)
    if (!parsed.success) return fail(res, 400, '会话 id 无效')
    try {
      const payload = await withSession(req.user, parsed.data, async (ctx) => {
        const state = await load(ctx)
        return { messages: state.messages, ...(await viewOf(ctx, state)) }
      })
      ok(res, payload)
    } catch (err) {
      fail(res, 409, err.code ? '加载会话失败' : err.message)
    }
  },

  remove: async (req, res) => {
    const parsed = sid.safeParse(req.body?.sessionId)
    if (!parsed.success) return fail(res, 400, '会话 id 无效')
    try {
      const deleted = await withSession(req.user, parsed.data, async (ctx) => {
        await deleteCheckpoint(ctx)
        const params = [ctx.sessionId, req.user.id]
        await ctx.db.query('DELETE FROM agent_actions WHERE session_id=$1 AND user_id=$2', params)
        const result = await ctx.db.query(
          'DELETE FROM chat_msg WHERE session_id=$1 AND user_id=$2',
          params
        )
        return result.rowCount
      })
      if (!deleted) return fail(res, 404, '会话不存在')
      ok(res, { deleted }, '会话已删除')
    } catch (err) {
      fail(res, 409, err.code ? '删除会话失败' : err.message)
    }
  },
}

export default agentController
