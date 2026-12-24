# 实习证明作品集

简历里的“查看实习证明”链接指向 https://api.xiaolinlin.xyz/certificate 。Express 直接返回同目录的 `index.html`，无需单独构建或部署前端。

## 部署

1. 在服务器项目根目录的 `.env` 中设置 `CERTIFICATE_NAME=简历上的完整姓名`，沿用后端现有的 `JWT_SECRET`。缺少任意一项时不开放文件。配置修改后重新加载 Node 服务。
2. 在项目根目录创建 `data/certificate/`，放入供查阅的 PDF、JPG、JPEG、PNG、WebP、GIF 或 AVIF。仓库会忽略 `.env` 与整个 `data/`，这两项需单独配置。姓名容易从简历获得，上传前请遮盖身份证号等不需要公开的信息。
3. 确保 HTTPS 域名下的 `/certificate` 和 `/certificate/*` 都转发给 Node，反向代理正确设置 `X-Forwarded-Proto`。为这些路径关闭 CDN 和代理缓存。如果 Nginx 直接提供 `/data/` 静态文件，在对应的 server 块中额外禁止访问证明目录，避免绕过 Node。

```nginx
location = /data/certificate { return 404; }
location ^~ /data/certificate/ { return 404; }
```

上线后用无痕窗口确认 `/data/certificate/实际文件名.pdf` 返回 404，再从简历链接验证并打开文件。若旧链接此前被缓存，请同时清除对应的 CDN 缓存。

## 文件与接口

只读取目录第一层的普通文件，忽略隐藏文件和符号链接。文件名去掉最后的扩展名作为标题，如 `某公司-实习证明.pdf` 显示为“某公司-实习证明”。可用数字前缀控制顺序。增删文件后重新验证即可刷新列表。

| 请求 | 用途 |
| --- | --- |
| GET /certificate | 打开姓名验证页 |
| POST /certificate/verify | JSON 请求体 `{"name":"简历上的完整姓名"}`，成功返回 `data.files` 和 `data.expiresIn`，并写入 15 分钟有效的 HttpOnly Cookie。每个 IP 每分钟最多提交 10 次 |
| GET /certificate/file/:id | 同源请求自动带上 Cookie，根据列表中的 id 读取原件，支持 PDF Range 请求 |
| POST /certificate/exit | 清除当前浏览器的访问 Cookie |

使用浏览器自带的 PDF 阅读器。如果手机浏览器不支持内嵌预览，可点“打开原件”。退出或过期后，已打开的原件窗口及保存到本地的副本仍可能可见。

在项目根目录运行 `node --test test/certificate.test.js`。测试在临时目录运行，无需连接数据库。
