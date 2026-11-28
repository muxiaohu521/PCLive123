const http = require('http')
const https = require('https')
const zlib = require('zlib')
const { URL } = require('url')
const { logVerbose, debugLog, logError } = require('../core/logger')
const { BROWSER_UA, CHROME_MAJOR } = require('../core/ua')
const { parseSetCookie, extractSetCookieHeaders, getCookiesForUrl } = require('../core/cookies')
const { decodeImageStego, smartDecode } = require('../core/image-stego')
const { tlsOptions, buildSecChUa } = require('../browserless/net/fingerprint')

// 直播源/IPTV 多为第三方 CDN，证书常过期或自签名。Node 网络栈统一在此放行 TLS 证书校验
// （仅限采集/拉流/下载请求，区别于已移除的 Chromium 全局 ignore-certificate-errors）。
// 如需收紧安全策略，将 ALLOW_INSECURE_TLS 改为 false，所有采集请求即恢复证书校验。
const ALLOW_INSECURE_TLS = true

let _customHosts = new Map()
let _httpKeepAliveAgent = null
let _httpsKeepAliveAgent = null

function initNetFetch(deps) {
  if (deps.customHosts) _customHosts = deps.customHosts
  if (deps.httpKeepAliveAgent) _httpKeepAliveAgent = deps.httpKeepAliveAgent
  if (deps.httpsKeepAliveAgent) _httpsKeepAliveAgent = deps.httpsKeepAliveAgent
}

function resolveUrl(baseUrl, location) {
  if (location.startsWith('http://') || location.startsWith('https://')) return location
  try { return new URL(location, baseUrl).href } catch (_) { return location }
}

function getIpFamily(parsedUrl) {
  // hostname 必须声明在 try 之外：下方「央视频锁 IPv4」判断要复用同一个变量，
  // 若用 const 写在 try 块内，块外引用会抛 ReferenceError，导致每次取流同步失败。
  let hostname = ''
  try {
    hostname = typeof parsedUrl === 'string' ? new URL(parsedUrl).hostname : parsedUrl.hostname
  } catch (_) {}
  // 字面 IPv6 地址（http://[240e:...]）：必须用 family=6
  if (hostname.startsWith('[')) return 6
  // 字面 IPv4 地址（点分十进制）：用 family=4
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname)) return 4
  // 央视频直播 CDN（*.ysp.cctv.cn）强制 IPv4：同一 token 在 IPv4 出口稳定 200，IPv6 出口被
  // 边缘节点恒定 403（403 响应头 X-CLIENT-IP 即 IPv6 段）。默认 Happy Eyeballs 是 IPv6 优先，
  // 同一地址会随机「一次 200、一次 403」，被误判成 token 失效而触发无谓续签，最终演变成整场
  // 403 风暴。这里对该域名族直接锁 IPv4，从根源消除这类伪 403。
  if (hostname === 'ysp.cctv.cn' || hostname.endsWith('.ysp.cctv.cn')) return 4
  // 域名：返回 0（自动）。Node 20+ 默认 autoSelectFamily=true，走 RFC 8305 Happy Eyeballs：
  // 同时解析 A/AAAA，IPv6 优先尝试、IPv4 快速回退，自动择优，不再锁死 IPv4。
  return 0
}

// 通用取流（返回解码后的文本内容字符串）。与 fetchUrlSpider 共用同一套 DNS 重写、
// 重定向跟随、gzip/deflate 解压与图片隐写识别实现，仅保留「字符串返回 + throw 语义」的薄封装。
async function fetchUrlWithDns(url, reqHeaders, maxRedirects = 5, timeout = 20000) {
  if (maxRedirects <= 0) throw new Error('Too many redirects')
  if (!/^https?:\/\//i.test(url)) throw new Error('URL must start with http:// or https://')
  if (/^https?:\/\/https?:\/\//i.test(url)) throw new Error('Double protocol detected in URL')
  const result = await fetchUrlSpider(url, reqHeaders, maxRedirects, timeout)
  if (result.statusCode === 310) throw new Error('Too many redirects')
  return result.content
}

// Spider-aware fetch: returns full response object with statusCode, headers, content, finalUrl
// Supports noRedirect mode via X-Spider-No-Redirect header for manual redirect handling
async function fetchUrlSpider(url, reqHeaders, maxRedirects = 5, timeout = 20000) {
  if (maxRedirects <= 0) {
    return { content: '', statusCode: 310, headers: { location: '' }, finalUrl: url }
  }
  if (!/^https?:\/\//i.test(url)) {
    return { content: '', statusCode: 400, headers: {}, finalUrl: url }
  }
  if (/^https?:\/\/https?:\/\//i.test(url)) {
    return { content: '', statusCode: 400, headers: {}, finalUrl: url }
  }

  if (_customHosts.size > 0) {
    for (const [domain, ip] of _customHosts) {
      if (url.includes(domain)) {
        const replaced = url.replace(domain, ip)
        logVerbose(`FETCH SPIDER DNS: hosts rewrite ${domain} → ${ip}`)
        url = replaced
        break
      }
    }
  }

  // Extract spider control flags from headers
  const noRedirect = String(reqHeaders['X-Spider-No-Redirect'] || '0') === '1'
  const spiderMethod = String(reqHeaders['X-Spider-Method'] || 'GET').toUpperCase()
  const spiderBody = String(reqHeaders['X-Spider-Body'] || '')

  // Clean internal spider headers before sending to server
  const cleanHeaders = {}
  for (const [k, v] of Object.entries(reqHeaders)) {
    const lk = k.toLowerCase()
    if (!lk.startsWith('x-spider-')) {
      cleanHeaders[k] = v
    }
  }

  const parsed = new URL(url)
  const startTime = Date.now()
  return new Promise((resolve, reject) => {
    const sendHeaders = buildReqHeaders(parsed, cleanHeaders)

    debugLog(`FETCH SPIDER: url=${url} noRedirect=${noRedirect} method=${spiderMethod}`)
    const protocol = parsed.protocol === 'https:' ? https : http
    const options = {
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
      path: parsed.pathname + parsed.search,
      method: spiderMethod,
      headers: sendHeaders,
      timeout: timeout,
      rejectUnauthorized: !ALLOW_INSECURE_TLS,
      // 浏览器 TLS 指纹近似（JA3）：ecdhCurve=X25519 + Chrome 密码套件顺序 + TLS1.3，
      // 让 Node/OpenSSL 握手尽量贴近 Chrome/BoringSSL，避免裸 Node 指纹被 WAF 在握手阶段拦截。
      ...(parsed.protocol === 'https:' ? tlsOptions() : {}),
      agent: parsed.protocol === 'https:' ? _httpsKeepAliveAgent : _httpKeepAliveAgent,
    }

    let reqBodySent = false
    const req = protocol.request(options, (res) => {
      const statusCode = res.statusCode || 200
      const respHeaders = {}
      for (const [k, v] of Object.entries(res.headers)) {
        if (v !== undefined && v !== null) {
          respHeaders[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v)
        }
      }

      // Parse Set-Cookie
      const setCookieData = extractSetCookieHeaders(res.headers)
      if (setCookieData) {
        try { parseSetCookie(setCookieData, parsed.href) } catch (_) {}
      }

      // If noRedirect mode and server returned a redirect — return redirect info
      if (noRedirect && statusCode >= 300 && statusCode < 400 && respHeaders['location']) {
        debugLog(`FETCH SPIDER: noRedirect, returning ${statusCode} Location=${respHeaders['location'].substring(0, 80)}`)
        res.resume()
        resolve({
          content: '',
          statusCode,
          headers: respHeaders,
          finalUrl: url
        })
        return
      }

      // If normal mode and server returned a redirect — follow it
      if (!noRedirect && statusCode >= 300 && statusCode < 400 && respHeaders['location']) {
        const redirectUrl = resolveUrl(parsed.href, respHeaders['location'])
        debugLog(`FETCH SPIDER: following redirect ${statusCode} → ${redirectUrl.substring(0, 80)} remaining=${maxRedirects}`)
        res.resume()
        resolve(fetchUrlSpider(redirectUrl, reqHeaders, maxRedirects - 1, timeout))
        return
      }

      const ce = res.headers['content-encoding'] || ''
      const ct = res.headers['content-type'] || ''
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => {
        const buf = Buffer.concat(chunks)
        let raw
        try {
          if (ce.includes('gzip')) raw = zlib.gunzipSync(buf)
          else if (ce.includes('deflate')) raw = zlib.inflateSync(buf)
          else raw = buf
        } catch (_) { raw = buf }
        const stegoText = decodeImageStego(raw, ct)
        if (stegoText) {
          debugLog(`FETCH SPIDER: stego extracted ${stegoText.length} chars`)
          resolve({ content: stegoText, statusCode, headers: respHeaders, finalUrl: url })
          return
        }
        logVerbose(`FETCH SPIDER: completed in ${Date.now() - startTime}ms url=${url} status=${statusCode} size=${raw.length}`)
        resolve({
          content: smartDecode(raw, ct),
          statusCode,
          headers: respHeaders,
          finalUrl: url
        })
      })
      res.on('error', (e) => {
        logError(`FETCH SPIDER: res error for ${url}: ${e.message}`)
        reject(e)
      })
    })

    req.on('error', (e) => {
      logError(`FETCH SPIDER: req error for ${url}: ${e.message} code=${e.code}`)
      reject(e)
    })
    req.on('timeout', () => {
      req.destroy()
      reject(new Error('timeout'))
    })

    if (spiderMethod === 'POST' && spiderBody) {
      req.write(spiderBody)
    }
    req.end()
  })
}

function buildReqHeaders(parsedUrl, reqHeaders, isolateCookies = false) {
  const hostname = parsedUrl.hostname
  const port = parsedUrl.port
  const hostHeader = port ? `${hostname}:${port}` : hostname
  const origin = `${parsedUrl.protocol}//${hostHeader}`
  const explicitReferer = reqHeaders['Referer'] || reqHeaders['referer'] || ''
  const explicitOrigin = reqHeaders['Origin'] || reqHeaders['origin'] || ''
  const isBaiduCdn = /\.bdstatic\.com$/.test(hostname)
  const defaultReferer = explicitReferer || (isBaiduCdn ? 'https://haokan.baidu.com/' : `${origin}/`)
  const defaultOrigin = explicitOrigin || (isBaiduCdn ? 'https://haokan.baidu.com' : origin)
  // 浏览器指纹补齐：现代 Chrome 请求必备的 sec-ch-ua / sec-fetch-* / upgrade-insecure-requests 头。
  // 裸 Node 缺失这些头会被 WAF 判为自动化流量（详见 browserless/net/fingerprint.js）。
  // sec-fetch-site 按 Referer 是否跨域动态设定：跨站拉流= cross-site，同源= same-origin。
  const refererCrossSite = defaultReferer && !defaultReferer.startsWith(`${origin}/`)
  const headers = {
    'Host': hostHeader,
    'sec-ch-ua': reqHeaders['sec-ch-ua'] || reqHeaders['Sec-Ch-Ua'] || buildSecChUa(CHROME_MAJOR),
    'sec-ch-ua-mobile': reqHeaders['sec-ch-ua-mobile'] || reqHeaders['Sec-Ch-Ua-Mobile'] || '?0',
    'sec-ch-ua-platform': reqHeaders['sec-ch-ua-platform'] || reqHeaders['Sec-Ch-Ua-Platform'] || '"Windows"',
    'upgrade-insecure-requests': reqHeaders['upgrade-insecure-requests'] || reqHeaders['Upgrade-Insecure-Requests'] || '1',
    'User-Agent': reqHeaders['User-Agent'] || BROWSER_UA,
    'Accept': reqHeaders['Accept'] || '*/*',
    'sec-fetch-site': reqHeaders['sec-fetch-site'] || reqHeaders['Sec-Fetch-Site'] || (refererCrossSite ? 'cross-site' : 'same-origin'),
    'sec-fetch-mode': reqHeaders['sec-fetch-mode'] || reqHeaders['Sec-Fetch-Mode'] || 'cors',
    'sec-fetch-user': reqHeaders['sec-fetch-user'] || reqHeaders['Sec-Fetch-User'] || '?1',
    'sec-fetch-dest': reqHeaders['sec-fetch-dest'] || reqHeaders['Sec-Fetch-Dest'] || 'empty',
    'Accept-Language': 'zh-CN,zh;q=0.9',
    'Accept-Encoding': 'gzip, deflate',
    'Referer': defaultReferer,
    'Origin': defaultOrigin
  }
  for (const [k, v] of Object.entries(reqHeaders)) {
    const lk = k.toLowerCase()
    if (!['user-agent', 'accept', 'accept-language', 'accept-encoding', 'referer', 'origin', 'host',
      'sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform', 'upgrade-insecure-requests',
      'sec-fetch-site', 'sec-fetch-mode', 'sec-fetch-user', 'sec-fetch-dest'].includes(lk)) {
      if (v) headers[k] = v
    }
  }
  if (!headers['Accept-Encoding']) delete headers['Accept-Encoding']

  // Inject cookies from shared CookieJar (if not explicitly set by caller)
  // isolateCookies=true：下载模块走独立隔离环境，不读全局 CookieJar，避免切换频道污染下载任务
  const hasExplicitCookie = Object.keys(reqHeaders).some(k => k.toLowerCase() === 'cookie')
  if (!hasExplicitCookie && !isolateCookies) {
    const cookies = getCookiesForUrl(parsedUrl.href)
    if (cookies) {
      headers['Cookie'] = cookies
    }
  }

  return headers
}

module.exports = { initNetFetch, resolveUrl, getIpFamily, fetchUrlWithDns, fetchUrlSpider, buildReqHeaders, ALLOW_INSECURE_TLS }