import { ok, fail } from '../../lib/respond.js'
import { runAgent } from '../../agent/harness.js'

/**
 * 后台 AI 助手入口。
 *
 * 对外只有一个接口，body：
 *   { message: '把《xxx》的简介改短一点', history?: [...], allowWrite?: false, resumeToolId?: '' }
 *
 * 返回：
 *   status = 'done'               正常结束，reply 是模型的话
 *   status = 'approval_required'  模型想写库，tool 里是它打算调的工具和参数，等前端确认
 *   status = 'max_steps'          轮数到上限
 *
 * 前端把返回的 history 原样带回来就是多轮对话；确认写操作时把 allowWrite 置 true 再发一次。
 */

const SYSTEM_PROMPT = `你是这个博客后台的助手，能查询和修改文章。
- 不知道文章 id 时，先调 list_articles 找，不要猜。
- 修改之前必须先 get_article 读一遍原文，只改用户要求的部分。
- 改完用中文简短汇报：改了哪篇、动了哪些字段。
- 做不到就直说，不要编造结果。`

const agentController = {
  chat: async (req, res) => {
    const { message, history = [], allowWrite = false, resumeToolId = '' } = req.body || {}

    if (!message && history.length === 0) {
      return fail(res, 400, 'message 不能为空')
    }

    const messages = [{ role: 'system', content: SYSTEM_PROMPT }, ...history]
    if (message) messages.push({ role: 'user', content: message })

    try {
      const result = await runAgent({
        messages,
        ctx: { user: req.user }, // 可信身份，工具拿它去调接口
        allowWrite: allowWrite === true,
        resumeToolId,
      })

      ok(res, {
        status: result.status,
        reply: result.reply || '',
        tool: result.tool || null,
        // 去掉 system 提示再回传，省一半流量
        history: result.messages.slice(1),
      })
    } catch (err) {
      console.error('[agentChat]', err)
      fail(res, 500, err.message || 'Agent 执行失败')
    }
  },
}

export default agentController
