const http = require('http')
const https = require('https')
const fs = require('fs')
const { logWarn } = require('../core/logger')
const { buildReqHeaders, getIpFamily, resolveUrl, ALLOW_INSECURE_TLS } = require('../network/net-fetch')
const { tlsOptions } = require('../browserless/net/fingerprint')
const { extractSetCookieHeaders, parseSetCookie } = require('../core/cookies')

let _net = null
let _httpKeepAliveAgent = null
let _httpsKeepAliveAgent = null
let _proxyFetchHeaderInjections = null

function initDownload(deps) {
  if (deps.net) _net = deps.net
  if (deps.httpKeepAliveAgent) _httpKeepAliveAgent = deps.httpKeepAliveAgent
  if (deps.httpsKeepAliveAgent) _httpsKeepAliveAgent = deps.httpsKeepAliveAgent
  if (deps.proxyFetchHeaderInjections) _proxyFetchHeaderInjections = deps.proxyFetchHeaderInjections
}

// Node.js 原生栈直链下载（兜底路径）
function downloadDirectToFileNode(st, url, headers, outputPath, redirectsLeft, onChunk) {
  return new Promise((resolve, reject) => {
    if (redirectsLeft <= 0) return reject(new Error('Too many redirects'))
    let parsed
    try { parsed = new URL(url) } catch (_) { return reject(new Error('Malformed URL')) }
    const sendHeaders = buildReqHeaders(parsed, headers)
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
      // 浏览器 TLS 指纹近似（JA3），避免裸 Node 下载被上游 CDN 在握手阶段拦截。
      ...(parsed.protocol === 'https:' ? tlsOptions() : {}),
      agent: parsed.protocol === 'https:' ? _httpsKeepAliveAgent : _httpKeepAliveAgent,
    }
    let ws = null
    let settled = false
    const cleanup = () => { if (ws) { try { ws.destroy() } catch (_) {} ws = null } }
    const req = protocol.request(options, (res) => {
      const status = res.statusCode || 200
      const loc = res.headers.location || ''
      // 下载隔离环境：不把响应 Set-Cookie 写入全局 CookieJar，避免污染播放器会话
      if (status >= 300 && status < 400 && loc) {
        res.resume()
        resolve(downloadDirectToFileNode(st, resolveUrl(parsed.href, loc), headers, outputPath, redirectsLeft - 1, onChunk))
        return
      }
      if (status !== 200) {
        res.resume()
        return reject(new Error('HTTP ' + status))
      }
      ws = fs.createWriteStream(outputPath, { flags: 'w' })
      ws.on('error', (e) => { if (!settled) { settled = true; cleanup(); reject(e) } })
      res.on('data', (c) => {
        try { onChunk(c.length) } catch (e) { settled = true; res.destroy(); cleanup(); reject(e); return }
        // 背压控制：写盘缓冲满时暂停读取，待 drain 后再恢复，避免磁盘慢于网络时内存无界增长。
        if (!ws.write(c)) {
          res.pause()
          ws.once('drain', () => { if (!settled) res.resume() })
        }
      })
      res.on('end', () => {
        if (settled) return
        settled = true
        ws.end(() => resolve(outputPath))
      })
      res.on('error', (e) => { if (!settled) { settled = true; cleanup(); reject(e) } })
    })
    st.currentRequest = req
    req.on('error', (e) => { if (!settled) { settled = true; cleanup(); reject(e) } })
    req.on('timeout', () => { req.destroy(); if (!settled) { settled = true; cleanup(); reject(new Error('timeout')) } })
    req.end()
  })
}

// 直链下载主路径：net.request（Chromium 网络栈）模拟浏览器 TLS 指纹并复用会话 Cookie，
// 兼容只认浏览器栈的直播 CDN（如 live.ottiptv.cc 斗鱼网关：Node 原生栈会被静默限速到
// 几乎停摆导致下载卡住）。主路径失败（传输错误/超时/403/5xx/错误内容类型）回退 Node 原生栈兜底。
function downloadDirectToFile(st, url, headers, outputPath, redirectsLeft, onChunk) {
  return new Promise((resolve, reject) => {
    if (redirectsLeft <= 0) return reject(new Error('Too many redirects'))
    let parsed
    try { parsed = new URL(url) } catch (_) { return reject(new Error('Malformed URL')) }

    const sendHeaders = buildReqHeaders(parsed, headers)
    const req = _net.request({ method: 'GET', url: parsed.href })

    // 经 Electron net API 下发请求头。Host/Content-Length 是受限头，跳过；
    // Referer 若为 https 而请求为 http 会被 Chromium 降级拦截，改为经 webRequest 注入。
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

    let ws = null
    let settled = false
    let decided = false
    let timeout = null
    const cleanup = () => { if (ws) { try { ws.destroy() } catch (_) {} ws = null } }

    const fallbackToNode = (reason) => {
      if (decided) return
      decided = true
      if (timeout) clearTimeout(timeout)
      _proxyFetchHeaderInjections.delete(parsed.href)
      try { req.abort() } catch (_) {}
      logWarn(`DOWNLOAD-CR: net.request 失败(${reason || 'unknown'})，回退 Node 原生栈 url=${url.substring(0, 80)}`)
      resolve(downloadDirectToFileNode(st, url, headers, outputPath, redirectsLeft, onChunk))
    }

    timeout = setTimeout(() => {
      _proxyFetchHeaderInjections.delete(parsed.href)
      if (!decided) fallbackToNode('timeout')
    }, 15000)

    req.on('response', (res) => {
      _proxyFetchHeaderInjections.delete(parsed.href)
      const status = res.statusCode || 200
      const loc = (res.headers['location'] || res.headers['Location'] || '')
      const ct = (res.headers['content-type'] || res.headers['Content-Type'] || '').toLowerCase()

      // 与播放器拉流同策略：把响应 Set-Cookie 写回全局 CookieJar，保持会话续热
      const setCookieData = extractSetCookieHeaders(res.headers)
      if (setCookieData) {
        try { parseSetCookie(setCookieData, parsed.href) } catch (_) {}
      }

      if ([301, 302, 303, 307, 308].includes(status) && loc) {
        decided = true
        if (timeout) clearTimeout(timeout)
        res.destroy()
        resolve(downloadDirectToFile(st, resolveUrl(parsed.href, loc), headers, outputPath, redirectsLeft - 1, onChunk))
        return
      }

      // 403/5xx/明显非流式内容类型：回退 Node 原生栈（部分 CDN 对 Node 栈更友好）
      if (status === 403 || status >= 500 || /^(text\/html|text\/plain|application\/json|application\/xml)/.test(ct)) {
        res.resume()
        fallbackToNode(status >= 400 ? `CDN ${status}` : `content-type ${ct}`)
        return
      }
      if (status !== 200) {
        res.resume()
        decided = true
        if (timeout) clearTimeout(timeout)
        return reject(new Error('HTTP ' + status))
      }

      // 成功建立流式通道：开始写盘，此后不再回退
      decided = true
      if (timeout) clearTimeout(timeout)
      ws = fs.createWriteStream(outputPath, { flags: 'w' })
      ws.on('error', (e) => { if (!settled) { settled = true; cleanup(); reject(e) } })
      res.on('data', (c) => {
        try { onChunk(c.length) } catch (e) { settled = true; res.destroy(); req.abort(); cleanup(); reject(e); return }
        // 背压控制：写盘缓冲满时暂停读取，待 drain 后再恢复，避免磁盘慢于网络时内存无界增长。
        if (!ws.write(c)) {
          res.pause()
          ws.once('drain', () => { if (!settled) res.resume() })
        }
      })
      res.on('end', () => {
        if (settled) return
        settled = true
        ws.end(() => resolve(outputPath))
      })
      res.on('error', (e) => { if (!settled) { settled = true; cleanup(); reject(e) } })
    })

    st.currentRequest = req
    req.on('error', (e) => {
      _proxyFetchHeaderInjections.delete(parsed.href)
      if (!decided) fallbackToNode(e.message || e.code)
    })
    req.end()
  })
}


module.exports = { initDownload, downloadDirectToFile }