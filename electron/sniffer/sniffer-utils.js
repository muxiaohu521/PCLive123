// ============================================================
// sniffer-utils.js —— 通用工具层
// 与站点无关的纯函数 + 无浏览器 HTTP 网络出口（browserlessFetch / session）。
// 不依赖站点模块与核心调度器，供 sniffer.js 与 sniffer-sites.js 复用。
// ============================================================
const http = require('http')
const https = require('https')
const zlib = require('zlib')
const { URL } = require('url')
const { BROWSER_UA, CHROME_MAJOR } = require('../core/ua')
// 浏览器网络指纹统一复用源：TLS/JA3 近似 + sec-ch-ua / sec-fetch-* 系列头
const { tlsOptions, buildSecChUa } = require('../browserless/net/fingerprint')
// 以下 URL 工具函数与 browserless/sites/common.js 共用同一实现，避免双份拷贝
const { isGatewayFlvUrl, guessFormatFromUrl, isUnplayableStreamUrl, extractVideoUrlsFromHtml } = require('../browserless/sites/common')
// TLS 证书校验策略统一由 net-fetch 集中管理，避免各处硬编码放行
const { ALLOW_INSECURE_TLS } = require('../network/net-fetch')

// Direct media URL patterns
const directMediaPatterns = [
  /\.m3u8(\?.*)?$/i, /\.mp4(\?.*)?$/i, /\.flv(\?.*)?$/i,
  /\.ts(\?.*)?$/i, /\.mpd(\?.*)?$/i, /\.mkv(\?.*)?$/i,
  /\.webm(\?.*)?$/i, /\.mov(\?.*)?$/i, /\.avi(\?.*)?$/i,
  /\.wmv(\?.*)?$/i, /\.m4v(\?.*)?$/i, /\.ogv(\?.*)?$/i,
  /\.m3u(\?.*)?$/i, /\.m4a(\?.*)?$/i, /\.aac(\?.*)?$/i,
]

// ============================================================
// 直播/点播站点硬编码分类
// 主体归类：
//   直播 = TV直播（央视频道/卫视频道/地方频道）+ 直播平台（斗鱼/虎牙/YY/抖音/快手）
//   点播 = 视频平台（爱奇艺/优酷/腾讯/芒果TV/哔哩哔哩）+ 网盘（迅雷/百度/阿里/天翼/移动/联通/夸克）
// 判定优先级：
//   1) 域名含 live 子域（live.xxx / xxx-live- 等）→ 直播（同时支持直播点播的站点）
//   2) 站点 id 硬编码归类
//   3) 域名硬编码归类
//   4) 返回 null，交回现有 Content-Length / m3u8 探测逻辑
// ============================================================

const LIVE_SITE_IDS = new Set([
  // 直播平台
  'douyu', 'huya', 'yy', 'douyin', 'kuaishou', 'bilibili-live',
  // TV直播：央视频道/卫视频道/地方频道
  'yangshipin', 'cctv', 'lotustv', 'hkstv',
  'dbw', 'fjtv', 'nmtv', 'gzstv', 'cztv', 'jxntv', 'hebrtv', 'sxrtv', 'snrtv',
  'jstv', 'iqilu', 'hnntv', 'gxtv', 'qtv', 'kankanews', 'hbtv', 'gdtv',
  'gansu', 'chongqing', 'yunnan', 'xizang',
])

const VOD_SITE_IDS = new Set([
  // 视频平台（bilibili 主体点播；iqiyi/youku/tencent/mgtv 预留）
  'bilibili', 'iqiyi', 'youku', 'tencent', 'qqvideo', 'mgtv',
])

const LIVE_HOST_HINTS = [
  // 直播平台
  'douyu.com', 'huya.com', 'yy.com', 'kuaishou.com', 'douyin.com',
  // TV直播：央视频道/卫视频道/地方频道
  'yangshipin.cn', 'tv.cctv.com',
  'yntv.cn', 'zhufengyunxz.cn', 'vtibet.cn', 'sxrtv.com', 'snrtv.com',
  'qtv.com.cn', 'nmtv.cn', 'lotustv.mo', 'quklive.com', 'kankanews.com',
  'jxntv.cn', 'jstv.com', 'iqilu.com', 'hnntv.cn', 'hkstv.tv', 'hebrts.cn',
  'hbtv.com.cn', 'gzstv.com', 'gxtv.cn', 'gdtv.cn', 'gstv.com.cn',
  'fjtv.net', 'dbw.cn', 'hljtv.com', 'cztv.com', 'cbg.cn',
]

const VOD_HOST_HINTS = [
  // 视频平台
  'iqiyi.com', 'youku.com', 'v.qq.com', 'bilibili.com', 'mgtv.com',
  // 网盘
  'xunlei.com', 'pan.baidu.com', 'baidupcs.com', 'aliyundrive.com', 'alipan.com',
  'cloud.189.cn', 'caiyun.139.com', 'pan.wo.cn', 'quark.cn',
]

// live 作为完整主机名标签出现（live.bilibili.com / live-pull.bilivideo.com / xxx-live.xxx）
// 避免误伤 deliver / olive / alive 等普通单词。
const LIVE_LABEL_RE = /(^|[-.])live([-.])/i

function extractHostname(url) {
  if (!url || typeof url !== 'string') return ''
  try { return new URL(url).hostname.toLowerCase() } catch (_) {
    const m = String(url).match(/^[a-z]+:\/\/([^/?#]+)/i)
    return (m ? m[1] : '').toLowerCase()
  }
}

// 返回 'live' | 'vod' | null（无法通过硬编码判定时返回 null，交回现有探测逻辑）
function classifyLiveOrVod(url, siteId) {
  const host = extractHostname(url)
  // 1) 同时支持直播点播的站点：域名含 live 子域优先判直播
  if (host && LIVE_LABEL_RE.test(host)) return 'live'
  // 2) 站点 id 硬编码
  const sid = siteId ? String(siteId).toLowerCase() : ''
  if (LIVE_SITE_IDS.has(sid)) return 'live'
  if (VOD_SITE_IDS.has(sid)) return 'vod'
  // 3) 域名硬编码
  if (host) {
    for (const h of LIVE_HOST_HINTS) if (host === h || host.endsWith('.' + h)) return 'live'
    for (const h of VOD_HOST_HINTS) if (host === h || host.endsWith('.' + h)) return 'vod'
  }
  return null
}

// ===== URL format probing =====

function probeContentTypeFast(url, httpMods) {
  return new Promise((resolve) => {
    // 第三方换票网关直接按 FLV 判定，跳过 HEAD 探测：HEAD 会跟随 302 提前消耗一次性换票 token
    if (isGatewayFlvUrl(url)) {
      resolve({ format: 'flv', contentType: '', finalUrl: url, isPlaylist: false, isFlv: true, hasContentLength: false })
      return
    }
    if (!/^https?:\/\//i.test(url)) {
      resolve({ format: guessFormatFromUrl(url), contentType: '', finalUrl: url, isPlaylist: false, isFlv: false, hasContentLength: false })
      return
    }
    let parsed
    try { parsed = new URL(url) } catch (_) {
      resolve({ format: guessFormatFromUrl(url), contentType: '', finalUrl: url, isPlaylist: false, isFlv: false, hasContentLength: false })
      return
    }
    const httpMod = parsed.protocol === 'https:' ? httpMods.https : httpMods.http
    const req = httpMod.request(parsed, {
      method: 'HEAD',
      headers: {
        'User-Agent': BROWSER_UA,
        'Accept': '*/*',
        'sec-ch-ua': buildSecChUa(CHROME_MAJOR),
        'sec-ch-ua-mobile': '?0',
        'sec-ch-ua-platform': '"Windows"',
        'upgrade-insecure-requests': '1',
        'sec-fetch-site': 'cross-site',
        'sec-fetch-mode': 'cors',
        'sec-fetch-user': '?1',
        'sec-fetch-dest': 'empty',
        'Accept-Language': 'zh-CN,zh;q=0.9',
      },
      rejectUnauthorized: !ALLOW_INSECURE_TLS,
      timeout: 5000,
      ...(parsed.protocol === 'https:' ? tlsOptions() : {}),
    }, res => {
      const status = res.statusCode || 200
      const ct = (res.headers['content-type'] || '').toLowerCase()
      const loc = (res.headers['location'] || '')
      res.destroy()
      if ([301, 302, 303, 307, 308].includes(status) && loc) {
        probeContentTypeFast(loc, httpMods).then(resolve)
        return
      }
      let format = guessFormatFromUrl(url)
      let isPlaylist = false
      let isFlv = false
      // 定长内容（响应头带 Content-Length）说明是完整点播文件，可 seek；缺省则多为 chunked 直播流
      const hasContentLength = typeof res.headers['content-length'] === 'string' && res.headers['content-length'] !== ''
      if (ct.includes('mpegurl') || ct.includes('m3u8')) { format = 'm3u8'; isPlaylist = true }
      else if (ct.includes('flv')) { format = 'flv'; isFlv = true }
      else if (ct.includes('mp2t') || ct.includes('mpeg')) { format = 'ts' }
      else if (ct.includes('mp4')) { format = 'mp4' }
      resolve({ format, contentType: ct, finalUrl: parsed.href, isPlaylist, isFlv, hasContentLength })
    })
    req.on('error', () => resolve({ format: guessFormatFromUrl(url), contentType: '', finalUrl: url, isPlaylist: false, isFlv: false, hasContentLength: false }))
    req.setTimeout(5000, () => { req.destroy(); resolve({ format: guessFormatFromUrl(url), contentType: '', finalUrl: url, isPlaylist: false, isFlv: false, hasContentLength: false }) })
    req.end()
  })
}

// ============================================================
// 无浏览器 HTTP 抓取器（视频流解析模式唯一网络出口）
// 视频流解析模式严禁加载网页、严禁使用浏览器网络栈，
// 所有解析请求统一走 Node.js 原生 http/https，返回对象兼容 fetch Response 的最小接口
// （ok / status / headers / text / arrayBuffer / json / buffer），可直接替换 session.fetch。
// ============================================================

const BROWSERLESS_UA = BROWSER_UA
const BROWSERLESS_MAX_REDIRECTS = 5
const BROWSERLESS_TIMEOUT = 15000

function browserlessFetch(url, opts = {}) {
  return new Promise((resolve, reject) => {
    let parsed
    try {
      parsed = new URL(url)
    } catch (_) {
      reject(new Error('invalid url: ' + url))
      return
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      reject(new Error('unsupported protocol: ' + parsed.protocol))
      return
    }
    const rawBody = opts.body == null ? null : opts.body
    const body = rawBody == null ? null : (Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody), 'utf8'))
    const method = (opts.method || 'GET').toUpperCase()
    // 浏览器指纹补齐：现代 Chrome 必备的 sec-ch-ua / sec-fetch-* / upgrade-insecure-requests 头。
    // 仅当 UA 为浏览器 UA 时注入；APP 协议请求（如央视频 APPSIGN、自定义非浏览器 UA）保持原样，
    // 避免给设备协议流量强加浏览器头导致服务端校验失败。
    const uaOverride = opts.headers && (opts.headers['User-Agent'] || opts.headers['user-agent'])
    const effectiveUa = uaOverride || BROWSERLESS_UA
    const isBrowserUa = effectiveUa === BROWSERLESS_UA || /Mozilla\/|Chrome\//.test(effectiveUa)
    const browserExtra = isBrowserUa ? {
      'sec-ch-ua': buildSecChUa(CHROME_MAJOR),
      'sec-ch-ua-mobile': '?0',
      'sec-ch-ua-platform': '"Windows"',
      'upgrade-insecure-requests': '1',
      'sec-fetch-site': 'cross-site',
      'sec-fetch-mode': 'cors',
      'sec-fetch-user': '?1',
      'sec-fetch-dest': 'empty',
    } : {}
    const headers = Object.assign({
      'User-Agent': BROWSERLESS_UA,
      'Accept': '*/*',
      'Accept-Language': 'zh-CN,zh;q=0.9',
    }, browserExtra, opts.headers || {})
    if (body != null) headers['Content-Length'] = body.length
    const mod = parsed.protocol === 'https:' ? https : http
    const req = mod.request({
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
      path: parsed.pathname + parsed.search,
      method,
      headers,
      rejectUnauthorized: !ALLOW_INSECURE_TLS,
      servername: parsed.hostname,
      // 浏览器 TLS 指纹近似（JA3），避免裸 Node 握手被 WAF 判为自动化流量。
      ...(parsed.protocol === 'https:' ? tlsOptions() : {}),
    }, (res) => {
      const status = res.statusCode || 0
      const location = res.headers['location']
      if ([301, 302, 303, 307, 308].includes(status) && location && (opts._redirects || 0) < BROWSERLESS_MAX_REDIRECTS) {
        res.resume()
        let nextUrl
        try { nextUrl = new URL(location, url).toString() } catch (_) { nextUrl = null }
        if (nextUrl) {
          resolve(browserlessFetch(nextUrl, Object.assign({}, opts, { _redirects: (opts._redirects || 0) + 1 })))
          return
        }
      }
      const chunks = []
      let stream = res
      const enc = String(res.headers['content-encoding'] || '').toLowerCase()
      if (enc === 'gzip') stream = res.pipe(zlib.createGunzip())
      else if (enc === 'deflate') stream = res.pipe(zlib.createInflate())
      else if (enc === 'br') stream = res.pipe(zlib.createBrotliDecompress())
      stream.on('data', (c) => chunks.push(Buffer.from(c)))
      stream.on('error', () => {})
      stream.on('end', () => {
        const buf = Buffer.concat(chunks)
        resolve({
          ok: status >= 200 && status < 300,
          status,
          url,
          headers: { get: (k) => res.headers[String(k).toLowerCase()] || null },
          text: () => Promise.resolve(buf.toString('utf8')),
          arrayBuffer: () => Promise.resolve(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)),
          buffer: () => Promise.resolve(buf),
          json: () => new Promise((res2, rej2) => {
            try { res2(JSON.parse(buf.toString('utf8'))) } catch (e) { rej2(e) }
          }),
        })
      })
    })
    req.on('error', (e) => reject(e))
    req.setTimeout(opts.timeout || BROWSERLESS_TIMEOUT, () => {
      req.destroy()
      reject(new Error('timeout'))
    })
    if (body != null) req.write(body)
    req.end()
  })
}

// 解析链路网络出口统一替换：
// 所有 resolvePlayUrl 解析器里的 session.defaultSession.fetch 一律走上面的 Node.js 原生 http，
// 不再经过 Chromium 网络栈，因此视频流解析模式既不加载网页也不依赖浏览器。
const session = {
  defaultSession: { fetch: browserlessFetch },
}

module.exports = {
  directMediaPatterns,
  extractVideoUrlsFromHtml,
  isGatewayFlvUrl,
  guessFormatFromUrl,
  isUnplayableStreamUrl,
  classifyLiveOrVod,
  probeContentTypeFast,
  session,
}