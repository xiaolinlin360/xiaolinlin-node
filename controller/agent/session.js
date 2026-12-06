import crypto from 'node:crypto'
import pool from '../../db/db.js'
import { ok, fail } from '../../lib/respond.js'

/**
 * AI 助手的会话存储（单表 chat_msg）。
 *
 * 一张表就够：会话只需要标题和更新时间，标题取「第一条 human 消息」，
 * 更新时间取「最后一条消息」，GROUP BY 一下就是会话列表，不用第二张表。
 *
 * 存什么：直接存 LangChain 的 stored message 形状 —— [{ type, data }]。
 * 取出来 mapStoredMessagesToChatMessages() 就能喂回模型，
 * 不用自己写 OpenAI ⇄ LangChain 的转换层（那层已经删了）。
 */

/** content 可能是字符串，也可能是内容块数组；库里统一存字符串 */
const textOf = (content) => {
  if (typeof content === 'string') return content
  if (content == null) return ''
  return JSON.stringify(content)
}

/**
 * @param {string} sessionId
 * @param {string} userId
 * @param {{ type: string, data: object }[]} list LangChain stored 形状的消息
 */
export const saveMessages = async (sessionId, userId, list) => {
  // 一条一条插：同一事务里 clock_timestamp 也可能撞，逐条更稳
  for (const msg of list) {
    const data = msg.data || {}
    await pool.query(
      `INSERT INTO chat_msg (session_id, user_id, type, content, tool_calls, tool_call_id)
       VALUES ($1, $2, $3, $4, $5, $6);`,
      [
        sessionId,
        userId,
        msg.type,
        textOf(data.content),
        data.tool_calls ? JSON.stringify(data.tool_calls) : null,
        data.tool_call_id ?? null,
      ]
    )
  }
}

export const sessionController = {
  // 会话列表：标题取第一条 human 消息，时间取最后一条
  list: async (req, res) => {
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

      const messages = rows.map((row) => ({
        type: row.type,
        data: {
          content: row.content ?? '',
          ...(row.tool_calls ? { tool_calls: row.tool_calls } : {}),
          ...(row.tool_call_id ? { tool_call_id: row.tool_call_id } : {}),
        },
      }))

      // 上次可能停在「等审批」：末尾那条 ai 带 tool_calls 却没有 tool 结果，
      // 直接喂回模型会违反协议，所以这里把它剔掉（库里留着，不影响别的）
      const last = messages[messages.length - 1]
      if (
        last?.type === 'ai' &&
        Array.isArray(last.data.tool_calls) &&
        last.data.tool_calls.length
      ) {
        messages.pop()
      }

      ok(res, { messages })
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

/** 前端没带 sessionId 时，后端生成一个（uuid 直接当会话 id 用） */
export const newSessionId = () => crypto.randomUUID()
