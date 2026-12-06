/**
 * AI 助手的唯一入口（SSE 流式）。
 *
 * 一条请求会陆续推出这些事件：
 *   start     开场，带 sessionId
 *   token     模型吐字（前端逐字显示）
 *   step      模型开始调某个工具（带 id / 工具名 / 参数）
 *   result    工具返回（带 id / 结果全文）
 *   approval  模型想写库，停下来等用户确认
 *   done      收尾，带完整 history（前端用它对齐状态）
 *   error     出错了
 *
 * 三种请求形态（前端按 body 里的字段区分）：
 *   普通对话           { message }
 *   确认写操作         { resumeToolId }  → 先把那个工具真跑一遍，再接着聊
 *   取消写操作         { cancelToolId }  → 用一条「没执行」的结果把调用关掉
 *
 * 关键实现依据（来自 scripts/agent-stream-final-probe.mjs 的实测）：
 *   - streamMode 传数组时，每次吐的是元组 [X, Y]，不是对象
 *   - Y 有两种形状：
 *       ① { messages: [...] }              → 状态快照（含输入消息）
 *       ② [Message, 元信息]                 → 一条消息碎片（文字 or 工具结果）
 *   - 状态快照里包含我们传进去的输入，所以 all.slice(history.length) 依然成立
 */
import { createAgent } from 'langchain'
import {
  mapChatMessagesToStoredMessages,
  mapStoredMessagesToChatMessages,
} from '@langchain/core/messages'
import { deepseek } from '../../agent/model.js'
import { makeTools } from '../../agent/tools.js'
import { saveMessages, newSessionId } from './session.js'

const SYSTEM_PROMPT = `你是这个博客后台的助手，能查询和修改文章。
- 不知道文章 id 时，先调 list_articles 找，不要猜。
- 修改之前必须先 get_article 读一遍原文，只改用户要求的部分。
- 改完用中文简短汇报：改了哪篇、动了哪些字段。
- 做不到就直说，不要编造结果。`

const PENDING_FLAG = 'pendingApproval'

/**
 * 工具结果最多往前端推多少字。
 * 前端那行是可以点开看完整内容的，所以这里要给的够多；
 * 但也不能无上限（一次读整篇长文就是几十 KB），超了就截断并标注。
 */
const MAX_RESULT_CHARS = 20000

const shorten = (body) =>
  body.length > MAX_RESULT_CHARS ? body.slice(0, MAX_RESULT_CHARS) + '\n…（太长，已截断）' : body

/** content 可能是字符串，也可能是内容块数组 */
const textOf = (content) => {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map((part) => part?.text ?? '').join('')
  return ''
}

/** 状态快照：一个对象，里面有 messages 数组 */
const isState = (part) => part && !Array.isArray(part) && Array.isArray(part.messages)

/** 消息碎片：[Message, 元信息] */
const isMessagePair = (part) => Array.isArray(part) && part.length === 2 && part[0]?.constructor

/** 存库/回传只需要 { type, data }，框架自带的一堆字段都丢掉 */
const slim = (msg) => ({
  type: msg.type,
  data: {
    content: textOf(msg.data?.content),
    ...(msg.data?.tool_calls?.length ? { tool_calls: msg.data.tool_calls } : {}),
    ...(msg.data?.tool_call_id ? { tool_call_id: msg.data.tool_call_id } : {}),
  },
})

/** 从历史里找出某次工具调用（恢复审批要用） */
const findToolCall = (messages, toolCallId) => {
  for (const msg of messages) {
    if (msg.type !== 'ai') continue
    for (const call of msg.data?.tool_calls || []) {
      if (call.id === toolCallId) return { id: call.id, name: call.name, args: call.args || {} }
    }
  }
  return null
}

const streamController = {
  chat: async (req, res) => {
    // ① SSE 四件套
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
    res.setHeader('Cache-Control', 'no-cache')
    res.setHeader('Connection', 'keep-alive')
    res.setHeader('X-Accel-Buffering', 'no')
    res.flushHeaders()

    let closed = false
    res.on('close', () => {
      closed = true
    })

    const send = (event, data) => {
      if (closed) return // 前端已经走了，别再往里写
      res.write(`event: ${event}\n`)
      res.write(`data: ${JSON.stringify(data)}\n\n`)
    }

    const { sessionId, message, history = [], resumeToolId = '', cancelToolId = '' } =
      req.body || {}
    const sid = sessionId || newSessionId()
    const user = req.user

    // 拼历史：原来的历史 + 这一条新消息
    let stored = [...history]
    if (message) stored.push({ type: 'human', data: { content: message } })

    send('start', { sessionId: sid })

    // ---------------------------------------------------------------
    // 取消审批：用户点了「取消」。
    //
    // 必须给那条 ai(tool_calls) 补上结果才能收尾 —— 哪怕内容是「没执行」。
    // 否则历史就停在「有调用、没结果」，下一句话一进来模型就 400。
    // 顺带把同一条 ai 里其它也没结果的调用一起关掉（一个都不能漏）。
    // ---------------------------------------------------------------
    if (cancelToolId) {
      const call = findToolCall(stored, cancelToolId)
      if (!call) {
        send('error', { message: '没找到要取消的工具调用' })
        res.end()
        return
      }

      const aiMsg = stored.find(
        (msg) =>
          msg.type === 'ai' && (msg.data?.tool_calls || []).some((item) => item.id === cancelToolId)
      )
      const ids = (aiMsg?.data?.tool_calls || []).map((item) => item.id)

      const cancelMsgs = (ids.length > 0 ? ids : [cancelToolId]).map((id) => ({
        type: 'tool',
        data: {
          content: id === cancelToolId ? '用户取消了这次操作，没有执行' : '这次没有执行',
          tool_call_id: id,
        },
      }))

      await saveMessages(sid, user.id, cancelMsgs)

      send('done', {
        sessionId: sid,
        status: 'done',
        reply: '',
        history: [...stored, ...cancelMsgs],
      })
      res.end()
      return
    }

    // 恢复审批：用户点了「确认执行」，这里先把被批准的那个工具真正跑一遍，
    // 再把结果补进历史。少了这一步，历史就停在 ai(tool_calls) 结尾，
    // 模型那边会直接 400 INVALID_TOOL_RESULTS（上一版就是这么炸的）。
    const resumedToolMsgs = []
    if (resumeToolId) {
      const call = findToolCall(stored, resumeToolId)
      if (!call) {
        send('error', { message: '没找到要恢复的工具调用，请重新发起' })
        res.end()
        return
      }

      const tool = makeTools({ user, allowWrite: true }).find((item) => item.name === call.name)
      if (!tool) {
        send('error', { message: `没有这个工具：${call.name}` })
        res.end()
        return
      }

      send('step', { id: resumeToolId, tool: call.name, args: call.args })

      try {
        const output = await tool.invoke(call.args)
        const body = String(output)
        send('result', { id: resumeToolId, tool: call.name, summary: shorten(body) })

        const resultMsg = { type: 'tool', data: { content: body, tool_call_id: resumeToolId } }
        stored = [...stored, resultMsg]
        resumedToolMsgs.push(resultMsg)
      } catch (err) {
        console.error('[agentStream] 恢复执行失败', err)
        send('error', { message: `执行 ${call.name} 失败：${err?.message || '未知错误'}` })
        res.end()
        return
      }
    }

    const agent = createAgent({
      model: deepseek,
      // 注意：这里恒定 false —— 一次审批只放行一个写操作。
      // 批准的那一个已经在上面手动执行过了；模型之后若还想写，
      // 会再次拿到 pendingApproval，再弹一张卡片。（这就是「一次一批一个」）
      tools: makeTools({ user, allowWrite: false }),
      systemPrompt: SYSTEM_PROMPT,
    })

    try {
      const stream = await agent.stream(
        { messages: mapStoredMessagesToChatMessages(stored) },
        { streamMode: ['messages', 'values'] }
      )

      let latest = [] // 最新一次状态快照里的完整消息
      // diff 的起点必须是「传进去的条数」，不能是 0。
      // 状态快照里是包含了输入历史的，从 0 开始就会把旧工具调用重复播报一遍
      // （实测：resume 那轮会把上一轮的 get_article/update_article 再报一次）
      let seen = stored.length
      let text = '' // 流式拼出来的正文
      let approval = null // 检测到写操作时记下来

      for await (const chunk of stream) {
        for (const part of Array.isArray(chunk) ? chunk : [chunk]) {
          // ② 状态快照：diff 出新出现的消息，翻译成 step / result 事件
          if (isState(part)) {
            latest = part.messages

            for (const msg of latest.slice(seen)) {
              const type = msg?._getType?.()

              if (type === 'ai' && msg.tool_calls?.length) {
                for (const call of msg.tool_calls) {
                  send('step', { id: call.id, tool: call.name, args: call.args })
                }
              } else if (type === 'tool') {
                const body = textOf(msg.content)
                // pendingApproval 是「等用户确认」的内部信号，不是真的工具结果，
                // 别把它当结果推给前端（下面会用 approval 事件单独处理）
                if (!body.includes(PENDING_FLAG)) {
                  send('result', {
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

          // ③ 消息碎片：只有 AI 的文字才算 token
          //    （工具结果也会从这条流里过，不判断类型就会把 JSON 当正文吐给用户）
          if (isMessagePair(part)) {
            const msg = part[0]
            const piece = typeof msg?.content === 'string' ? msg.content : ''
            if (msg?._getType?.() === 'ai' && piece) {
              text += piece
              send('token', { text: piece })
            }
          }
        }

        // ④ 发现「等确认」的占位结果 → 停，剩下的交给前端弹卡片
        const marker = latest.find(
          (msg) => msg?._getType?.() === 'tool' && textOf(msg.content).includes(PENDING_FLAG)
        )
        if (marker) {
          approval = JSON.parse(textOf(marker.content))
          approval.callId = marker.tool_call_id
          break
        }
      }

      const all = mapChatMessagesToStoredMessages(latest).map(slim)

      let finalHistory = all
      let reply = text

      if (approval) {
        // 写操作：历史只保留到「发起这次调用的 ai 为止」。
        // 后面那条占位 tool 结果不能留 —— 前端确认后会带着 resumeToolId
        // 再调本接口，那时候会把真实结果补进去。
        const callAt = all.findIndex(
          (msg) =>
            msg.type === 'ai' &&
            (msg.data.tool_calls || []).some((call) => call.id === approval.callId)
        )
        finalHistory = callAt >= 0 ? all.slice(0, callAt + 1) : all
        reply = ''

        send('approval', {
          tool: { id: approval.callId, name: approval.tool, args: approval.args },
        })
      } else if (!reply) {
        // 没吐字（比如模型直接结束了），用最后一条 ai 的文字兜底
        const lastAi = [...all].reverse().find((msg) => msg.type === 'ai' && msg.data?.content)
        reply = lastAi?.data?.content || '（模型没有返回内容）'
      }

      // ⑤ 落库：只存「这轮新增的」，和旧 controller 的规则一致
      const fresh = finalHistory.slice(stored.length)
      const toSave = [
        ...(message ? [{ type: 'human', data: { content: message } }] : []),
        // 恢复审批时手动补进 stored 的那条真实结果，位置在 stored.length 之前，
        // slice 会把它切掉，所以这里单独补上 —— 不补的话库里就只剩 ai(tool_calls)，
        // 下次读出来又是「有调用没结果」的脏历史（旧接口那个坑就是这么来的）
        ...resumedToolMsgs,
        ...fresh,
      ]
      if (toSave.length > 0) await saveMessages(sid, user.id, toSave)

      send('done', {
        sessionId: sid,
        status: approval ? 'approval_required' : 'done',
        reply,
        history: finalHistory,
      })
      res.end()
    } catch (err) {
      console.error('[agentStream]', err)
      const raw = err?.message || ''

      // 把几种常见的框架报错翻译成人话，别把一整段英文丢给用户
      let msg = raw || '流式执行失败'
      if (/recursion|step limit/i.test(raw)) {
        msg = '执行轮数到上限了，任务中止。'
      } else if (/INVALID_TOOL_RESULTS|insufficient tool messages/i.test(raw)) {
        msg =
          '历史里的「工具调用」和「工具结果」对不上（消息协议不合法）。' +
          '通常是上一次审批没走完留下的脏历史，点「新会话」重开即可。'
      }

      send('error', { message: msg })
      res.end()
    }
  },
}

export default streamController
