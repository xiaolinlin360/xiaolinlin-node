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
  res.flushHeaders() // 少这一行，浏览器会以为请求还没开始

  let closed = false

  // ⚠️ 必须监听 res 的 close，不能监听 req 的 close！
  // POST 的请求体被 express.json() 读完之后，req 立刻触发 close ——
  // 那时候连接还好好的。监听 req 会让「用户走了」的判断一直误报。
  res.on('close', () => {
    closed = true
  })

  return {
    /**
     * 发一条 SSE 消息，格式就三行：
     *   event: 名字
     *   data: JSON
     *   （一个空行）
     * 最后那个空行是「这条消息结束」的标记，少一个换行浏览器就收不到。
     */
    send: (event, data) => {
      if (closed) return // 前端已经走了，别再往里写
      res.write(`event: ${event}\n`)
      res.write(`data: ${JSON.stringify(data)}\n\n`)
    },

    isClosed: () => closed,
  }
}
