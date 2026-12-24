import assert from 'node:assert/strict'
import { once } from 'node:events'
import { after, before, it } from 'node:test'
import express from 'express'

let server, makeTools, resolveWrite
const requests = []
let respond
before(async () => {
  const service = express()
  service.post('/search', express.urlencoded({ extended: false }), (req, res) => {
    requests.push({ body: req.body, headers: req.headers })
    respond(res)
  })
  server = service.listen(0, '127.0.0.1')
  await once(server, 'listening')
  process.env.SITE_HOSTS = 'localhost'
  process.env.SEARXNG_BASE_URL = `http://127.0.0.1:${server.address().port}`
  const tools = await import('../agent/tools.js')
  makeTools = tools.makeTools
  resolveWrite = tools.resolveWrite
})
after(() => server?.close())

const search = (mode = 'grouped') => {
  process.env.AGENT_TOOL_MODE = mode
  const matches = makeTools({ user: { name: 'private', permission: 0 } })
    .filter(t => t.name === 'web_search')
  assert.equal(matches.length, 1)
  return matches[0]
}

for (const mode of ['grouped', 'flat']) {
  it(`${mode} 直接调用 web_search，只向搜索服务提交公开关键词和固定参数`, async () => {
    const args = { q: '  Vue 3 & TypeScript + 中文  ' }
    assert.equal(resolveWrite({ name: 'web_search', args }), null)
    respond = res => res.json({
      number_of_results: 0,
      results: [{ title: 'Vue', url: 'https://vuejs.org/guide/', content: '官方指南' }],
    })
    const data = JSON.parse(await search(mode).invoke(args))
    const { body, headers } = requests.at(-1)
    assert.deepEqual(body, { q: args.q.trim(), format: 'json', engines: '360 search' })
    assert.equal(headers.authorization, undefined)
    assert.equal(headers.cookie, undefined)
    assert.deepEqual(data.sources, [
      { title: 'Vue', url: 'https://vuejs.org/guide/', snippet: '官方指南' },
    ])
  })
}

it('剔除非法结果和重复链接后取前五条，保留部分引擎失败的提示', async () => {
  respond = res => res.json({
    results: [
      null,
      { title: '危险协议', url: 'javascript:alert(1)' },
      { title: '错误地址', url: 'http://' },
      { title: '   ', url: 'https://example.org/empty' },
      { title: '已有来源', url: 'https://example.org/0', content: '长'.repeat(600) },
      ...Array.from({ length: 8 }, (_, i) => ({ title: '网页', url: 'https://example.org/' + i })),
    ],
    unresponsive_engines: [['engine', 'timeout']],
  })
  const result = JSON.parse(await search().invoke({ q: '资料' }))
  assert.equal(result.status, 'partial')
  assert.deepEqual(result.sources.map(s => s.url), [0, 1, 2, 3, 4].map(i => 'https://example.org/' + i))
  assert.equal(result.sources[0].snippet.length, 500)
  assert.equal(result.sources[1].snippet, '')
})

it('区分无匹配、引擎故障、限流和异常响应，不返回服务端原文', async () => {
  for (const [reply, status] of [
    [res => res.json({ results: [] }), 'empty'],
    [res => res.json({ results: [], unresponsive_engines: [['360 search', 'timeout']] }), 'error'],
    [res => res.status(429).send('internal-error'), 'error'],
    [res => res.status(503).send('internal-error'), 'error'],
    [res => res.send('<html>internal-error</html>'), 'error'],
    [res => res.json({ message: 'internal-error' }), 'error'],
  ]) {
    respond = reply
    const raw = await search().invoke({ q: '测试' })
    assert.doesNotMatch(raw, /internal-error/)
    const result = JSON.parse(raw)
    assert.equal(result.status, status)
    assert.deepEqual(result.sources, [])
    assert.ok(result.message)
  }
})

it('拒绝空关键词、超长参数和模型自定义地址，明显的凭证及联系方式不外发', async () => {
  const before = requests.length
  const tool = search()
  for (const input of [{ q: ' ' }, { q: '长'.repeat(201) }, { q: 'Vue', url: 'https://example.org' }]) {
    await assert.rejects(tool.invoke(input))
  }
  for (const q of ['Authorization: Bearer abc.def.ghi', '用户邮箱 demo@example.org', '密码=example123']) {
    assert.equal(JSON.parse(await tool.invoke({ q })).status, 'error')
  }
  assert.equal(requests.length, before)
})

it('不跟随搜索服务的重定向', async () => {
  const before = requests.length
  respond = res => res.redirect(307, '/search')
  const result = JSON.parse(await search().invoke({ q: '重定向测试' }))
  assert.equal(result.status, 'error')
  assert.equal(requests.length - before, 1)
})

it('上游超时返回可读错误，避免中断对话', async (t) => {
  const timeout = AbortSignal.timeout.bind(AbortSignal)
  t.mock.method(AbortSignal, 'timeout', () => timeout(30))
  respond = () => {}
  const result = JSON.parse(await search().invoke({ q: '超时测试' }))
  assert.equal(result.status, 'error')
  assert.match(result.message, /超时/)
})
