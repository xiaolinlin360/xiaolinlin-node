import { config } from '../config/default.js'

/**
 * 调一次模型（OpenAI 兼容协议，DeepSeek / 通义 / OpenAI 都能用）。
 *
 * 这里故意做得很薄：只负责「发 messages + 工具清单，拿回一条 assistant 消息」。
 * 循环、审批、错误处理全在 harness.js —— 以后换模型供应商，只改这一个文件。
 */
export const askModel = async (messages, tools) => {
  const { baseUrl, apiKey, model } = config.agent
  if (!apiKey) throw new Error('没配 AGENT_API_KEY，模型调不通（先去 .env 里加）')

  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model,
      messages,
      temperature: 0, // 后台操作要稳定，不要发挥
      tools: tools.map((tool) => ({
        type: 'function',
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        },
      })),
    }),
  })

  const json = await res.json()
  if (!res.ok) throw new Error(json.error?.message || `模型接口返回 ${res.status}`)

  // 只把 assistant 这条消息交回去，tool_calls / content 都在里面
  return json.choices[0].message
}
