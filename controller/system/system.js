import { ok } from '../../lib/respond.js'

/**
 * 系统级探针接口。
 * 从 controller/serve.js 里搬出来的（那两个 handler 原来内联在聚合层里）。
 */

/** GET / —— 最原始的存活检查，原样返回纯文本（保持和以前一致） */
export const hello = (req, res) => {
  res.send('Hello World!')
}

/** GET /v3pz —— 冒烟脚本用的探针，确认服务活着 */
export const ping = (req, res) => {
  ok(res, null, 'v3pz')
}
