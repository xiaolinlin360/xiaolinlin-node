/**
 * 把一个 Express 的 res 变成 SSE 长连接。
 *
 * 用法：
 *   const { send } = openSse(res)
 *   send('token', { text: '你' })
 *   ...
 *   res.end()   ← 流要自己结束，不会自动关
 */

export const openSse = (res) => {
  // 四个响应头：告诉浏览器「我不是一次性返回的 JSON，是一条长连接，收到就显示」
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
  res.setHeader('Cache-Control', 'no-cache')
  res.setHeader('Connection', 'keep-alive')
  res.setHeader('X-Accel-Buffering', 'no') // 以后挂 nginx 时别让它攒着不发
  res.flushHeaders() // 强制把已设置的响应头立即刷到 socket

  // 监听 res 的 close 事件，判断前端是否还需不需要链接还是中断？
  let closed = false
  res.on('close', () => {
    closed = true
  })

  return {
    /**
     * 发一条 SSE 消息，格式：
     *   event: 名字\n
     *   data: JSON\n\n
     */
    send: (event, data) => {
      if (closed) return // 前端已经走了，别再往里写
      res.write(`event: ${event}\n`)
      res.write(`data: ${JSON.stringify(data)}\n\n`)
    },
    isClosed: () => closed,
  }
}
