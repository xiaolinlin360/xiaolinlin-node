import { after, before, it } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import express from 'express'

// 仅允许专用测试库，模型由本地的 OpenAI 兼容端点模拟。
const database = process.env.TEST_DATABASE_URL
let pool, api, model, token, other, url, config
const queue = []
const prompts = []
const listen = async (app) => {
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return server
}
const base = server => 'http://127.0.0.1:' + server.address().port

before(async () => {
  if (!database) return
  assert.equal(new URL(database).pathname, '/agent_test')
  process.env.SITE_HOSTS = 'localhost'
  process.env.AGENT_TOOL_MODE = 'grouped'
  process.env.LANGSMITH_TRACING = 'false'
  process.env.LANGCHAIN_TRACING_V2 = 'false'
  const mock = express()
  mock.use(express.json({ limit: '2mb' }))
  mock.post('/search', express.urlencoded({ extended: false }), (req, res) => {
    if (req.body.q === '限流测试') return res.sendStatus(429)
    res.json({ results: [{ title: 'Vue 指南', url: 'https://vuejs.org/', content: '测试摘要' }] })
  })
  mock.post('/v1/chat/completions', async (req, res) => {
    prompts.push(req.body.messages)
    const next = queue.shift()
    if (!next) return res.status(400).json({ error: { message: '模拟总结失败' } })
    const delta = { role: 'assistant' }
    if (typeof next === 'string') delta.content = next
    else delta.tool_calls = next.map(({ id, name, args }, index) => ({
      id, index, type: 'function', function: { name, arguments: JSON.stringify(args) },
    }))
    res.type('text/event-stream')
    const id = 'chatcmpl-' + randomUUID()
    const chunk = (delta, finish_reason) => res.write('data: ' + JSON.stringify({
      id, model: 'mock', object: 'chat.completion.chunk', created: 1234,
      choices: [{ index: 0, delta, finish_reason }],
    }) + '\n\n')
    chunk(delta, null)
    chunk({}, delta.tool_calls ? 'tool_calls' : 'stop')
    res.end('data: [DONE]\n\n')
  })
  model = await listen(mock)
  config = (await import('../config/default.js')).config
  config.database = { connectionString: database }
  config.searxngBaseUrl = base(model)
  config.agent = { baseUrl: base(model) + '/v1', model: 'mock', apiKey: 'test' }
  config.jwt.secret = randomUUID()
  const db = await import('../db/db.js')
  pool = db.default
  await db.create()
  const app = express()
  app.use(express.json())
  api = await listen(app)
  url = base(api)
  config.port = api.address().port
  const { registerRoutes } = await import('../routes/register.js')
  registerRoutes(app)
  token = (await account(0)).auth
  other = (await account(0)).auth
})

async function account(permission) {
  const { generateToken } = await import('../lib/jwt.js')
  const id = randomUUID()
  await pool.query("INSERT INTO users (id,name,password,permission) VALUES ($1,$2,'test',$3)", [id, id, permission])
  return { id, auth: 'Bearer ' + generateToken(id, id, permission) }
}

after(async () => {
  api?.close()
  model?.close()
  await pool?.end()
})

async function post(path, body, authorization = token) {
  const res = await fetch(url + path, {
    method: 'POST', body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', Authorization: authorization },
  })
  if (!res.headers.get('content-type')?.includes('event-stream')) return res.json()
  const events = (await res.text()).trim().split('\n\n').map(raw => {
    const [event, data] = raw.split('\n')
    return { event: event.slice(7), ...JSON.parse(data.slice(6)) }
  })
  return { ...events.at(-1), events }
}
const chat = (body, auth) => post('/agent/chat/stream', body, auth)
const read = async sessionId => (await post('/agent/messages', { sessionId })).data
const label = (name, id = 'create-1') => ({
  name: 'labels', id, args: { action: 'insertLabels', args: { label_name: name } },
})
const count = async name => {
  const { data } = await post('/labels/getLabels', { keyword: name })
  return data.filter(row => row.label_name === name).length
}
const test = (name, fn) => it(name, { skip: !database && '需要 TEST_DATABASE_URL' }, fn)

test('联网搜索无需审批，来源通过 SSE、模型工具消息和历史会话返回', async () => {
  const answer = '参考 [Vue 指南](https://vuejs.org/)'
  queue.push([{ name: 'web_search', id: 'web-1', args: { q: 'Vue 指南' } }], answer)
  const result = await chat({ message: '联网查 Vue 指南' })
  assert.equal(result.status, 'done', result.message)
  assert.deepEqual(result.actions, [])
  assert.equal(result.events.find(e => e.event === 'step').tool, 'web_search')
  const event = result.events.find(e => e.event === 'result')
  assert.equal(event.id, 'web-1')
  const source = JSON.parse(event.summary).sources[0]
  assert.equal(source.url, 'https://vuejs.org/')
  assert.equal(source.snippet, '测试摘要')
  assert.equal(prompts.at(-1).at(-1).content, event.summary)
  const saved = await read(result.sessionId)
  assert.equal(saved.messages.find(m => m.type === 'tool').data.content, event.summary)
  assert.equal(saved.messages.at(-1).data.content, answer)
})

test('搜索服务限流时模型收到可读错误，会话正常结束', async () => {
  queue.push([{ name: 'web_search', id: 'web-2', args: { q: '限流测试' } }], '暂时无法核实')
  const result = await chat({ message: '搜索资料' })
  assert.equal(result.status, 'done')
  assert.equal(result.canResume, false)
  assert.equal(JSON.parse(prompts.at(-1).at(-1).content).status, 'error')
  assert.equal(result.events.find(e => e.event === 'token').text, '暂时无法核实')
})

test('刷新恢复审批，确认后使用服务端参数，重复确认不重复写入', async () => {
  const name = randomUUID().slice(0, 12)
  queue.push([label(name)], '创建成功')
  const first = await chat({ message: '创建标签 ' + name })
  assert.equal(first.status, 'approval_required', first.message)
  const { sessionId } = first
  const pending = await read(sessionId)
  assert.equal(pending.pendingActions.length, 1)
  const action = pending.pendingActions[0]
  assert.equal(action.name, 'labels_insertLabels')
  assert.deepEqual(action.args, { label_name: name })
  assert.equal(await count(name), 0)
  const decision = { sessionId, actionId: action.actionId, decision: 'approve' }
  assert.equal((await chat(decision, other)).event, 'error')
  assert.equal(await count(name), 0)
  const result = await chat(decision)
  assert.equal(result.status, 'done', result.message)
  assert.equal(await count(name), 1)
  assert.equal((await chat(decision)).status, 'done')
  assert.equal(await count(name), 1)
  const saved = await read(sessionId)
  assert.deepEqual(saved.messages.map(m => m.type), ['human','ai','tool','ai'])
  assert.deepEqual(saved.pendingActions, [])
  assert.equal(saved.actions[0].status, 'succeeded')
})

test('业务成功后总结出错，重试只继续推理，不再执行创建', async () => {
  const name = randomUUID().slice(0, 12)
  queue.push([label(name)])
  const { sessionId, pendingActions } = await chat({ message: '创建 ' + name })
  const body = { sessionId, actionId: pendingActions[0].actionId, decision: 'approve' }
  const result = await chat(body)
  assert.ok(result.warning, result.message)
  assert.equal(result.actions[0].status, 'succeeded')
  assert.equal(result.canResume, true)
  assert.deepEqual((await read(sessionId)).pendingActions, [])
  assert.equal(await count(name), 1)
  queue.push('创建成功')
  assert.equal((await chat({ sessionId, retry: true })).canResume, false)
  assert.equal((await read(sessionId)).messages.at(-1).data.content, '创建成功')
  assert.equal(await count(name), 1)
})

test('同轮一个查询和两个写入，分别批准和拒绝，工具结果配对完整', async () => {
  const a = randomUUID().slice(0, 12)
  const b = randomUUID().slice(0, 12)
  queue.push([label(a), { id: 'read', name: 'labels', args: { action: 'list' } }, label(b, 'create-2')], '完成')
  const { sessionId, pendingActions } = await chat({ message: '创建两个标签' })
  assert.equal(pendingActions.length, 2)
  const confirm = { sessionId, actionId: pendingActions[0].actionId, decision: 'approve' }
  await Promise.all([chat(confirm), chat(confirm)])
  const pending = await read(sessionId)
  assert.equal(pending.pendingActions.length, 1)
  assert.equal(await count(a), 1)
  assert.equal((await chat({ sessionId, message: '继续聊天' })).event, 'error')
  const done = await chat({ sessionId, actionId: pendingActions[1].actionId, decision: 'reject' })
  assert.equal(done.status, 'done', done.message)
  assert.deepEqual(done.actions.map(a => a.status), ['succeeded', 'cancelled'])
  assert.equal(await count(b), 0)
  assert.deepEqual(prompts.at(-1).filter(m => m.role === 'tool').map(m => m.tool_call_id).sort(),
    ['create-1', 'create-2', 'read'])
})

test('旧版 history、篡改参数和跨会话确认均不能发起写入，删除清理会话', async () => {
  const name = randomUUID().slice(0, 12)
  queue.push([label(name)])
  const { sessionId, pendingActions } = await chat({ message: '测试删除' })
  const actionId = pendingActions[0].actionId
  const body = { sessionId, actionId, decision: 'approve' }
  assert.equal((await chat({ ...body, args: {} })).event, 'error')
  assert.equal((await chat({ sessionId, history: [], resumeToolId: 'create-1' })).event, 'error')
  assert.equal((await chat({ ...body, sessionId: randomUUID() })).event, 'error')
  assert.equal((await post('/agent/deleteSession', { sessionId })).code, 200)
  const empty = await read(sessionId)
  assert.deepEqual(empty.actions, [])
  assert.deepEqual(empty.messages, [])
  assert.equal((await chat(body)).event, 'error')
  assert.equal(await count(name), 0)
})

test('旧会话导入保留已配对的工具结果，悬空写操作不可恢复', async () => {
  const sessionId = randomUUID()
  const { verifyToken } = await import('../lib/jwt.js')
  const { id } = verifyToken(token.slice(7))
  const { saveMessages } = await import('../controller/agent/utils/saveMessages.js')
  await saveMessages(sessionId, id, [
    { type: 'human', data: { content: '旧对话' } },
    { type: 'ai', data: { tool_calls: [{ id: 'old', name: 'labels', args: { action: 'list' } }] } },
    { type: 'tool', data: { tool_call_id: 'old', content: '查询结果' } },
    { type: 'ai', data: { tool_calls: [label('旧版待审批')] } },
  ])
  const old = await read(sessionId)
  assert.deepEqual(old.pendingActions, [])
  assert.equal(old.messages[2].data.tool_call_id, 'old')
  queue.push('继续')
  const done = await chat({ sessionId, message: '新问题' })
  assert.equal(done.status, 'done', done.message)
  assert.equal(prompts.at(-1).filter(m => m.role === 'tool').length, 1)
  assert.equal(prompts.at(-1).filter(m => m.role === 'user').length, 2)
  assert.deepEqual((await read(sessionId)).pendingActions, [])
})

test('第二轮使用检查点，复用模型调用 id 也会创建独立审批', async () => {
  const name = randomUUID().slice(0, 12)
  queue.push([label(name)], '取消了', [label(name)], '成功了')
  const first = await chat({ message: '首次' })
  const sessionId = first.sessionId
  await chat({ sessionId, actionId: first.pendingActions[0].actionId, decision: 'reject' })
  const second = await chat({ sessionId, message: '重新创建' })
  assert.equal(second.pendingActions.length, 1)
  assert.notEqual(first.pendingActions[0].actionId, second.pendingActions[0].actionId)
  await chat({ sessionId, actionId: second.pendingActions[0].actionId, decision: 'approve' })
  assert.deepEqual(prompts.at(-1).filter(m => m.role === 'user').map(m => m.content), ['首次', '重新创建'])
  assert.equal(await count(name), 1)
  assert.equal((await post('/agent/sessions', {})).data.sessions.find(s => s.session_id === sessionId).title, '首次')
})

test('审批事务写入结果失败时业务也回滚，刷新后只可提交一次', async () => {
  const name = randomUUID().slice(0, 12)
  queue.push([label(name)], '已创建')
  const { sessionId, pendingActions } = await chat({ message: '模拟数据库异常' })
  const body = { sessionId, actionId: pendingActions[0].actionId, decision: 'approve' }
  await pool.query(`ALTER TABLE agent_actions ADD CONSTRAINT test_fail_result
    CHECK (id <> '${body.actionId}' OR status <> 'succeeded')`)
  try {
    assert.equal((await chat(body)).event, 'error')
    assert.equal(await count(name), 0)
  } finally {
    await pool.query('ALTER TABLE agent_actions DROP CONSTRAINT test_fail_result')
  }
  assert.equal((await read(sessionId)).pendingActions.length, 1)
  assert.equal((await chat(body)).status, 'done')
  assert.equal(await count(name), 1)
})

test('文章审批期间有人改过标题，旧审批不能覆盖新内容', async () => {
  const { rows: [group] } = await pool.query(`
    WITH cat AS (INSERT INTO category (name,path) VALUES ('测试','/article') RETURNING id)
    INSERT INTO subsets (name, category_id) SELECT '测试',id FROM cat RETURNING id`)
  const article = { title: '原文', introduce: '简介', content: '正文', subset_id: group.id }
  const { data: { id } } = await post('/article/insertArticle', article)
  const change = [{ name: 'article', id: 'edit', args: { action: 'updateArticle', args: { id, title: 'AI 标题' } } }]
  queue.push(change, '未更新', change, '成功')
  const first = await chat({ message: '修改标题' })
  await post('/article/updateArticle', { ...article, id, title: '人工修改' })
  const approve = turn => chat({ sessionId: turn.sessionId, actionId: turn.pendingActions[0].actionId, decision: 'approve' })
  assert.equal((await approve(first)).actions[0].status, 'failed')
  assert.equal((await post('/article/getArticleDetail', { id })).data.title, '人工修改')
  const next = await chat({ message: '确认新标题' })
  assert.equal((await approve(next)).actions[0].status, 'succeeded')
  const { data } = await post('/article/getArticleDetail', { id })
  assert.equal(data.title, 'AI 标题')
  assert.equal(data.content, '正文')
})

test('待审批过期后即使确认也不会写入，恢复时明确告知模型', async () => {
  const name = randomUUID().slice(0, 12)
  queue.push([label(name)], '已过期')
  const { sessionId, pendingActions } = await chat({ message: '超时测试' })
  const actionId = pendingActions[0].actionId
  await pool.query("UPDATE agent_actions SET expires_at=now()-interval '1 minute' WHERE id=$1", [actionId])
  assert.equal((await read(sessionId)).pendingActions.length, 0)
  const done = await chat({ sessionId, actionId, decision: 'approve' })
  assert.equal(done.actions[0].status, 'expired')
  assert.match(prompts.at(-1).at(-1).content, /过期/)
  assert.equal(await count(name), 0)
})

for (const mode of ['flat', 'grouped']) {
  test(`${mode} 相册改名须经审批，保留照片，非法照片参数不得写入`, async () => {
    process.env.AGENT_TOOL_MODE = mode
    try {
      const { rows: [group] } = await pool.query(`
        WITH cat AS (INSERT INTO category (name,path) VALUES ('相册测试','/gallery') RETURNING id)
        INSERT INTO subsets (name, category_id) SELECT '分组',id FROM cat RETURNING id`)
      const { data: { id } } = await post('/gallerys/insertGallery', { title: '原图', subset_id: group.id })
      const { verifyToken } = await import('../lib/jwt.js')
      const { rows: [photo] } = await pool.query(
        "INSERT INTO files (user_id,gallery_id,file_name,type,size,url) VALUES ($1,$2,'a','image','1','/a') RETURNING id",
        [verifyToken(token.slice(7)).id, id]
      )
      const call = args => mode === 'flat'
        ? { id: 'edit', name: 'gallerys_updateGallery', args }
        : { id: 'edit', name: 'gallerys', args: { action: 'updateGallery', args } }
      queue.push([call({ id, title: '新标题' })], '已修改')
      const { sessionId, pendingActions } = await chat({ message: '改相册' })
      assert.equal((await post('/gallerys/getGalleryDetail', { id })).data.title, '原图')
      const done = await chat({ sessionId, actionId: pendingActions[0].actionId, decision: 'approve' })
      assert.equal(done.actions[0].status, 'succeeded')
      queue.push([call({ id, title: '非法', photo_ids: [] })], '参数无效')
      const bad = await chat({ sessionId, message: '非法字段' })
      assert.deepEqual(bad.pendingActions, [])
      const { data } = await post('/gallerys/getGalleryDetail', { id })
      assert.equal(data.title, '新标题')
      assert.deepEqual(data.photos.map(p => p.id), [photo.id])
    } finally {
      process.env.AGENT_TOOL_MODE = 'grouped'
      queue.length = 0
    }
  })
}

test('作者只能管理自己的文章，草稿列表、详情、数量和标签计数按同一范围过滤', async () => {
  const manager = await account(1)
  const author = await account(2)
  const reader = await account(3)
  const { rows: [subset] } = await pool.query(`
    WITH c AS (INSERT INTO category (name) VALUES ('测试') RETURNING id)
    INSERT INTO subsets (name,category_id) SELECT '测试',id FROM c RETURNING id`)
  const { rows: [tag] } = await pool.query('INSERT INTO labels (label_name) VALUES ($1) RETURNING id', [randomUUID().slice(0, 12)])
  const draft = { title: '草稿', introduce: '简介', content: '内容', subset_id: subset.id }
  const own = (await post('/article/insertArticle', { ...draft, user_id: manager.id }, author.auth)).data
  const foreign = (await post('/article/insertArticle', draft, manager.auth)).data
  for (const item of [own, foreign]) {
    assert.equal((await post('/article/setArticleLabels', { ...item, label_ids: [tag.id] }, manager.auth)).code, 200)
  }
  for (const [user, total] of [[manager, 2], [author, 1], [reader, 0]]) {
    const filter = { top: subset.id }
    const list = await post('/article/getArticle', filter, user.auth)
    assert.equal(list.data.articles.length, total)
    assert.equal((await post('/article/getTotalArticle', filter, user.auth)).data.total, total)
    assert.equal((await post('/labels/getLabels', { keyword: tag.id }, user.auth)).data[0].count, total)
  }
  assert.equal((await post('/article/getArticleDetail', own, author.auth)).data.user_id, author.id)
  assert.equal((await post('/article/getArticleDetail', foreign, author.auth)).code, 404)
  assert.equal((await post('/article/updateArticle', { ...draft, ...own }, author.auth)).code, 200)
  assert.equal((await post('/article/updateArticleStatus', { ...foreign, state: true }, manager.auth)).code, 200)
  assert.equal((await post('/article/getArticleDetail', foreign, reader.auth)).code, 200)
  for (const action of ['updateArticle', 'setArticleLabels', 'updateArticleStatus', 'deleteArticle']) {
    assert.equal((await post('/article/' + action, { ...draft, ...foreign, state: false }, author.auth)).code, 404)
  }
  // 助手走审批事务，不经过普通 HTTP 写入中间件，也必须只改本人的文章。
  const edits = [own, foreign].map(({ id }) => ({
    name: 'article', id, args: { action: 'updateArticle', args: { id, title: '新标题' } },
  }))
  queue.push(edits, '完成')
  const { sessionId, pendingActions } = await chat({ message: '修改两篇文章' }, author.auth)
  assert.equal(pendingActions.length, 2)
  for (const { actionId } of pendingActions) {
    await chat({ sessionId, actionId, decision: 'approve' }, author.auth)
  }
  assert.equal((await post('/article/getArticleDetail', own)).data.title, '新标题')
  assert.equal((await post('/article/getArticleDetail', foreign)).data.title, draft.title)
  assert.equal((await post('/article/deleteArticle', own, author.auth)).code, 200)
  assert.equal((await post('/article/deleteArticle', foreign, token)).code, 200)
})

test('仅 0 级能改其他账号，旧凭证立即受新等级限制，审批也不能越权', async () => {
  const { data: me } = await post('/user/me', {})
  assert.equal((await post('/user/updatePermission', { id: me.id, permission: 3 })).code, 400)
  const username = randomUUID().slice(0, 12)
  const created = await post('/user/addUser', { name: username, email: username + '@example.org', password: randomUUID() })
  assert.equal(created.data.permission, 3)
  const user = await account(1)
  const change = (permission, auth) => post('/user/updatePermission', { id: user.id, permission }, auth)
  assert.equal((await change(0, user.auth)).code, 403)
  assert.equal((await change(4)).code, 400)
  const name = randomUUID().slice(0, 12)
  queue.push([label(name)], '权限已变化')
  const { sessionId, pendingActions } = await chat({ message: '添加标签' }, user.auth)
  assert.equal((await change(2)).code, 200)
  assert.equal((await post('/user/me', {}, user.auth)).data.permission, 2)
  const result = await chat({ sessionId, actionId: pendingActions[0].actionId, decision: 'approve' }, user.auth)
  assert.equal(result.actions[0].status, 'failed')
  assert.equal(await count(name), 0)

  const { rows: [item] } = await pool.query("INSERT INTO guestbooks (nickname,content) VALUES ('测试','留言') RETURNING id")
  queue.push([{ name: 'guestbooks', id: 'reply', args: { action: 'reply', args: { ...item, reply: '收到' } } }], '已回复')
  const pending = await chat({ message: '回复留言' }, user.auth)
  const actionId = pending.pendingActions[0].actionId
  const reply = await chat({ sessionId: pending.sessionId, actionId, decision: 'approve' }, user.auth)
  assert.equal(reply.actions[0].status, 'succeeded')
  assert.equal((await pool.query('SELECT reply FROM guestbooks WHERE id=$1', [item.id])).rows[0].reply, '收到')
  assert.equal((await post('/guestbooks/deleteGuestbook', item, user.auth)).code, 403)
  assert.equal((await change(3)).code, 200)
  for (const path of ['/user/getUsers', '/agent/sessions', '/guestbooks/reply', '/article/insertArticle', '/notes/insertNotes']) {
    assert.equal((await post(path, {}, user.auth)).code, 403)
  }
})
