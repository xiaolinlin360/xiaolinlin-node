import serve from '../controller/serve.js'
import { auth, authOptional, requireAdmin } from '../lib/auth.js'
import { siteGuard } from '../lib/siteGuard.js'
import { rateLimit } from '../lib/rateLimit.js'
// 上传配置在 config/data.js 里统一维护（存储目录、文件名清洗、大小限制）
import { upload } from '../config/data.js'
import { receiveChunk } from '../controller/file/upload.js'

// 登录防爆破：同一 IP 15 分钟内最多 10 次尝试
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: '登录尝试过于频繁，请 15 分钟后再试',
  keyPrefix: 'login',
})

// 匿名留言防刷：同一 IP 每分钟最多 5 条
const guestbookLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 5,
  message: '留言太频繁了，请稍后再试',
  keyPrefix: 'guestbook',
})

//req 请求对象，res 响应对象，next 中间件函数
export const hi = (app) => {
  app.get('/', auth, (req, res) => {
    res.send('Hello World!')
  })
}
//验证是否注册
export const isRegistered = (app) => {
  app.post('/user/isRegistered', (req, res) => {
    serve.isRegistered(req, res)
  })
}
//注册用户
export const insertUser = (app) => {
  app.post('/user/insertUser', (req, res) => {
    serve.insertUser(req, res)
  })
}

//注册登录（限流：防密码爆破）
export const login = (app) => {
  app.post('/user/login', loginLimiter, (req, res) => {
    serve.login(req, res)
  })
}

//获取个人信息
export const getProfile = (app) => {
  app.post('/user/getProfile', authOptional, siteGuard, (req, res) => {
    serve.getProfile(req, res)
  })
}

//修改个人信息（名称、头像）
export const updateProfile = (app) => {
  app.post('/user/updateProfile', auth, (req, res) => {
    serve.updateProfile(req, res)
  })
}

//获取用户列表（用户管理页）
export const getUsers = (app) => {
  app.post('/user/getUsers', auth, requireAdmin, (req, res) => {
    serve.getUsers(req, res)
  })
}

//添加用户（仅最高权限）
export const addUser = (app) => {
  app.post('/user/addUser', auth, requireAdmin, (req, res) => {
    serve.addUser(req, res)
  })
}

//修改某个用户的权限（仅最高权限）
export const updatePermission = (app) => {
  app.post('/user/updatePermission', auth, requireAdmin, (req, res) => {
    serve.updatePermission(req, res)
  })
}

//改密码（方式一：原密码）
export const updatePassword = (app) => {
  app.post('/user/updatePassword', auth, (req, res) => {
    serve.updatePassword(req, res)
  })
}

//发验证码（方式二/三：邮箱、手机）
export const sendCode = (app) => {
  app.post('/user/sendCode', auth, (req, res) => {
    serve.sendCode(req, res)
  })
}

//用验证码重置密码（方式二/三）
export const resetPasswordByCode = (app) => {
  app.post('/user/resetPasswordByCode', auth, (req, res) => {
    serve.resetPasswordByCode(req, res)
  })
}

//发送更换绑定的验证码（发到新邮箱/新手机）
export const sendContactCode = (app) => {
  app.post('/user/sendContactCode', auth, (req, res) => {
    serve.sendContactCode(req, res)
  })
}

//更换邮箱 / 更换手机号
export const updateContact = (app) => {
  app.post('/user/updateContact', auth, (req, res) => {
    serve.updateContact(req, res)
  })
}

//获取留言（公开：访客也要能看；带 token 的博主能看到 email）
export const getGuestbook = (app) => {
  app.post('/guestbooks/getGuestbook', authOptional, (req, res) => {
    serve.getGuestbook(req, res)
  })
}

//获取留言总数（公开）
export const getTotalGuestbook = (app) => {
  app.post('/guestbooks/getTotalGuestbook', (req, res) => {
    serve.getTotalGuestbook(req, res)
  })
}

//发表留言（公开：匿名留言不需要登录，所以必须限流防刷）
export const insertGuestbook = (app) => {
  app.post('/guestbooks/insertGuestbook', guestbookLimiter, (req, res) => {
    serve.insertGuestbook(req, res)
  })
}

//回复留言（需要登录，只有博主能回）
export const replyGuestbook = (app) => {
  app.post('/guestbooks/reply', auth, requireAdmin, (req, res) => {
    serve.replyGuestbook(req, res)
  })
}

//删除留言（需要登录，只有博客主人能删）
export const deleteGuestbook = (app) => {
  app.post('/guestbooks/deleteGuestbook', auth, requireAdmin, (req, res) => {
    serve.deleteGuestbook(req, res)
  })
}

//获取私信message
export const getMessage = (app) => {
  app.post('/messages/getMessage', auth, (req, res) => {
    serve.getMessage(req, res)
  })
}

//获取私信总数
export const getTotalMessage = (app) => {
  app.post('/messages/getTotalMessage', auth, (req, res) => {
    serve.getTotalMessage(req, res)
  })
}

//将某一条私信标记为已读
export const readMessage = (app) => {
  app.post('/messages/read', auth, (req, res) => {
    serve.readMessage(req, res)
  })
}

//获取文章
export const getArticle = (app) => {
  app.post('/article/getArticle', authOptional, siteGuard, (req, res) => {
    serve.getArticle(req, res)
  })
}

//获取文章总数
export const getTotalArticle = (app) => {
  app.post('/article/getTotalArticle', authOptional, siteGuard, (req, res) => {
    serve.getTotalArticle(req, res)
  })
}

//给文章设置标签（拖拽用：全量替换这一篇的标签）
export const setArticleLabels = (app) => {
  app.post('/article/setArticleLabels', auth, (req, res) => {
    serve.setArticleLabels(req, res)
  })
}

//获取文章详情（编辑回显 + 前台详情页共用）
export const getArticleDetail = (app) => {
  app.post('/article/getArticleDetail', authOptional, siteGuard, (req, res) => {
    serve.getArticleDetail(req, res)
  })
}

//文章浏览量 +1（前台打开详情页时调一次）
export const addView = (app) => {
  app.post('/article/addView', authOptional, siteGuard, (req, res) => {
    serve.addView(req, res)
  })
}

//文章收藏 +1（匿名也能点，防重复靠前端 localStorage）
export const praiseArticle = (app) => {
  app.post('/article/praise', authOptional, siteGuard, (req, res) => {
    serve.praiseArticle(req, res)
  })
}

//取消收藏 -1（点错了能撤回）
export const offPraiseArticle = (app) => {
  app.post('/article/offPraise', authOptional, siteGuard, (req, res) => {
    serve.offPraiseArticle(req, res)
  })
}

//新建文章
export const insertArticle = (app) => {
  app.post('/article/insertArticle', auth, (req, res) => {
    serve.insertArticle(req, res)
  })
}

//编辑文章
export const updateArticle = (app) => {
  app.post('/article/updateArticle', auth, (req, res) => {
    serve.updateArticle(req, res)
  })
}

//修改文章的发布状态
export const updateArticleStatus = (app) => {
  app.post('/article/updateArticleStatus', auth, (req, res) => {
    serve.updateArticleStatus(req, res)
  })
}

//删除文章
export const deleteArticle = (app) => {
  app.post('/article/deleteArticle', auth, (req, res) => {
    serve.deleteArticle(req, res)
  })
}

//获取分组分类
export const getCategory = (app) => {
  app.post('/subsets/getCategory', authOptional, siteGuard, (req, res) => {
    serve.getCategory(req, res)
  })
}
//获取分组
export const getSubset = (app) => {
  app.post('/subsets/getSubset', authOptional, siteGuard, (req, res) => {
    serve.getSubset(req, res)
  })
}

//新建分组
export const insertSubset = (app) => {
  app.post('/subsets/insertSubset', auth, (req, res) => {
    serve.insertSubset(req, res)
  })
}

//修改分组名字
export const updateSubset = (app) => {
  app.post('/subsets/updateSubset', auth, (req, res) => {
    serve.updateSubset(req, res)
  })
}

//删除分组
export const deleteSubset = (app) => {
  app.post('/subsets/deleteSubset', auth, (req, res) => {
    serve.deleteSubset(req, res)
  })
}

//获取标签
export const getLabels = (app) => {
  app.post('/labels/getLabels', authOptional, siteGuard, (req, res) => {
    serve.getLabels(req, res)
  })
}

//新建标签
export const insertLabels = (app) => {
  app.post('/labels/insertLabels', auth, (req, res) => {
    serve.insertLabels(req, res)
  })
}

//修改标签
export const updateLabels = (app) => {
  app.post('/labels/updateLabels', auth, (req, res) => {
    serve.updateLabels(req, res)
  })
}

//删除标签
export const deleteLabels = (app) => {
  app.post('/labels/deleteLabels', auth, (req, res) => {
    serve.deleteLabels(req, res)
  })
}

//获取文件（分页查询）
export const getFile = (app) => {
  app.post('/files/getFile', auth, (req, res) => {
    serve.getFile(req, res)
  })
}

//获取文件总数
export const getTotalFile = (app) => {
  app.post('/files/getTotalFile', auth, (req, res) => {
    serve.getTotalFile(req, res)
  })
}

//获取 data 目录占用（总览页「本地文件」卡片）
export const getStorageSize = (app) => {
  app.post('/files/getStorageSize', auth, (req, res) => {
    serve.getStorageSize(req, res)
  })
}

//上传文件
export const uploadFile = (app) => {
  app.post(
    '/files/uploadFile',
    auth,
    // 单独包一层，把 multer 的异常转成 JSON（否则会走默认错误页，前端拿到 HTML）
    (req, res, next) => {
      upload.single('file')(req, res, (err) => {
        if (err) {
          const message =
            err.code === 'LIMIT_FILE_SIZE' ? '文件超过 50MB 限制' : `文件上传失败：${err.message}`
          return res.status(400).json({ code: 400, message, data: null })
        }
        next()
      })
    },
    (req, res) => {
      serve.uploadFile(req, res)
    }
  )
}

// ---------- 大文件分片上传 ----------
// 先问「传过没 / 传到第几片」，再并发传分片，最后合并
export const uploadCheck = (app) => {
  app.post('/files/uploadCheck', auth, (req, res) => {
    serve.uploadCheck(req, res)
  })
}

export const uploadChunk = (app) => {
  app.post('/files/uploadChunk', auth, receiveChunk, (req, res) => {
    serve.uploadChunk(req, res)
  })
}

export const uploadMerge = (app) => {
  app.post('/files/uploadMerge', auth, (req, res) => {
    serve.uploadMerge(req, res)
  })
}

//移动文件到不同的分类（修改subset id）
// export const moveFile = (app) => {
//   app.post('/files/moveFile', auth, (req, res) => {
//     serve.moveFile(req, res)
//   })
// }

//画廊
export const getGallery = (app) => {
  app.post('/gallerys/getGallery', authOptional, siteGuard, (req, res) => {
    serve.getGallery(req, res)
  })
}
//获取画廊总数
export const getTotalGallery = (app) => {
  app.post('/gallerys/getTotalGallery', authOptional, siteGuard, (req, res) => {
    serve.getTotalGallery(req, res)
  })
}
//获取图库详情（编辑回显）
export const getGalleryDetail = (app) => {
  app.post('/gallerys/getGalleryDetail', authOptional, siteGuard, (req, res) => {
    serve.getGalleryDetail(req, res)
  })
}
//新建图库
export const insertGallery = (app) => {
  app.post('/gallerys/insertGallery', auth, (req, res) => {
    serve.insertGallery(req, res)
  })
}
//编辑图库
export const updateGallery = (app) => {
  app.post('/gallerys/updateGallery', auth, (req, res) => {
    serve.updateGallery(req, res)
  })
}
//删除画廊
export const deleteGallery = (app) => {
  app.post('/gallerys/deleteGallery', auth, (req, res) => {
    serve.deleteGallery(req, res)
  })
}

//笔记
//获取笔记（分页查询）
export const getNotes = (app) => {
  app.post('/notes/getNotes', authOptional, siteGuard, (req, res) => {
    serve.getNotes(req, res)
  })
}
//获取笔记总数
export const getTotalNotes = (app) => {
  app.post('/notes/getTotalNotes', authOptional, siteGuard, (req, res) => {
    serve.getTotalNotes(req, res)
  })
}
//新建笔记
export const insertNotes = (app) => {
  app.post('/notes/insertNotes', auth, (req, res) => {
    serve.insertNotes(req, res)
  })
}
//修改笔记
export const updateNotes = (app) => {
  app.post('/notes/updateNotes', auth, (req, res) => {
    serve.updateNotes(req, res)
  })
}
//删除笔记
export const deleteNotes = (app) => {
  app.post('/notes/deleteNotes', auth, (req, res) => {
    serve.deleteNotes(req, res)
  })
}

//AI 助手：流式入口，写操作由后端拦下来、等前端确认后才执行
export const agentChatStream = (app) => {
  app.post('/agent/chat/stream', auth, requireAdmin, (req, res) => {
    serve.agentChatStream(req, res)
  })
}

//AI 助手会话：列表 / 某会话的消息 / 删除
export const agentSessions = (app) => {
  app.post('/agent/sessions', auth, requireAdmin, (req, res) => {
    serve.agentSessions(req, res)
  })
}

export const agentMessages = (app) => {
  app.post('/agent/messages', auth, requireAdmin, (req, res) => {
    serve.agentMessages(req, res)
  })
}

export const agentDeleteSession = (app) => {
  app.post('/agent/deleteSession', auth, requireAdmin, (req, res) => {
    serve.agentDeleteSession(req, res)
  })
}

//访问统计：前台每次切页记一条（公开接口，所以用 siteGuard 挡住外站）
export const recordVisit = (app) => {
  app.post('/stats/visit', siteGuard, (req, res) => {
    serve.recordVisit(req, res)
  })
}

//访问统计：后台总览页的访问量折线图（每日 PV / UV，需要登录）
export const getTraffic = (app) => {
  app.post('/stats/traffic', auth, requireAdmin, (req, res) => {
    serve.getTraffic(req, res)
  })
}

//访问统计：后台总览页的设备饼图（需要登录）
export const getDeviceTypes = (app) => {
  app.post('/stats/devices', auth, requireAdmin, (req, res) => {
    serve.getDeviceTypes(req, res)
  })
}

//访问统计：后台总览页的内容类型饼图（需要登录）
export const getPageTypes = (app) => {
  app.post('/stats/pageTypes', auth, requireAdmin, (req, res) => {
    serve.getPageTypes(req, res)
  })
}

//测试v3pz
export const v3pz = (app) => {
  app.get('/v3pz', auth, (req, res) => {
    serve.v3pz(req, res)
  })
}

