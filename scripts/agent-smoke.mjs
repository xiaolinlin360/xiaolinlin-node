/**
 * Agent 闭环冒烟（不调真模型、不花钱、可以反复跑）
 *
 * 用法：
 *   cd "D:\java的D盘\node"
 *   node scripts/agent-smoke.mjs
 *
 * 做法：把 harness 的 callModel 换成一个「写死的假模型」，它会依次请求
 *   get_article（读）→ update_article（写）→ 收尾说一句话。
 * 这样能验证三件事：
 *   1. 工具真的调到了自己的接口（读到了真文章）；
 *   2. 写操作确实被审批挡住（allowWrite 不传时不会落库）；
 *   3. 批准后真的写进库了，跑完自动还原。
 *
 * 注意：
 *   - 这个脚本会改一篇真实文章再改回去，跑完会校验还原结果；
 *   - 脚本放在 scripts/ 下，nodemon 会因此重启后端，所以开头会先等服务就绪。
 */

import pool from '../model/db.js'
import { runAgent } from '../agent/harness.js'
import { generateToken } from '../lib/jwt.js'

const BASE = process.env.API_BASE || 'http://localhost:3001'

const C = { ok: '\x1b[32m', bad: '\x1b[31m', dim: '\x1b[90m', reset: '\x1b[0m' }
const results = []

const check = (name, pass, extra = '') => {
  results.push(pass)
  const tag = pass ? `${C.ok}PASS${C.reset}` : `${C.bad}FAIL${C.reset}`
  console.log(`${tag}  ${name}${extra ? `  ${C.dim}${extra}${C.reset}` : ''}`)
}

// ---------- 内部调用小工具：和 agent/tools.js 同一套方式（签 token 调自己的接口） ----------
let token = ''

const api = async (path, body) => {
  const res = await fetch(BASE + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(body || {}),
  })
  const json = await res.json()
  if (json.code !== 200) throw new Error(`${path} 失败：${json.message}`)
  return json.data
}

// ---------- 假模型：按脚本走，不联网 ----------
const fakeReply = (name, args) => ({
  role: 'assistant',
  content: '',
  tool_calls: [
    { id: `call_${name}`, type: 'function', function: { name, arguments: JSON.stringify(args) } },
  ],
})

const makeFakeModel = (articleId, newContent) => {
  let step = 0
  return async () => {
    step++
    if (step === 1) return fakeReply('get_article', { id: articleId })
    if (step === 2) return fakeReply('update_article', { id: articleId, content: newContent })
    return { role: 'assistant', content: '已经改好了。' }
  }
}

const run = async () => {
  // 1. 找博主本人 + 一篇他已发布的文章
  const owner = (
    await pool.query(
      `SELECT id, name, permission FROM users
       WHERE permission = 0 AND is_deleted = FALSE ORDER BY created_at LIMIT 1;`
    )
  ).rows[0]
  if (!owner) throw new Error('库里没有 permission=0 的用户')

  token = generateToken(owner.id, owner.name, owner.permission)
  const ctx = { user: { id: owner.id, name: owner.name, permission: owner.permission } }

  // nodemon 监视 scripts/ 下的 .mjs，改本文件会重启后端；这里先等它就绪
  for (let i = 0; i < 40; i++) {
    try {
      await api('/article/getArticle', { pageNum: 1, pageSize: 1 })
      break
    } catch {
      if (i === 39) throw new Error('后端一直没起来，先确认 3001 在跑')
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
  }

  const list = await api('/article/getArticle', { pageNum: 1, pageSize: 50 })
  const target = list.articles.find((item) => item.user_id === owner.id && item.state === true)
  if (!target) throw new Error('博主没有已发布的文章，先发一篇再跑')
  console.log(`${C.dim}目标文章：${target.title}（${target.id}）${C.reset}\n`)

  // 2. 备份原文（跑完还原）
  const before = await api('/article/getArticleDetail', { id: target.id })
  const marker = `${before.content}\n\n[agent-smoke]`
  const restore = async () => {
    await api('/article/updateArticle', {
      id: before.id,
      title: before.title,
      introduce: before.introduce,
      content: before.content,
      subset_id: before.subset_id,
      cover_file_id: before.cover_file_id || null,
      attachment_ids: (before.attachments || []).map((file) => file.id),
      state: before.state,
    })
  }

  try {
    // 3. 第一轮：不允许写 → 应该停在 approval_required，且库里没变
    const dry = await runAgent({
      messages: [{ role: 'user', content: '把正文改一下' }],
      ctx,
      allowWrite: false,
      callModel: makeFakeModel(target.id, marker),
    })
    check('写操作被拦下（status=approval_required）', dry.status === 'approval_required')
    check('拦下时带回了要改的工具和参数', dry.tool?.name === 'update_article' && !!dry.tool?.args?.content)

    const untouched = await api('/article/getArticleDetail', { id: target.id })
    check('未批准时库里没被改', untouched.content === before.content)

    // 4. 第二轮：批准 → 直接执行被拦下的那个调用，不再重新调模型
    let modelCalls = 0
    const approved = await runAgent({
      messages: dry.messages, // 历史末尾就是那条「带 tool_calls 但还没结果」的 assistant 消息
      ctx,
      allowWrite: true,
      resumeToolId: dry.tool.id,
      callModel: async () => {
        modelCalls++
        return { role: 'assistant', content: '已经改好了。' }
      },
    })
    check('审批恢复不重复调模型（只调了收尾那一次）', modelCalls === 1)
    check('批准后正常结束（status=done）', approved.status === 'done', approved.reply)

    const after = await api('/article/getArticleDetail', { id: target.id })
    check('批准后正文已落库', after.content === marker)

    // 5. 工具确实读到了真文章（历史里有 get_article 的结果）
    const readResult = approved.messages.find(
      (msg) => msg.role === 'tool' && String(msg.content).includes(before.title)
    )
    check('get_article 读到了真实标题', !!readResult)
  } finally {
    // 6. 无条件还原，跑挂也不留脏数据
    await restore()
    const back = await api('/article/getArticleDetail', { id: target.id })
    check('跑完已还原原始正文', back.content === before.content)
  }
}

try {
  await run()
} catch (err) {
  check(`脚本执行异常：${err.message}`, false)
} finally {
  const passed = results.filter(Boolean).length
  const total = results.length
  console.log(
    `\n${passed === total ? C.ok : C.bad}${passed}/${total} 通过${C.reset}  ${C.dim}（BASE=${BASE}）${C.reset}`
  )
  await pool.end()
  // 别用 process.exit()：Windows 上它会在 pg 的 socket 还没关完时硬退，libuv 直接断言崩掉
  process.exitCode = passed === total ? 0 : 1
}
