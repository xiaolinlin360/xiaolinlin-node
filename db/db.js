//数据库连接
import pg from 'pg'
import { config } from '../config/default.js' // 如果用了 export default

const { Pool } = pg
const pool = new Pool(config.database) // 直接把 config.database 传进去，完美对应！
const dbTables = {
  users: `
    CREATE TABLE IF NOT EXISTS users (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid (),
        name TEXT NOT NULL UNIQUE,
        email TEXT UNIQUE,
        phone VARCHAR(20) UNIQUE, -- 手机号，带国家码，如 8613800138000
        password TEXT NOT NULL, -- argon2id 哈希，盐已经包含在哈希串里
        imgurl VARCHAR(255) DEFAULT '', -- 头像路径
        permission SMALLINT NOT NULL DEFAULT 3 CHECK (permission BETWEEN 0 AND 3), -- 权限等级：数字越小权限越大，0 为最高
        is_deleted bool NOT NULL DEFAULT FALSE, -- 是否删除(默认未删除false)
        created_at TIMESTAMP DEFAULT NOW()
    );
  `,

  category: `
    CREATE TABLE IF NOT EXISTS category (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid (),
        name TEXT NOT NULL,
        path VARCHAR(255) NOT NULL DEFAULT '', -- 前端路由路径(如 /blog)，前端靠它反查 category_id
        created_at TIMESTAMP DEFAULT NOW()
    );
  `,

  subsets: `
    CREATE TABLE IF NOT EXISTS subsets (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid (),
        category_id UUID NOT NULL, -- 分类id
        name TEXT NOT NULL,
        created_at TIMESTAMP DEFAULT NOW(),
        CONSTRAINT fk_subsets_category_id_to_category_id FOREIGN KEY (category_id) REFERENCES category (id)
    );
  `,

  // ① 新增：画廊表（无依赖，放最前面）
  gallerys: `
    CREATE TABLE IF NOT EXISTS gallerys (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid (),
        title TEXT NOT NULL,
        subset_id UUID NOT NULL,  -- 子集id
        created_at TIMESTAMP DEFAULT NOW(),
        CONSTRAINT fk_gallerys_subset_id_to_subsets_id
            FOREIGN KEY (subset_id) REFERENCES subsets (id)
            ON DELETE CASCADE               -- 按需：CASCADE / RESTRICT / SET NULL
    );
`,
  notes: `
    CREATE TABLE IF NOT EXISTS notes (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid (),
        title TEXT NOT NULL,
        content TEXT NOT NULL, --存储md格式的内容
        subset_id UUID, -- 子集id（可空：随笔可以不属于任何分组）
        created_at TIMESTAMP DEFAULT NOW(),
        CONSTRAINT fk_notes_subset_id_to_subsets_id 
          FOREIGN KEY (subset_id) REFERENCES subsets (id) 
          ON DELETE SET NULL               -- 分组被删时随笔保留，只脱离分组
    );
`,
  // ② files 表增加 gallery_id 并补外键
  files: `
    CREATE TABLE IF NOT EXISTS files (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid (),
        user_id UUID NOT NULL,               -- 上传用户id
        file_name TEXT NOT NULL,
        type TEXT NOT NULL,                  -- 文件类型
        size TEXT NOT NULL,                  -- 文件大小
        url TEXT NOT NULL,                   -- 文件路径
        hash VARCHAR(160),                   -- 内容指纹（首片+末片 sha256 + 大小，分片上传用来秒传/去重）
        article_id UUID,                     -- 所属文章id（附件）。外键不能内联：files 先建、articles 后建，在 create() 里补
        gallery_id UUID,                     -- 所属画廊id
        created_at TIMESTAMP DEFAULT NOW(),
        CONSTRAINT fk_files_user_id_to_users_id     FOREIGN KEY (user_id)    REFERENCES users (id),
        CONSTRAINT fk_files_gallery_id_to_gallerys_id FOREIGN KEY (gallery_id) REFERENCES gallerys (id)
            ON UPDATE CASCADE ON DELETE SET NULL   -- 删图库时照片保留，只是脱离图库
    );
`,
  articles: `
    CREATE TABLE IF NOT EXISTS articles (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid (),
        user_id UUID NOT NULL,
        subset_id UUID NOT NULL, -- 子集id
        title VARCHAR(40) NOT NULL,
        introduce VARCHAR(400) NOT NULL, -- 介绍
        cover_file_id UUID, -- 封面文件id
        state bool NOT NULL DEFAULT FALSE, -- 状态(是否发布,默认不发布false)
        content TEXT NOT NULL, -- 内容
        views INTEGER NOT NULL DEFAULT 0, -- 浏览量
        praise_count INTEGER NOT NULL DEFAULT 0, -- 收藏（点赞）数
        created_at TIMESTAMP DEFAULT NOW(),
        CONSTRAINT fk_articles_user_id_to_users_id FOREIGN KEY (user_id) REFERENCES users (id),
        CONSTRAINT fk_articles_subset_id_to_subsets_id FOREIGN KEY (subset_id) REFERENCES subsets (id),
        CONSTRAINT fk_articles_cover_file FOREIGN KEY (cover_file_id) REFERENCES files (id)
            ON UPDATE CASCADE ON DELETE SET NULL
    );
  `,

  labels: `
    CREATE TABLE IF NOT EXISTS labels (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid (),
        label_name VARCHAR(30) NOT NULL,
        created_at TIMESTAMP DEFAULT NOW()
    );
  `,

  article_label: `
    CREATE TABLE IF NOT EXISTS article_label (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid (),
        article_id UUID NOT NULL,
        label_id UUID NOT NULL,
        created_at TIMESTAMP DEFAULT NOW(),
        CONSTRAINT fk_article_label_article_id_to_articles_id FOREIGN KEY (article_id) REFERENCES articles (id) ON DELETE CASCADE,
        CONSTRAINT fk_article_label_label_id_to_labels_id FOREIGN KEY (label_id) REFERENCES labels (id)
    );
  `,

  // 全站留言板：匿名，只要「称呼 + 内容（+ 可选邮箱）」，不关联用户也不关联文章
  guestbooks: `
    CREATE TABLE IF NOT EXISTS guestbooks (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid (),
        nickname VARCHAR(30) NOT NULL,  -- 称呼
        content VARCHAR(500) NOT NULL,  -- 留言内容
        email VARCHAR(100),             -- 可选，不对外公开，博主回复时用
        reply TEXT,                     -- 博主回复，一条留言配一条
        replied_at TIMESTAMP,           -- 回复时间
        created_at TIMESTAMP DEFAULT NOW()
    );
  `,

  // AI 助手的会话消息：session_id 相同就是一次对话，标题取第一条 user 消息
  // 存的直接是 LangChain 的 stored message 形状：[{ type, data }]，
  // 取出来 mapStoredMessagesToChatMessages 就能喂回模型，不用自己写转换层
  chat_msg: `
    CREATE TABLE IF NOT EXISTS chat_msg (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid (),
        session_id UUID NOT NULL,           -- 一次对话的所有消息共用一个 session_id
        user_id UUID NOT NULL,              -- 谁的会话
        type TEXT NOT NULL,                 -- LangChain 消息类型：human / ai / tool / system
        content TEXT,                       -- 正文；tool 消息里是工具结果的 JSON
        tool_calls JSONB,                   -- ai 消息的工具调用（LangChain 形状 {name,args,id}）
        tool_call_id TEXT,                  -- tool 消息对应哪一次调用
        created_at TIMESTAMP DEFAULT clock_timestamp (),
        CONSTRAINT fk_chat_msg_user_id_to_users_id
            FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
    );
  `,
  chat_msg_index: `
    CREATE INDEX IF NOT EXISTS idx_chat_msg_session ON chat_msg (session_id, created_at);
  `,

  // 同一中断内按模型调用顺序记录每个写操作。业务修改与最终状态在同一个事务提交。
  agent_actions: `
    CREATE TABLE IF NOT EXISTS agent_actions (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      session_id UUID NOT NULL,
      interrupt_id TEXT NOT NULL,
      position INTEGER NOT NULL,
      tool_call_id TEXT NOT NULL,
      tool_name TEXT NOT NULL,
      args JSONB NOT NULL,
      target_version TEXT,
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending','succeeded','cancelled','failed','expired')),
      result JSONB,
      created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
      decided_at TIMESTAMPTZ,
      expires_at TIMESTAMPTZ NOT NULL DEFAULT now() + interval '24 hours',
      UNIQUE (user_id, session_id, interrupt_id, position)
    );
  `,
  messages: `
    CREATE TABLE IF NOT EXISTS messages (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid (),
        send_user_id UUID NOT NULL, -- 发送用户id
        receiver_user_id UUID NOT NULL, -- 接收用户id
        content TEXT NOT NULL, -- 内容
        is_read BOOLEAN NOT NULL DEFAULT FALSE, -- 是否已读
        msg_type SMALLINT NOT NULL DEFAULT 0, -- 消息类型(0文本 1图片 ...)
        sender_imgurl VARCHAR(255) NOT NULL DEFAULT '', -- 冗余的发送者头像(列表直接取，免联表)
        created_at TIMESTAMP DEFAULT NOW(),
        CONSTRAINT fk_messages_send_user_id_to_users_id FOREIGN KEY (send_user_id) REFERENCES users (id),
        CONSTRAINT fk_messages_receiver_user_id_to_users_id FOREIGN KEY (receiver_user_id) REFERENCES users (id)
    );
  `,

  // 访问明细：前台每打开一个页面就记一行。
  // 只存 path / device / ip_hash，不存 UA 原文和 IP 明文。
  //   device  = 服务端从 User-Agent 头解析：mobile / pc / unknown
  //   ip_hash = sha256(真实IP + 盐)，用来算「每天有多少个不同访客」(UV)，
  //             存哈希不存明文：一样能 COUNT(DISTINCT)，但库里没有个人信息
  page_views: `
    CREATE TABLE IF NOT EXISTS page_views (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid (),
        path TEXT NOT NULL,               -- /article/xxx、/gallery、/guestbook ...
        device TEXT NOT NULL DEFAULT 'unknown',  -- mobile / pc / unknown
        ip_hash TEXT,                     -- sha256(IP+盐)，没有 IP 时为空（历史数据）
        created_at TIMESTAMP DEFAULT NOW()
    );
  `,
  page_views_index: `
    CREATE INDEX IF NOT EXISTS idx_page_views_created ON page_views (created_at);
  `,
}
// 创建所有表
// 这里只负责建表
export const create = async () => {
  for (const table of Object.values(dbTables)) {
    await pool.query(table) // 用连接池执行建表语句
  }

  // files.article_id -> articles.id 是循环依赖（files 先建、articles 后建），
  // 所以只能等所有表建好后在这里补外键。约束已存在则跳过，保证可重复执行。
  await pool.query(`
    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'fk_files_article' AND conrelid = 'files'::regclass
      ) THEN
        ALTER TABLE files
          ADD CONSTRAINT fk_files_article
          FOREIGN KEY (article_id) REFERENCES articles (id)
          ON UPDATE CASCADE ON DELETE CASCADE;
      END IF;
    END $$;
  `)

  // 分片上传靠内容指纹做秒传，老库没有这列，这里补一条可以重复执行的迁移
  await pool.query('ALTER TABLE files ADD COLUMN IF NOT EXISTS hash VARCHAR(160);')
  await pool.query('ALTER TABLE files ALTER COLUMN hash TYPE VARCHAR(160);')

  // 访问统计要区分设备，老库的 page_views 没有 device 列，同样用幂等迁移补上。
  // 已有的历史数据默认算 unknown（那段时间确实不知道是什么设备）
  await pool.query(
    "ALTER TABLE page_views ADD COLUMN IF NOT EXISTS device TEXT NOT NULL DEFAULT 'unknown';"
  )

  // 算 UV 需要用 IP 去重，老库补一列。历史数据留空（那段时间没记过 IP）
  await pool.query('ALTER TABLE page_views ADD COLUMN IF NOT EXISTS ip_hash TEXT;')

  console.log('所有表创建完成')
}
export default pool
