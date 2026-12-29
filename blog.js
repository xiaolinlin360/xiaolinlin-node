import { config } from './config/default.js'
import express from 'express'
import cors from 'cors'
import { registerRoutes } from './routes/register.js'
import { create } from './db/db.js'
import { publicData } from './config/data.js'
import util from 'node:util'

util.inspect.defaultOptions.depth = null // 无限深度
util.inspect.defaultOptions.maxArrayLength = null
util.inspect.defaultOptions.maxStringLength = null
await create()
const app = express()
const port = config.port

// 告诉 Express 框架，它的前方有 1 层反向代理，请信任这层代理传来的 X-Forwarded-* 系列请求头，
//从而修正 req.ip、req.protocol 等 API 的返回值。
app.set('trust proxy', 1)
// 配置 CORS(跨域资源共享) 中间件
app.use(
  cors({
    origin: [
      'https://admin.xiaolinlin.xyz',
      'https://blog.xiaolinlin.xyz',
      'http://localhost:5173',
      'http://localhost:5174',
      'http://127.0.0.1:5173',
      'http://127.0.0.1:5174',
    ], // 替换成你的前端地址，或者写 true 允许所有来源
    exposedHeaders: ['X-User-Permission'],
    credentials: true, // 允许携带凭证 Cookie、Authorization
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'X-Requested-With',
      'Accept',
      'x-custom-header',
    ],
  })
)

// 静态文件目录
app.use('/data', publicData)

//解析前端数据
app.use(express.json())
app.use(express.urlencoded({ extended: true })) // 解析表单数据

// ---------- 路由 ----------
// 声明式路由：routes/manifest.js（普通接口 + agent 工具的定义）
//            routes/agentRoutes.js（agent 自己的 4 条，单独放是为了避开循环依赖）
// 一份数据同时供「HTTP 接口」和「agent 工具」使用，不再有第二套手写注册。
registerRoutes(app)

app.listen(port, () => {
  console.log(`服务器启动成功，监听端口：${port}`)
})
