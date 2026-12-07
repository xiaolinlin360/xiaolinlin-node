import crypto from 'node:crypto'
import pool from '../../db/db.js'
import { ok, fail } from '../../lib/respond.js'
import { runAgentStream } from '../../agent/runAgentStream.js'
import { openSse } from './utils/sse.js'
import { saveMessages } from './utils/saveMessages.js'

/**
 * AI 助手的接口层。
 *
 * 这一层只管三件事：读请求、走 SSE、落库。
 * 模型和工具怎么跑，全在 agent/runAgentStream.js 里，这里一行都不掺和。
 *
 *   POST /agent/chat/stream   → chat      （SSE 流式，唯一对话入口）
 *   POST /agent/sessions      → sessions  （会话列表）
 *   POST /agent/messages      → messages  （某个会话的全部消息）
 *   POST /agent/deleteSession → remove    （删掉一次对话）
 */

const agentController = {
  /**
   * 流式对话。
   *
   * body：{ sessionId?, message?, history?, resumeToolId?, cancelToolId? }
   *
   * 一条请求会陆续推出这些事件：
   *   start     开场，带 sessionId
   *   token     模型吐字
   *   step      开始调某个工具（带 id / 工具名 / 参数）
   *   result    工具返回（带 id / 结果全文）
   *   approval  模型想写库，停下来等用户确认
   *   done      收尾，带完整 history
   *   error     出错了
   */
  chat: async (req, res) => {
    const { send } = openSse(res)
    const {
      sessionId,
      message,
      history = [],
      resumeToolId = '',
      cancelToolId = '',
    } = req.body || {}
    const sid = sessionId || crypto.randomUUID()
    const user = req.user
    // 拼历史：原来的历史 + 这一条新消息
    const messages = [...history]
    if (message) messages.push({ type: 'human', data: { content: message } })

    send('start', { sessionId: sid })

    try {
      const result = await runAgentStream({
        messages,
        user,
        resumeToolId,
        cancelToolId,
        onEvent: send,
      })

      if (result.status === 'error') {
        send('error', { message: result.message })
        res.end()
        return
      }

      // 落库：用户刚发的那条（harness 的 toSave 里不含它）+ 这轮新增的
      const toSave = [
        ...(message ? [{ type: 'human', data: { content: message } }] : []),
        ...(result.toSave || []),
      ]
      if (toSave.length > 0) await saveMessages(sid, user.id, toSave)

      send('done', {
        sessionId: sid,
        status: result.status,
        reply: result.reply,
        history: result.history,
      })
      res.end()
    } catch (err) {
      console.error('[agentChat]', err)
      send('error', { message: err?.message || '对话失败' })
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
              WHERE t.session_id = m.session_id AND t.type = 'human'
              ORDER BY t.created_at LIMIT 1),
             '新会话'
           ) AS title
         FROM chat_msg m
         WHERE m.user_id = $1
         GROUP BY m.session_id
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

  // 某个会话的全部消息：直接还原成 stored 形状给前端
  messages: async (req, res) => {
    const { sessionId } = req.body || {}
    if (!sessionId) return fail(res, 400, 'sessionId 不能为空')

    try {
      const { rows } = await pool.query(
        `SELECT type, content, tool_calls, tool_call_id
         FROM chat_msg
         WHERE session_id = $1 AND user_id = $2
         ORDER BY created_at, id;`,
        [sessionId, req.user.id]
      )

      const list = rows.map((row) => ({
        type: row.type,
        data: {
          content: row.content ?? '',
          ...(row.tool_calls ? { tool_calls: row.tool_calls } : {}),
          ...(row.tool_call_id ? { tool_call_id: row.tool_call_id } : {}),
        },
      }))

      // 上次可能停在「等审批」：末尾那条 ai 带 tool_calls 却没有 tool 结果，
      // 直接喂回模型会违反协议，所以这里把它剔掉（库里留着，不影响别的）
      const last = list[list.length - 1]
      if (
        last?.type === 'ai' &&
        Array.isArray(last.data.tool_calls) &&
        last.data.tool_calls.length
      ) {
        list.pop()
      }

      ok(res, { messages: list })
    } catch (err) {
      console.error('[agentMessages]', err)
      fail(res, 500, '查询会话消息失败')
    }
  },

  // 删掉一次对话（消息一起删）
  remove: async (req, res) => {
    const { sessionId } = req.body || {}
    if (!sessionId) return fail(res, 400, 'sessionId 不能为空')

    try {
      const result = await pool.query(
        'DELETE FROM chat_msg WHERE session_id = $1 AND user_id = $2;',
        [sessionId, req.user.id]
      )
      if (result.rowCount === 0) return fail(res, 404, '会话不存在')
      ok(res, { deleted: result.rowCount }, '会话已删除')
    } catch (err) {
      console.error('[agentDeleteSession]', err)
      fail(res, 500, '删除会话失败')
    }
  },
}

export default agentController
