/**
 * 消息相关的纯函数集合。
 *
 * 放在 agent/ 下面而不是 controller/ 下面，是为了不搞反依赖方向：
 * 跑 agent 要用这些函数，如果它们住在 controller 里，
 * 就成了「内核 import 接口层」，以后想复用内核就得连 HTTP 那一套一起带上。
 */

/**
 * 工具结果最多往前端推多少字。
 * 前端那行可以点开看完整内容，所以这里要够多；
 * 但也不能无上限（一次读整篇长文就是几十 KB），超了就截断并标注。
 */
export const MAX_RESULT_CHARS = 20000

/** content 可能是字符串，也可能是内容块数组 */
export const textOf = (content) => {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map((part) => part?.text ?? '').join('')
  return ''
}

/** 太长就截断，并在末尾留一句人话 */
export const shorten = (body) =>
  body.length > MAX_RESULT_CHARS ? body.slice(0, MAX_RESULT_CHARS) + '\n…（太长，已截断）' : body

/** 存库/回传只需要 { type, data }，框架自带的一堆字段都丢掉 */
export const slim = (msg) => ({
  type: msg.type,
  data: {
    content: textOf(msg.data?.content),
    ...(msg.data?.tool_calls?.length ? { tool_calls: msg.data.tool_calls } : {}),
    ...(msg.data?.tool_call_id ? { tool_call_id: msg.data.tool_call_id } : {}),
  },
})

// 旧版 chat_msg 可能有未审批的工具调用或不完整的一组结果。
// 完整的一组原样保留，其他记录转为只读说明，保持索引与旧消息一一对应。
export function legacyMessages(rows) {
  let pairedUntil = -1
  return rows.map((row, index) => {
    const data = { content: row.content ?? '' }
    if (row.type === 'tool') {
      if (index <= pairedUntil) return { type: 'tool', data: { ...data, tool_call_id: row.tool_call_id } }
      return { type: 'ai', data: { content: '旧版工具记录（调用不完整）' } }
    }
    if (row.type === 'ai' && row.tool_calls?.length) {
      const ids = new Set(row.tool_calls.map(call => call.id))
      const results = rows.slice(index + 1, index + 1 + row.tool_calls.length)
      if (results.length === row.tool_calls.length &&
          results.every(r => r.type === 'tool' && ids.delete(r.tool_call_id))) {
        pairedUntil = index + results.length
        data.tool_calls = row.tool_calls
      } else {
        data.content += '（旧版操作缺少完整结果，无法继续审批，请核对实际数据。）'
      }
    }
    return { type: row.type, data }
  })
}
