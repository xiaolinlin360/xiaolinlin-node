/**
 * Agent 内核：跑一遍模型 + 工具循环，把过程通过 onEvent 往外报。
 *
 * 这一层**不认识 HTTP，也不碰数据库** —— 给它消息和用户，它还你结果。
 * 这样以后不管是 SSE 接口、脚本、还是定时任务想用 agent，都能直接调它。
 *
 * 三种形态（看传了哪个 id）：
 *   普通对话     什么都不传
 *   确认写操作   resumeToolId → 先把那个工具真跑一遍，再接着聊
 *   取消写操作   cancelToolId → 用一条「没执行」的结果把调用关掉，不跑模型
 *
 * 返回值：
 *   { status: 'error', message }                       出错，直接告诉用户
 *   { status: 'done' | 'approval_required',
 *     reply, history, toSave }                         正常结束
 *
 * 关键实现依据（来自 scripts/agent-stream-final-probe.mjs 的实测）：
 *   - streamMode 传数组时，每次吐的是元组 [X, Y]，不是对象
 *   - Y 有两种形状：
 *       ① { messages: [...] }   → 状态快照（含输入消息）
 *       ② [Message, 元信息]      → 一条消息碎片（文字 or 工具结果）
 */
import { createAgent } from 'langchain'
import {
  mapChatMessagesToStoredMessages,
  mapStoredMessagesToChatMessages,
} from '@langchain/core/messages'
import { deepseek } from './model.js'
import { makeTools } from './tools.js'
import {
  PENDING_FLAG,
  findToolCall,
  isMessagePair,
  isState,
  shorten,
  slim,
  textOf,
  toolCallIds,
} from './utils/messages.js'

const SYSTEM_PROMPT = `你是这个博客后台的助手，能查询和修改文章。
- 不知道文章 id 时，先调 list_articles 找，不要猜。
- 修改之前必须先 get_article 读一遍原文，只改用户要求的部分。
- 改完用中文简短汇报：改了哪篇、动了哪些字段。
- 做不到就直说，不要编造结果。`

/** 把框架抛出来的几种错误翻译成人话 */
const friendlyError = (err) => {
  const raw = err?.message || ''
  if (/recursion|step limit/i.test(raw)) return '执行轮数到上限了，任务中止。'
  if (/INVALID_TOOL_RESULTS|insufficient tool messages/i.test(raw)) {
    return (
      '历史里的「工具调用」和「工具结果」对不上（消息协议不合法）。' +
      '通常是上一次审批没走完留下的脏历史，点「新会话」重开即可。'
    )
  }
  return raw || 'Agent 执行失败'
}

/**
 * @param {object} options
 * @param {{type: string, data: object}[]} options.messages 历史 + 这一轮的新消息
 * @param {object} options.user 当前登录用户（工具用它签发身份）
 * @param {string} [options.resumeToolId] 确认执行的调用 id
 * @param {string} [options.cancelToolId] 取消的调用 id
 * @param {(event: string, data: any) => void} [options.onEvent] 过程事件回调
 */
export const runAgentStream = async ({
  messages,
  user,
  resumeToolId = '',
  cancelToolId = '',
  onEvent = () => {},
}) => {
  let stored = [...messages] //深拷贝

  // ---------------------------------------------------------------
  // ① 取消：用户点了「取消」。
  //
  // 必须给那条 ai(tool_calls) 补上结果才能收尾 —— 哪怕内容是「没执行」。
  // 否则历史就停在「有调用、没结果」，下一句话一进来模型就 400。
  // ---------------------------------------------------------------
  if (cancelToolId) {
    const call = findToolCall(stored, cancelToolId)
    if (!call) return { status: 'error', message: '没找到要取消的工具调用' }

    const cancelMsgs = toolCallIds(stored, cancelToolId).map((id) => ({
      type: 'tool',
      data: {
        content: id === cancelToolId ? '用户取消了这次操作，没有执行' : '这次没有执行',
        tool_call_id: id,
      },
    }))

    return {
      status: 'done',
      reply: '',
      history: [...stored, ...cancelMsgs],
      toSave: cancelMsgs,
    }
  }

  // ---------------------------------------------------------------
  // ② 恢复审批：用户点了「确认执行」。
  //
  // 先把被批准的那个工具真正跑一遍，再把结果补进历史。
  // 少了这一步，历史就停在 ai(tool_calls) 结尾，模型那边直接 400。
  // ---------------------------------------------------------------
  const resumedToolMsgs = []

  if (resumeToolId) {
    const call = findToolCall(stored, resumeToolId)
    if (!call) return { status: 'error', message: '没找到要恢复的工具调用，请重新发起' }

    const tool = makeTools({ user, allowWrite: true }).find((item) => item.name === call.name)
    if (!tool) return { status: 'error', message: `没有这个工具：${call.name}` }

    onEvent('step', { id: resumeToolId, tool: call.name, args: call.args })

    try {
      const output = await tool.invoke(call.args)
      const body = String(output)

      onEvent('result', { id: resumeToolId, tool: call.name, summary: shorten(body) })

      const resultMsg = { type: 'tool', data: { content: body, tool_call_id: resumeToolId } }
      stored = [...stored, resultMsg]
      resumedToolMsgs.push(resultMsg)
    } catch (err) {
      return { status: 'error', message: `执行 ${call.name} 失败：${err?.message || '未知错误'}` }
    }
  }

  // ---------------------------------------------------------------
  // ③ 跑模型 + 工具循环
  // ---------------------------------------------------------------
  const agent = createAgent({
    model: deepseek,
    // 恒定 false：一次审批只放行一个写操作。
    // 被批准的那一个已经在上面手动执行过了；模型之后若还想写，
    // 会再次拿到 pendingApproval，前端再弹一张卡片。
    tools: makeTools({ user, allowWrite: false }),
    systemPrompt: SYSTEM_PROMPT,
  })

  let latest = [] // 最新一次状态快照里的完整消息
  // diff 的起点必须是「传进去的条数」，不能是 0。
  // 状态快照里包含了输入历史，从 0 开始会把旧工具调用重复播报一遍。
  let seen = stored.length
  let text = '' // 流式拼出来的正文
  let approval = null // 检测到写操作时记下来

  try {
    const stream = await agent.stream(
      { messages: mapStoredMessagesToChatMessages(stored) },
      { streamMode: ['messages', 'values'] }
    )

    for await (const chunk of stream) {
      for (const part of Array.isArray(chunk) ? chunk : [chunk]) {
        // 状态快照：diff 出新出现的消息，翻译成 step / result 事件
        if (isState(part)) {
          latest = part.messages

          for (const msg of latest.slice(seen)) {
            const type = msg?._getType?.()

            if (type === 'ai' && msg.tool_calls?.length) {
              for (const call of msg.tool_calls) {
                onEvent('step', { id: call.id, tool: call.name, args: call.args })
              }
            } else if (type === 'tool') {
              const body = textOf(msg.content)
              // pendingApproval 是「等用户确认」的内部信号，不是真的工具结果
              if (!body.includes(PENDING_FLAG)) {
                onEvent('result', {
                  id: msg.tool_call_id,
                  tool: msg.name || '',
                  summary: shorten(body),
                })
              }
            }
          }

          seen = latest.length
          continue
        }

        // 消息碎片：只有 AI 的文字才算 token
        // （工具结果也会从这条流里过，不判断类型就会把 JSON 当正文吐给用户）
        if (isMessagePair(part)) {
          const msg = part[0]
          const piece = typeof msg?.content === 'string' ? msg.content : ''
          if (msg?._getType?.() === 'ai' && piece) {
            text += piece
            onEvent('token', { text: piece })
          }
        }
      }

      // 发现「等确认」的占位结果 → 停，剩下的交给前端弹卡片
      const marker = latest.find(
        (msg) => msg?._getType?.() === 'tool' && textOf(msg.content).includes(PENDING_FLAG)
      )
      if (marker) {
        approval = JSON.parse(textOf(marker.content))
        approval.callId = marker.tool_call_id
        break
      }
    }
  } catch (err) {
    console.error('[runAgentStream]', err)
    return { status: 'error', message: friendlyError(err) }
  }

  // ---------------------------------------------------------------
  // ④ 整理结果
  // ---------------------------------------------------------------
  const all = mapChatMessagesToStoredMessages(latest).map(slim)

  let finalHistory = all
  let reply = text

  if (approval) {
    // 写操作：历史只保留到「发起这次调用的 ai 为止」。
    // 那条占位 tool 结果不能留 —— 前端确认后会带着 resumeToolId 再来一次，
    // 那时候会把真实结果补进去。
    const callAt = all.findIndex(
      (msg) =>
        msg.type === 'ai' && (msg.data.tool_calls || []).some((call) => call.id === approval.callId)
    )
    finalHistory = callAt >= 0 ? all.slice(0, callAt + 1) : all
    reply = ''

    onEvent('approval', { tool: { id: approval.callId, name: approval.tool, args: approval.args } })
  } else if (!reply) {
    // 没吐字（比如模型直接结束了），用最后一条 ai 的文字兜底
    const lastAi = [...all].reverse().find((msg) => msg.type === 'ai' && msg.data?.content)
    reply = lastAi?.data?.content || '（模型没有返回内容）'
  }

  // 这轮要落库的新消息。
  // 恢复审批时手动补进 stored 的那条真实结果位置在 stored.length 之前，
  // slice 会把它切掉，所以单独补上 —— 不补的话库里就只剩 ai(tool_calls)，
  // 下次读出来又是「有调用没结果」的脏历史。
  const toSave = [...resumedToolMsgs, ...finalHistory.slice(stored.length)]

  return {
    status: approval ? 'approval_required' : 'done',
    reply,
    history: finalHistory,
    toSave,
  }
}
