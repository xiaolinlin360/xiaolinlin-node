import { ok, fail } from '../../lib/respond.js'
import { runAgent } from '../../agent/harness.js'
import { saveMessages, newSessionId } from './session.js'

/**
 * 后台 AI 助手入口。
 *
 * 对外只有一个接口，body：
 *   { sessionId?: '', message: '把《xxx》的简介改短一点', history?: [...],
 *     allowWrite?: false, resumeToolId?: '' }
 *
 * 返回：
 *   status = 'done'               正常结束，reply 是模型的话
 *   status = 'approval_required'  模型想写库，tool 里是它打算调的工具和参数，等前端确认
 *   status = 'max_steps'          轮数到上限
 *   sessionId                     本次对话的 id（不带就新生成），前端存下来用于续聊
 *
 * 落库时机：跑完（或停在审批）之后，把「这轮新增的消息」一次性写进 chat_msg，
 * 包括 user、assistant（含 tool_calls）和 tool 结果 —— 存的全是 OpenAI 协议的原始形状，
 * 下次进会话取出来可以直接喂回模型。
 */


const agentController = {
  chat: async (req, res) => {
    const { sessionId, message, history = [], allowWrite = false, resumeToolId = '' } = req.body || {}

    if (!message && history.length === 0) {
      return fail(res, 400, 'message 不能为空')
    }

    // 第一次对话前端还没有 sessionId，这里生成一个，之后就沿用它
    const sid = sessionId || newSessionId()

    const messages = [...history]
    if (message) messages.push({ type: 'human', data: { content: message } })

    try {
      const result = await runAgent({
        messages,
        ctx: { user: req.user }, // 可信身份，工具拿它去调接口
        allowWrite: allowWrite === true,
        resumeToolId,
      })

      // 落库分两段：
      //   1. 用户刚发的那条（它是控制器加的，harness 的 fresh 里不含它）；
      //   2. harness 给的 fresh —— 这轮模型和工具产生的消息。
      const toSave = [
        ...(message ? [{ type: 'human', data: { content: message } }] : []),
        ...(result.fresh || []),
      ]
      if (toSave.length > 0) {
        await saveMessages(sid, req.user.id, toSave)
      }

      ok(res, {
        sessionId: sid,
        status: result.status,
        reply: result.reply || '',
        tool: result.tool || null,
        history: result.messages,
      })
    } catch (err) {
      console.error('[agentChat]', err)
      fail(res, 500, err.message || 'Agent 执行失败')
    }
  },
}

export default agentController
