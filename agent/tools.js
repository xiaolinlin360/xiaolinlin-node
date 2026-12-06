import { tool } from 'langchain'
import { z } from 'zod'
import { config } from '../config/default.js'
import { generateToken } from '../lib/jwt.js'
import { PENDING_FLAG } from './utils/messages.js'

/**
 * 工具注册表。
 *
 * 用框架的 tool() + zod 定义：name / description / schema 一次写完，
 * 参数校验和 JSON Schema 生成都由框架负责，不用手写 parameters。
 *
 * 两个关键约定：
 *   1. 工具内部用「当前登录用户本人」的身份调自己的接口 —— 权限仍然由接口把关；
 *   2. 写操作在 allowWrite=false 时不执行，回一条带 pendingApproval 的标记，
 *      由 agent/runAgentStream.js 转成「等你确认」，绝不静默改库。
 */

const BASE = `http://127.0.0.1:${config.port}`

const api = async (path, body, user) => {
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

/**
 * 每次请求现造一套工具：把 user 和 allowWrite 闭包进去。
 * 这样工具不需要从运行时上下文里翻身份，也不会把上一次请求的权限带进来。
 */
export const makeTools = ({ user, allowWrite = false }) => [
  tool(
    async ({ pageSize }) => {
      const data = await api('/article/getArticle', { pageNum: 1, pageSize: pageSize ?? 10 }, user)
      return JSON.stringify({
        articles: data.articles.map((article) => ({
          id: article.id,
          title: article.title,
          state: article.state ? '已发布' : '草稿',
          created_at: article.created_at,
        })),
      })
    },
    {
      name: 'list_articles',
      description:
        '列出最近的博客文章，只给 id / 标题 / 状态 / 时间，不含正文。不知道文章 id 时先调这个找。',
      schema: z.object({
        pageSize: z.number().int().min(1).max(30).optional().describe('要几条，默认 10，最多 30'),
      }),
    }
  ),

  tool(
    async ({ id }) => JSON.stringify(await api('/article/getArticleDetail', { id }, user)),
    {
      name: 'get_article',
      description:
        '按 id 读取一篇文章的完整内容（含正文和附件）。这是只读操作；改文章之前必须先读一次。',
      schema: z.object({
        id: z.string().describe('文章 id（uuid）'),
      }),
    }
  ),

  tool(
    async ({ id, title, introduce, content, state }) => {
      // 只记「调用方真的传了」的字段（zod 没传就是 undefined），方便回报改了哪些
      const changed = [
        ['title', title],
        ['introduce', introduce],
        ['content', content],
        ['state', state],
      ]
        .filter(([, value]) => value !== undefined)
        .map(([key]) => key)

      // 写操作没被批准：不落库，回一条标记，让 stream.js 去要确认
      if (!allowWrite) {
        return JSON.stringify({
          [PENDING_FLAG]: true,
          tool: 'update_article',
          args: { id, title, introduce, content, state },
        })
      }

      // 编辑接口是「全量覆盖」，所以先读出来，把要改的字段盖上去再整份提交
      const current = await api('/article/getArticleDetail', { id }, user)
      const next = {
        id: current.id,
        title: title ?? current.title,
        introduce: introduce ?? current.introduce,
        content: content ?? current.content,
        subset_id: current.subset_id,
        cover_file_id: current.cover_file_id || null,
        attachment_ids: (current.attachments || []).map((file) => file.id),
        state: state ?? current.state,
      }
      await api('/article/updateArticle', next, user)

      return JSON.stringify({ ok: true, id: current.id, title: next.title, changed })
    },
    {
      name: 'update_article',
      description:
        '修改一篇文章的标题 / 简介 / 正文 / 发布状态。这是写操作，会真实写库；' +
        '调用前必须已经用 get_article 读过原文，只传要改的字段。',
      schema: z.object({
        id: z.string().describe('文章 id（uuid）'),
        title: z.string().optional().describe('新标题，不传则不改'),
        introduce: z.string().optional().describe('新简介，不传则不改'),
        content: z.string().optional().describe('新正文，不传则不改'),
        state: z.boolean().optional().describe('true 发布 / false 存草稿，不传则不改'),
      }),
    }
  ),
]

/* ============================================================================
 * 下面是 LangChain 改造前的手写版：自己维护 { name, description, parameters, run }
 * 四件套，parameters 是手写的 JSON Schema 原文。
 * 注释保留，作为「知道框架在替你做什么」的留档。
 * 注意：这段返回的是普通对象 / OpenAI 形状的消息，而现在的 stream.js 和数据库
 * 用的是 LangChain 的 { type, data } 形状，两者已不通用，仅作参考。
 * ============================================================================

const BASE = `http://127.0.0.1:${config.port}`

const api = async (path, body, ctx) => {
  const { id, name, permission } = ctx.user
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

export const tools = [
  {
    name: 'list_articles',
    description: '列出最近的博客文章，只给 id / 标题 / 状态 / 时间，不含正文。',
    parameters: {
      type: 'object',
      properties: { pageSize: { type: 'integer', description: '要几条，默认 10，最多 30' } },
    },
    run: async (args, ctx) => {
      const pageSize = Math.min(Number(args.pageSize) || 10, 30)
      const data = await api('/article/getArticle', { pageNum: 1, pageSize }, ctx)
      return {
        articles: data.articles.map((article) => ({
          id: article.id,
          title: article.title,
          state: article.state ? '已发布' : '草稿',
          created_at: article.created_at,
        })),
      }
    },
  },
  {
    name: 'get_article',
    description: '按 id 读取一篇文章的完整内容。改之前必须先读一次。',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string', description: '文章 id（uuid）' } },
      required: ['id'],
    },
    run: async (args, ctx) => api('/article/getArticleDetail', { id: args.id }, ctx),
  },
  {
    name: 'update_article',
    description: '修改文章的标题/简介/正文/发布状态。写操作，会真实写库。',
    write: true,
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        title: { type: 'string' },
        introduce: { type: 'string' },
        content: { type: 'string' },
        state: { type: 'boolean' },
      },
      required: ['id'],
    },
    run: async (args, ctx) => {
      const current = await api('/article/getArticleDetail', { id: args.id }, ctx)
      const next = {
        id: current.id,
        title: args.title ?? current.title,
        introduce: args.introduce ?? current.introduce,
        content: args.content ?? current.content,
        subset_id: current.subset_id,
        cover_file_id: current.cover_file_id || null,
        attachment_ids: (current.attachments || []).map((file) => file.id),
        state: args.state ?? current.state,
      }
      await api('/article/updateArticle', next, ctx)
      const changed = Object.keys(args).filter((key) => key !== 'id')
      return { ok: true, id: current.id, title: next.title, changed }
    },
  },
]
   ========================================================================== */
