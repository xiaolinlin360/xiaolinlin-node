import { tool } from 'langchain'
import { z } from 'zod'
import { config } from '../config/default.js'

const failure = (message) => JSON.stringify({ status: 'error', sources: [], message })

function sourcesOf(results) {
  const sources = new Map()
  for (const item of results) {
    if (typeof item?.title !== 'string' || !item.title.trim()) continue
    if (typeof item.url !== 'string' || item.url.length > 1500) continue
    if (!URL.canParse(item.url)) continue
    const url = new URL(item.url)
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) continue
    if (sources.has(url.href)) continue
    sources.set(url.href, {
      title: item.title.trim().slice(0, 160),
      url: url.href,
      snippet: typeof item.content === 'string' ? item.content.trim().slice(0, 500) : '',
    })
    if (sources.size === 5) break
  }
  return [...sources.values()]
}

async function search({ q }, runtime) {
  const timeout = AbortSignal.timeout(12_000)
  const signal = runtime.signal ? AbortSignal.any([runtime.signal, timeout]) : timeout
  try {
    // 使用独立表单请求，不转发博客的 JWT、会话信息或模型提供的请求选项。
    const response = await fetch(new URL('/search', config.searxngBaseUrl), {
      method: 'POST',
      body: new URLSearchParams({ q, format: 'json', engines: '360 search' }),
      redirect: 'error',
      signal,
    })
    if (!response.ok) {
      await response.body?.cancel()
      if (response.status === 429) return failure('搜索服务限流，请稍后再试。')
      return failure(`搜索服务请求失败（HTTP ${response.status}）。`)
    }
    const data = await response.json()
    if (!Array.isArray(data?.results)) return failure('搜索服务返回的数据格式异常。')
    // 即使 number_of_results 为 0，SearXNG 也可能返回有效结果。
    const sources = sourcesOf(data.results)
    if (data.unresponsive_engines?.length) {
      if (!sources.length) return failure('搜索引擎未正常响应，无法确认是否有匹配结果。')
      return JSON.stringify({ status: 'partial', sources, message: '部分搜索引擎未响应。' })
    }
    if (!sources.length) {
      return JSON.stringify({ status: 'empty', sources, message: '本次检索没有可用来源。' })
    }
    return JSON.stringify({ status: 'ok', sources })
  } catch (err) {
    if (runtime.signal?.aborted) throw err
    if (timeout.aborted) return failure('联网搜索超时，请稍后再试。')
    return failure('搜索服务暂时不可用，无法核实网上信息。')
  }
}

export const webSearch = tool(search, {
  name: 'web_search',
  description:
    '联网搜索公开网页，适合查最新信息、外部资料和来源链接。只传必要的公开关键词，禁止提交私信、草稿、凭证或个人资料。',
  schema: z.strictObject({
    q: z.string().trim().min(1).max(200).describe('公开搜索关键词'),
  }),
})
