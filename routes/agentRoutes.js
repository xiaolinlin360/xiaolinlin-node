import { auth, requireLevel } from '../lib/auth.js'
import agentController from '../controller/agent/agent.js'

/**
 * AI 助手自己的 4 条路由。
 *
 * ⚠️ 为什么单独一个文件、不放进 manifest.js：
 * manifest.js 会被 agent 内核（agent/tools.js）import 用来生成工具。
 * 如果 manifest 再反过来 import agent 控制器，就形成循环：
 *
 *   manifest → agent 控制器 → runAgentStream → tools.js → manifest
 *
 * 启动时会直接报 "Cannot access 'xxx' before initialization"（ESM 的 TDZ）。
 * 把这 4 条拆出来，依赖方向恢复单向：
 *
 *   register.js → agentRoutes.js → agent 控制器 → ... → manifest.js
 *
 * 顺带一提：这几条本来也不该变成 agent 的工具（否则模型能自己调用自己）。
 */
export const agentRoutes = [
  {
    method: 'post',
    path: '/agent/chat/stream',
    middleware: [auth, requireLevel(2)],
    handler: agentController.chat,
  },
  {
    method: 'post',
    path: '/agent/sessions',
    middleware: [auth, requireLevel(2)],
    handler: agentController.sessions,
  },
  {
    method: 'post',
    path: '/agent/messages',
    middleware: [auth, requireLevel(2)],
    handler: agentController.messages,
  },
  {
    method: 'post',
    path: '/agent/deleteSession',
    middleware: [auth, requireLevel(2)],
    handler: agentController.remove,
  },
]
