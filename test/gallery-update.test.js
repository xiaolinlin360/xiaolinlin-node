import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { describe, it, before, beforeEach, after } from 'node:test'
import express from 'express'

// TEST_DATABASE_URL 指向测试用 PostgreSQL。所有表只存在于当前连接的临时 schema。
const database = process.env.TEST_DATABASE_URL
describe('相册局部更新', { skip: !database && '需要 TEST_DATABASE_URL' }, () => {
  const id = randomUUID()
  const subset = randomUUID()
  const photo = randomUUID()
  const user = { id: randomUUID(), name: 'test', permission: 0 }
  let pool, server, url, token

  before(async () => {
    process.env.SITE_HOSTS ??= 'localhost'
    const { config } = await import('../config/default.js')
    config.database = { connectionString: database, max: 1, options: '-c search_path=pg_temp' }
    config.jwt.secret = randomUUID()
    const app = express()
    app.use(express.json())
    server = app.listen(0, '127.0.0.1')
    await once(server, 'listening')
    config.port = server.address().port
    url = `http://127.0.0.1:${config.port}/gallerys`
    const { routes } = await import('../routes/manifest.js')
    for (const route of routes.filter(r => r.path.startsWith('/gallerys/'))) {
      app.post(route.path, ...route.middleware, route.handler)
    }
    const { generateToken } = await import('../lib/jwt.js')
    token = generateToken(user.id, user.name, user.permission)
    pool = (await import('../db/db.js')).default
    await pool.query(`
      CREATE TEMP TABLE gallerys (id uuid PRIMARY KEY, title text NOT NULL, subset_id uuid NOT NULL);
      CREATE TEMP TABLE files (id uuid PRIMARY KEY, gallery_id uuid REFERENCES gallerys,
        file_name text, url text, size text, type text, created_at timestamp);
    `)
  })

  beforeEach(async () => {
    await pool.query('TRUNCATE pg_temp.files, pg_temp.gallerys')
    await pool.query('INSERT INTO gallerys VALUES ($1, $2, $3)', [id, '旅行', subset])
    await pool.query('INSERT INTO files (id, gallery_id) VALUES ($1, $2)', [photo, id])
  })

  after(async () => {
    server?.close()
    await pool?.end()
  })

  async function post(action, body, status = 200) {
    const response = await fetch(`${url}/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    })
    const result = await response.json()
    assert.equal(response.status, status, result.message)
    return result.data
  }

  async function detail() {
    const gallery = await post('getGalleryDetail', { id })
    return { title: gallery.title, subset_id: gallery.subset_id, photos: gallery.photos.map(p => p.id) }
  }

  it('后台完整表单可替换照片，单独传空数组可以清空', async () => {
    const next = randomUUID()
    await pool.query('INSERT INTO files (id) VALUES ($1)', [next])
    await post('updateGallery', { id, title: '新标题', subset_id: subset, photo_ids: [next] })
    assert.deepEqual(await detail(), { title: '新标题', subset_id: subset, photos: [next] })
    await post('updateGallery', { id, photo_ids: [] })
    assert.deepEqual(await detail(), { title: '新标题', subset_id: subset, photos: [] })
  })

  it('拒绝非法照片列表、无修改内容及无效标题或分组', async () => {
    for (const photo_ids of [null, '[]', [null], [''], ['无效 id']]) {
      await post('updateGallery', { id, title: '误改', photo_ids }, 400)
    }
    for (const patch of [{}, { title: ' ' }, { title: '长'.repeat(41) }, { subset_id: null }]) {
      await post('updateGallery', { id, ...patch }, 400)
    }
    assert.deepEqual(await detail(), { title: '旅行', subset_id: subset, photos: [photo] })
  })

  it('只改照片时也会检查相册是否存在', async () => {
    await post('updateGallery', { id: randomUUID(), photo_ids: [photo] }, 404)
    assert.deepEqual(await detail(), { title: '旅行', subset_id: subset, photos: [photo] })
  })

  for (const mode of ['grouped', 'flat']) {
    it(`${mode} 工具只传标题时先等待审批，确认后改名且保留照片`, async () => {
      process.env.AGENT_TOOL_MODE = mode
      const { makeTools } = await import('../agent/tools.js')
      const name = mode === 'grouped' ? 'gallerys' : 'gallerys_updateGallery'
      const args = { id, title: '新标题' }
      const input = mode === 'grouped' ? { action: 'updateGallery', args } : args
      const invoke = allowWrite =>
        makeTools({ user, allowWrite }).find(t => t.name === name).invoke(input)
      const pending = JSON.parse(await invoke(false))
      assert.equal(pending.pendingApproval, true)
      assert.deepEqual(pending.args, args)
      assert.equal((await detail()).title, '旅行')
      await invoke(true)
      assert.deepEqual(await detail(), { title: '新标题', subset_id: subset, photos: [photo] })
    })

    it(`${mode} 工具审批前后都不能传 photo_ids 清空照片`, async () => {
      process.env.AGENT_TOOL_MODE = mode
      const { makeTools } = await import('../agent/tools.js')
      const name = mode === 'grouped' ? 'gallerys' : 'gallerys_updateGallery'
      const args = { id, title: '新标题', photo_ids: [] }
      const input = mode === 'grouped' ? { action: 'updateGallery', args } : args
      for (const allowWrite of [false, true]) {
        const tool = makeTools({ user, allowWrite }).find(t => t.name === name)
        await assert.rejects(tool.invoke(input), /photo_ids/)
      }
      assert.deepEqual(await detail(), { title: '旅行', subset_id: subset, photos: [photo] })
    })
  }

  it('照片列表含不存在的 id 时整次回滚，标题和原有照片都不变', async () => {
    await post('updateGallery', { id, title: '新标题', photo_ids: [randomUUID()] }, 400)
    assert.deepEqual(await detail(), { title: '旅行', subset_id: subset, photos: [photo] })
  })

  it('只改标题或只改分组时保留其余字段', async () => {
    await post('updateGallery', { id, title: '  云南  ' })
    assert.deepEqual(await detail(), { title: '云南', subset_id: subset, photos: [photo] })
    const next = randomUUID()
    await post('updateGallery', { id, subset_id: next })
    assert.deepEqual(await detail(), { title: '云南', subset_id: next, photos: [photo] })
  })

  it('修改标题和分组时省略 photo_ids，保留原有照片', async () => {
    const next = randomUUID()
    await post('updateGallery', { id, title: '云南之旅', subset_id: next })
    assert.deepEqual(await detail(), { title: '云南之旅', subset_id: next, photos: [photo] })
  })
})
