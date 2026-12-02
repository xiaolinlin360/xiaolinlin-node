import { tools } from './tools.js'
import { askModel } from './model.js'

/**
 * Agent 循环（Harness 的核心，就这三十行）。
 *
 * 每一步：调模型 → 模型要工具就执行 → 结果塞回历史 → 继续，
 * 直到模型不再请求工具，或者撞上下面三个边界：
 *
 *   1. MAX_STEPS：防死循环，也防模型绕圈烧 token；
 *   2. 工具报错不往外抛，当成结果喂回模型，让它有机会自己纠正；
 *   3. 写操作（tool.write）默认不执行，返回 approval_required 等前端确认。
 *
 * callModel 做成参数是为了能在 scripts/agent-smoke.mjs 里换成假模型，
 * 不花一分钱、不依赖网络就能验证整条链路。
 */

const MAX_STEPS = 6

const parseArgs = (raw) => {
  try {
    return JSON.parse(raw || '{}')
  } catch {
    return {}
  }
}

export const runAgent = async ({ messages, ctx, allowWrite = false, callModel = askModel }) => {
  for (let step = 0; step < MAX_STEPS; step++) {
    const reply = await callModel(messages, tools)
    messages.push(reply)

    const calls = reply.tool_calls || []

    // 模型不再要工具 = 这一轮任务结束
    if (calls.length === 0) {
      return { status: 'done', reply: reply.content || '', messages }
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

      // 写操作先停手：把「要改什么」原样交回前端，用户点同意后再带 allowWrite 重跑
      if (tool.write && !allowWrite) {
        return {
          status: 'approval_required',
          tool: { name: tool.name, args },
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
