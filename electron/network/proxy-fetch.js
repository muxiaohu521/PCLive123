const http = require('http')
const https = require('https')
const zlib = require('zlib')
const { URL } = require('url')
const { logError, logWarn, logVerbose } = require('../core/logger')
const { buildReqHeaders, getIpFamily, resolveUrl, ALLOW_INSECURE_TLS } = require('./net-fetch')
const { tlsOptions } = require('../browserless/net/fingerprint')
const { parseSetCookie, extractSetCookieHeaders } = require('../core/cookies')

let _net = null
let _proxyFetchHeaderInjections = new Map()
let _httpKeepAliveAgent = null
let _httpsKeepAliveAgent = null

function initProxyFetch(deps) {
  if (deps.net) _net = deps.net
  if (deps.proxyFetchHeaderInjections) _proxyFetchHeaderInjections = deps.proxyFetchHeaderInjections
  if (deps.httpKeepAliveAgent) _httpKeepAliveAgent = deps.httpKeepAliveAgent
  if (deps.httpsKeepAliveAgent) _httpsKeepAliveAgent = deps.httpsKeepAliveAgent
}

// 单主机「net.request 被拒」断路保护（借鉴浏览器连接池/熔断器思想）：
// 央视频 bklive CDN（bklive-*.ysp.cctv.cn）对 Chromium net.request 的浏览器模拟 TLS 指纹
// 恒定返回 403（与并发连接数无关，单连接首请求也 403），而 Node 原生栈可正常取到 200。
// 若每个请求都走「net.request 403 × 2 → 再回退 Node」，既浪费两次往返，又会顺带耗尽
// 时效签名清单地址（清单 403 耗尽后回退 Node 已拿不到新地址 → 触发 hls.js
// levelParsingError 硬重启）。因此：当某 host 的 403 暖机重试耗尽（确认 net.request 恒定
// 403，而非长江云 hbtv 式「首 403 次 200」），给该 host 打上「net.request 被拒」标记，
// 后续请求直接走 Node 栈，命中 keep-alive 连接、零额外握手。标记带冷却窗口，到期自动清除。
const _netRequestBlockedHosts = new Map() // hostname -> expiry(ms)
const NET_REQUEST_BLOCK_TTL_MS = 30000

function isNetRequestBlocked(hostname) {
  const until = _netRequestBlockedHosts.get(hostname)
  if (!until) return false
  if (Date.now() >= until) { _netRequestBlockedHosts.delete(hostname); return false }
  return true
}
function markNetRequestBlocked(hostname) {
  _netRequestBlockedHosts.set(hostname, Date.now() + NET_REQUEST_BLOCK_TTL_MS)
}

// 双栈「出口 IP 族粘性」缓存（RFC 8305 Happy Eyeballs 的稳定性补充）：
// 部分站点（如 kankanews）流 token 绑定出口 IP。Node 原生栈每次重建连接都会重新走
// Happy Eyeballs 择优，IPv6 抖动时可能在 IPv4/IPv6 间来回跳变，导致 CDN 判定源 IP 漂移
// 而 403。这里按 host 记录最近一次「实际连通」的 IP 族，后续同 host 请求优先复用该族；
// 连接失败（IPv6 突然断网等）时淘汰缓存并回退自动择优，保证可用性不因粘性而下降。
const _hostFamilyCache = new Map() // hostname -> { family: 4|6, until: ts }
const HOST_FAMILY_TTL_MS = 60000

function getCachedHostFamily(hostname) {
  const e = _hostFamilyCache.get(hostname)
  if (!e) return 0
  if (Date.now() >= e.until) { _hostFamilyCache.delete(hostname); return 0 }
  return e.family
}
function setCachedHostFamily(hostname, family) {
  if (family === 4 || family === 6) {
    _hostFamilyCache.set(hostname, { family, until: Date.now() + HOST_FAMILY_TTL_MS })
  }
}
function clearCachedHostFamily(hostname) {
  _hostFamilyCache.delete(hostname)
}

// 央视频直播/回看 CDN（hlsliveali-cdn.ysp.cctv.cn / live-dtocnc-cdn.ysp.cctv.cn 等）：
// 早期这些 CDN 对 Chromium net.request 恒定 403、仅 Node 原生栈可取流，因此曾按域名
// 从首请求直接短路到 Node 栈。但近期 CDN 风控方向反转（实测确认）：
//   - Node 原生栈（裸 socket，无浏览器 TLS 扩展、无 HTTP/2 会话复用）被判定为爬虫流量，
//     单连接首请求 200、后续 keep-alive 复用恒定 403，导致清单续签死循环（403 → 重签
//     → 仍 403），最终触发 hls.js levelParsingError 硬重启；
//   - 浏览器原生网络栈（Chromium TLS 会话复用 + keep-alive）可稳定取流，内置浏览器加载
//     央视频直播时 live-dtocnc-cdn 的所有 m3u8/TS 分片均稳定 200。
// 因此不再对 *.ysp.cctv.cn 强制短路到 Node 栈，改走 net.request（Chromium 网络栈，复用
// 浏览器原生 TLS 指纹）；对这类域名也禁用逐主机熔断兜底（markNetRequestBlocked），
// 403 一律透传给上层触发重新解析换源（token 续签已下沉 Java LocalHttpProxy；见 isCctvCdnHost / shouldUseNodeStack / doProxyFetch）。
// 央视频 CDN 域名族（hlsliveali-cdn / live-dtocnc-cdn / bklive-* 等 *.ysp.cctv.cn）：
// 这类 CDN 的清单/分片地址都带时效签名，403 的语义是「签名已过期」，
// 而不是「TLS 指纹被拒」。风向反转后实测确认：net.request（Chromium 网络栈）对这些域名
// 可稳定取流，Node 原生栈反而被判定为爬虫流量（keep-alive 复用恒定 403）。
function isCctvCdnHost(hostname) {
  if (!hostname) return false
  const h = hostname.toLowerCase()
  return h === 'ysp.cctv.cn' || h.endsWith('.ysp.cctv.cn')
}

// 广东台 CDN 域名族（tcdn.itouchtv.cn 的 t_token 短效签名 / lbplay.grtn.cn 的 auth_key 签名）：
// 与央视频 CDN 同类——校验浏览器 TLS 指纹，Node 原生栈裸 socket 会被判定为爬虫流量恒定 403；
// 其 403 语义是「一次性 token 过期/被消费」而非「TLS 指纹被拒」。处理策略与央视频 CDN 完全一致：
// 禁止短路到 Node 栈、禁止回退 Node 栈、403 直接透传给上层触发重新解析换源。
// 广东台分片 CDN（tx-*.gdtv.cn，如 tx-zjlizhi.gdtv.cn，腾讯云 txSecret/txTime 独立签名）：
// 与清单 CDN 同源，403 语义同为「签名过期」，同样须透传续签，禁止走 warmup 重试 + 熔断短路 +
// Node 回退（否则 markNetRequestBlocked 会把续签后的全新分片请求强制短路到 Node 栈，恒定 403 死循环）。
function isGdtvCdnHost(hostname) {
  if (!hostname) return false
  const h = hostname.toLowerCase()
  return h === 'tcdn.itouchtv.cn' || h.endsWith('.itouchtv.cn')
    || h === 'lbplay.grtn.cn' || h.endsWith('.grtn.cn')
    || (h.startsWith('tx-') && h.endsWith('.gdtv.cn'))
}

// 央视频请求（仅 CDN 域名 *.ysp.cctv.cn）：
// 一律禁止回退 Node 原生栈——Node 栈裸 socket 无浏览器 TLS 指纹，央视频 CDN 会判为爬虫
// 流量恒定 403。本地 keep-alive 代理回环地址（127.0.0.1 / localhost / ::1）不在此列：
// 本地代理是明文 HTTP 回环，Node 栈直连回环无 TLS 指纹问题，且已由 shouldUseNodeStack
// 在首请求直接短路到 Node 栈（主进程 net.request 对回环端口会恒定 ERR_FAILED）。
function isYangshipinRequest(hostname, pathname) {
  void pathname
  return isCctvCdnHost(hostname)
}

// 「Node 原生栈优先」站点清单：日志实测这些站点的分片 CDN 对 Chromium net.request 栈
// 恒定返回传输层错误（ERR_FAILED / ERR_EMPTY_RESPONSE），而 Node 原生栈（裸 socket）可
// 稳定取流。若仍走「net.request 失败 → 回退 Node」兜底，每个分片都白付一次失败往返并
// 刷屏 WARN。故对它们从首请求直接短路到 Node 栈，零额外往返、零 WARN。
// 注意：仅按日志实际观测到的刷屏站点精确匹配；分片 CDN 带数字前缀（tstreamlive302 /
// zwebl04 / live2），按前缀/域名族匹配以覆盖负载均衡下的其他节点，不误伤其他站点。
function isNodeFirstHost(hostname) {
  if (!hostname) return false
  const h = hostname.toLowerCase()
  return h === 'tv.pull.hebtv.com'                                    // 河北（长江云）
    || /^tstreamlive\d+\.iqilu\.com$/.test(h)                         // 山东齐鲁分片 CDN
    || /^zwebl\d+\.cztv\.com$/.test(h)                                // 浙江中国蓝分片 CDN
    || h === 'webcast.hkstv.tv'                                       // 香港卫视
    || h.endsWith('.qing.mgtv.com')                                   // 芒果TV直播分片
    || /^live\d+\.hnntv\.cn$/.test(h)                                 // 湖南经视分片 CDN
    || h === 'litchi-play-encrypted-site.jstv.com'                    // 江苏卫视
    || h === 'livehhhttps.sxrtv.com'                                  // 陕西广电
    || h === 'yun-live.jxtvcn.com.cn'                                 // 江西网络台
}

function shouldUseNodeStack(hostname) {
  if (!hostname) return false
  const h = hostname.toLowerCase()
  // 回环地址（本地代理，含央视频 Java LocalHttpProxy 与各站点 sessionServer）首请求直接走
  // Node 原生栈：本地代理是明文 HTTP 回环，Node 栈直连回环与 Chromium net.request 等价；且
  // 实测主进程 net.request 对回环端口会恒定 ERR_FAILED（100ms 即断），而 Node 栈直连回环
  // 可稳定取流。回环端口由各会话独立占用，短路到 Node 栈不会跨会话误伤（本地代理无 CDN
  // 风控 / TLS 指纹问题，Node 栈直连回环与 net.request 行为一致）。
  if (h === '127.0.0.1' || h === 'localhost' || h === '::1') return true
  // 央视频 CDN（*.ysp.cctv.cn）不再强制短路到 Node 原生栈：实测 Node 栈的 TLS 指纹会被 CDN
  // 判定为爬虫流量（首请求 200 后 keep-alive 复用恒定 403，触发 403 风暴与指数退避限流）。
  // IPv4 锁定改由 Chromium 命令行开关 dns-result-order=ipv4first 在 net.request 主路径完成，
  // 从根源规避 IPv6 边缘节点对同一 token 恒定 403 的问题。这里仅保留「net.request 被拒」熔断。
  // 广东台 CDN 同样只认浏览器 TLS 指纹（Node 栈恒定 403），禁止短路到 Node 栈，403 交由上层换源续签。
  if (isGdtvCdnHost(h)) return false
  // 指定站点（河北/山东/浙江/香港/芒果/湖南/江苏/陕西/江西）从首请求直接走 Node 原生栈，
  // 其对 net.request 恒定传输层错误（见 isNodeFirstHost 注释）。
  if (isNodeFirstHost(h)) return true
  return isNetRequestBlocked(h)
}

// 央视频时移回看 CDN（tlivecloud-playback-cdn.ysp.cctv.cn）的 .ts 分片：
// 实测该 CDN 对「完整对象 GET」施加随机 QoS 限速（约 80% 概率把单连接吞吐压到 20-40KB/s，
// 一个 2MB 分片需 60-90s，远超 15s 超时导致 status=0 失败；并发多连接同样全被限速，
// 证明是「每 IP 会话级」限速而非「每连接」），但对「HTTP Range 请求」走不同限速规则/缓存层，
// 稳定 9-11MB/s（10/10 分片实测，每片 4 路 Range 并行 0.2s 完成）。
// 因此这类分片改用「Range 分块并行下载」绕开限速，避免 JCE 时移因 CDN 抖动断流。
const RANGE_CHUNK_COUNT = 4

function isPlaybackCdnTs(hostname, pathname) {
  if (!hostname || !pathname) return false
  const h = hostname.toLowerCase()
  if (h.indexOf('playback-cdn') === -1) return false
  return pathname.toLowerCase().endsWith('.ts')
}

// 轻量裸请求：复用 Node 栈连接配置（锁 IPv4 / TLS 指纹 / 新连接），但不做 cookie/gzip/重定向
// 处理——分片是纯字节流，无需这些。返回 { status, headers, body }。
function nodeRawRequest(parsed, sendHeaders, method, rangeHeader, timeoutMs) {
  return new Promise((resolve, reject) => {
    const protocol = parsed.protocol === 'https:' ? https : http
    const famHint = getIpFamily(parsed)
    const pinnedFamily = famHint === 4 || famHint === 6
    const cachedFamily = getCachedHostFamily(parsed.hostname)
    const usingCachedFamily = !pinnedFamily && (cachedFamily === 4 || cachedFamily === 6)
    const freshConn = isCctvCdnHost(parsed.hostname)
    const headers = Object.assign({}, sendHeaders)
    if (rangeHeader) headers['Range'] = rangeHeader
    const options = {
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
      path: parsed.pathname + parsed.search,
      method: method || 'GET',
      headers,
      timeout: timeoutMs || 15000,
      rejectUnauthorized: !ALLOW_INSECURE_TLS,
      family: usingCachedFamily ? cachedFamily : famHint,
      ...(parsed.protocol === 'https:' ? tlsOptions() : {}),
      agent: freshConn ? false : (parsed.protocol === 'https:' ? _httpsKeepAliveAgent : _httpKeepAliveAgent),
    }
    const req = protocol.request(options, (res) => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode || 200, headers: res.headers, body: Buffer.concat(chunks) }))
      res.on('error', reject)
    })
    req.on('error', reject)
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')) })
    req.end()
  })
}

// playback-cdn 分片：HEAD 拿 Content-Length → 切 RANGE_CHUNK_COUNT 块 → 并发 Range 下载 → 拼接。
// 任一步失败（HEAD 无长度 / 块非 206 / 块超时）回退 onFallback（整片下载），保证可用性不下降。
function doRangeChunkedFetchNode(url, sessionHeaders, resolve, reject, onFallback) {
  const startedAt = Date.now()
  let parsed
  try { parsed = new URL(url) } catch (_) { return onFallback() }
  const sendHeaders = buildReqHeaders(parsed, sessionHeaders, false)

  const headT0 = Date.now()
  nodeRawRequest(parsed, sendHeaders, 'HEAD', null, 15000).then(head => {
    const headMs = Date.now() - headT0
    const cl = head.headers['content-length']
    const len = parseInt(cl, 10)
    if (!len || len <= 0) {
      logWarn(`PROXY-FETCH: range-chunked no content-length, fallback whole url=${url.substring(0, 80)}`)
      return onFallback()
    }

    const chunk = Math.ceil(len / RANGE_CHUNK_COUNT)
    const jobs = []
    for (let i = 0; i < RANGE_CHUNK_COUNT; i++) {
      const start = i * chunk
      const end = Math.min((i + 1) * chunk - 1, len - 1)
      if (start > end) break
      jobs.push({ i, range: 'bytes=' + start + '-' + end })
    }

    Promise.all(jobs.map(j => {
      const gt0 = Date.now()
      return nodeRawRequest(parsed, sendHeaders, 'GET', j.range, 30000).then(r => {
        logWarn(`PROXY-FETCH-RANGE-DBG: i=${j.i} status=${r.status} size=${r.body ? r.body.length : 0} ms=${Date.now() - gt0}`)
        if (r.status !== 206) throw new Error('range status ' + r.status)
        return { i: j.i, body: r.body }
      })
    })).then(parts => {
      parts.sort((a, b) => a.i - b.i)
      const buf = Buffer.concat(parts.map(p => p.body))
      logWarn(`PROXY-FETCH-RANGE: status=200 size=${buf.length} chunks=${parts.length} headMs=${headMs} ms=${Date.now() - startedAt} url=${url.substring(0, 80)}`)
      resolve({ status: 200, contentType: 'video/mp2t', body: buf, isPlaylist: false, finalUrl: url })
    }).catch(e => {
      logWarn(`PROXY-FETCH: range-chunked fail (${e.message}), fallback whole url=${url.substring(0, 80)}`)
      onFallback()
    })
  }).catch(e => {
    logWarn(`PROXY-FETCH: range-chunked HEAD fail (${e.message}), fallback whole url=${url.substring(0, 80)}`)
    onFallback()
  })
}

// playback-cdn 分片的 Range 分块并行下载（Chromium net.request 栈）。
// 实测该 CDN 对 Node 原生栈（裸 socket）恒定判定为爬虫流量限速（单分片 36-59s），
// 但对 Chromium 栈的 Range 请求可稳定命中边缘缓存秒下（热分片 4 路 Range 150-195ms，
// 完整对象 GET 反而触发回源限速 23-93s）。因此 Range 分块必须走 Chromium 栈而非 Node 栈。
function doRangeChunkedFetchChromium(url, sessionHeaders, resolve, reject, onFallback) {
  const startedAt = Date.now()
  let parsed
  try { parsed = new URL(url) } catch (_) { return onFallback() }
  const sendHeaders = buildReqHeaders(parsed, sessionHeaders, false)

  // Referer（https-on-http 降级保护）经 webRequest.onBeforeSendHeaders 注入；HEAD + 4 路
  // Range 共用同一 URL，整个流程期间保留注入，结束后统一清理。
  const injectHeaders = {}
  for (const [k, v] of Object.entries(sendHeaders)) {
    const lk = k.toLowerCase()
    if (lk === 'referer' && v) injectHeaders[k] = v
  }
  if (Object.keys(injectHeaders).length) _proxyFetchHeaderInjections.set(parsed.href, injectHeaders)
  const cleanup = () => { _proxyFetchHeaderInjections.delete(parsed.href) }

  // 单路 Range 请求（Chromium net.request），返回 { status, headers, body }。
  const rangeGet = (rangeHeader, timeoutMs) => new Promise((res2, rej2) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try { req.abort() } catch (_) {}
      rej2(new Error('range timeout'))
    }, timeoutMs)
    let req = null
    try {
      req = _net.request({ method: 'GET', url: parsed.href })
      if (rangeHeader) { try { req.setHeader('Range', rangeHeader) } catch (_) {} }
      for (const [k, v] of Object.entries(sendHeaders)) {
        const lk = k.toLowerCase()
        if (lk === 'host' || lk === 'content-length' || lk === 'referer') continue
        try { req.setHeader(k, v) } catch (_) {}
      }
      req.on('response', (res) => {
        const chunks = []
        res.on('data', c => chunks.push(c))
        res.on('end', () => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          res2({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks) })
        })
        res.on('error', e => { if (!settled) { settled = true; clearTimeout(timer); rej2(e) } })
      })
      req.on('error', e => { if (!settled) { settled = true; clearTimeout(timer); rej2(e) } })
      req.end()
    } catch (e) {
      if (!settled) { settled = true; clearTimeout(timer); rej2(e) }
    }
  })

  // 拿总长度：GET + Range: bytes=0-0（部分 CDN 不支持 HEAD，改用 206 的 content-range 解析）
  rangeGet('bytes=0-0', 15000).then(head => {
    const headMs = Date.now() - startedAt
    if (head.status !== 206) {
      logWarn(`PROXY-FETCH: range-chromium HEAD status ${head.status}, fallback url=${url.substring(0, 80)}`)
      cleanup()
      return onFallback()
    }
    const cr = head.headers['content-range'] || head.headers['Content-Range'] || ''
    const len = parseInt(cr.split('/')[1], 10)
    if (!len || len <= 0) {
      logWarn(`PROXY-FETCH: range-chromium no content-length, fallback url=${url.substring(0, 80)}`)
      cleanup()
      return onFallback()
    }

    const chunk = Math.ceil(len / RANGE_CHUNK_COUNT)
    const jobs = []
    for (let i = 0; i < RANGE_CHUNK_COUNT; i++) {
      const start = i * chunk
      const end = Math.min((i + 1) * chunk - 1, len - 1)
      if (start > end) break
      jobs.push({ i, range: 'bytes=' + start + '-' + end })
    }

    Promise.all(jobs.map(j => rangeGet(j.range, 30000).then(r => {
      if (r.status !== 206) throw new Error('range status ' + r.status)
      return { i: j.i, body: r.body }
    }))).then(parts => {
      cleanup()
      parts.sort((a, b) => a.i - b.i)
      const buf = Buffer.concat(parts.map(p => p.body))
      logWarn(`PROXY-FETCH-RANGE-CHROMIUM: status=200 size=${buf.length} chunks=${parts.length} headMs=${headMs} ms=${Date.now() - startedAt} url=${url.substring(0, 80)}`)
      resolve({ status: 200, contentType: 'video/mp2t', body: buf, isPlaylist: false, finalUrl: url })
    }).catch(e => {
      cleanup()
      logWarn(`PROXY-FETCH: range-chromium fail (${e.message}), fallback whole url=${url.substring(0, 80)}`)
      onFallback()
    })
  }).catch(e => {
    cleanup()
    logWarn(`PROXY-FETCH: range-chromium HEAD fail (${e.message}), fallback whole url=${url.substring(0, 80)}`)
    onFallback()
  })
}

function doProxyFetchNode(url, sessionHeaders, redirectsLeft, resolve, reject, depth, allowRetry = true, isolateCookies = false) {
  const startedAt = Date.now()
  if (redirectsLeft <= 0) return reject(new Error('Too many redirects'))
  if (!/^https?:\/\//i.test(url)) return reject(new Error('Invalid URL: ' + url))

  let parsed
  try { parsed = new URL(url) } catch (_) { return reject(new Error('Malformed URL: ' + url)) }

  const sendHeaders = buildReqHeaders(parsed, sessionHeaders, isolateCookies)

  const protocol = parsed.protocol === 'https:' ? https : http
  // 出口 IP 族粘性：优先复用本 host 最近一次实际连通的 IP 族，避免 IPv6 抖动时在 IPv4/IPv6
  // 间来回跳变（token 绑定出口 IP 的站点会因源 IP 漂移而 403）。无缓存时回退自动择优。
  // 注意：硬性指定族（字面 IP / 央视频锁 IPv4）必须优先于粘性缓存，否则历史缓存里的 IPv6
  // 会把「锁 IPv4」直接盖掉，等于没锁。
  const famHint = getIpFamily(parsed)
  const pinnedFamily = famHint === 4 || famHint === 6
  const cachedFamily = getCachedHostFamily(parsed.hostname)
  const usingCachedFamily = !pinnedFamily && (cachedFamily === 4 || cachedFamily === 6)
  // 央视频 CDN 的清单/分片地址带时效签名：回退 Node 栈时关闭连接复用（agent:false），
  // 每次请求新建连接，配合 family=4 锁 IPv4 双保险。
  const freshConn = isCctvCdnHost(parsed.hostname)
  const options = {
    hostname: parsed.hostname,
    port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
    path: parsed.pathname + parsed.search,
    method: 'GET',
    headers: sendHeaders,
    timeout: 15000,
    rejectUnauthorized: !ALLOW_INSECURE_TLS,
    family: usingCachedFamily ? cachedFamily : famHint,
    // 浏览器 TLS 指纹近似（JA3），避免 Node 兜底栈被 CDN 在握手阶段判为裸 Node。
    ...(parsed.protocol === 'https:' ? tlsOptions() : {}),
    agent: freshConn ? false : (parsed.protocol === 'https:' ? _httpsKeepAliveAgent : _httpKeepAliveAgent),
  }

  const req = protocol.request(options, (res) => {
    const status = res.statusCode || 200
    const ct = (res.headers['content-type'] || res.headers['Content-Type'] || '').toLowerCase()
    const loc = (res.headers['location'] || res.headers['Location'] || '')

    // 记录实际连通的 IP 族，作为后续同 host 请求的粘性出口（token 绑定出口 IP 的站点需要）。
    const remoteFamily = res.socket && res.socket.remoteFamily
    const actualFamily = remoteFamily === 'IPv6' ? 6 : (remoteFamily === 'IPv4' ? 4 : 0)
    if (actualFamily) setCachedHostFamily(parsed.hostname, actualFamily)

    const setCookieData = extractSetCookieHeaders(res.headers)
    if (setCookieData && !isolateCookies) {
      try { parseSetCookie(setCookieData, parsed.href) } catch (_) {}
    }

    if (status >= 300 && status < 400 && loc) {
      res.resume()
      const nextUrl = resolveUrl(parsed.href, loc)
      doProxyFetchNode(nextUrl, sessionHeaders, redirectsLeft - 1, resolve, reject, depth + 1, true, isolateCookies)
      return
    }

    const chunks = []
    res.on('data', c => chunks.push(c))
    res.on('end', () => {
      const buf = Buffer.concat(chunks)
      const ce = res.headers['content-encoding'] || ''
      let bodyBuf = buf
      try {
        if (ce.includes('gzip')) bodyBuf = zlib.gunzipSync(buf)
        else if (ce.includes('deflate')) bodyBuf = zlib.inflateSync(buf)
      } catch (_) {}

      const bodyStr = bodyBuf.toString('utf8')
      const isPlaylist = bodyStr.startsWith('#EXTM3U') || bodyStr.includes('\n#EXTM3U')
      const finalCt = isPlaylist ? 'application/vnd.apple.mpegurl' : ct

      logVerbose(`PROXY-FETCH-NODE-RESP: status=${status} ct=${finalCt} size=${bodyBuf.length} playlist=${isPlaylist} ms=${Date.now() - startedAt} url=${url.substring(0, 80)}`)

      resolve({
        status,
        contentType: finalCt,
        body: bodyBuf,
        isPlaylist,
        finalUrl: url,
      })
    })
    res.on('error', e => {
      logError(`PROXY-FETCH-NODE RES ERROR depth=${depth}: ${e.message}`)
      reject(e)
    })
  })

  req.on('error', e => {
    logError(`PROXY-FETCH-NODE REQ ERROR depth=${depth}: ${e.message}`)
    // 粘性族「不可达」类错误（连接建立阶段即失败：拒绝 / 无路由 / 超时 / 无源地址 / 无该族记录等），
    // 说明当前粘性族已不可用（如 IPv6 断网），淘汰缓存后回退自动择优重试一次。
    // 淘汰后递归调用会重新计算 usingCachedFamily=false，不会再次进入本分支。
    // 注意：硬性锁定族（央视频锁 IPv4）不参与回退——回退到自动择优等于重新启用 IPv6，
    // 正是要规避的 403 来源，锁了就锁死。
    const familyDown = usingCachedFamily && /ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|ETIMEDOUT|EADDRNOTAVAIL|EAFNOSUPPORT|ENOTFOUND|EAI_AGAIN/.test(e.code || '')
    if (familyDown) {
      clearCachedHostFamily(parsed.hostname)
      logWarn(`PROXY-FETCH-NODE: stale family ${cachedFamily} (${e.code}), evict & retry auto url=${url.substring(0, 80)}`)
      doProxyFetchNode(url, sessionHeaders, redirectsLeft, resolve, reject, depth, false, isolateCookies)
      return
    }
    // keep-alive 复用的空闲连接可能已被 CDN 主动关闭（ECONNRESET / socket hang up），
    // 这种情况重试一次即可（Agent 会自动换成新连接）。注意：这类错误是「连接被对方关闭」，
    // 不是族不可达，不能淘汰粘性缓存（否则会让出口 IP 重新抖动），保持粘性族重试。
    if (allowRetry && (e.code === 'ECONNRESET' || /socket hang up|ECONNRESET/i.test(e.message || ''))) {
      logVerbose(`PROXY-FETCH-NODE: retry after ${e.code || e.message}`)
      doProxyFetchNode(url, sessionHeaders, redirectsLeft, resolve, reject, depth, false, isolateCookies)
      return
    }
    reject(e)
  })
  req.on('timeout', () => {
    req.destroy()
    // 粘性 IP 族超时（可能被黑洞），淘汰缓存以便下次请求回退自动择优；不在此处重试，
    // 避免与 error 事件重复触发，交给上层既有重试逻辑兜底。
    if (usingCachedFamily) clearCachedHostFamily(parsed.hostname)
    reject(new Error('timeout'))
  })
  req.end()
}

// 统一代理模块注入的 fetch 适配器：把 doProxyFetch 的富结果
// { status, contentType, body, isPlaylist, finalUrl } 适配为 fetch 形状
// { status, headers, url, arrayBuffer() }，供 stream-proxy 的 fetchToProxyResult 消费。
// 复用宿主「Chromium net.request 优先 + Node 原生栈兜底」的双回退链路。
function netFetchResponseAdapter(url, options) {
  const headers = (options && options.headers) || {}
  return new Promise((resolve, reject) => {
    doProxyFetch(url, headers, 20, resolve, reject, 0)
  }).then(r => ({
    status: r.status || 0,
    headers: { 'content-type': r.contentType || '' },
    url: r.finalUrl || url,
    arrayBuffer: () => Promise.resolve(r.body),
  }))
}

// net.request 的 Chromium 网络栈会对 setHeader 施加浏览器安全策略：
//   1. Host / Content-Length 是受限头，显式设置触发 net::ERR_INVALID_ARGUMENT；
//   2. Referer 若为 https 而请求为 http（央视频/百度 CDN 即此场景）会触发
//      net::ERR_BLOCKED_BY_CLIENT（Referer 降级保护）。
// Node.js 原生 http/https 栈是裸 socket 客户端，无任何上述限制，所以当初
// "回退 Node 栈能放、纯 net.request 不能放"。修复方式：这些受限头不再走
// setHeader，而是经 session.defaultSession.webRequest.onBeforeSendHeaders
// 注入（Chromium 官方支持的加头途径，不受降级拦截），Host 则交由 Chromium
// 依据 URL 自动补齐。

function doProxyFetch(url, sessionHeaders, redirectsLeft, resolve, reject, depth, retry403Left = 2, isolateCookies = false) {
  const startedAt = Date.now()
  logVerbose(`PROXY-FETCH: url=${url.substring(0, 100)} depth=${depth}`)
  if (redirectsLeft <= 0) return reject(new Error('Too many redirects'))
  if (!/^https?:\/\//i.test(url)) return reject(new Error('Invalid URL: ' + url))

  let parsed
  try { parsed = new URL(url) } catch (_) { return reject(new Error('Malformed URL: ' + url)) }

  if (parsed.hostname && parsed.hostname.toLowerCase().indexOf('playback-cdn') !== -1) {
    logWarn(`PROXY-FETCH-DBG: host=${parsed.hostname} isTs=${isPlaybackCdnTs(parsed.hostname, parsed.pathname)} nodeStack=${shouldUseNodeStack(parsed.hostname)} url=${url.substring(0, 90)}`)
  }

  // 该 host 已被熔断器判定「net.request 恒定 403」：跳过 net.request 主路径，
  // 直接走 Node 原生栈，避免时效签名地址被无效重试耗尽。
  if (shouldUseNodeStack(parsed.hostname)) {
    logVerbose(`PROXY-FETCH: host=${parsed.hostname} node stack (bypass net.request) url=${url.substring(0, 80)}`)
    return doProxyFetchNode(url, sessionHeaders, redirectsLeft, resolve, reject, depth, true, isolateCookies)
  }

  // 央视频时移回看 CDN（tlivecloud-playback-cdn）的 .ts 分片走 Range 分块并行下载，
  // 绕开该 CDN 对「完整对象 GET」的随机 QoS 限速。央视频模块禁止回退 Node 原生栈：
  // 该 CDN 对 Node 栈裸 socket 恒定判定为爬虫流量限速（单分片 36-59s），回退整片下载
  // 必然超时，直接上抛失败交由上层兜底。
  if (isPlaybackCdnTs(parsed.hostname, parsed.pathname)) {
    logWarn(`PROXY-FETCH: playback-cdn .ts range-chunked (chromium) url=${url.substring(0, 80)}`)
    return doRangeChunkedFetchChromium(url, sessionHeaders, resolve, reject, () => {
      logWarn(`PROXY-FETCH: playback-cdn range-chunked fail，禁止回退 Node 原生栈 url=${url.substring(0, 80)}`)
      reject(new Error('playback-cdn range-chunked fail (no node fallback)'))
    })
  }

  const sendHeaders = buildReqHeaders(parsed, sessionHeaders, isolateCookies)

  // 通用拉流：net.request（Chromium 网络栈）为主路径，模拟浏览器请求，
  // 兼容只认浏览器 TLS 指纹的 CDN（央视频等）。主路径失败（传输错误 / 超时 /
  // 5xx / 403 重试耗尽）时回退 Node.js 原生栈（doProxyFetchNode）兜底——
  // 部分 CDN 对 Node 栈更友好（无浏览器 TLS 指纹 / Referer 降级限制）。
  logVerbose(`PROXY-FETCH: branch=net.request (browser sim) url=${url.substring(0, 80)}`)
  // Use Electron's net.request (Chromium network stack) with automatic redirect handling.
  const req = _net.request({
    method: 'GET',
    url: parsed.href,
  })

  // 经 Electron net API 下发请求头。
  // Host / Content-Length 是受限头（setHeader 触发 net::ERR_INVALID_ARGUMENT），跳过，
  // Host 由 Chromium 依据 URL 自动补齐；Referer 若为 https 而请求为 http 会触发
  // net::ERR_BLOCKED_BY_CLIENT，改为经 webRequest.onBeforeSendHeaders 注入。
  if (sendHeaders) {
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
  }

  let resolved = false

  // net.request 主路径失败时回退 Node.js 原生栈（裸 socket，无浏览器 TLS 指纹 /
  // Referer 降级限制）。回退后全程走 Node 栈（doProxyFetchNode 内部重定向/重试只在
  // 自己栈内递归），不再切回 net.request，避免死循环。
  const fallbackToNode = (reason) => {
    if (resolved) return
    resolved = true
    clearTimeout(timeout)
    _proxyFetchHeaderInjections.delete(parsed.href)
    try { req.abort() } catch (_) {}
    // 央视频请求（CDN 域名 *.ysp.cctv.cn）禁止回退 Node 原生栈：Node 栈裸 socket 无浏览器
    // TLS 指纹，央视频 CDN 会判为爬虫流量恒定 403。直接上抛失败，交由上层重新解析换源
    // （token 续签已下沉 Java LocalHttpProxy 的 ManifestUrlRefresher），绝不走 Node 栈分支。
    if (isYangshipinRequest(parsed.hostname, parsed.pathname)) {
      logWarn(`PROXY-FETCH: 央视频请求禁止回退 Node 原生栈，直接失败(${reason || 'unknown'}) url=${url.substring(0, 80)}`)
      reject(new Error(`yangshipin no node fallback: ${reason || 'unknown'}`))
      return
    }
    // 广东台 CDN 与央视频 CDN 同类：Node 栈裸 socket 无浏览器 TLS 指纹，回退必然 403。
    // 直接上抛失败，交由上层重新解析换源（token 续签已下沉 Java LocalHttpProxy）。
    if (isGdtvCdnHost(parsed.hostname)) {
      logWarn(`PROXY-FETCH: 广东台 CDN 禁止回退 Node 原生栈，直接失败(${reason || 'unknown'}) url=${url.substring(0, 80)}`)
      reject(new Error(`gdtv no node fallback: ${reason || 'unknown'}`))
      return
    }
    logWarn(`PROXY-FETCH: net.request 失败(${reason || 'unknown'})，回退 Node 原生栈 url=${url.substring(0, 80)}`)
    doProxyFetchNode(url, sessionHeaders, redirectsLeft, resolve, reject, depth, true, isolateCookies)
  }

  const timeout = setTimeout(() => {
    _proxyFetchHeaderInjections.delete(parsed.href)
    if (!resolved) fallbackToNode('timeout')
  }, 15000)

  req.on('response', (res) => {
    _proxyFetchHeaderInjections.delete(parsed.href)
    const status = res.statusCode || 200
    const ct = (res.headers['content-type'] || res.headers['Content-Type'] || '').toLowerCase()
    const loc = (res.headers['location'] || res.headers['Location'] || '')

    // 长江云（hbtv）等 CDN 对新会话的首次清单请求固定返回 403，第二次才放行。
    // 命中 403 时对同一地址原样重试（最多 retry403Left 次）；重试耗尽仍 403 则回退
    // Node 原生栈（部分 CDN 对 Node 栈更友好），而不是把 403 直接透传给播放器。
    if (status === 403) {
      // 央视频 CDN（*.ysp.cctv.cn）/ 广东台 CDN（*.itouchtv.cn / *.grtn.cn）的 403 是
      // 「地址签名过期」，不是 TLS 指纹被拒。
      // 此时同地址 warmup 重试必然仍 403（白耗往返），markNetRequestBlocked 会把续签后的新地址
      // 请求强制短路到 Node 栈造成续签死循环，回退 Node 栈同样拿不到流。
      // 正确做法：直接把 403 透传给上层触发重新解析换新地址（央视频续签已下沉 Java LocalHttpProxy）。
      if (isCctvCdnHost(parsed.hostname) || isGdtvCdnHost(parsed.hostname)) {
        resolved = true; clearTimeout(timeout); res.destroy()
        logWarn(`PROXY-FETCH: CDN 403 (token expired), passthrough for refresh url=${url}`)
        resolve({ status: 403, contentType: ct, body: Buffer.alloc(0), isPlaylist: false, finalUrl: url })
        return
      }
      if (retry403Left > 0) {
        resolved = true; clearTimeout(timeout); res.destroy()
        logWarn(`PROXY-FETCH: CDN 403, warmup retry (left=${retry403Left - 1}) url=${url.substring(0, 80)}`)
        doProxyFetch(url, sessionHeaders, redirectsLeft, resolve, reject, depth, retry403Left - 1, isolateCookies)
      } else {
        res.destroy()
        markNetRequestBlocked(parsed.hostname)
        fallbackToNode('CDN 403 (warmup retries exhausted)')
      }
      return
    }

    // 5xx 同样回退 Node 原生栈（TLS 指纹 / 请求头差异下可能拿到 200），
    // 只有 Node 栈也失败才最终上抛给会话层兜底。
    if (status >= 500) {
      res.destroy()
      logWarn(`PROXY-FETCH: CDN ${status}, fallback to Node url=${url.substring(0, 80)}`)
      fallbackToNode(`CDN ${status}`)
      return
    }

    // Parse Set-Cookie from response headers (now works for every redirect step)
    // isolateCookies=true：下载模块不写全局 CookieJar，避免污染播放会话
    const setCookieData = extractSetCookieHeaders(res.headers)
    if (setCookieData && !isolateCookies) {
      try { parseSetCookie(setCookieData, parsed.href) } catch (_) {}
    }

    if ([301, 302, 303, 307, 308].includes(status) && loc) {
      resolved = true; clearTimeout(timeout); res.destroy()
      const nextUrl = resolveUrl(parsed.href, loc)
      doProxyFetch(nextUrl, sessionHeaders, redirectsLeft - 1, resolve, reject, depth + 1, 2, isolateCookies)
      return
    }

    const chunks = []
    res.on('data', c => chunks.push(c))
    res.on('end', () => {
      if (resolved) return
      resolved = true
      clearTimeout(timeout)
      const buf = Buffer.concat(chunks)
      const ce = res.headers['content-encoding'] || ''
      let bodyBuf = buf
      try {
        if (ce.includes('gzip')) bodyBuf = zlib.gunzipSync(buf)
        else if (ce.includes('deflate')) bodyBuf = zlib.inflateSync(buf)
      } catch (_) {}

      const bodyStr = bodyBuf.toString('utf8')
      const isPlaylist = bodyStr.startsWith('#EXTM3U') || bodyStr.includes('\n#EXTM3U')
      const finalCt = isPlaylist ? 'application/vnd.apple.mpegurl' : ct

      logVerbose(`PROXY-FETCH-RESP: status=${status} ct=${finalCt} size=${bodyBuf.length} playlist=${isPlaylist} ms=${Date.now() - startedAt} url=${url.substring(0, 80)}`)

      resolve({
        status,
        contentType: finalCt,
        body: bodyBuf,
        isPlaylist,
        finalUrl: url,
      })
    })
    res.on('error', e => {
      if (resolved) return
      logError(`PROXY RES ERROR depth=${depth}: ${e.message}`)
      fallbackToNode(e.message)
    })
  })

  req.on('error', e => {
    _proxyFetchHeaderInjections.delete(parsed.href)
    if (resolved) return
    logWarn(`PROXY REQ ERROR depth=${depth}: ${e.message}`)
    fallbackToNode(e.message || e.code)
  })

  req.end()
}

module.exports = { initProxyFetch, doProxyFetch, netFetchResponseAdapter }