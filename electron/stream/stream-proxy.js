// 统一本地流代理模块（可移植、不依赖浏览器内核）
// 面向 non-Java 站点的唯一代理出口：createSession 通用会话代理，
// 提供 generic 站点（虎牙/斗鱼/YY/抖音/B站等第三方换票网关）清单预热长缓存、
// 后台预热/分片预取、分片并行/串行自适应取流、非 m3u8 流透传。
//
// Java 覆盖站点（央视频/浙江/湖北/广东/山西等）已 100% 下沉到共享 Java LocalHttpProxy，
// 其产出的 127.0.0.1/proxy.m3u8 由渲染进程直接播放（见 loader.ts isJavaLocalProxy），
// 不再进入本模块，单层代理无冗余。
//
// 网络栈：默认用 browserless/net 的 createHttpClient（Node 原生 http/https + Chrome TLS
//   指纹模拟 + 浏览器 Header 顺序），UA/Chrome 主版本号与本项目真实浏览器内核一致
//   （core/ua 的 BROWSER_UA / CHROME_MAJOR），因此无浏览器内核环境（APP）可直接移植。
//   宿主亦可经 options.fetch / options.pipeLiveStream 注入自身实现（Electron net.request）。
// 依赖仅限 Node 内置模块 + browserless/net + core/ua + stream/m3u8Purifier，无 Electron 依赖。

const http = require('http')
const https = require('https')
const { URL } = require('url')

const { BROWSER_UA, CHROME_MAJOR } = require('../core/ua')
const { purifyM3u8Playlist } = require('./m3u8Purifier')
const { tlsOptions } = require('../browserless/net/fingerprint')
const { logWarn, logVerbose } = require('../core/logger')

// generic 站点（虎牙/斗鱼等换票网关）：清单预热长缓存，覆盖一次「预热间隔 + 慢网关」往返。
const PREWARM_CACHE_TTL = 8000
// generic 站点清单后台预热间隔。
const PREWARM_INTERVAL_MS = 1500

function createStreamProxy(options) {
  options = options || {}
  const injectedFetch = options.fetch || null
  const injectedPipeLiveStream = options.pipeLiveStream || null
  let defaultClient = null

  // 统一网络出口：优先用宿主注入的 fetch（如 Electron net.request 适配器）；否则自建
  // 可移植 client（browserless/net），UA/Chrome 主版本与本项目真实内核一致，便于 APP 移植。
  function getFetch() {
    if (injectedFetch) return injectedFetch
    if (!defaultClient) {
      const { createHttpClient } = require('../browserless/net')
      defaultClient = createHttpClient({
        ua: options.ua || BROWSER_UA,
        chromeMajor: options.chromeMajor || CHROME_MAJOR,
        platform: options.platform || 'desktop',
        maxRedirects: 20,
      })
    }
    return defaultClient.fetch
  }

  // ==================== 通用会话代理（可移植，自建 HTTP 服务器） ====================
  // 会话级状态：generic 站点清单预热缓存、后台预热与分片预取、分片并行/串行自适应取流。
  // 上游拉取统一走 getFetch()（默认 browserless/net 可移植栈）。
  const streamSessions = new Map()
  let sessionServer = null
  let sessionPort = 0

  // —— 会话代理通用工具 ——
  function safeCorsOrigin(req) {
    const o = req.headers && (req.headers.origin || req.headers.Origin)
    return o || '*'
  }
  function toBase64Url(buf) {
    return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  }
  function fromBase64Url(str) {
    try {
      str = str.replace(/-/g, '+').replace(/_/g, '/')
      while (str.length % 4) str += '='
      return Buffer.from(str, 'base64')
    } catch (_) { return Buffer.alloc(0) }
  }
  function resolveUrl(baseUrl, location) {
    if (location.startsWith('http://') || location.startsWith('https://')) return location
    try { return new URL(location, baseUrl).href } catch (_) { return location }
  }
  function generateId() {
    return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10)
  }
  function extractMediaExtension(url) {
    try {
      const m = new URL(url).pathname.toLowerCase().match(/\.([a-z0-9]{2,5})$/i)
      return m ? m[1] : 'ts'
    } catch (_) { return 'ts' }
  }

  // 构造上游请求头，保持与本项目真实浏览器内核一致：UA 默认 BROWSER_UA，Referer/Origin 从
  // 目标 URL 推导（百度 CDN 特殊处理），其余自定义头透传。Host/Accept-Encoding/Cookie 交由
  // 网络栈自动补齐（browserless/net 自带 CookieJar 与浏览器化 Header 顺序/TLS 指纹）。
  function buildSessionHeaders(parsedUrl, reqHeaders) {
    const hostHeader = parsedUrl.port ? `${parsedUrl.hostname}:${parsedUrl.port}` : parsedUrl.hostname
    const origin = `${parsedUrl.protocol}//${hostHeader}`
    const explicitReferer = reqHeaders['Referer'] || reqHeaders['referer'] || ''
    const explicitOrigin = reqHeaders['Origin'] || reqHeaders['origin'] || ''
    const isBaiduCdn = /\.bdstatic\.com$/.test(parsedUrl.hostname)
    const headers = {
      'User-Agent': reqHeaders['User-Agent'] || options.ua || BROWSER_UA,
      'Accept': reqHeaders['Accept'] || '*/*',
      'Accept-Language': 'zh-CN,zh;q=0.9',
      'Referer': explicitReferer || (isBaiduCdn ? 'https://haokan.baidu.com/' : `${origin}/`),
      'Origin': explicitOrigin || (isBaiduCdn ? 'https://haokan.baidu.com' : origin),
    }
    for (const [k, v] of Object.entries(reqHeaders)) {
      const lk = k.toLowerCase()
      if (!['user-agent', 'accept', 'accept-language', 'referer', 'origin', 'host', 'accept-encoding'].includes(lk)) {
        if (v) headers[k] = v
      }
    }
    return headers
  }

  // 把 Response-like 响应（browserless/net 形状）适配为 { status, contentType, body, isPlaylist, finalUrl }。
  async function fetchToProxyResult(url, headers, timeout) {
    const startedAt = Date.now()
    const parsed = new URL(url)
    const resp = await getFetch()(url, { headers: buildSessionHeaders(parsed, headers || {}), timeout })
    if (!resp) { logWarn(`FETCH-TO-RESULT: null resp ms=${Date.now() - startedAt} url=${url.substring(0, 80)}`); return null }
    const body = Buffer.from(await resp.arrayBuffer())
    const text = body.toString('utf8')
    const h = resp.headers || {}
    const ct = typeof h.get === 'function' ? (h.get('content-type') || '') : (h['content-type'] || '')
    const isPlaylist = text.startsWith('#EXTM3U') || text.indexOf('\n#EXTM3U') >= 0
    logVerbose(`FETCH-TO-RESULT: status=${resp.status || 0} ct=${String(ct).toLowerCase()} size=${body.length} playlist=${isPlaylist} ms=${Date.now() - startedAt} url=${url.substring(0, 80)}`)
    return {
      status: resp.status || 0,
      contentType: String(ct).toLowerCase(),
      body,
      isPlaylist,
      finalUrl: resp.url || url,
    }
  }

  // 会话代理的上游取流：按 reqPath 解析目标 URL（分片 base64url / stream 清单 / 其它子资源）。
  function sessionFetch(sessionBaseUrl, sessionHeaders, reqPath, timeout) {
    let targetUrl
    if (reqPath.startsWith('seg/')) {
      const encoded = reqPath.slice(4).replace(/\.([a-z0-9]{2,5})$/i, '')
      try { targetUrl = fromBase64Url(encoded).toString('utf8') } catch (_) {}
      if (!targetUrl || !/^https?:\/\//i.test(targetUrl)) return Promise.reject(new Error('bad segment URL'))
    } else if (reqPath === 'stream') {
      targetUrl = sessionBaseUrl
    } else {
      targetUrl = sessionBaseUrl.replace(/\/?$/, '/') + reqPath.replace(/^\//, '')
    }
    return fetchToProxyResult(targetUrl, sessionHeaders, timeout)
  }

  function decodeSegmentUrl(reqPath) {
    if (!reqPath || !reqPath.startsWith('seg/')) return null
    const encoded = reqPath.slice(4).replace(/\.([a-z0-9]{2,5})$/i, '')
    try {
      const url = fromBase64Url(encoded).toString('utf8')
      return /^https?:\/\//i.test(url) ? url : null
    } catch (_) { return null }
  }
  function extractSegmentHost(reqPath) {
    const url = decodeSegmentUrl(reqPath)
    if (!url) return null
    try { return new URL(url).hostname.toLowerCase() } catch (_) { return null }
  }
  function buildSegmentProxyUrl(sessionId, targetUrl) {
    const encoded = toBase64Url(Buffer.from(targetUrl))
    const ext = extractMediaExtension(targetUrl)
    return `http://127.0.0.1:${sessionPort}/session/${sessionId}/seg/${encoded}.${ext}`
  }

  // generic 站点：所有分片完整编码为本地代理 /seg/ 地址，由代理层统一透传，
  // 规避渲染进程跨域与禁止头限制（Referer/Origin/UA 由代理注入）。
  function rewritePlaylistUrls(playlistContent, sessionId, baseUrl) {
    const result = []
    for (const line of playlistContent.split('\n')) {
      const trimmed = line.trim()
      if (trimmed.startsWith('#') || trimmed === '') { result.push(line); continue }
      const segUrl = /^https?:\/\//i.test(trimmed) ? trimmed : resolveUrl(baseUrl, trimmed)
      result.push(buildSegmentProxyUrl(sessionId, segUrl))
    }
    return result.join('\n')
  }

  function extractSegmentUrls(playlistContent, baseUrl) {
    const urls = []
    for (const line of playlistContent.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('#')) continue
      if (/^https?:\/\//i.test(trimmed)) urls.push(trimmed)
      else urls.push(resolveUrl(baseUrl, trimmed))
    }
    return urls
  }

  // generic 站点分片预取：清单刷新/预热成功后，后台预取新分片到本地缓存，hls.js 请求分片时秒回。
  function prefetchSegmentsForSession(session, sessionId, playlistText, baseUrl) {
    if (!session.active || !streamSessions.has(sessionId)) return
    if (session.segPrefetchInFlight) return
    const segUrls = extractSegmentUrls(playlistText, baseUrl)
    if (!segUrls.length) return
    const newUrls = segUrls.filter(u => !session.segPrefetchCache.has(u))
    if (!newUrls.length) return
    session.segPrefetchInFlight = (async () => {
      try {
        const CONCURRENCY = 4
        let idx = 0
        const worker = async () => {
          while (idx < newUrls.length && session.active) {
            const url = newUrls[idx++]
            try {
              const r = await fetchToProxyResult(url, session.headers, 20)
              if (!session.active || !streamSessions.has(sessionId)) return
              if (r && r.status < 400 && r.body && r.body.length) {
                session.segPrefetchCache.set(url, {
                  body: r.body,
                  contentType: r.contentType || 'application/octet-stream',
                  status: r.status || 200,
                  fetchedAt: Date.now(),
                })
              }
            } catch (_) { /* 预取失败静默，分片请求到来时走正常拉取兜底 */ }
          }
        }
        await Promise.all(Array.from({ length: Math.min(CONCURRENCY, newUrls.length) }, worker))
        for (const key of session.segPrefetchCache.keys()) {
          if (!segUrls.includes(key)) session.segPrefetchCache.delete(key)
        }
      } finally {
        session.segPrefetchInFlight = null
      }
    })()
  }

  // generic 站点清单后台预热：持续拉新清单并更新缓存，让 hls.js 清单刷新命中缓存而非同步等慢网关。
  function ensureSessionPrewarm(session, sessionId) {
    if (session.prewarmRunning) return
    session.prewarmRunning = true
    const tick = () => {
      if (!session.active || !streamSessions.has(sessionId)) { session.prewarmRunning = false; return }
      if (session.prewarmInFlight) { session.prewarmTimer = setTimeout(tick, PREWARM_INTERVAL_MS); return }
      session.prewarmInFlight = (async () => {
        try {
          const r = await sessionFetch(session.baseUrl, session.headers, 'stream', 20)
          if (!session.active || !streamSessions.has(sessionId)) return
          if (r && r.isPlaylist && r.status < 400) {
            const playlistBaseUrl = r.finalUrl || session.baseUrl
            const rawBody = r.body.toString('utf8')
            const purifiedBody = purifyM3u8Playlist(playlistBaseUrl, rawBody)
            const rewrittenBody = rewritePlaylistUrls(purifiedBody || rawBody, sessionId, playlistBaseUrl)
            session.playlistCache = { body: rewrittenBody, fetchedAt: Date.now(), baseUrl: playlistBaseUrl }
            prefetchSegmentsForSession(session, sessionId, purifiedBody || rawBody, playlistBaseUrl)
            if (r.finalUrl && r.finalUrl !== session.baseUrl) { session.baseUrl = r.finalUrl; session.detectedFormat = 'm3u8' }
          }
        } catch (_) { /* 预热失败静默，下一轮重试；失败不破坏现有缓存 */ } finally {
          session.prewarmInFlight = null
          if (session.active && streamSessions.has(sessionId)) session.prewarmTimer = setTimeout(tick, PREWARM_INTERVAL_MS)
          else session.prewarmRunning = false
        }
      })()
    }
    session.prewarmTimer = setTimeout(tick, PREWARM_INTERVAL_MS)
  }

  // 会话级上游请求串行队列：generic 站点分片/清单请求串行，避免慢网关往返竞态。
  function enqueueUpstream(session, task) {
    const prev = session.upstreamChain || Promise.resolve()
    const run = prev.then(() => task())
    session.upstreamChain = run.then(() => undefined, () => undefined)
    return run
  }

  // 分片域名取流模式：并行是常态；仅 429/5xx 限流时临时降串行，带冷却时间戳，到期自动恢复并行。
  const SERIAL_COOLDOWN_MS = 15000
  const segmentFetchMode = new Map() // hostname -> { mode: 'serial', until: timestamp }

  // 分片取流错误分类（对齐浏览器稳定播放策略）：
  //   - 403：鉴权首请求常态（首请求 403、重试放行），只重试一次、不降串行；
  //   - 429/5xx：CDN 连接数限流/服务过载，临时降串行，冷却窗口过后自动恢复并行；
  //   - 404：分片过期，不重试、不降串行。
  function isRateLimited(result) {
    if (!result) return false
    const s = result.status || 200
    return s === 429 || s >= 500
  }
  function shouldRetryOnce(result) {
    return !result || (result.status === 403)
  }

  async function fetchSegmentAdaptive(session, runSegFetch, segHost) {
    const now = Date.now()
    const rec = segHost ? segmentFetchMode.get(segHost) : null
    if (rec && rec.mode === 'serial' && now < rec.until) return enqueueUpstream(session, runSegFetch)
    if (rec) segmentFetchMode.delete(segHost)
    const result = await runSegFetch()
    if (shouldRetryOnce(result)) return enqueueUpstream(session, runSegFetch)
    if (isRateLimited(result)) {
      if (segHost) segmentFetchMode.set(segHost, { mode: 'serial', until: now + SERIAL_COOLDOWN_MS })
      return enqueueUpstream(session, runSegFetch)
    }
    return result
  }

  // 非 m3u8 直播流（TS/FLV/MP4 等）透传：宿主可注入 Chromium 管道；默认用 Node 原生栈流式转发。
  function pipeLiveStream(clientReq, clientRes, targetUrl, headers) {
    if (injectedPipeLiveStream) { injectedPipeLiveStream(clientReq, clientRes, targetUrl, headers); return }
    try {
      const parsed = new URL(targetUrl)
      const lib = parsed.protocol === 'https:' ? https : http
      const reqHeaders = buildSessionHeaders(parsed, headers || {})
      // 点播流时间跳转（Range）：转发客户端 Range 到上游，回传 206 的 Content-Range / Accept-Ranges
      const clientRange = clientReq.headers['range'] || clientReq.headers['Range'] || ''
      if (clientRange) reqHeaders['Range'] = clientRange
      const upstream = lib.request({
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path: parsed.pathname + parsed.search,
        method: clientReq.method || 'GET',
        headers: reqHeaders,
        agent: false,
        // 浏览器 TLS 指纹近似（JA3），避免裸 Node 透传流被上游 CDN 在握手阶段拦截。
        ...(parsed.protocol === 'https:' ? tlsOptions() : {}),
      }, (upRes) => {
        const respHeaders = {
          'Content-Type': upRes.headers['content-type'] || 'application/octet-stream',
          'Access-Control-Allow-Origin': safeCorsOrigin(clientReq),
          'Cache-Control': 'no-cache',
        }
        const contentRange = upRes.headers['content-range']
        if (contentRange) respHeaders['Content-Range'] = contentRange
        const acceptRanges = upRes.headers['accept-ranges']
        if (acceptRanges) respHeaders['Accept-Ranges'] = acceptRanges
        clientRes.writeHead(upRes.statusCode || 200, respHeaders)
        upRes.pipe(clientRes)
      })
      upstream.on('error', () => {
        if (!clientRes.headersSent) clientRes.writeHead(502, { 'Access-Control-Allow-Origin': safeCorsOrigin(clientReq) })
        clientRes.end()
      })
      clientReq.pipe(upstream)
    } catch (_) {
      if (!clientRes.headersSent) clientRes.writeHead(502, { 'Access-Control-Allow-Origin': safeCorsOrigin(clientReq) })
      clientRes.end()
    }
  }

  // 处理 /stream 播放列表请求：预热长缓存吸收重复拉取；失败退回最后缓存。
  async function handleStreamRequest(clientReq, clientRes, session, sessionId) {
    const now = Date.now()
    const cache = session.playlistCache
    // baseUrl 与缓存不一致时（重定向换票后）强制走缓存未命中路径重新拉取，避免返回旧清单。
    const cacheMatchesBase = !cache || !cache.baseUrl || !session.baseUrl || cache.baseUrl === session.baseUrl
    if (cache && cache.body && cacheMatchesBase && (now - cache.fetchedAt) < PREWARM_CACHE_TTL) {
      logVerbose(`STREAM-REQ: CACHE-HIT sid=${sessionId} age=${now - cache.fetchedAt}ms`)
      clientRes.writeHead(200, {
        'Content-Type': 'application/vnd.apple.mpegurl',
        'Access-Control-Allow-Origin': safeCorsOrigin(clientReq),
        'Cache-Control': 'no-cache',
        'Content-Length': Buffer.byteLength(cache.body),
      })
      clientRes.end(cache.body)
      return
    }
    logVerbose(`STREAM-REQ: CACHE-MISS sid=${sessionId} url=${(session.baseUrl || '').substring(0, 80)}`)
    const fetchPlaylist = async (baseUrl, headers) => {
      try {
        return await enqueueUpstream(session, () => sessionFetch(baseUrl, headers, 'stream', 20))
      } catch (_) { return null }
    }

    let result = await fetchPlaylist(session.baseUrl, session.headers)
    if (!result || result.status >= 400) {
      logWarn(`STREAM-REQ: FAIL status=${result ? result.status : 'null'} hasCache=${!!(cache && cache.body)} sid=${sessionId}`)
      if (cache && cache.body) {
        clientRes.writeHead(200, {
          'Content-Type': 'application/vnd.apple.mpegurl',
          'Access-Control-Allow-Origin': safeCorsOrigin(clientReq),
          'Cache-Control': 'no-cache',
          'Content-Length': Buffer.byteLength(cache.body),
        })
        clientRes.end(cache.body)
        return
      }
      if (!clientRes.headersSent) {
        clientRes.writeHead(502, { 'Access-Control-Allow-Origin': safeCorsOrigin(clientReq) })
        clientRes.end('playlist unavailable')
      }
      return
    }

    if (result.isPlaylist) {
      const playlistBaseUrl = result.finalUrl || session.baseUrl
      const rawBody = result.body.toString('utf8')
      const purifiedBody = purifyM3u8Playlist(playlistBaseUrl, rawBody)
      const bodyToRewrite = purifiedBody || rawBody
      const rewrittenBody = rewritePlaylistUrls(bodyToRewrite, sessionId, playlistBaseUrl)
      if (result.finalUrl && result.finalUrl !== session.baseUrl) {
        session.baseUrl = result.finalUrl
        session.detectedFormat = 'm3u8'
      }
      session.playlistCache = { body: rewrittenBody, fetchedAt: Date.now(), baseUrl: playlistBaseUrl }
      logVerbose(`STREAM-REQ: OK playlist size=${Buffer.byteLength(rewrittenBody)} sid=${sessionId}`)
      ensureSessionPrewarm(session, sessionId)
      prefetchSegmentsForSession(session, sessionId, purifiedBody || rawBody, playlistBaseUrl)
      clientRes.writeHead(result.status || 200, {
        'Content-Type': 'application/vnd.apple.mpegurl',
        'Access-Control-Allow-Origin': safeCorsOrigin(clientReq),
        'Cache-Control': 'no-cache',
        'Content-Length': Buffer.byteLength(rewrittenBody),
      })
      clientRes.end(rewrittenBody)
    } else {
      clientRes.writeHead(result.status || 200, {
        'Content-Type': result.contentType || 'application/octet-stream',
        'Access-Control-Allow-Origin': safeCorsOrigin(clientReq),
        'Cache-Control': 'no-cache',
        'Content-Length': result.body.length,
      })
      clientRes.end(result.body)
    }
  }

  function ensureSessionServer() {
    if (sessionServer) return Promise.resolve()
    return new Promise((resolve, reject) => {
      sessionServer = http.createServer((clientReq, clientRes) => {
        if (clientReq.socket) clientReq.socket.setNoDelay(true)
        const urlPath = clientReq.url || ''
        const match = urlPath.match(/^\/session\/([^/]+)\/(.+)$/)
        if (!match) { clientRes.writeHead(404, { 'Access-Control-Allow-Origin': safeCorsOrigin(clientReq) }); clientRes.end('not found'); return }
        const sessionId = match[1]
        const reqPath = match[2]
        const session = streamSessions.get(sessionId)
        if (!session || !session.active) { clientRes.writeHead(404, { 'Access-Control-Allow-Origin': safeCorsOrigin(clientReq) }); clientRes.end('session gone'); return }
        if (clientReq.method === 'OPTIONS') {
          clientRes.writeHead(204, {
            'Access-Control-Allow-Origin': safeCorsOrigin(clientReq),
            'Access-Control-Allow-Methods': 'GET, OPTIONS',
            'Access-Control-Allow-Headers': '*',
          })
          clientRes.end()
          return
        }
        if (session.detectedFormat && session.detectedFormat !== 'm3u8' && reqPath === 'stream') {
          pipeLiveStream(clientReq, clientRes, session.baseUrl, session.headers)
          return
        }
        if (reqPath === 'stream') {
          handleStreamRequest(clientReq, clientRes, session, sessionId).catch(() => {
            if (!session.active || !streamSessions.has(sessionId)) return
            if (!clientRes.headersSent) { clientRes.writeHead(502, { 'Access-Control-Allow-Origin': safeCorsOrigin(clientReq) }); clientRes.end('stream error') }
          })
          return
        }
        // 分片 / 其它子资源：直接透传（分片地址已在播放列表里改写为 /seg/...）。
        let clientAborted = false
        clientRes.on('close', () => { if (!clientRes.writableEnded) clientAborted = true })
        const segUrl = decodeSegmentUrl(reqPath)
        const runSegFetch = () => {
          if (clientAborted || !session.active) return Promise.resolve({ skipped: true })
          if (segUrl) {
            const cached = session.segPrefetchCache.get(segUrl)
            if (cached) return Promise.resolve({ status: cached.status, contentType: cached.contentType, body: cached.body, isPlaylist: false, finalUrl: segUrl })
          }
          return sessionFetch(session.baseUrl, session.headers, reqPath, 20)
        }
        const segHost = extractSegmentHost(reqPath)
        fetchSegmentAdaptive(session, runSegFetch, segHost).then(result => {
          if (!session.active || !streamSessions.has(sessionId)) return
          if (!result || result.skipped || clientAborted) return
          if (result.status >= 400) logWarn(`SEG-FETCH: FAIL status=${result.status} host=${segHost || '-'} reqPath=${(reqPath || '').substring(0, 60)} sid=${sessionId}`)
          // 嵌套播放列表（多级 HLS：主清单的变体行本身又是一份 m3u8）。它经 /seg/ 代理透传，
          // 若原样回传，媒体清单里的相对 .ts 分片会按本地代理 /seg/ 目录去解析，变成无效
          // 地址导致分片全部 404/502。必须按嵌套清单自身 finalUrl 重新解析相对分片并改写。
          if (result.isPlaylist) {
            const nestedBaseUrl = result.finalUrl || segUrl || session.baseUrl
            let rawBody = ''
            try { rawBody = result.body.toString('utf8') } catch (_) {}
            const purifiedBody = purifyM3u8Playlist(nestedBaseUrl, rawBody)
            const bodyToRewrite = purifiedBody || rawBody
            const rewrittenBody = rewritePlaylistUrls(bodyToRewrite, sessionId, nestedBaseUrl)
            clientRes.writeHead(result.status || 200, {
              'Content-Type': 'application/vnd.apple.mpegurl',
              'Access-Control-Allow-Origin': safeCorsOrigin(clientReq),
              'Cache-Control': 'no-cache',
              'Content-Length': Buffer.byteLength(rewrittenBody),
            })
            clientRes.end(rewrittenBody)
            return
          }
          clientRes.writeHead(result.status || 200, {
            'Content-Type': result.contentType || 'application/octet-stream',
            'Access-Control-Allow-Origin': safeCorsOrigin(clientReq),
            'Cache-Control': 'no-cache',
            'Content-Length': result.body.length,
          })
          clientRes.end(result.body)
        }).catch((e) => {
          if (clientAborted) return
          if (!session.active || !streamSessions.has(sessionId)) return
          logWarn(`SEG-FETCH-ERR sid=${sessionId} reqPath=${(reqPath || '').substring(0, 60)} err=${e && e.message ? e.message : String(e)}`)
          if (!clientRes.headersSent) { clientRes.writeHead(502, { 'Access-Control-Allow-Origin': safeCorsOrigin(clientReq) }); clientRes.end('fetch error') }
        })
      })
      sessionServer.on('error', reject)
      sessionServer.listen(0, '127.0.0.1', () => { sessionPort = sessionServer.address().port; resolve() })
    })
  }

  // 活动代理会话数量上限：每个会话都持有预热定时器与分片预取缓存。
  // 正常使用（切频道会 closeSession）远达不到该值；上限用于兜住「渲染进程异常
  // 未关闭旧会话」或「渲染进程被攻破后无限创建会话」造成的资源泄漏。
  const MAX_STREAM_SESSIONS = 20

  async function createSession(baseUrl, headers, detectedFormat) {
    await ensureSessionServer()
    // 达到上限时先淘汰最旧会话（Map 保持插入顺序），释放其定时器与缓存，
    // 保证新会话总能创建成功，同时把总量钉在上限内。
    if (streamSessions.size >= MAX_STREAM_SESSIONS) {
      const oldestId = streamSessions.keys().next().value
      if (oldestId) {
        logWarn(`STREAM-PROXY: 会话数达上限 ${MAX_STREAM_SESSIONS}，淘汰最旧会话 ${oldestId}`)
        closeSession(oldestId)
      }
    }
    const sessionId = generateId()
    const session = {
      active: true,
      baseUrl,
      headers: headers || {},
      detectedFormat: detectedFormat || null,
      playlistCache: null, // { body, fetchedAt, baseUrl }：已改写的播放列表预热缓存
      upstreamChain: Promise.resolve(), // 上游请求串行队列
      prewarmTimer: null, // 清单后台预热定时器
      prewarmRunning: false, // 预热循环是否已启动
      prewarmInFlight: null, // 在飞的预热 Promise（单飞）
      segPrefetchCache: new Map(), // 分片预取缓存
      segPrefetchInFlight: null, // 在飞的分片预取 Promise（单飞）
    }
    streamSessions.set(sessionId, session)
    return { sessionId, proxyUrl: `http://127.0.0.1:${sessionPort}/session/${sessionId}/stream`, port: sessionPort }
  }

  function closeSession(sessionId) {
    const session = streamSessions.get(sessionId)
    if (!session) return
    session.active = false
    if (session.prewarmTimer) { clearTimeout(session.prewarmTimer); session.prewarmTimer = null }
    session.prewarmRunning = false
    if (session.segPrefetchCache) session.segPrefetchCache.clear()
    streamSessions.delete(sessionId)
  }

  // 直播流分片播放完毕清理：删除指定分片在预取缓存中的副本。
  // 仅 m3u8 直播流命中 segPrefetchCache（点播流 / 非 m3u8 透传流 / Java LocalHttpProxy
  // 直连流不进入该缓存，自然无缓存可清）。segUrl 通常是播放列表里已改写的本地代理地址
  // （http://127.0.0.1:port/session/xxx/seg/...），解码回原始上游分片 URL 后删除对应缓存项，
  // 让已播放分片的内存立即释放，避免直播长时间播放时预取缓存无限堆积。
  // 点播流不调用本接口：点播需支持时间线回跳回看，保留预取缓存可让回跳命中缓存秒回。
  function purgeSegment(sessionId, segUrl) {
    const session = streamSessions.get(sessionId)
    if (!session || !session.active || !session.segPrefetchCache) return false
    if (!segUrl || typeof segUrl !== 'string') return false

    // 本地代理 /session/xxx/seg/... 地址 → 解析回原始上游分片 URL
    let targetUrl = null
    try {
      const u = new URL(segUrl)
      const m = u.pathname.match(/^\/session\/[^/]+\/seg\/(.+)$/)
      if (m && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')) {
        targetUrl = decodeSegmentUrl('seg/' + m[1])
      } else if (/^https?:\/\//i.test(segUrl)) {
        // 直连 CDN 分片地址（非代理）直接作为缓存键删除
        targetUrl = segUrl
      }
    } catch (_) { /* 非标准 URL 忽略 */ }
    if (!targetUrl) return false

    const deleted = session.segPrefetchCache.delete(targetUrl)
    if (deleted) logVerbose(`SEG-PURGE: 已清理已播放分片 sid=${sessionId} url=${targetUrl.substring(0, 80)}`)
    return deleted
  }

  // 应用退出清理：一次性关闭全部活动会话，释放定时器与预取缓存。
  function closeAllSessions() {
    for (const sessionId of Array.from(streamSessions.keys())) {
      closeSession(sessionId)
    }
  }

  return {
    createSession,
    closeSession,
    closeAllSessions,
    purgeSegment,
  }
}

module.exports = { createStreamProxy }