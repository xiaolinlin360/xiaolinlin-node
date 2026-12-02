import { config } from '../config/default.js'
import { generateToken } from '../lib/jwt.js'

/**
 * 工具注册表：把「后台自己的接口」包装成模型能调用的函数。
 *
 * 关键约定：
 *   1. 每个工具就是 { name, description, parameters, run }，parameters 是 JSON Schema 原文，
 *      直接塞给模型，不用引 zod / langchain 那套。
 *   2. description 里必须写清「读还是写」，模型靠它判断要不要先读再改。
 *   3. write: true 表示有副作用，harness 会先停下来等用户确认。
 *   4. 工具内部用「当前登录用户本人」的身份调接口：签一个 token，
 *      归属校验（WHERE user_id = ...）仍然是接口在把关，agent 绕不过去。
 */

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
    description:
      '列出最近的博客文章，只给 id / 标题 / 状态 / 时间，不含正文。不知道文章 id 时先调这个找。',
    parameters: {
      type: 'object',
      properties: {
        pageSize: { type: 'integer', description: '要几条，默认 10，最多 30' },
      },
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
    description:
      '按 id 读取一篇文章的完整内容（含正文和附件）。这是只读操作；改文章之前必须先读一次，别凭记忆改。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '文章 id（uuid）' },
      },
      required: ['id'],
    },
    run: async (args, ctx) => api('/article/getArticleDetail', { id: args.id }, ctx),
  },

  {
    name: 'update_article',
    description:
      '修改一篇文章的标题 / 简介 / 正文 / 发布状态。这是写操作，会真实写库，' +
      '调用前必须已经用 get_article 读过原文；只传要改的字段，其余保持原样。',
    write: true,
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '文章 id（uuid）' },
        title: { type: 'string', description: '新标题，不传则不改' },
        introduce: { type: 'string', description: '新简介，不传则不改' },
        content: { type: 'string', description: '新正文，不传则不改' },
        state: { type: 'boolean', description: 'true 发布 / false 存草稿，不传则不改' },
      },
      required: ['id'],
    },
    run: async (args, ctx) => {
      // 编辑接口是「全量覆盖」，所以先读出来，把要改的字段盖上去，再整份提交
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

      // 只回报改了哪些字段，正文原文不回给模型，省 token
      const changed = Object.keys(args).filter((key) => key !== 'id')
      return { ok: true, id: current.id, title: next.title, changed }
    },
  },
]
