import { z } from 'zod'
import { auth, authOptional, requireLevel } from '../lib/auth.js'
import { siteGuard } from '../lib/siteGuard.js'
import { rateLimit } from '../lib/rateLimit.js'
import { receiveChunk } from '../controller/file/upload.js'
import { receiveFile, handleUpload } from '../controller/file/uploadFile.js'
import { hello, ping } from '../controller/system/system.js'

// ⚠️ 这里只能 import「叶子」控制器，绝对不能 import controller/serve.js 或 agent 控制器。
// serve.js 会加载 agent 控制器 → 它加载 runAgentStream → 它加载 agent/tools.js
// → 而 tools.js 又 import 本文件 —— 循环依赖，启动时报 "Cannot access before initialization"。
// 依赖方向必须单向：manifest 只依赖叶子，叶子不反向依赖 agent。
import articleController from '../controller/article/article.js'
import categoryController from '../controller/subset/category.js'
import subsetController from '../controller/subset/subset.js'
import userController from '../controller/login/login.js'
import guestbookController from '../controller/guestbook/guestbook.js'
import messageController from '../controller/message/message.js'
import labelController from '../controller/label/labels.js'
import fileController from '../controller/file/file.js'
import uploadController from '../controller/file/upload.js'
import galleryController from '../controller/gallerys/gallerys.js'
import { galleryUpdateFields } from '../controller/gallerys/utils/validateGalleryBody.js'
import notesController from '../controller/notes/notes.js'
import statsController from '../controller/stats/stats.js'
import certificateController from '../controller/certificate/certificate.js'

/**
 * ============================================================================
 * 路由清单 —— 一份数据，两处消费
 * ============================================================================
 *
 *   routes/register.js → 注册成 HTTP 接口（全部条目）
 *   agent/tools.js     → 生成给模型用的工具（只挑带 tool 字段的）
 *
 * 每条路由：
 *   method / path / middleware / handler   注册路由必需
 *   tool                                   可选，写了才变成 agent 的工具
 *     ├ name         工具名。不写就由 path 自动推导（/user/getUsers → user_getUsers）
 *     ├ description  给模型看：「什么时候该用我」（必填，要手写，这是唯一自动化不了的部分）
 *     ├ schema       zod 参数校验，不写就当空对象
 *     ├ write: true  标记为写操作 → 自动进审批闸门，用户点确认才执行
 *     └ run(args, ctx) 参数形状对不上 / 需要瘦身响应时的兜底实现
 *
 * agent 自己的 4 条路由在 routes/agentRoutes.js（避免循环依赖，也避免模型调用自己）。
 */

// ---------- 限流器----------
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: '登录尝试过于频繁，请 15 分钟后再试',
  keyPrefix: 'login',
})

const guestbookLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 5,
  message: '留言太频繁了，请稍后再试',
  keyPrefix: 'guestbook',
})

export const routes = [
  // 简历证明集（独立的临时访问凭证，不开放为 agent 工具）
  { method: 'get', path: '/certificate', middleware: [], handler: certificateController.page },
  {
    method: 'get',
    path: '/certificate/tafei.gif',
    middleware: [],
    handler: certificateController.illustration,
  },
  {
    method: 'post',
    path: '/certificate/verify',
    middleware: [
      rateLimit({ keyPrefix: 'certificate', max: 10, message: '尝试次数过多，请稍后再试' }),
    ],
    handler: certificateController.verify,
  },
  {
    method: 'get',
    path: '/certificate/file/:id',
    middleware: [],
    handler: certificateController.file,
  },
  {
    method: 'post',
    path: '/certificate/exit',
    middleware: [],
    handler: certificateController.exit,
  },

  // ==========================================================================
  // 系统探针
  // ==========================================================================
  { method: 'get', path: '/', middleware: [auth], handler: hello },
  { method: 'get', path: '/v3pz', middleware: [auth], handler: ping },

  // ==========================================================================
  // 用户：登录注册
  // ==========================================================================
  {
    method: 'post',
    path: '/user/isRegistered',
    middleware: [auth, requireLevel(0)],
    handler: userController.isRegistered,
  },
  {
    method: 'post',
    path: '/user/insertUser',
    middleware: [auth, requireLevel(0)],
    handler: userController.insertUser,
  },
  {
    method: 'post',
    path: '/user/login',
    middleware: [loginLimiter],
    handler: userController.login,
  },

  // ==========================================================================
  // 用户：个人信息 / 用户管理
  // ==========================================================================
  {
    method: 'post',
    path: '/user/me',
    middleware: [auth],
    handler: userController.getProfile,
  },
  {
    method: 'post',
    path: '/user/getProfile',
    middleware: [authOptional, siteGuard],
    handler: userController.getProfile,
    tool: {
      name: 'user_getProfile',
      description: '读取当前登录用户的个人资料（名称、邮箱、手机、权限、头像）。',
      schema: z.object({}),
    },
  },
  {
    method: 'post',
    path: '/user/updateProfile',
    middleware: [auth],
    handler: userController.updateProfile,
    tool: {
      name: 'user_updateProfile',
      description: '修改自己的个人资料（显示名称、头像）。写操作，会真实改库。',
      schema: z.object({
        name: z.string().describe('新的显示名称'),
        // 注意：控制器读的是 req.body.imgurl，不是 avatar —— 字段名必须对上
        imgurl: z.string().optional().describe('新头像的图片 URL，不传则清空'),
      }),
      write: true,
    },
  },
  // 用户列表包含联系方式，仅超级管理员可查
  {
    method: 'post',
    path: '/user/getUsers',
    middleware: [auth, requireLevel(0)],
    handler: userController.getUsers,
    tool: {
      name: 'user_getUsers',
      description: '获取用户列表与权限。0 超级管理员，1 管理员，2 作者，3 只读。',
      schema: z.object({}),
    },
  },
  {
    method: 'post',
    path: '/user/addUser',
    middleware: [auth, requireLevel(0)],
    handler: userController.addUser,
  },
  {
    method: 'post',
    path: '/user/updatePermission',
    middleware: [auth, requireLevel(0)],
    handler: userController.updatePermission,
  },
  {
    method: 'post',
    path: '/user/updatePassword',
    middleware: [auth],
    handler: userController.updatePassword,
  },
  { method: 'post', path: '/user/sendCode', middleware: [auth], handler: userController.sendCode },
  {
    method: 'post',
    path: '/user/resetPasswordByCode',
    middleware: [auth],
    handler: userController.resetPasswordByCode,
  },
  {
    method: 'post',
    path: '/user/sendContactCode',
    middleware: [auth],
    handler: userController.sendContactCode,
  },
  {
    method: 'post',
    path: '/user/updateContact',
    middleware: [auth],
    handler: userController.updateContact,
  },

  // ==========================================================================
  // 留言板
  // ==========================================================================
  {
    method: 'post',
    path: '/guestbooks/getGuestbook',
    middleware: [authOptional],
    handler: guestbookController.getGuestbook,
    tool: {
      name: 'guestbooks_getGuestbook',
      description: '列出访客留言，含称呼 / 内容 / 时间 / 是否已回复。仅超级管理员能看到邮箱。',
      schema: z.object({
        pageNum: z.number().int().min(1).optional().describe('页码，默认 1'),
        pageSize: z.number().int().min(1).max(30).optional().describe('每页条数，默认 10'),
      }),
    },
  },
  {
    method: 'post',
    path: '/guestbooks/getTotalGuestbook',
    middleware: [],
    handler: guestbookController.getTotalGuestbook,
    tool: {
      name: 'guestbooks_getTotalGuestbook',
      description: '统计全站留言总数。',
      schema: z.object({}),
    },
  },
  {
    method: 'post',
    path: '/guestbooks/insertGuestbook',
    middleware: [guestbookLimiter],
    handler: guestbookController.insertGuestbook,
  },
  {
    method: 'post',
    path: '/guestbooks/reply',
    middleware: [auth, requireLevel(2)],
    handler: guestbookController.setReply,
    tool: {
      name: 'guestbooks_reply',
      description: '回复一条访客留言。reply 传空字符串表示撤掉回复。写操作。',
      schema: z.object({
        id: z.string().describe('留言 id'),
        reply: z.string().describe('回复内容（最多 500 字）；传空字符串则撤掉已有回复'),
      }),
      write: true,
    },
  },
  {
    method: 'post',
    path: '/guestbooks/deleteGuestbook',
    middleware: [auth, requireLevel(1)],
    handler: guestbookController.deleteGuestbook,
    tool: {
      name: 'guestbooks_deleteGuestbook',
      description: '删除一条访客留言。不可恢复，写操作。',
      schema: z.object({
        id: z.string().describe('留言 id'),
      }),
      write: true,
    },
  },

  // ==========================================================================
  // 私信
  // ==========================================================================
  {
    method: 'post',
    path: '/messages/getMessage',
    middleware: [auth],
    handler: messageController.getMessage,
    tool: {
      name: 'messages_getMessage',
      description: '列出别人发给当前登录用户的私信，含发送者 / 内容 / 是否已读。',
      schema: z.object({
        pageNum: z.number().int().min(1).optional().describe('页码，默认 1'),
        pageSize: z.number().int().min(1).max(30).optional().describe('每页条数，默认 10'),
      }),
    },
  },
  {
    method: 'post',
    path: '/messages/getTotalMessage',
    middleware: [auth],
    handler: messageController.getTotalMessage,
    tool: {
      name: 'messages_getTotalMessage',
      description: '统计当前登录用户收到的私信总数。',
      schema: z.object({}),
    },
  },
  {
    method: 'post',
    path: '/messages/read',
    middleware: [auth, requireLevel(2)],
    handler: messageController.readMessage,
    // 故意不标 write：标记已读是幂等、零损失的，这种也让用户点确认，
    // 会把「确认」练成无脑点击，反而稀释了真正审批的价值。
    tool: {
      name: 'messages_read',
      description: '把某条私信标记为已读。已读的再标记也不会出错。',
      schema: z.object({
        id: z.string().describe('私信 id'),
      }),
    },
  },

  // ==========================================================================
  // 文章：只读
  // ==========================================================================
  {
    method: 'post',
    path: '/article/getArticle',
    middleware: [authOptional, siteGuard],
    handler: articleController.getArticle,
    tool: {
      name: 'article_getArticle',
      description:
        '列出最近的博客文章，只给 id / 标题 / 状态 / 时间，不含正文。不知道文章 id 时先调这个找。',
      schema: z.object({
        pageNum: z.number().int().min(1).optional().describe('页码，默认 1'),
        pageSize: z.number().int().min(1).max(30).optional().describe('要几条，默认 10，最多 30'),
        top: z.string().optional().describe('按分组筛选，传分组 id；不传就是全部'),
      }),
      // 接口返回完整文章行（含正文），直接给模型会白吃 token，只留需要的字段
      run: async (args, ctx) => {
        const data = await ctx.callApi(
          '/article/getArticle',
          { pageNum: args.pageNum ?? 1, pageSize: args.pageSize ?? 10, top: args.top },
          ctx.user
        )
        return JSON.stringify({
          articles: data.articles.map((article) => ({
            id: article.id,
            title: article.title,
            state: article.state ? '已发布' : '草稿',
            created_at: article.created_at,
          })),
        })
      },
    },
  },
  {
    method: 'post',
    path: '/article/getTotalArticle',
    middleware: [authOptional, siteGuard],
    handler: articleController.getTotalArticle,
    tool: {
      name: 'article_getTotalArticle',
      description: '统计文章数量。传 top（分组 id）就只统计那个分组。',
      schema: z.object({
        top: z.string().optional().describe('分组 id，不传则统计全部'),
      }),
    },
  },
  {
    method: 'post',
    path: '/article/getArticleDetail',
    middleware: [authOptional, siteGuard],
    handler: articleController.getArticleDetail,
    tool: {
      name: 'article_getArticleDetail',
      description:
        '按 id 读取一篇文章的完整内容（含正文、封面、附件、标签）。只读操作；改文章之前必须先读一次。',
      schema: z.object({
        id: z.string().describe('文章 id（uuid）'),
      }),
    },
  },
  {
    method: 'post',
    path: '/article/addView',
    middleware: [authOptional, siteGuard],
    handler: articleController.addView,
  },
  {
    method: 'post',
    path: '/article/praise',
    middleware: [authOptional, siteGuard],
    handler: articleController.praise,
  },
  {
    method: 'post',
    path: '/article/offPraise',
    middleware: [authOptional, siteGuard],
    handler: articleController.offPraise,
  },

  // ==========================================================================
  // 文章：写（全部走审批闸门）
  // ==========================================================================
  {
    method: 'post',
    path: '/article/insertArticle',
    middleware: [auth, requireLevel(2)],
    handler: articleController.insertArticle,
    tool: {
      name: 'article_insertArticle',
      description: '新建一篇文章。标题、简介、正文、分组 id 都必须给。写操作。',
      schema: z.object({
        title: z.string().describe('标题'),
        introduce: z.string().describe('简介'),
        content: z.string().describe('正文（markdown）'),
        subset_id: z.string().describe('所属分组 id，不确定就先查 subsets 的 getSubset'),
        state: z.boolean().optional().describe('true 发布 / false 存草稿，默认草稿'),
      }),
      write: true,
    },
  },
  {
    method: 'post',
    path: '/article/updateArticle',
    middleware: [auth, requireLevel(2)],
    handler: articleController.updateArticle,
    tool: {
      name: 'article_updateArticle',
      description:
        '修改一篇文章的标题 / 简介 / 正文 / 发布状态。这是写操作，会真实写库；' +
        '调用前必须先用本类的 getArticleDetail 读过原文，只传要改的字段。',
      schema: z.object({
        id: z.string().describe('文章 id（uuid）'),
        title: z.string().optional().describe('新标题，不传则不改'),
        introduce: z.string().optional().describe('新简介，不传则不改'),
        content: z.string().optional().describe('新正文，不传则不改'),
        state: z.boolean().optional().describe('true 发布 / false 存草稿，不传则不改'),
      }),
      write: true,
      // 编辑接口是「全量覆盖」（title/introduce/content/subset_id 都得给），
      // 而模型只会传要改的字段，所以先读原文、把改动盖上去、再整份提交
      run: async (args, ctx) => {
        const current = await ctx.callApi('/article/getArticleDetail', { id: args.id }, ctx.user)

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

        await ctx.callApi('/article/updateArticle', next, ctx.user)

        const changed = [
          ['title', args.title],
          ['introduce', args.introduce],
          ['content', args.content],
          ['state', args.state],
        ]
          .filter(([, value]) => value !== undefined)
          .map(([key]) => key)

        return JSON.stringify({ ok: true, id: current.id, title: next.title, changed })
      },
    },
  },
  {
    method: 'post',
    path: '/article/updateArticleStatus',
    middleware: [auth, requireLevel(2)],
    handler: articleController.updateArticleStatus,
    tool: {
      name: 'article_updateArticleStatus',
      description: '只改一篇文章的发布状态（发布 / 存草稿），比 updateArticle 轻。写操作。',
      schema: z.object({
        id: z.string().describe('文章 id（uuid）'),
        state: z.boolean().describe('true 发布 / false 存草稿'),
      }),
      write: true,
    },
  },
  {
    method: 'post',
    path: '/article/deleteArticle',
    middleware: [auth, requireLevel(2)],
    handler: articleController.deleteArticle,
    tool: {
      name: 'article_deleteArticle',
      description: '删除一篇文章（连带它的标签关联）。不可恢复，写操作。',
      schema: z.object({
        id: z.string().describe('文章 id（uuid）'),
      }),
      write: true,
    },
  },
  {
    method: 'post',
    path: '/article/setArticleLabels',
    middleware: [auth, requireLevel(2)],
    handler: articleController.setArticleLabels,
    tool: {
      name: 'article_setArticleLabels',
      description: '给一篇文章设置标签（全量替换：传的数组就是最终结果，旧标签会被覆盖）。写操作。',
      schema: z.object({
        id: z.string().describe('文章 id（uuid）'),
        label_ids: z.array(z.string()).describe('最终要保留的标签 id 数组，传空数组表示清空标签'),
      }),
      write: true,
    },
  },

  // ==========================================================================
  // 分组 / 分类
  // ==========================================================================
  {
    method: 'post',
    path: '/subsets/getCategory',
    middleware: [authOptional, siteGuard],
    handler: categoryController.getCategory,
    tool: {
      name: 'subsets_getCategory',
      description: '列出内容大类（如「博客文章」「摄影图库」「随笔随记」），含 id 和前端路径。',
      schema: z.object({}),
    },
  },
  {
    method: 'post',
    path: '/subsets/getSubset',
    middleware: [authOptional, siteGuard],
    handler: subsetController.getSubset,
    tool: {
      name: 'subsets_getSubset',
      description:
        '按大类查分组（子分类），含 id / 名称。写文章时 subset_id 就取这里的 id。' +
        '注意 category_id 是必传的，先用本类的 getCategory 查到大类 id。',
      // ⚠️ controller 里是 `WHERE category_id = $1`，不传就查 NULL、永远返回空数组，
      // 所以这里必须声明成必填。别写成空对象，否则模型调它只会拿到 []。
      schema: z.object({
        category_id: z.string().describe('大类 id（必传），先用 subsets 的 getCategory 查询'),
        keyword: z.string().optional().describe('按分组名模糊搜索，不传则全部'),
      }),
    },
  },
  {
    method: 'post',
    path: '/subsets/insertSubset',
    middleware: [auth, requireLevel(1)],
    handler: subsetController.insertSubset,
    tool: {
      name: 'subsets_insertSubset',
      description: '在某个大类下新建一个分组。写操作。',
      schema: z.object({
        category_id: z.string().describe('大类 id，先用 subsets 的 getCategory 查'),
        name: z.string().describe('分组名称'),
      }),
      write: true,
    },
  },
  {
    method: 'post',
    path: '/subsets/updateSubset',
    middleware: [auth, requireLevel(1)],
    handler: subsetController.updateSubset,
    tool: {
      name: 'subsets_updateSubset',
      description: '修改分组名称。写操作。',
      schema: z.object({
        id: z.string().describe('分组 id'),
        name: z.string().describe('新的分组名称'),
      }),
      write: true,
    },
  },
  {
    method: 'post',
    path: '/subsets/deleteSubset',
    middleware: [auth, requireLevel(1)],
    handler: subsetController.deleteSubset,
    tool: {
      name: 'subsets_deleteSubset',
      description: '删除一个分组。分组下还有内容时会拒绝删除。不可恢复，写操作。',
      schema: z.object({
        id: z.string().describe('分组 id'),
      }),
      write: true,
    },
  },

  // ==========================================================================
  // 标签
  // ==========================================================================
  {
    method: 'post',
    path: '/labels/getLabels',
    middleware: [authOptional, siteGuard],
    handler: labelController.getLabels,
    tool: {
      name: 'labels_getLabels',
      description: '列出标签，含 id 和标签名。给文章设标签前先调这个拿 id。',
      schema: z.object({
        keyword: z.string().optional().describe('按名字模糊搜索，不传则全部'),
      }),
    },
  },
  {
    method: 'post',
    path: '/labels/insertLabels',
    middleware: [auth, requireLevel(1)],
    handler: labelController.insertLabels,
    tool: {
      name: 'labels_insertLabels',
      description: '新建一个标签。写操作。',
      schema: z.object({
        label_name: z.string().describe('标签名称'),
      }),
      write: true,
    },
  },
  {
    method: 'post',
    path: '/labels/updateLabels',
    middleware: [auth, requireLevel(1)],
    handler: labelController.updateLabels,
    tool: {
      name: 'labels_updateLabels',
      description: '修改标签名称。写操作。',
      schema: z.object({
        id: z.string().describe('标签 id'),
        label_name: z.string().describe('新的标签名称'),
      }),
      write: true,
    },
  },
  {
    method: 'post',
    path: '/labels/deleteLabels',
    middleware: [auth, requireLevel(1)],
    handler: labelController.deleteLabels,
    tool: {
      name: 'labels_deleteLabels',
      description: '删除一个标签。不可恢复，写操作。',
      schema: z.object({
        id: z.string().describe('标签 id'),
      }),
      write: true,
    },
  },

  // ==========================================================================
  // 文件（上传是 multipart，不开放成 agent 工具）
  // ==========================================================================
  {
    method: 'post',
    path: '/files/getFile',
    middleware: [auth],
    handler: fileController.getFile,
    tool: {
      name: 'files_getFile',
      description: '列出已上传的文件，含文件名 / 类型 / 大小 / url。可按文件 id 过滤。',
      schema: z.object({
        pageNum: z.number().int().min(1).optional().describe('页码，默认 1'),
        pageSize: z.number().int().min(1).max(30).optional().describe('每页条数，默认 10'),
        file_urls: z
          .string()
          .optional()
          .describe('按文件 id 过滤（可传多个，会从字符串里解析 UUID）'),
      }),
    },
  },
  {
    method: 'post',
    path: '/files/getTotalFile',
    middleware: [auth],
    handler: fileController.getTotalFile,
    tool: {
      name: 'files_getTotalFile',
      description: '统计已上传文件的总数。',
      schema: z.object({
        file_urls: z.string().optional().describe('按文件 id 过滤，和 files_getFile 保持一致口径'),
      }),
    },
  },
  {
    method: 'post',
    path: '/files/getStorageSize',
    middleware: [auth],
    handler: fileController.getStorageSize,
    tool: {
      name: 'files_getStorageSize',
      description: '统计 data 目录占用的磁盘空间（字节数 / 文件数 / 可读大小）。',
      schema: z.object({}),
    },
  },
  // 小文件一次传完
  {
    method: 'post',
    path: '/files/uploadFile',
    middleware: [auth, requireLevel(2), receiveFile],
    handler: handleUpload,
  },
  // 大文件分片：问进度 → 传分片 → 合并
  {
    method: 'post',
    path: '/files/uploadCheck',
    middleware: [auth, requireLevel(2)],
    handler: uploadController.check,
  },
  {
    method: 'post',
    path: '/files/uploadChunk',
    middleware: [auth, requireLevel(2), receiveChunk],
    handler: uploadController.saveChunk,
  },
  {
    method: 'post',
    path: '/files/uploadMerge',
    middleware: [auth, requireLevel(2)],
    handler: uploadController.merge,
  },

  // ==========================================================================
  // 画廊
  // ==========================================================================
  {
    method: 'post',
    path: '/gallerys/getGallery',
    middleware: [authOptional, siteGuard],
    handler: galleryController.getGallery,
    tool: {
      name: 'gallerys_getGallery',
      description: '列出相册（图库），含标题 / 所属分组 / 照片数量。',
      schema: z.object({
        subset_id: z.string().optional().describe('按分组筛选'),
        pageNum: z.number().int().min(1).optional().describe('页码，默认 1'),
        pageSize: z.number().int().min(1).max(30).optional().describe('每页条数，默认 10'),
      }),
    },
  },
  {
    method: 'post',
    path: '/gallerys/getTotalGallery',
    middleware: [authOptional, siteGuard],
    handler: galleryController.getTotalGallery,
    tool: {
      name: 'gallerys_getTotalGallery',
      description: '统计相册总数。',
      schema: z.object({}),
    },
  },
  {
    method: 'post',
    path: '/gallerys/getGalleryDetail',
    middleware: [authOptional, siteGuard],
    handler: galleryController.getGalleryDetail,
    tool: {
      name: 'gallerys_getGalleryDetail',
      description: '按 id 读一个相册的详情，含里面的照片列表。',
      schema: z.object({
        id: z.string().describe('相册 id（uuid）'),
      }),
    },
  },
  {
    method: 'post',
    path: '/gallerys/insertGallery',
    middleware: [auth, requireLevel(1)],
    handler: galleryController.insertGallery,
    tool: {
      name: 'gallerys_insertGallery',
      description: '新建一个相册。写操作。',
      schema: z.object({
        title: z.string().describe('相册标题'),
        subset_id: z.string().describe('所属分组 id，先用 subsets 的 getSubset 查'),
      }),
      write: true,
    },
  },
  {
    method: 'post',
    path: '/gallerys/updateGallery',
    middleware: [auth, requireLevel(1)],
    handler: galleryController.updateGallery,
    tool: {
      name: 'gallerys_updateGallery',
      description: '修改相册标题或所属分组，只传要改的字段，保留原有照片。写操作。',
      schema: z
        .strictObject(galleryUpdateFields)
        .refine(
          ({ title, subset_id }) => title !== undefined || subset_id !== undefined,
          '请提供新标题或新分组'
        ),
      write: true,
    },
  },
  {
    method: 'post',
    path: '/gallerys/deleteGallery',
    middleware: [auth, requireLevel(1)],
    handler: galleryController.deleteGallery,
    tool: {
      name: 'gallerys_deleteGallery',
      description: '删除一个相册。相册里的照片会保留但脱离相册。不可恢复，写操作。',
      schema: z.object({
        id: z.string().describe('相册 id'),
      }),
      write: true,
    },
  },

  // ==========================================================================
  // 随笔
  // ==========================================================================
  {
    method: 'post',
    path: '/notes/getNotes',
    middleware: [authOptional, siteGuard],
    handler: notesController.getNotes,
    tool: {
      name: 'notes_getNotes',
      description: '列出随笔（短笔记），含标题 / 所属分组 / 时间。',
      schema: z.object({
        subset_id: z.string().optional().describe('按分组筛选'),
        pageNum: z.number().int().min(1).optional().describe('页码，默认 1'),
        pageSize: z.number().int().min(1).max(30).optional().describe('每页条数，默认 10'),
      }),
    },
  },
  {
    method: 'post',
    path: '/notes/getTotalNotes',
    middleware: [authOptional, siteGuard],
    handler: notesController.getTotalNotes,
    tool: {
      name: 'notes_getTotalNotes',
      description: '统计随笔总数。',
      schema: z.object({}),
    },
  },
  {
    method: 'post',
    path: '/notes/insertNotes',
    middleware: [auth, requireLevel(1)],
    handler: notesController.insertNotes,
    tool: {
      name: 'notes_insertNotes',
      description: '新建一条随笔（短笔记，正文是 markdown）。写操作。',
      schema: z.object({
        title: z.string().describe('标题'),
        content: z.string().describe('正文（markdown）'),
        subset_id: z.string().optional().describe('所属分组 id；随笔可以不归属任何分组'),
      }),
      write: true,
    },
  },
  {
    method: 'post',
    path: '/notes/updateNotes',
    middleware: [auth, requireLevel(1)],
    handler: notesController.updateNotes,
    tool: {
      name: 'notes_updateNotes',
      description: '修改一条随笔的标题 / 正文 / 分组。写操作。',
      schema: z.object({
        id: z.string().describe('随笔 id'),
        title: z.string().describe('标题'),
        content: z.string().describe('正文（markdown）'),
        subset_id: z.string().optional().describe('所属分组 id'),
      }),
      write: true,
    },
  },
  {
    method: 'post',
    path: '/notes/deleteNotes',
    middleware: [auth, requireLevel(1)],
    handler: notesController.deleteNotes,
    tool: {
      name: 'notes_deleteNotes',
      description: '删除一条随笔。不可恢复，写操作。',
      schema: z.object({
        id: z.string().describe('随笔 id'),
      }),
      write: true,
    },
  },

  // ==========================================================================
  // 博客与访问统计
  // ==========================================================================
  { method: 'get', path: '/stats/blog', middleware: [siteGuard], handler: statsController.blog },
  // 前台每次切页上报。公开接口用 siteGuard 挡外站；绝不能开放成 agent 工具，
  // 否则模型自己调一次就把统计数据污染了
  { method: 'post', path: '/stats/visit', middleware: [siteGuard], handler: statsController.visit },
  {
    method: 'post',
    path: '/stats/stream',
    middleware: [auth, requireLevel(1)],
    handler: statsController.stream,
  },
  {
    method: 'post',
    path: '/stats/traffic',
    middleware: [auth, requireLevel(1)],
    handler: statsController.traffic,
    tool: {
      name: 'stats_getTraffic',
      description: '查询最近的访问量，按天返回 PV（浏览量）和 UV（访客数）。',
      schema: z.object({
        range: z.enum(['week', 'month']).optional().describe('week = 近 7 天，month = 近 30 天'),
      }),
    },
  },
  {
    method: 'post',
    path: '/stats/devices',
    middleware: [auth, requireLevel(1)],
    handler: statsController.deviceTypes,
    tool: {
      name: 'stats_getDevices',
      description: '查询访问者的设备分布（移动端 / 电脑端 / 未知端）。',
      schema: z.object({
        range: z.enum(['week', 'month']).optional().describe('week = 近 7 天，month = 近 30 天'),
      }),
    },
  },
  {
    method: 'post',
    path: '/stats/pageTypes',
    middleware: [auth, requireLevel(1)],
    handler: statsController.pageTypes,
    tool: {
      name: 'stats_getPageTypes',
      description: '查询各类内容的浏览量占比（文章 / 图库 / 随笔 / 留言板 / 首页 / 其他）。',
      schema: z.object({
        range: z.enum(['week', 'month']).optional().describe('week = 近 7 天，month = 近 30 天'),
      }),
    },
  },
]

/** 只挑出配了 tool 的（给 agent 用） */
export const toolRoutes = routes.filter((route) => route.tool)
