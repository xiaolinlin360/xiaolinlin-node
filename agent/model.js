import { ChatDeepSeek } from '@langchain/deepseek'
import { config } from '../config/default.js'

/**
 * 模型：用 @langchain/deepseek 的 ChatDeepSeek（底层是 OpenAI 兼容协议）。
 *
 * 换成通义 / OpenAI 只改 config.agent 的三个值，这里一行代码都不用动；
 * 想换供应商也只是换一行 import —— 这就是用框架省下来的维护成本。
 */
export const deepseek = new ChatDeepSeek({
  model: config.agent.model,
  apiKey: config.agent.apiKey,
  temperature: 0, // 后台操作要稳定，不要发挥
  configuration: { baseURL: config.agent.baseUrl },
})

/* ============================================================================
 * 下面是 LangChain 改造前的「手写版」：只用原生 fetch 打 OpenAI 兼容接口，
 * 自己拼 tools 数组、自己取 choices[0].message。
 * 注释保留在这里，作为「亲手实现过一遍工具调用协议」的留档。
 * ============================================================================

import { config } from '../config/default.js'

export const askModel = async (messages, tools) => {
  const { baseUrl, apiKey, model } = config.agent
  if (!apiKey) throw new Error('没配 AGENT_API_KEY，模型调不通（先去 .env 里加）')

  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model,
      messages,
      temperature: 0,
      tools: tools.map((tool) => ({
        type: 'function',
        function: { name: tool.name, description: tool.description, parameters: tool.parameters },
      })),
    }),
  })

  const json = await res.json()
  if (!res.ok) throw new Error(json.error?.message || `模型接口返回 ${res.status}`)
  return json.choices[0].message
}
   ========================================================================== */
