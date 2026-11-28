// browserless/hbtv-browser.js —— 湖北长江云「换票 + 拉清单」会话（非浏览器内核）。
// 用 browserless/net 的 Chrome 指纹模拟 HTTP 客户端（Node 原生 http/https + 保序 Header +
// TLS 近似 + Cookie Jar）替代隐藏 BrowserWindow，在纯 Node 网络栈上完成
// 「读 client-id → 换防盗链票 → 重试 3 次拉取 m3u8」全链路，无任何 Electron 依赖。
// 对外保持 initHbtvBrowser / closeHbtvBrowser / fetchHbtvManifestViaBrowser 接口不变。
const { logWarn } = require('../core/logger')
const { createHttpClient } = require('./net')
const { BROWSER_UA, CHROME_MAJOR } = require('../core/ua')

const HBTV_PAGE_ORIGIN = 'https://news.hbtv.com.cn'
const HBTV_PAGE_URL = 'https://news.hbtv.com.cn/app/tv/431'
const HBTV_REFERER = 'https://news.hbtv.com.cn/' // 站内入口 Referer（官网首页），与 sites/hbtv.js 一致

// 长江云防盗链的「会话激活」WebSocket：官网页面 JS 会建立 wss://remote-wa.cjyun.org.cn/liveweb
// 并周期上报 {client_id, aa_look, client_token} 心跳。只有完成心跳激活的 client-id，
// 其 /ajax/get_cdn_leech 换得的播放地址才能通过 CDN 源站校验——缺失则清单固定 403。
// （参考 YSPlayer1.5 HbtvParser/HbtvWebSocket 的正确实现）
const HBTV_WS_URL = 'wss://remote-wa.cjyun.org.cn/liveweb'
const HBTV_HEARTBEAT_INTERVAL_MS = 10000

let _injectedHttp = null

function initHbtvBrowser(deps) {
  if (deps && deps.http) _injectedHttp = deps.http
}

let hbtvSession = null
let hbtvSessionOpening = null

function createSessionClient() {
  return createHttpClient({
    ua: BROWSER_UA,
    chromeMajor: CHROME_MAJOR,
    maxRedirects: 10,
  })
}

// 从网页源码兜底提取 client-id：覆盖站点用 JS 写 cookie（document.cookie='client-id=…'）
// 而非 Set-Cookie 响应头下发的情形。
function extractClientIdFromText(text) {
  const m = /client-id\s*[=:]\s*["']?([A-Za-z0-9._-]{6,})/i.exec(String(text || ''))
  return m ? m[1] : ''
}

// 建立 wss://remote-wa.cjyun.org.cn/liveweb 连接并上报一次心跳，激活当前 client-id 会话。
// 只有激活成功的 client-id 换出的票才能通过 CDN 校验（缺失则清单固定 403）。
function activateHeartbeat(http, payload) {
  return new Promise((resolve) => {
    let ws
    try {
      ws = http.ws(HBTV_WS_URL, {
        headers: { 'Origin': HBTV_PAGE_ORIGIN, 'User-Agent': BROWSER_UA },
      })
    } catch (e) {
      logWarn(`HBTV-BROWSER: ws construct failed: ${e && e.message}`)
      resolve(null)
      return
    }
    let settled = false
    const done = (ok) => { if (!settled) { settled = true; resolve(ok) } }
    ws.addEventListener('open', () => {
      try { ws.send(payload) } catch (e) { logWarn(`HBTV-BROWSER: ws send failed: ${e && e.message}`) }
      done(ws)
    })
    ws.addEventListener('error', () => done(null))
    ws.addEventListener('close', () => { if (!settled) done(null) })
    setTimeout(() => done(null), 8000)
  })
}

// 周期心跳：维持会话激活；连接断开后自动重连。与官网页面 JS 的行为对齐。
function startHeartbeat(session) {
  if (!session || session.heartbeatTimer) return
  session.heartbeatTimer = setInterval(() => {
    const ws = session.ws
    if (!ws || ws.readyState !== 1) {
      activateHeartbeat(session.http, session.heartbeatPayload).then((nw) => {
        if (nw) session.ws = nw
      })
      return
    }
    try { ws.send(session.heartbeatPayload) } catch (_) {}
  }, HBTV_HEARTBEAT_INTERVAL_MS)
  if (session.heartbeatTimer.unref) session.heartbeatTimer.unref()
}

async function establishSession() {
  const http = _injectedHttp || createSessionClient()
  const pageResp = await http.fetch(HBTV_PAGE_URL, {
    headers: { 'Referer': HBTV_REFERER },
  })
  // 优先取 Cookie Jar 已捕获的 client-id（Set-Cookie 下发），缺失再回退页面源码。
  const cookieStr = http.getCookieString(HBTV_PAGE_URL) || ''
  const cookiePair = cookieStr.split('; ').find((item) => item.startsWith('client-id='))
  let clientId = cookiePair ? cookiePair.split('=').slice(1).join('=') || '' : ''
  if (!clientId && pageResp && pageResp.ok) {
    clientId = extractClientIdFromText(await pageResp.text())
  }
  if (!clientId) {
    logWarn('HBTV-BROWSER: no anonymous client-id from site, discarding session')
    throw new Error('HBTV-BROWSER: no anonymous client-id from site')
  }
  // WebSocket 心跳激活所需：aa-look / client-token 均由官网随 Cookie 下发。
  const allCookies = (http.cookieJar && http.cookieJar.getAll) ? http.cookieJar.getAll() : []
  const aaLook = (allCookies.find((c) => c.name === 'aa-look') || {}).value || ''
  const clientToken = (allCookies.find((c) => c.name === 'client-token') || {}).value || ''
  const heartbeatPayload = JSON.stringify({ client_id: clientId, aa_look: aaLook, client_token: clientToken })
  // 激活会话：缺失这一步，后续换出的票会被 CDN 固定 403。
  const ws = await activateHeartbeat(http, heartbeatPayload)
  if (!ws) {
    logWarn('HBTV-BROWSER: ws activation failed, discarding session')
    throw new Error('HBTV-BROWSER: ws activation failed')
  }
  return { http, clientId, ws, heartbeatPayload }
}

function ensureHbtvBrowser() {
  if (hbtvSession) return Promise.resolve(hbtvSession)
  if (hbtvSessionOpening) return hbtvSessionOpening
  hbtvSessionOpening = establishSession()
    .then((session) => {
      hbtvSession = session
      startHeartbeat(session)
      return session
    })
    .catch((e) => {
      hbtvSession = null
      throw e
    })
    .finally(() => {
      hbtvSessionOpening = null
    })
  return hbtvSessionOpening
}

function closeHbtvBrowser() {
  if (hbtvSessionOpening) hbtvSessionOpening.catch(() => {})
  if (hbtvSession) {
    if (hbtvSession.heartbeatTimer) { clearInterval(hbtvSession.heartbeatTimer); hbtvSession.heartbeatTimer = null }
    if (hbtvSession.ws) { try { hbtvSession.ws.close() } catch (_) {} hbtvSession.ws = null }
    try { hbtvSession.http.clearCookies() } catch (_) {}
  }
  hbtvSession = null
  hbtvSessionOpening = null
}

// 完整取流链路：抓页建立会话 → WebSocket 心跳激活 → 换票 → 拉清单，
// 全部复用同一 http 客户端（同一 Cookie Jar）内连续发起，与站点官方页面内的执行链路逐行对齐。
async function fetchHbtvManifestViaBrowser(rawUrl) {
  let session
  try {
    session = await ensureHbtvBrowser()
  } catch (e) {
    logWarn(`HBTV-BROWSER: session init failed: ${e && e.message}`)
    return { status: 0, text: '', url: '' }
  }

  let ticketUrl = ''
  let lastStatus = 0
  try {
    const ticketResp = await session.http.fetch(
      `${HBTV_PAGE_ORIGIN}/ajax/get_cdn_leech?url=${encodeURIComponent(rawUrl)}&client-id=${encodeURIComponent(session.clientId)}`,
      { headers: { 'X-Requested-With': 'XMLHttpRequest', 'Referer': HBTV_PAGE_URL } },
    )
    const ticket = await ticketResp.json()
    if (!ticket || !ticket.state || typeof ticket.data !== 'string' || !ticket.data) {
      return {
        status: ticketResp.status,
        text: '',
        url: '',
        reason: (ticket && ticket.message) ? ticket.message : '防盗链接口没有返回播放地址',
      }
    }
    ticketUrl = ticket.data
  } catch (e) {
    return { status: 0, text: '', url: '', reason: '防盗链接口请求失败: ' + (e && e.message ? e.message : String(e)) }
  }

  // 会话已通过 WebSocket 心跳激活，清单应正常放行；保留重试兜底 CDN 偶发抖动。
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await session.http.fetch(ticketUrl, {
        headers: {
          'Referer': HBTV_REFERER,
          'Origin': HBTV_PAGE_ORIGIN,
          'Accept': 'application/vnd.apple.mpegurl, */*',
        },
      })
      const text = await r.text()
      lastStatus = r.status
      if (r.ok && text.trimStart().startsWith('#EXTM3U')) {
        return { status: r.status, text, url: r.url || ticketUrl }
      }
    } catch (_) {}
  }
  return { status: lastStatus || 0, text: '', url: ticketUrl }
}

module.exports = { initHbtvBrowser, ensureHbtvBrowser, closeHbtvBrowser, fetchHbtvManifestViaBrowser }