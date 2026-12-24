import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

// Node 20.12+ 自带的 .env 读取，不用装 dotenv。
// 必须在第一行执行：config 是所有模块的入口，先把 env 灌进 process.env，
// 后面 jwt.js / verifyCode.js 才拿得到密钥（它们都从这个文件取值）。
const envPath = fileURLToPath(new URL('../.env', import.meta.url))
if (existsSync(envPath)) process.loadEnvFile(envPath)

export const config = {
  port: 3001,
  searxngBaseUrl: process.env.SEARXNG_BASE_URL?.trim() || 'https://xsearxng.xiaolinlin.xyz',
  certificateName: process.env.CERTIFICATE_NAME?.trim(),
  // 公开接口（前台访客用）允许哪些域名来调。
  site: {
    allowedHosts: process.env.SITE_HOSTS.split(','),
  },
  database: {
    // 数据库连接,本地/服务器
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT),
    database: process.env.DB_NAME,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    max: 20, // 连接池最大连接数（可选，pg默认10）
    idleTimeoutMillis: 30000, // 连接空闲超时时间（可选）
    connectionTimeoutMillis: 10000, // 连接超时时间（可选）
  },
  jwt: {
    secret: process.env.JWT_SECRET,
    expires: process.env.JWT_EXPIRES || '7d',
  },
  agent: {
    // 模型走 OpenAI 兼容协议：DeepSeek / 通义 / OpenAI 改 baseUrl 和 model 就行
    baseUrl: process.env.AGENT_BASE_URL || 'https://api.deepseek.com/v1',
    apiKey: process.env.AGENT_API_KEY,
    model: process.env.AGENT_MODEL || 'deepseek-flash',
  },
  spug: {
    mail: process.env.SPUG_MAIL, // 邮件验证码的推送地址
    sms: process.env.SPUG_SMS, // 短信验证码的推送地址
  },
}
