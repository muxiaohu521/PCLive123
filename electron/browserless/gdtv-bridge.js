// gdtv-bridge.js —— 供桌面 JVM（DesktopPlatform.NodeBrowserNet）调用的浏览器指纹 HTTP 桥接。
//
// 复用 browserless/net 的 createHttpClient（Node https + Chrome TLS 指纹 + 浏览器头保序），
// 规避 Java 侧 SunJSSE 指纹被广东台 CDN 拦截的问题。安卓端原生 Conscrypt 栈即浏览器指纹，
// 不经过本桥接，直接走 Java 原生 HttpFetcher。
//
// 输入：stdin 一行 JSON，两种模式：
//   HTTP：{ "method": "GET", "url": "...", "headers": { ... } }
//   WS  ：{ "type": "ws", "url": "wss://...", "headers": { ... }, "message": "..." }
// 输出：stdout 一行 JSON  { "ok": true, "status": 200, "body": "..." }
//   ok=true   已拿到 HTTP 响应（status 为真实状态码，2xx/3xx/4xx/5xx 皆可）；
//             WS 模式为服务端 status=201 返回的 wsnode。
//   ok=false  网络层失败（连接失败 / 超时 / DNS 错误），status=0，body 为错误信息。

const { createHttpClient } = require('./net/index.js')

let input = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (c) => { input += c })
process.stdin.on('end', async () => {
  let req
  try {
    req = JSON.parse(input)
  } catch (e) {
    finish(false, 0, 'bad input: ' + e.message)
    return
  }

  if (req.type === 'ws') {
    handleWs(req)
    return
  }

  const method = (req.method || 'GET').toUpperCase()
  const url = req.url
  const headers = req.headers || {}
  if (!url) {
    finish(false, 0, 'missing url')
    return
  }

  const client = createHttpClient({
    chromeMajor: '120',
    platform: 'desktop',
    ua: headers['User-Agent'] || headers['user-agent'],
    timeout: 20000,
  })
  try {
    const resp = await client.fetch(url, { method, timeout: 20000, headers })
    const body = await resp.text()
    finish(true, resp.status || 0, body)
  } catch (e) {
    finish(false, 0, String(e && e.message ? e.message : e))
  }
})

function handleWs(req) {
  const url = req.url
  const headers = req.headers || {}
  const message = req.message || ''
  if (!url) {
    finish(false, 0, 'missing url')
    return
  }

  let ws
  try {
    const client = createHttpClient({
      chromeMajor: '120',
      platform: 'desktop',
      ua: headers['User-Agent'] || headers['user-agent'],
      timeout: 20000,
    })
    ws = client.ws(url, { headers })
  } catch (e) {
    finish(false, 0, String(e && e.message ? e.message : e))
    return
  }

  let settled = false
  let timer = null
  const done = (ok, status, body) => {
    if (settled) return
    settled = true
    if (timer) clearTimeout(timer)
    try { if (ws) ws.close() } catch (_) {}
    finish(ok, status, body)
  }
  timer = setTimeout(() => done(false, 0, 'ws timeout'), 20000)

  ws.onopen = () => {
    try { ws.send(message) } catch (e) { done(false, 0, String(e && e.message ? e.message : e)) }
  }
  ws.onerror = () => done(false, 0, 'ws error')
  ws.onclose = () => done(false, 0, 'ws closed')
  ws.onmessage = (event) => {
    let data
    try { data = JSON.parse(event.data) } catch (_) { return }
    if (!data || data.status !== 201) return
    const node = data.wsnode
    if (typeof node !== 'string' || !node) {
      done(false, 0, 'bad wsnode')
      return
    }
    done(true, 200, node)
  }
}

function finish(ok, status, body) {
  process.stdout.write(JSON.stringify({ ok, status, body }))
}