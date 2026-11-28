const http = require('http')
const https = require('https')
const { logError, logWarn, logVerbose } = require('../core/logger')
const { safeCorsOrigin } = require('../core/cors')
const { buildReqHeaders, getIpFamily, resolveUrl, ALLOW_INSECURE_TLS } = require('../network/net-fetch')
const { tlsOptions } = require('../browserless/net/fingerprint')
const { extractSetCookieHeaders, parseSetCookie } = require('../core/cookies')

let _net = null
let _httpKeepAliveAgent = null
let _httpsKeepAliveAgent = null
let _proxyFetchHeaderInjections = null

// 直播短流续接参数：上游 CDN 推送几秒数据就主动断开 TCP，必须在代理层原地重连上游，
// 保持对客户端（播放器）的响应连接全程打开，避免播放器收到 end-of-stream 触发 ended。
const LIVE_RECONNECT_BASE_MS = 250
const LIVE_RECONNECT_MAX_MS = 2000
const LIVE_RECONNECT_MAX_STREAK = 8

function initStreamPipe(deps) {
  if (deps.net) _net = deps.net
  if (deps.httpKeepAliveAgent) _httpKeepAliveAgent = deps.httpKeepAliveAgent
  if (deps.httpsKeepAliveAgent) _httpsKeepAliveAgent = deps.httpsKeepAliveAgent
  if (deps.proxyFetchHeaderInjections) _proxyFetchHeaderInjections = deps.proxyFetchHeaderInjections
}

// 直播流「代理持续拉流」状态机：客户端连接存活期间，上游断开/失败时自动重连；
// 仅在收到数据时清零失败计数，保证健康直播源可无限续接、真正死源触发熔断。
function createLiveStreamWatch(clientReq, clientRes) {
  let closed = false
  let failureStreak = 0
  let abortCurrent = null

  const isClosed = () => closed || clientRes.writableEnded || clientRes.destroyed

  const onClientGone = () => {
    closed = true
    if (abortCurrent) { try { abortCurrent() } catch (_) {} }
  }
  clientReq.on('close', onClientGone)
  clientRes.on('close', onClientGone)

  function schedule(retry) {
    if (isClosed()) return
    const delay = Math.min(LIVE_RECONNECT_BASE_MS * failureStreak, LIVE_RECONNECT_MAX_MS)
    setTimeout(() => { if (!isClosed()) retry() }, delay)
  }

  function watch(upRes, hasContentLength, retry) {
    let settled = false
    upRes.on('data', () => { failureStreak = 0 })

    const finish = () => {
      if (settled) return
      settled = true
      try { upRes.unpipe(clientRes) } catch (_) {}
      if (isClosed()) return
      // 定长内容（如 mp4 点播/长视频）播完即止，保持原有行为。
      if (hasContentLength) {
        try { clientRes.end() } catch (_) {}
        return
      }
      failureStreak++
      if (failureStreak > LIVE_RECONNECT_MAX_STREAK) {
        logWarn(`STREAM-PIPE: 连续 ${failureStreak} 次上游断流无数据，熔断终止`)
        try { clientRes.end() } catch (_) {}
        return
      }
      logVerbose(`STREAM-PIPE: 上游断流（直播），${failureStreak} 次后重连 url=${(clientReq.url || '').substring(0, 80)}`)
      schedule(retry)
    }

    upRes.on('end', finish)
    upRes.on('close', finish)
    upRes.on('error', finish)
    upRes.on('aborted', finish)
  }

  function onConnectError(retry, errMsg) {
    failureStreak++
    if (isClosed()) return
    if (failureStreak > LIVE_RECONNECT_MAX_STREAK) {
      if (clientRes.headersSent) {
        try { clientRes.end() } catch (_) {}
      } else {
        try {
          clientRes.writeHead(502, { 'Access-Control-Allow-Origin': safeCorsOrigin(clientReq) })
          clientRes.end(errMsg || 'upstream error')
        } catch (_) {}
      }
      return
    }
    schedule(retry)
  }

  return { isClosed, setAbort: (fn) => { abortCurrent = fn }, watch, onConnectError }
}

function pipeLiveStreamNode(clientReq, clientRes, targetUrl, sessionHeaders, redirectsLeft) {
  logVerbose(`STREAM-PIPE: start url=${targetUrl.substring(0, 80)} redirectsLeft=${redirectsLeft}`)
  if (redirectsLeft <= 0) {
    if (!clientRes.headersSent) { clientRes.writeHead(502, { 'Access-Control-Allow-Origin': safeCorsOrigin(clientReq) }); clientRes.end('too many redirects') }
    return
  }
  if (!/^https?:\/\//i.test(targetUrl)) {
    if (!clientRes.headersSent) { clientRes.writeHead(400, { 'Access-Control-Allow-Origin': safeCorsOrigin(clientReq) }); clientRes.end('bad url') }
    return
  }

  const live = createLiveStreamWatch(clientReq, clientRes)
  // 播放器（mpegts.js/dash.js/<video>）点播流时间跳转会带 Range 请求头，
  // 代理层需原样转发给上游 CDN 并回传 206/Content-Range，点播 seek 才能生效。
  const clientRange = clientReq.headers['range'] || clientReq.headers['Range'] || ''

  function open(url, headers, left) {
    if (left <= 0) {
      if (!clientRes.headersSent) { clientRes.writeHead(502, { 'Access-Control-Allow-Origin': safeCorsOrigin(clientReq) }); clientRes.end('too many redirects') }
      return
    }
    if (!/^https?:\/\//i.test(url)) {
      if (!clientRes.headersSent) { clientRes.writeHead(400, { 'Access-Control-Allow-Origin': safeCorsOrigin(clientReq) }); clientRes.end('bad url') }
      return
    }

    let parsed
    try { parsed = new URL(url) } catch (_) {
      if (!clientRes.headersSent) { clientRes.writeHead(400, { 'Access-Control-Allow-Origin': safeCorsOrigin(clientReq) }); clientRes.end('bad url') }
      return
    }

    const sendHeaders = buildReqHeaders(parsed, headers)
    if (clientRange) sendHeaders['Range'] = clientRange

    const protocol = parsed.protocol === 'https:' ? https : http
    const options = {
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
      path: parsed.pathname + parsed.search,
      method: 'GET',
      headers: sendHeaders,
      timeout: 30000,
      rejectUnauthorized: !ALLOW_INSECURE_TLS,
      family: getIpFamily(parsed),
      // 浏览器 TLS 指纹近似（JA3），避免裸 Node 拉流被上游 CDN 在握手阶段拦截。
      ...(parsed.protocol === 'https:' ? tlsOptions() : {}),
      agent: parsed.protocol === 'https:' ? _httpsKeepAliveAgent : _httpKeepAliveAgent,
    }

    const req = protocol.request(options, (res) => {
      const status = res.statusCode || 200
      const loc = (res.headers['location'] || res.headers['Location'] || '')

      const setCookieData = extractSetCookieHeaders(res.headers)
      if (setCookieData) {
        try { parseSetCookie(setCookieData, parsed.href) } catch (_) {}
      }

      if (status >= 300 && status < 400 && loc) {
        res.resume()
        const nextUrl = resolveUrl(parsed.href, loc)
        return open(nextUrl, headers, left - 1)
      }

      const ct = (res.headers['content-type'] || res.headers['Content-Type'] || 'video/mp2t').toLowerCase()

      if (status >= 400 || /^(text\/html|text\/plain|application\/json|application\/xml)/.test(ct)) {
        res.resume()
        if (status === 403 && left > 1) {
          const currentReferer = sendHeaders['Referer'] || ''
          const targetOrigin = `${parsed.protocol}//${parsed.host}`
          if (currentReferer && !currentReferer.startsWith(targetOrigin)) {
            logWarn(`[STREAM-PIPE-NODE] 403 with cross-origin Referer, retry with target origin Referer`)
            const retryHeaders = { ...headers, 'Referer': `${targetOrigin}/`, 'Origin': targetOrigin }
            return open(url, retryHeaders, left - 1)
          }
        }
        if (clientRes.headersSent) {
          live.onConnectError(() => open(url, headers, left), status >= 400 ? `CDN ${status}` : `content-type ${ct}`)
        } else {
          clientRes.writeHead(status >= 400 ? status : 415, { 'Content-Type': ct, 'Access-Control-Allow-Origin': safeCorsOrigin(clientReq) })
          clientRes.end()
        }
        return
      }

      const cl = res.headers['content-length']
      const hasContentLength = !!(cl && !isNaN(Number(cl)) && Number(cl) > 0)
      const respHeaders = {
        'Content-Type': ct,
        'Access-Control-Allow-Origin': safeCorsOrigin(clientReq),
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
      }
      if (hasContentLength) respHeaders['Content-Length'] = res.headers['content-length']
      // 点播 Range 请求：回传 206 的 Content-Range / Accept-Ranges，供播放器正常 seek
      const contentRange = res.headers['content-range'] || res.headers['Content-Range']
      if (contentRange) respHeaders['Content-Range'] = contentRange
      const acceptRanges = res.headers['accept-ranges'] || res.headers['Accept-Ranges']
      if (acceptRanges) respHeaders['Accept-Ranges'] = acceptRanges
      if (!clientRes.headersSent) clientRes.writeHead(status, respHeaders)

      res.pipe(clientRes, { end: false })
      live.watch(res, hasContentLength, () => open(url, headers, left))
    })

    live.setAbort(() => { try { req.destroy() } catch (_) {} })

    let reqDone = false
    const failOnce = (msg) => {
      if (reqDone) return
      reqDone = true
      live.onConnectError(() => open(url, headers, left), msg)
    }

    req.on('error', (e) => {
      logError(`STREAM-PIPE-NODE error: ${e.message} url=${url.substring(0, 80)}`)
      failOnce(e.message)
    })
    req.on('timeout', () => {
      req.destroy()
      failOnce('timeout')
    })
    req.end()
  }

  open(targetUrl, sessionHeaders, redirectsLeft)
}

// net.request（Chromium 网络栈）流式透传 FLV/TS/MP4 直播流。
// 与 m3u8 清单/分片同栈：模拟浏览器 TLS 指纹，兼容只认浏览器栈的直播 CDN。
// 仅处理「成功建立 + 视频内容」的正常透传；403/5xx/错误内容类型/传输错误/超时
// 一律回退 pipeLiveStreamNode（Node 原生栈，内部保留 cross-origin Referer 重试），
// 保证拉流主路径与清单/分片一致地「优先 Chromium、失败回退 Node」。
function pipeLiveStreamChromium(clientReq, clientRes, targetUrl, sessionHeaders, redirectsLeft) {
  logVerbose(`STREAM-PIPE-CR: start url=${targetUrl.substring(0, 80)} redirectsLeft=${redirectsLeft}`)
  if (redirectsLeft <= 0) {
    pipeLiveStreamNode(clientReq, clientRes, targetUrl, sessionHeaders, 8)
    return
  }
  if (!/^https?:\/\//i.test(targetUrl)) {
    pipeLiveStreamNode(clientReq, clientRes, targetUrl, sessionHeaders, redirectsLeft)
    return
  }

  const live = createLiveStreamWatch(clientReq, clientRes)
  // 点播流时间跳转（Range）转发，与 Node 栈一致
  const clientRange = clientReq.headers['range'] || clientReq.headers['Range'] || ''

  function open(url, headers, left) {
    if (left <= 0) {
      pipeLiveStreamNode(clientReq, clientRes, url, headers, 8)
      return
    }
    if (!/^https?:\/\//i.test(url)) {
      pipeLiveStreamNode(clientReq, clientRes, url, headers, left)
      return
    }

    let parsed
    try { parsed = new URL(url) } catch (_) {
      pipeLiveStreamNode(clientReq, clientRes, url, headers, left)
      return
    }

    const sendHeaders = buildReqHeaders(parsed, headers)
    if (clientRange) sendHeaders['Range'] = clientRange

    const req = _net.request({ method: 'GET', url: parsed.href })

    // 与 doProxyFetch 完全一致：Host/Content-Length 是受限头必须跳过，Referer 若为
    // https-on-http 会被 Chromium 降级拦截，改经 webRequest.onBeforeSendHeaders 注入。
    const injectHeaders = {}
    for (const [key, val] of Object.entries(sendHeaders)) {
      const lk = key.toLowerCase()
      if (lk === 'host' || lk === 'content-length') continue
      if (lk === 'referer') { if (val) injectHeaders[key] = val; continue }
      try { req.setHeader(key, val) } catch (_) {}
    }
    if (Object.keys(injectHeaders).length) {
      _proxyFetchHeaderInjections.set(parsed.href, injectHeaders)
    }

    let reqDone = false
    let timeout = null

    live.setAbort(() => { try { req.abort() } catch (_) {} })

    const finishReq = () => {
      if (reqDone) return
      reqDone = true
      if (timeout) clearTimeout(timeout)
      _proxyFetchHeaderInjections.delete(parsed.href)
    }

    const fallbackToNode = (reason) => {
      if (reqDone) return
      finishReq()
      try { req.abort() } catch (_) {}
      logWarn(`STREAM-PIPE-CR: net.request 失败(${reason || 'unknown'})，回退 Node 原生栈 url=${url.substring(0, 80)}`)
      pipeLiveStreamNode(clientReq, clientRes, url, headers, left)
    }

    const failLive = (reason) => {
      if (reqDone) return
      finishReq()
      try { req.abort() } catch (_) {}
      live.onConnectError(() => open(url, headers, left), reason)
    }

    timeout = setTimeout(() => {
      _proxyFetchHeaderInjections.delete(parsed.href)
      if (clientRes.headersSent) failLive('timeout')
      else fallbackToNode('timeout')
    }, 15000)

    req.on('response', (res) => {
      _proxyFetchHeaderInjections.delete(parsed.href)
      const status = res.statusCode || 200
      const loc = (res.headers['location'] || res.headers['Location'] || '')
      const ct = (res.headers['content-type'] || res.headers['Content-Type'] || 'video/x-flv').toLowerCase()

      // 与 doProxyFetch 一致：net.request 不自动跟随重定向，手动递归。
      if ([301, 302, 303, 307, 308].includes(status) && loc) {
        finishReq()
        res.destroy()
        const nextUrl = resolveUrl(parsed.href, loc)
        return open(nextUrl, headers, left - 1)
      }

      // 403：回退 Node 栈（Node 栈带 cross-origin Referer 重试，且部分 CDN 对 Node 栈更友好）。
      if (status === 403) {
        res.resume()
        if (clientRes.headersSent) { failLive('CDN 403'); return }
        fallbackToNode('CDN 403')
        return
      }

      // 5xx / 错误内容类型（网页/JSON 拦截页）：回退 Node 栈。
      if (status >= 400 || /^(text\/html|text\/plain|application\/json|application\/xml)/.test(ct)) {
        res.resume()
        if (clientRes.headersSent) { failLive(status >= 400 ? `CDN ${status}` : `content-type ${ct}`); return }
        fallbackToNode(status >= 400 ? `CDN ${status}` : `content-type ${ct}`)
        return
      }

      // 成功建立：流式透传。已开始转发后不再回退（回退会重复写响应），
      // 上游意外断开时由 live.watch 原地重连，客户端无感知。
      finishReq()
      const cl = res.headers['content-length']
      const hasContentLength = !!(cl && !isNaN(Number(cl)) && Number(cl) > 0)
      const respHeaders = {
        'Content-Type': ct,
        'Access-Control-Allow-Origin': safeCorsOrigin(clientReq),
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
      }
      if (hasContentLength) respHeaders['Content-Length'] = res.headers['content-length']
      // 点播 Range 请求：回传 206 的 Content-Range / Accept-Ranges，供播放器正常 seek
      const contentRange = res.headers['content-range'] || res.headers['Content-Range']
      if (contentRange) respHeaders['Content-Range'] = contentRange
      const acceptRanges = res.headers['accept-ranges'] || res.headers['Accept-Ranges']
      if (acceptRanges) respHeaders['Accept-Ranges'] = acceptRanges
      if (!clientRes.headersSent) clientRes.writeHead(status, respHeaders)

      res.pipe(clientRes, { end: false })
      live.watch(res, hasContentLength, () => open(url, headers, left))
    })

    req.on('error', (e) => {
      _proxyFetchHeaderInjections.delete(parsed.href)
      if (reqDone) return
      if (clientRes.headersSent) failLive(e.message || e.code)
      else fallbackToNode(e.message || e.code)
    })

    req.end()
  }

  open(targetUrl, sessionHeaders, redirectsLeft)
}

function pipeLiveStream(clientReq, clientRes, targetUrl, sessionHeaders, redirectsLeft = 8) {
  // 直播流透传与清单/分片统一策略：优先 net.request（Chromium 网络栈）。
  // 仅在主路径失败（403/5xx/错误类型/传输错误/超时）时回退 Node 原生栈兜底。
  if (!/^https?:\/\//i.test(targetUrl)) {
    if (!clientRes.headersSent) { clientRes.writeHead(400, { 'Access-Control-Allow-Origin': safeCorsOrigin(clientReq) }); clientRes.end('bad url') }
    return
  }

  pipeLiveStreamChromium(clientReq, clientRes, targetUrl, sessionHeaders, redirectsLeft)
}


module.exports = { initStreamPipe, pipeLiveStream }