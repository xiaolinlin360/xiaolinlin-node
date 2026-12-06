import { createAgent } from 'langchain'
import {
  mapChatMessagesToStoredMessages,
  mapStoredMessagesToChatMessages,
} from '@langchain/core/messages'
import { deepseek } from './model.js'
import { makeTools } from './tools.js'

/**
 * Agent 装配（LangChain 版）。
 *
 * 循环交给框架的 createAgent：调模型、执行工具、把结果塞回历史、直到模型不再要工具。
 * 我们只保留两件框架不认识的事：
 *   1. 审批：写操作在工具层被拦下（回 pendingApproval 标记），这里翻译成 approval_required；
 *   2. 恢复：前端确认后用 resumeToolId 回来，先原地执行那个工具，再让 agent 接着跑。
 *
 * 消息格式：全程用 LangChain 的 stored 形状 —— [{ type, data }]。
 * 数据库、接口、前端传回来的 history 都是它，进出各调一次框架自带的
 * mapStoredMessagesToChatMessages / mapChatMessagesToStoredMessages，
 * 不再维护自己的转换层。
 */

const SYSTEM_PROMPT = `你是这个博客后台的助手，能查询和修改文章。
- 不知道文章 id 时，先调 list_articles 找，不要猜。
- 修改之前必须先 get_article 读一遍原文，只改用户要求的部分。
- 改完用中文简短汇报：改了哪篇、动了哪些字段。
- 做不到就直说，不要编造结果。`

const PENDING_FLAG = 'pendingApproval'

/** stored 消息的 content 可能是字符串，也可能是内容块数组 */
const textOf = (content) => {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map((part) => part?.text ?? '').join('')
  return ''
}

/** 从历史里找出某次工具调用（恢复审批用） */
const findToolCall = (messages, toolCallId) => {
  for (const msg of messages) {
    if (msg.type !== 'ai') continue
    for (const call of msg.data?.tool_calls || []) {
      if (call.id !== toolCallId) continue
      return { id: call.id, name: call.name, args: call.args || {} }
    }
  }
  return null
}

export const runAgent = async ({
  messages,
  ctx,
  allowWrite = false,
  resumeToolId = '',
  model = deepseek,
}) => {
  const user = ctx.user

  // 交给 agent 的历史：去掉 system（agent 有自己的 systemPrompt），
  // 也顺手丢掉上一轮"等确认"留下的占位结果，避免协议不合法。
  let history = messages
    .filter((msg) => msg.type !== 'system')
    .filter((msg) => !(msg.type === 'tool' && textOf(msg.data?.content).includes(PENDING_FLAG)))

  // 恢复审批：直接把被拦下的那个工具执行掉，再把结果补进历史
  if (resumeToolId) {
    const call = findToolCall(history, resumeToolId)
    if (!call) {
      return { status: 'done', reply: '没找到要恢复的工具调用，请重新发起。', messages: history }
    }

    const approvedTool = makeTools({ user, allowWrite: true }).find((item) => item.name === call.name)
    const output = await approvedTool.invoke(call.args)

    history = history
      .filter((msg) => !(msg.type === 'tool' && msg.data?.tool_call_id === resumeToolId))
      .concat({ type: 'tool', data: { content: String(output), tool_call_id: resumeToolId } })
  }

  const agent = createAgent({
    model,
    tools: makeTools({ user, allowWrite }),
    systemPrompt: SYSTEM_PROMPT,
  })

  let result
  try {
    result = await agent.invoke({ messages: mapStoredMessagesToChatMessages(history) })
  } catch (err) {
    // createAgent 撞上递归上限会抛，翻译成业务话术，别把堆栈丢给前端
    if (/recursion|step limit/i.test(err.message)) {
      return { status: 'max_steps', reply: '执行轮数到上限了，任务中止。', messages: history }
    }
    throw err
  }

  // 框架的 stored 形状会带上 additional_kwargs / response_metadata / id 等一堆字段，
  // 存库和回传都只需要 { type, data:{ content, tool_calls, tool_call_id } }
  const slim = (msg) => ({
    type: msg.type,
    data: {
      content: textOf(msg.data?.content),
      ...(msg.data?.tool_calls?.length ? { tool_calls: msg.data.tool_calls } : {}),
      ...(msg.data?.tool_call_id ? { tool_call_id: msg.data.tool_call_id } : {}),
    },
  })

  const all = mapChatMessagesToStoredMessages(result.messages).map(slim)
  const fresh = all.slice(history.length)

  // 写操作被拦下：把工具名和参数交回前端，由用户点确认
  const marker = fresh.find(
    (msg) => msg.type === 'tool' && textOf(msg.data?.content).includes(PENDING_FLAG)
  )
  if (marker) {
    const payload = JSON.parse(textOf(marker.data.content))
    const withoutMarker = all.filter((msg) => msg !== marker)
    return {
      status: 'approval_required',
      tool: { id: marker.data.tool_call_id, name: payload.tool, args: payload.args },
      // 落库/回传都不带这条占位结果：它只是内部信号，
      // 带上会让历史停在「有 tool_calls 没结果」的非法状态
      messages: withoutMarker,
      fresh: fresh.filter((msg) => msg !== marker),
    }
  }

  const lastReply = [...all].reverse().find((msg) => msg.type === 'ai' && textOf(msg.data?.content))
  return { status: 'done', reply: textOf(lastReply?.data?.content), messages: all, fresh }
}

/* ============================================================================
 * 下面是 LangChain 改造前的手写版：自己写 for 循环调 askModel、自己执行工具、
 * 自己维护 MAX_STEPS 和「错误当结果喂回模型」。
 *
 * 注意：这段用的是改造前的消息字段 —— role / content / tool_calls(OpenAI 形状)；
 * 现在数据库 chat_msg 和接口里传的都是 LangChain 的 stored 形状 { type, data }，
 * 两者已经对不上，这里只作「知道 createAgent 内部在做什么」的留档，不要直接跑。
 * ============================================================================

import { tools } from './tools.js'
import { askModel } from './model.js'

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

      messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) })
    }
  }

  return { status: 'max_steps', reply: '执行轮数到上限了，任务中止。', messages }
}
   ========================================================================== */
