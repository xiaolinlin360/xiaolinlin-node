import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, it } from 'node:test'
import express from 'express'
import jwt from 'jsonwebtoken'
import { createPublicData } from '../config/data.js'

const name = '测试姓名'
const secret = randomUUID()
let server, base, data, directory

before(async () => {
  process.env.SITE_HOSTS ??= 'localhost'
  const { createCertificateController } = await import('../controller/certificate/certificate.js')
  data = await mkdtemp(path.join(tmpdir(), 'certificate-test-'))
  directory = path.join(data, 'certificate')
  await mkdir(directory)
  await mkdir(path.join(directory, 'subdir.png'))
  await mkdir(path.join(data, 'uploads'))
  await writeFile(path.join(data, 'uploads', 'public.jpg'), 'public')
  await writeFile(path.join(directory, '10 实习证明.PNG'), 'png')
  await writeFile(path.join(directory, '2 某公司-证明.PDF'), '%PDF-1.4')
  await writeFile(path.join(directory, 'private.html'), 'hidden')
  await writeFile(path.join(directory, '.hidden.png'), 'hidden')

  const app = express()
  app.use(express.json())
  app.use('/data', createPublicData(data))
  const cert = createCertificateController(directory, name, secret)
  app.get('/certificate', cert.page)
  app.get('/certificate/tafei.gif', cert.illustration)
  app.post('/certificate/verify', cert.verify)
  app.get('/certificate/file/:id', cert.file)
  app.post('/certificate/exit', cert.exit)
  app.post('/disabled', createCertificateController(directory, '', secret).verify)
  app.post('/empty', createCertificateController(path.join(data, 'missing'), name, secret).verify)
  server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  base = 'http://127.0.0.1:' + server.address().port
})

after(async () => {
  server?.close()
  if (data) await rm(data, { recursive: true, force: true })
})

const verify = (value, route = '/certificate/verify') => fetch(base + route, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ name: value }),
})

it('证明页和页面引用的插图可以直接访问', async () => {
  const page = await fetch(base + '/certificate')
  assert.equal(page.status, 200)
  assert.match(page.headers.get('content-type'), /^text\/html/)
  const html = await page.text()
  assert.match(html, /<form[^>]+action="\/certificate\/verify"/)
  assert.doesNotMatch(html, /测试姓名|某公司/)
  const src = html.match(/<img[^>]+src="([^"]+)"/)?.[1]
  assert.equal(src, '/certificate/tafei.gif')
  const image = await fetch(base + src)
  assert.equal(image.status, 200)
  assert.equal(image.headers.get('content-type'), 'image/gif')
})

it('未配置或姓名错误时不发凭证', async () => {
  assert.equal((await verify(name, '/disabled')).status, 503)
  for (const input of ['', '   ', [name], null, 2]) {
    assert.equal((await verify(input)).status, 400)
  }
  const wrong = await verify('其他姓名')
  assert.equal(wrong.status, 403)
  assert.equal(wrong.headers.get('set-cookie'), null)
  assert.equal((await wrong.json()).data, null)
})

it('公开上传文件仍可读，证明目录不通过静态服务返回', async () => {
  const file = encodeURIComponent('10 实习证明.PNG')
  assert.equal(await (await fetch(base + '/data/uploads/public.jpg')).text(), 'public')
  for (const prefix of ['certificate/', '%63ertificate/', '/certificate/', 'CERTIFICATE/', 'certificate%2F']) {
    const response = await fetch(base + '/data/' + prefix + file)
    assert.equal(response.status, 404)
  }
})

it('验证后只列出图片和 PDF，支持中文标题、原图、PDF 分段读取与退出', async () => {
  const verified = await verify('  ' + name + '  ')
  assert.equal(verified.status, 200)
  const setCookie = verified.headers.get('set-cookie')
  assert.match(setCookie, /HttpOnly/)
  assert.match(setCookie, /Max-Age=900/)
  const cookie = setCookie.split(';')[0]
  const { files, expiresIn } = (await verified.json()).data
  assert.equal(expiresIn, 900)
  assert.deepEqual(files.map(f => f.title), ['2 某公司-证明', '10 实习证明'])
  assert.deepEqual(files.map(f => f.format), ['PDF', 'PNG'])
  const url = base + '/certificate/file/'
  const pdf = url + files[0].id
  assert.equal((await fetch(pdf)).status, 401)
  const login = jwt.sign({ permission: 0 }, secret)
  for (const invalid of [cookie + 'x', 'certificate_access=' + login]) {
    assert.equal((await fetch(pdf, { headers: { cookie: invalid } })).status, 401)
  }
  assert.throws(() => jwt.verify(cookie.split('=')[1], secret))
  const response = await fetch(pdf, { headers: { cookie, Range: 'bytes=0-3' } })
  assert.equal(response.status, 206)
  assert.equal(response.headers.get('content-type'), 'application/pdf')
  assert.match(response.headers.get('cache-control'), /no-store/)
  assert.match(response.headers.get('content-disposition'), /^inline/)
  assert.equal(await response.text(), '%PDF')
  const image = await fetch(url + files[1].id, { headers: { cookie } })
  assert.equal(image.headers.get('content-type'), 'image/png')
  assert.equal(await image.text(), 'png')
  assert.equal((await fetch(url + 'private.html', { headers: { cookie } })).status, 404)
  const exit = await fetch(base + '/certificate/exit', { method: 'POST', headers: { cookie } })
  assert.match(exit.headers.get('set-cookie'), /certificate_access=; Path=\/certificate; Expires=/)
})

it('目录尚未上传时显示空列表', async () => {
  const response = await verify(name, '/empty')
  assert.deepEqual((await response.json()).data.files, [])
})
