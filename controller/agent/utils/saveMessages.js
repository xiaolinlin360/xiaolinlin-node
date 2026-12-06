import pool from '../../../db/db.js'

/**
 * 把一轮对话新增的消息写进 chat_msg。
 *
 * 存的是 LangChain 的 stored 形状：[{ type, data }]。
 * 下次读出来交给 mapStoredMessagesToChatMessages() 就能直接喂回模型，
 * 不用自己写转换层。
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
 * @param {{ type: string, data: object }[]} list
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
