import { tools } from './tools.js'
import { askModel } from './model.js'

/**
 * Agent 循环（Harness 的核心，就这六十行）。
 *
 * 每一步：调模型 → 模型要工具就执行 → 结果塞回历史 → 继续，
 * 直到模型不再请求工具，或者撞上下面四个边界：
 *
 *   1. MAX_STEPS：防死循环，也防模型绕圈烧 token；
 *   2. 工具报错不往外抛，当成结果喂回模型，让它有机会自己纠正；
 *   3. 写操作（tool.write）默认不执行，返回 approval_required 等前端确认；
 *   4. 审批恢复靠 resumeToolId：不重新调模型，直接执行上次被拦下的那一call。
 *      为什么不重跑一遍？因为此时历史末尾是「带 tool_calls 但还没有 tool 结果」的
 *      assistant 消息，直接发给模型会违反 OpenAI 协议（400）。所以必须就地接着跑。
 */

const MAX_STEPS = 6

const parseArgs = (raw) => {
  try {
    return JSON.parse(raw || '{}')
  } catch {
    return {}
  }
}

export const runAgent = async ({
  messages,
  ctx,
  allowWrite = false,
  resumeToolId = '',
  callModel = askModel,
}) => {
  // 从审批恢复：把上次拦下的那个调用从历史末尾找回来，跳过模型直接执行
  let pendingCall = null
  if (resumeToolId) {
    const last = messages[messages.length - 1]
    pendingCall = (last?.tool_calls || []).find((call) => call.id === resumeToolId) || null
    if (!pendingCall) return { status: 'done', reply: '没找到要恢复的工具调用，请重新发起。', messages }
  }

  for (let step = 0; step < MAX_STEPS; step++) {
    let calls

    if (pendingCall) {
      calls = [pendingCall]
      pendingCall = null
    } else {
      const reply = await callModel(messages, tools)
      messages.push(reply)
      calls = reply.tool_calls || []

      // 模型不再要工具 = 这一轮任务结束
      if (calls.length === 0) {
        return { status: 'done', reply: reply.content || '', messages }
      }
    }

    for (const call of calls) {
      const tool = tools.find((item) => item.name === call.function.name)
      const args = parseArgs(call.function.arguments)

      if (!tool) {
        messages.push({
          role: 'tool',
          tool_call_id: call.id,
          content: JSON.stringify({ error: `没有这个工具：${call.function.name}` }),
        })
        continue
      }

      // 写操作先停手：把「要改什么」原样交回前端，用户点同意后带 resumeToolId 回来
      if (tool.write && !allowWrite) {
        return {
          status: 'approval_required',
          tool: { id: call.id, name: tool.name, args },
          messages,
        }
      }

      let result
      try {
        result = await tool.run(args, ctx)
      } catch (err) {
        result = { error: err.message }
      }

      messages.push({
        role: 'tool',
        tool_call_id: call.id,
        content: JSON.stringify(result),
      })
    }
  }

  return { status: 'max_steps', reply: '执行轮数到上限了，任务中止。', messages }
}
