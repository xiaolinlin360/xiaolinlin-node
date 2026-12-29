import { tool } from 'langchain'
import { z } from 'zod'
import { config } from '../config/default.js'
import { generateToken } from '../lib/jwt.js'
import { auth, authOptional } from '../lib/auth.js'
import { siteGuard } from '../lib/siteGuard.js'
import { toolRoutes } from '../routes/manifest.js'
import { webSearch } from './webSearch.js'

/**
 * 业务工具从 routes/manifest.js 自动生成。联网搜索独立注册，不走博客路由。
 *
 * 两种模式，用 .env 的 AGENT_TOOL_MODE 切换：
 *
 *   grouped（默认）：按第一段路径分组，每类只暴露一个「分发器」工具
 *     模型先 article({ action: 'list' }) 看到这一类有哪些操作和参数，
 *     再 article({ action: 'getTotalArticle' }) 真正调用。
 *     好处：工具数从 44 降到 10，每轮省下大量 token。
 *
 *   flat：每个接口都直接变成一个独立工具（44 个）
 *     好处：每个工具有完整 zod schema，参数校验更严、模型不容易传错。
 *     坏处：定义每轮全量发送很贵，工具太多时选择准确率也会下降。
 *
 * 为什么分组模式要这么绕：LangChain 的 createAgent 在创建那一刻就冻结了工具列表，
 * 运行期间没法动态「加装」子工具。所以用「一个分发器 + action 参数」模拟两级导航。
 */

const BASE = `http://127.0.0.1:${config.port}`

/** 用当前登录用户的身份调自己的接口fetch（权限仍由接口上的中间件把关） */
const callApi = async (path, body, user) => {
  const { id, name, permission } = user
  const token = generateToken(id, name, permission)

  const res = await fetch(BASE + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(body || {}),
  })

  const json = await res.json()
  if (json.code !== 200) throw new Error(json.message || `接口 ${path} 调用失败`)
  return json.data
}

/** 完整工具名：/article/getTotalArticle → article_getTotalArticle */
export const fullName = (route) =>
  route.tool.name ?? route.path.replace(/^\//, '').replace(/\//g, '_')

/** 分组键：取路径第一段 → article */
const groupKey = (route) => route.path.split('/')[1]

/**
 * 一个子操作的所有「可接受名字」。
 *
 * 为什么要有多个：工具名和路径尾段可能不一致，例如
 *   /stats/traffic  →  工具名 stats_getTraffic  →  路径尾段 traffic
 * 模型可能写 getTraffic、也可能写 traffic，两个都得认，否则它会莫名其妙失败。
 */
const aliases = (route) => {
  const full = fullName(route)
  const key = groupKey(route)
  const list = new Set([full, route.path.split('/').pop()])
  if (full.startsWith(`${key}_`)) list.add(full.slice(key.length + 1))
  return list
}

/** 展示用主名字：优先取「去掉分组前缀的工具名」，那是模型最容易猜中的写法 */
const shortName = (route) => {
  const full = fullName(route)
  const key = groupKey(route)
  return full.startsWith(`${key}_`) ? full.slice(key.length + 1) : route.path.split('/').pop()
}

/** 每一类的中文说明，写不清楚模型就选不对类 */
const GROUP_INFO = {
  article: ['文章', '博客文章的查询、新建、修改、删除、设置标签'],
  notes: ['随笔', '随笔（短笔记）的查询与增删改'],
  gallerys: ['相册', '相册（图库）的查询与增删改'],
  labels: ['标签', '标签的查询与增删改'],
  subsets: ['分组', '内容大类（category）和分组（subset）的查询与增删改'],
  messages: ['私信', '用户私信的查询与标记已读'],
  guestbooks: ['留言板', '访客留言的查询、回复与删除'],
  files: ['文件', '已上传文件的查询和磁盘占用统计（不支持上传）'],
  stats: ['访问统计', '访问量趋势、设备分布、内容类型占比'],
  user: ['用户', '当前用户资料、用户列表'],
}

/** 把一个 zod schema 压成一行参数说明，给 list 命令用 */
const describeParams = (schema) => {
  if (!schema) return '无参数'

  let json
  try {
    json = z.toJSONSchema(schema)
  } catch {
    return '（参数结构无法解析）'
  }

  const props = json.properties || {}
  const required = new Set(json.required || [])
  const keys = Object.keys(props)
  if (keys.length === 0) return '无参数'

  return keys
    .map((key) => {
      const prop = props[key] || {}
      const type = prop.type || (prop.anyOf ? 'any' : 'value')
      const mark = required.has(key) ? '' : '?'
      const desc = prop.description ? ` ${prop.description}` : ''
      return `${key}${mark}: ${type}${desc}`.trim()
    })
    .join('; ')
}

/** list 命令的返回：这一类有哪些操作、各自要什么参数 */
const listText = (groupName, groupRoutes) => {
  const [title] = GROUP_INFO[groupName] ?? [groupName]

  const lines = groupRoutes.map((route) => {
    const flag = route.tool.write ? '写操作 / 需确认' : '只读'
    return `- ${shortName(route)}（${flag}）参数: ${describeParams(route.tool.schema)}`
  })

  return [
    `【${title}】这一类共 ${groupRoutes.length} 个操作：`,
    ...lines,
    '',
    `调用方式：{ action: '操作名', args: { 参数 } }`,
  ].join('\n')
}

/** 按第一段路径把工具路由分组 */
const groupTools = (routes) => {
  const groups = new Map()
  for (const route of routes) {
    const key = groupKey(route)
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(route)
  }
  return groups
}

/**
 * 在模型提出工具调用后、真正执行工具前，判断是否需要暂停 Agent，resolveWrite() 会查找它对应的真实路由，判断它是不是写操作，并校验参数
 * @param {*} call
 * 比如@returns：{
          name: 'article_deleteArticle',

          args: {
            id: '550e8400-e29b-41d4-a716-446655440000'
          }
        }
 * 写操作
 * @returns ：null
 */
export function resolveWrite(call, user) {
  const flat = process.env.AGENT_TOOL_MODE === 'flat'
  const route = toolRoutes.find((item) =>
    flat
      ? fullName(item) === call.name
      : groupKey(item) === call.name && aliases(item).has(call.args?.action)
  )
  if (!route?.tool.write || (user && !canUseTool(route, user))) return null
  const input = flat ? call.args : call.args?.args
  const parsed = route.tool.schema.safeParse(input ?? {})
  if (!parsed.success) return null
  return { name: fullName(route), args: parsed.data }
}

/** 分组模式：每类一个分发器工具，参数统一是 { action, args } */
const makeGroupedTools = (user, routes) =>
  [...groupTools(routes).entries()].map(([groupName, groupRoutes]) => {
    const [title, desc] = GROUP_INFO[groupName] ?? [groupName, `${groupName} 相关接口`]

    return tool(
      async ({ action, args }) => {
        // 不传 action 或传 list：把这一类的操作清单交出去
        if (!action || action === 'list') return listText(groupName, groupRoutes)

        // 子操作：全名、去前缀的名字、路径尾段，三种写法都认
        const target = groupRoutes.find((route) => aliases(route).has(action))

        if (!target) {
          return (
            `没有这个操作：${action}。` +
            `可用的有：${groupRoutes.map(shortName).join(', ')}。` +
            `也可以先调 { action: 'list' } 查看全部说明。`
          )
        }

        const spec = target.tool
        const input = args ?? {}
        // 正常写操作在 HITL 中间件暂停，结果由审批事务回填。直接调用工具永远不能写库。
        if (spec.write) {
          spec.schema.parse(input)
          throw new Error('写操作必须通过服务端审批')
        }
        if (spec.run) return spec.run(input, { user, callApi })
        return JSON.stringify(await callApi(target.path, input, user))
      },
      {
        name: groupName,
        description:
          `处理「${title}」相关的操作：${desc}。` +
          // 把操作名直接列在描述里：模型对「无参数」的操作可以跳过 list 直接调，
          // 省掉一轮往返。参数细节仍然要 list 才拿得到。
          `可用操作：${groupRoutes.map(shortName).join(' / ')}。` +
          `参数不确定时先调 ${groupName}({ action: 'list' }) 查看每个操作的参数；` +
          `确定的话直接调 ${groupName}({ action: '操作名', args: { 参数 } })。` +
          `写操作会等你确认后才真正执行。`,
        schema: z.object({
          action: z.string().describe("操作名。传 'list' 查看这一类有哪些操作和参数"),
          args: z
            .record(z.string(), z.any())
            .optional()
            .describe('该操作的参数对象，参数名见 action=list 的输出'),
        }),
      }
    )
  })

/** 扁平模式：每个接口一个独立工具，参数校验更严但更贵 */
const makeFlatTools = (user, routes) =>
  routes.map((route) => {
    const spec = route.tool
    const name = fullName(route)

    return tool(
      async (args) => {
        if (spec.write) throw new Error('写操作必须通过服务端审批')
        if (spec.run) return spec.run(args, { user, callApi })
        return JSON.stringify(await callApi(route.path, args, user))
      },
      {
        name,
        description: spec.description,
        schema: spec.schema ?? z.object({}),
      }
    )
  })

// 助手已校验登录。其余中间件必须提供可复用的授权判断，否则不开放该工具。
export const canUseTool = (route, user) =>
  route.middleware.every((mw) => [auth, authOptional, siteGuard].includes(mw) || mw.allows?.(user))

export const makeTools = ({ user }) => {
  const routes = toolRoutes.filter((route) => canUseTool(route, user))
  const tools =
    process.env.AGENT_TOOL_MODE === 'flat' ? makeFlatTools(user, routes) : makeGroupedTools(user, routes)
  return [...tools, webSearch]
}
