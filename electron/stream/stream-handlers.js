const { logError, logWarn, logInfo, logDebug, logVerbose, debugLog, redactUrl } = require('../core/logger')

// 直播源抓取/嗅探/格式探测与流会话生命周期 IPC：
// fetch-url / fetch-url-spider / probe-stream / probe-gateway-format /
// create-stream-session / close-stream-session /
// get-hardware-decode-status / register|unregister-video-headers。
// 全部依赖（net-fetch / content-probe / github-mirrors / stream-proxy 等）由 main.js 注入。
function registerStreamHandlers(deps) {
  const {
    ipcMain, isDev,
    fetchUrlWithDns, fetchUrlSpider,
    stripGhProxy, getFastestGitHubMirrors,
    probeContentType, inferFormatFromUrl,
    createStreamSession, closeStreamSession,
    streamProxy, getHardwareDecodeStatus,
    videoHeaderDomains, BROWSER_UA,
  } = deps

ipcMain.handle('fetch-url', async (_event, url, headers = {}) => {
  debugLog(`FETCH REQUEST: url=${redactUrl(url)} isDev=${isDev}`)
  if (!/^https?:\/\//i.test(url)) {
    logWarn(`FETCH SKIP (bad URL): ${redactUrl(url)}`)
    throw new Error('URL must start with http:// or https://')
  }
  try {
    const result = await fetchUrlWithDns(url, headers, 8)
    debugLog(`FETCH OK: ${redactUrl(url)} size=${(result||'').length}`)
    return result
  } catch (e) {
    logError(`FETCH FAIL (primary): ${redactUrl(url)}  ${e.message}  stack=${(e.stack||'').substring(0,200)}`)
    // Fallback: retry with PC Chrome UA if primary (OkHttp/Android) request failed
    try {
      const fallbackHeaders = { ...headers, 'User-Agent': BROWSER_UA }
      logWarn(`FETCH RETRY (fallback UA): ${redactUrl(url)}`)
      const result = await fetchUrlWithDns(url, fallbackHeaders, 8)
      debugLog(`FETCH OK (fallback): ${redactUrl(url)} size=${(result||'').length}`)
      return result
    } catch (e2) {
      logError(`FETCH FAIL (fallback): ${redactUrl(url)}  ${e2.message}  stack=${(e2.stack||'').substring(0,200)}`)

      // GitHub mirror fallback: strip proxy → direct → mirrors
      const { strippedUrl, wasProxied } = stripGhProxy(url)
      const isGitHubUrl = wasProxied || /^https?:\/\/(?:raw\.githubusercontent\.com|github\.com)\/.+/i.test(strippedUrl)
      if (isGitHubUrl) {
        if (wasProxied && strippedUrl !== url) {
          logWarn(`FETCH RETRY (gh direct): ${redactUrl(strippedUrl)}`)
          try {
            const result = await fetchUrlWithDns(strippedUrl, headers, 8)
            debugLog(`FETCH OK (gh direct): ${redactUrl(strippedUrl)} size=${(result||'').length}`)
            return result
          } catch (_) {
            logError(`FETCH FAIL (gh direct): ${redactUrl(strippedUrl)}`)
          }
        }

        // Speed-test all mirrors concurrently, pick top 2 fastest
        const fastMirrors = await getFastestGitHubMirrors()
        for (const mirror of fastMirrors) {
          const mirrorUrl = mirror + strippedUrl
          logWarn(`FETCH RETRY (gh mirror top2): ${redactUrl(mirrorUrl)}`)
          try {
            const result = await fetchUrlWithDns(mirrorUrl, headers, 8)
            debugLog(`FETCH OK (gh mirror top2): ${redactUrl(mirrorUrl)} size=${(result||'').length}`)
            return result
          } catch (_) {
            logError(`FETCH FAIL (gh mirror top2): ${redactUrl(mirrorUrl)}`)
          }
        }
      }

      throw e2
    }
  }
})

// --- Spider fetch: returns full response with statusCode, headers, finalUrl ---
ipcMain.handle('fetch-url-spider', async (_event, url, headers = {}) => {
  debugLog(`FETCH SPIDER REQUEST: url=${redactUrl(url)}`)
  if (!/^https?:\/\//i.test(url)) {
    logWarn(`FETCH SPIDER SKIP (bad URL): ${redactUrl(url)}`)
    return { content: '', statusCode: 400, headers: {}, finalUrl: url }
  }
  try {
    const result = await fetchUrlSpider(url, headers, 8)
    debugLog(`FETCH SPIDER OK: ${redactUrl(url)} status=${result.statusCode} size=${(result.content||'').length}`)
    return result
  } catch (e) {
    logError(`FETCH SPIDER FAIL: ${redactUrl(url)} ${e.message}`)
    return {
      content: '',
      statusCode: e?.code || 500,
      headers: {},
      finalUrl: url
    }
  }
})

// --- Probe stream format (ExoPlayer-style auto-detection) ---
ipcMain.handle('probe-stream', async (_event, url, headers) => {
  logVerbose(`IPC probe-stream: url=${(url||'').substring(0, 80)}`)
  if (/^rtmp:\/\//i.test(url)) return { format: 'rtmp', contentType: '', finalUrl: url }
  if (/^rtsp:\/\//i.test(url)) return { format: 'rtsp', contentType: '', finalUrl: url }
  if (!/^https?:\/\//i.test(url)) return { format: 'unknown', contentType: '', finalUrl: url }
  try {
    const probe = await probeContentType(url, headers || {})
    let format = 'unknown'
    if (probe.isPlaylist) {
      format = 'm3u8'
    } else if (probe.isFlv) {
      format = 'flv'
    } else if (probe.contentType && (
      probe.contentType.includes('video/mp2t') ||
      probe.contentType.includes('video/mpeg')
    )) {
      format = 'ts'
    } else if (probe.contentType && probe.contentType.includes('video/mp4')) {
      format = 'mp4'
    }

    format = inferFormatFromUrl(url, probe.finalUrl, format)

    return {
      format,
      contentType: probe.contentType,
      finalUrl: probe.finalUrl || url,
      isPlaylist: probe.isPlaylist,
      isFlv: probe.isFlv
    }
  } catch (e) {
    logWarn('PROBE-STREAM failed: ' + e.message)
    return { format: 'unknown', contentType: '', finalUrl: url }
  }
})

// 网关URL格式探测：纯HEAD+重定向跟随，绝不消费body（安全用于一次性TOKEN）
ipcMain.handle('probe-gateway-format', async (_event, url, headers) => {
  logVerbose(`IPC probe-gateway-format: url=${(url||'').substring(0, 80)}`)
  if (/^rtmp:\/\//i.test(url)) return { format: 'rtmp', contentType: '', finalUrl: url }
  if (/^rtsp:\/\//i.test(url)) return { format: 'rtsp', contentType: '', finalUrl: url }
  if (!/^https?:\/\//i.test(url)) return { format: 'unknown', contentType: '', finalUrl: url }
  try {
    const probe = await probeContentType(url, headers || {}, true)
    let format = 'unknown'
    if (probe.isPlaylist) {
      format = 'm3u8'
    } else if (probe.isFlv) {
      format = 'flv'
    } else if (probe.contentType && (
      probe.contentType.includes('video/mp2t') ||
      probe.contentType.includes('video/mpeg')
    )) {
      format = 'ts'
    } else if (probe.contentType && probe.contentType.includes('video/mp4')) {
      format = 'mp4'
    }

    format = inferFormatFromUrl(url, probe.finalUrl, format)

    return {
      format,
      contentType: probe.contentType,
      finalUrl: probe.finalUrl || url,
      isPlaylist: probe.isPlaylist,
      isFlv: probe.isFlv
    }
  } catch (e) {
    logWarn('PROBE-GATEWAY-FORMAT failed: ' + e.message)
    return { format: 'unknown', contentType: '', finalUrl: url }
  }
})

// --- Create stream session (resolve URL + start proxy) ---
ipcMain.handle('create-stream-session', async (_event, url, headers, detectedFormat) => {
  logDebug(`IPC create-stream-session: url=${redactUrl(url || '').substring(0, 80)} fmt=${detectedFormat || 'auto'}`)
  let resolvedUrl = url
  let format = detectedFormat || 'unknown'

  if (!/^https?:\/\//i.test(url)) {
    if (/^rtmp:\/\//i.test(url)) format = 'rtmp'
    else if (/^rtsp:\/\//i.test(url)) format = 'rtsp'
  } else if (format === 'unknown' || !format) {
    // IMPORTANT: Do NOT probe (HEAD/GET) the URL here!
    // PHP redirectors (e.g. live.php?id=xxx) generate one-time tokens on each request.
    // A HEAD/GET probe would consume the token, causing the actual playback request to fail with 502.
    // Let the proxy server handle the first real request — it follows redirects and detects the format from the response.
    if (resolvedUrl) {
      const lower = resolvedUrl.split('?')[0].split('#')[0].toLowerCase()
      if (lower.endsWith('.flv')) format = 'flv'
      else if (lower.endsWith('.mp4') || lower.endsWith('.mov') || lower.endsWith('.webm') || lower.endsWith('.mkv')) format = 'mp4'
      else if (lower.endsWith('.ts') || lower.endsWith('.m2ts')) format = 'ts'
      else format = 'm3u8'
    }
  }
  if (!format || format === 'unknown') format = 'm3u8'

  const { sessionId, proxyUrl, port } = await createStreamSession(resolvedUrl, headers || {}, format)

  return { sessionId, proxyUrl, proxyPort: port, detectedFormat: format, resolvedUrl }
})

ipcMain.handle('close-stream-session', async (_event, sessionId) => {
closeStreamSession(sessionId)
return true
})

// 直播流分片播放完毕清理：渲染进程在 hls.js 上报分片已缓冲（FRAG_BUFFERED）后调用，
// 删除该分片在代理层预取缓存中的副本，及时释放已播放分片占用的内存。
// 仅直播流调用（渲染进程侧以 currentIsLive 守卫）；点播流不调用以保留回跳缓存。
ipcMain.handle('purge-stream-segment', async (_event, sessionId, segUrl) => {
  if (!streamProxy || typeof streamProxy.purgeSegment !== 'function') return false
  try {
    return streamProxy.purgeSegment(sessionId, segUrl)
  } catch (e) {
    logWarn(`IPC purge-stream-segment failed: sid=${sessionId} err=${e && e.message ? e.message : String(e)}`)
    return false
  }
})

// 硬解能力查询（仅本地纯 NODE 流播放器使用，webview 网页播放不涉及）
// 结果在程序启动时已查询并缓存，这里直接复用缓存，立即返回，不做任何 GPU 探测，
// 因此本地播放器切台完全不受硬解逻辑影响。
ipcMain.handle('get-hardware-decode-status', async () => {
  return getHardwareDecodeStatus()
})

// Register video header injection for a domain pattern (used by sniffer/external playback)
// The onBeforeSendHeaders handler will inject these headers for matching requests
ipcMain.handle('register-video-headers', async (_event, domainKey, domainName, headers) => {
  if (!domainKey || !domainName) return false
  videoHeaderDomains.set(domainKey, { domainName, ...(headers || {}) })
  logInfo(`VIDEO-HDR: registered ${domainKey} → ${domainName} (${JSON.stringify(headers).slice(0, 100)})`)
  return true
})

ipcMain.handle('unregister-video-headers', async (_event, domainKey) => {
  if (!domainKey) return false
  videoHeaderDomains.delete(domainKey)
  logInfo(`VIDEO-HDR: unregistered ${domainKey}`)
  return true
})
}

module.exports = { registerStreamHandlers }