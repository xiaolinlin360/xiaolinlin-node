/**
 * 消息相关的纯函数集合。
 *
 * 放在 agent/ 下面而不是 controller/ 下面，是为了不搞反依赖方向：
 * 跑 agent 要用这些函数，如果它们住在 controller 里，
 * 就成了「内核 import 接口层」，以后想复用内核就得连 HTTP 那一套一起带上。
 */

/** 工具拦下写操作时，回的那条标记里的关键字 */
export const PENDING_FLAG = 'pendingApproval'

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

/** 状态快照：一个对象，里面有 messages 数组 */
export const isState = (part) => part && !Array.isArray(part) && Array.isArray(part.messages)

/** 消息碎片：[Message, 元信息] */
export const isMessagePair = (part) =>
  Array.isArray(part) && part.length === 2 && Boolean(part[0]?.constructor)

/** 从历史里找出某次工具调用（恢复审批要用） */
export const findToolCall = (messages, toolCallId) => {
  for (const msg of messages) {
    if (msg.type !== 'ai') continue
    for (const call of msg.data?.tool_calls || []) {
      if (call.id === toolCallId) return { id: call.id, name: call.name, args: call.args || {} }
    }
  }
  return null
}

/**
 * 找出「发起这次调用的那条 ai」里所有的调用 id。
 *
 * 一条 ai 消息可能同时发了好几个工具调用（并发），协议要求每个都得有结果，
 * 缺一个模型就报 400 INVALID_TOOL_RESULTS。所以关闭/恢复时要按这个列表来。
 */
export const toolCallIds = (messages, toolCallId) => {
  const aiMsg = messages.find(
    (msg) =>
      msg.type === 'ai' && (msg.data?.tool_calls || []).some((item) => item.id === toolCallId)
  )
  const ids = (aiMsg?.data?.tool_calls || []).map((item) => item.id)
  return ids.length > 0 ? ids : [toolCallId]
}
