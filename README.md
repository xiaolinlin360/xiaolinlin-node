# xiaolinlin-node

个人博客的服务端，提供博客前台、管理后台、文件服务和 AI 助手所需的 HTTP API。

## 功能

- Express 5 HTTP API
- PostgreSQL 数据库初始化和业务查询
- 用户登录、JWT 鉴权、密码和联系方式管理
- 0 至 3 级分级权限控制
- 博客文章、标签、分组、图库和随笔管理
- 文件上传、分片上传、断点续传和秒传
- 留言板、私信和访问统计
- 个人博客前台接口和管理后台接口
- LangChain/LangGraph AI 助手
- AI 工具调用前审批和审批结果持久化
- SearXNG 联网搜索工具
- 简历证明验证接口

## 技术栈

- Node.js ESM
- Express 5
- PostgreSQL 和 `pg`
- JSON Web Token
- Argon2id 密码哈希
- LangChain、LangGraph 和 DeepSeek OpenAI 兼容模型接口
- Zod 参数校验
- Multer 文件上传

## 运行要求

- Node.js 20+
- PostgreSQL
- pnpm 或 npm
- 可选的 DeepSeek/OpenAI 兼容模型服务
- 可选的 SearXNG 搜索服务

## 配置

复制环境变量模板并填写实际配置。不要把 `.env` 提交到仓库。

```bash
cp .env.template .env
```

Windows PowerShell 可以使用：

```powershell
Copy-Item .env.template .env
```

主要配置项如下：

| 配置项 | 说明 |
| --- | --- |
| `DB_USER`、`DB_PASSWORD`、`DB_HOST`、`DB_PORT`、`DB_NAME` | PostgreSQL 连接信息 |
| `JWT_SECRET`、`JWT_EXPIRES` | 登录令牌配置 |
| `SITE_HOSTS` | 允许访问站点的域名列表 |
| `AGENT_BASE_URL` | AI 模型的 OpenAI 兼容接口地址 |
| `AGENT_API_KEY` | AI 模型密钥 |
| `AGENT_MODEL` | AI 模型名称 |
| `AGENT_TOOL_MODE` | `grouped` 或 `flat` 工具暴露模式 |
| `SEARXNG_BASE_URL` | 联网搜索服务地址 |
| `SPUG_MAIL`、`SPUG_SMS` | 邮件和短信验证码服务 |
| `IP_SALT` | IP 地址哈希盐值 |

`AGENT_TOOL_MODE=grouped` 会按业务域提供少量分发工具，节省模型上下文。`flat` 会把接口作为独立工具暴露，参数结构更直观。

## 开发

```bash
pnpm install
pnpm dev
```

`pnpm dev` 会通过 nodemon 启动 `blog.js`。服务启动时会调用数据库初始化逻辑，已有表不会被重复创建。

也可以直接启动：

```bash
node blog.js
```

## 测试

测试需要设置独立的 `TEST_DATABASE_URL`，不要直接指向生产数据库。

```bash
$env:TEST_DATABASE_URL="postgresql://user:password@localhost:5432/agent_test"
node --test --test-concurrency=1 test/*.test.js
```

## 权限模型

数字越小权限越高。

| 等级 | 说明 |
| --- | --- |
| `0` | 超级管理员，可以管理所有内容和用户权限 |
| `1` | 管理员，可以管理所有内容 |
| `2` | 作者，可以创建和维护自己的文章，可以使用 AI 助手 |
| `3` | 只读用户 |

权限会在每次鉴权时从数据库读取。文章的查询、草稿可见性、编辑、删除和标签统计会同时检查用户等级与文章作者。AI 工具和审批执行也会复用同一套权限判断。

## 目录说明

```text
agent/        LangChain/LangGraph 助手、工具和审批流程
config/       服务和环境配置
db/           PostgreSQL 连接、表结构和初始化
controller/   用户、文章、文件、图库、随笔等业务控制器
lib/          鉴权、JWT、限流、响应和通用基础能力
routes/       路由清单、AI 路由和路由注册
data/         文件上传后的数据目录
scripts/      辅助脚本
test/         后端和 AI 集成测试
blog.js       Express 服务入口
```

## 接口约定

业务接口统一返回以下结构：

```json
{
  "code": 200,
  "message": "ok",
  "data": {}
}
```

接口路由集中在 `routes/manifest.js`，AI 助手专用路由位于 `routes/agentRoutes.js`。新增接口时应同步考虑鉴权、权限等级、参数校验和 AI 工具是否需要暴露。

## 相关项目

- `xiaolinlin-admin` 是管理后台
- `xiaolinlin-blog` 是访客前台