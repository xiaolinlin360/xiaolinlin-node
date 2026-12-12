import { routes } from './manifest.js'
import { agentRoutes } from './agentRoutes.js'

/**
 * 把清单里的每一条注册成 HTTP 接口。
 *
 * 以前是在 routes/index.js 里手写 69 个
 *   `export const xxx = (app) => { app.post(path, mw..., (req,res) => serve.x(req,res)) }`
 * 现在只维护 manifest 这一个数组。
 *
 * ⚠️ 中间件顺序：`app[method](path, ...middleware, handler)`，
 * 数组里的先后就是执行顺序，和以前逐个写 `app.post(path, auth, requireAdmin, handler)` 完全等价。
 *
 * 为什么 agent 的路由单独传进来：manifest.js 会被 agent 内核 import（生成工具），
 * 如果 manifest 再 import agent 控制器就会循环依赖，详见 agentRoutes.js 的注释。
 */
export const registerRoutes = (app) => {
  for (const route of [...routes, ...agentRoutes]) {
    app[route.method](route.path, ...route.middleware, route.handler)
  }
}
