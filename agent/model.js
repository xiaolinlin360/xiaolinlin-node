import { config } from '../config/default.js'

/**
 * 调一次模型（OpenAI 兼容协议，DeepSeek / 通义 / OpenAI 都能用）。
 *
 * 这里故意做得很薄：只负责「发 messages + 工具清单，拿回一条 assistant 消息」。
 * 循环、审批、错误处理全在 harness.js —— 以后换模型供应商，只改这一个文件。
 */
export const askModel = async (messages, tools) => {
  const { baseUrl, apiKey, model } = config.agent
  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model,
      messages,
      /**
       * [
       * {"role": "user", "content": "你好，请帮我解释一下这个概念。","name": "user_123" // 可选},
       * {"role": "assistant", "content": "当然可以，这个概念是指...","name": "assistant_456" // 可选},
       * {"role": "system", "content": "你是一个知识渊博的助手。","name": "system_789" // 可选},
       * {"role": "user","content": [
       *      { "type": "text", "text": "请描述这张图片里的内容。" },
       *      {   "type": "image_url",  "image_url": {
       *           "url": "https://example.com/image.jpg", // 或 base64 data URL
       *           "detail": "high" // 可选：low, high, original, auto
       *            }
       *       }]}
       * ]
       *
       *
       * messages 中常见角色有 system（设定全局人设/指令）、user（用户输入）和 assistant（模型历史回复，多轮对话需加入以提供上下文）
       */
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
