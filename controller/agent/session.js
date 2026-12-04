import crypto from 'node:crypto'
import pool from '../../model/db.js'
import { ok, fail } from '../../lib/respond.js'

/**
 * AI 助手的会话存储（单表 chat_msg）。
 *
 * 为什么不用「会话表 + 消息表」两张表：
 *   会话只需要一个标题和更新时间，而标题可以直接取「第一条 user 消息」，
 *   更新时间就是「最后一条消息的时间」——一张表 GROUP BY 就够，
 *   少一张表就少一套增删改查，个人站没必要。
 *
 * 消息严格按 OpenAI 协议存：assistant 的 tool_calls 存 JSONB，
 * tool 消息靠 tool_call_id 对上号，取出来能原样喂回模型。
 */

// 落库的顺序要稳，所以一条一条插（同一事务里 NOW() 是同一个值，排序会乱）
export const saveMessages = async (sessionId, userId, list) => {
  for (const msg of list) {
    await pool.query(
      `INSERT INTO chat_msg (session_id, user_id, role, content, tool_calls, tool_call_id)
       VALUES ($1, $2, $3, $4, $5, $6);`,
      [
        sessionId,
        userId,
        msg.role,
        msg.content ?? null,
        msg.tool_calls ? JSON.stringify(msg.tool_calls) : null,
        msg.tool_call_id ?? null,
      ]
    )
  }
}

export const sessionController = {
  // 会话列表：标题取第一条 user 消息，时间取最后一条
  list: async (req, res) => {
    try {
      const { rows } = await pool.query(
        `SELECT
           m.session_id,
           MAX(m.created_at) AS updated_at,
           COUNT(*)::int     AS total,
           COALESCE(
             (SELECT content FROM chat_msg t
              WHERE t.session_id = m.session_id AND t.role = 'user'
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

  // 某个会话的全部消息（前端拿它还原 history 和气泡）
  messages: async (req, res) => {
    const { sessionId } = req.body || {}
    if (!sessionId) return fail(res, 400, 'sessionId 不能为空')

    try {
      const { rows } = await pool.query(
        `SELECT role, content, tool_calls, tool_call_id
         FROM chat_msg
         WHERE session_id = $1 AND user_id = $2
         ORDER BY created_at, id;`,
        [sessionId, req.user.id]
      )

      // 上一次可能停在「等审批」上：末尾那条 assistant 带 tool_calls 却没有 tool 结果，
      // 直接喂回模型会违反协议，所以这里把它剔掉（库里留着，不影响别的）
      const last = rows[rows.length - 1]
      if (last && last.role === 'assistant' && Array.isArray(last.tool_calls) && last.tool_calls.length) {
        rows.pop()
      }

      ok(res, { messages: rows })
    } catch (err) {
      console.error('[agentMessages]', err)
      fail(res, 500, '查询会话消息失败')
    }
  },

  // 删掉一次对话（消息级联删）
  remove: async (req, res) => {
    const { sessionId } = req.body || {}
    if (!sessionId) return fail(res, 400, 'sessionId 不能为空')

    try {
      const result = await pool.query('DELETE FROM chat_msg WHERE session_id = $1 AND user_id = $2;', [
        sessionId,
        req.user.id,
      ])
      if (result.rowCount === 0) return fail(res, 404, '会话不存在')
      ok(res, { deleted: result.rowCount }, '会话已删除')
    } catch (err) {
      console.error('[agentDeleteSession]', err)
      fail(res, 500, '删除会话失败')
    }
  },
}

/** 前端没带 sessionId 时，后端生成一个（uuid 直接当会话 id 用） */
export const newSessionId = () => crypto.randomUUID()
