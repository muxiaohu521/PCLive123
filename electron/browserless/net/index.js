// net/index.js —— 网络指纹层统一入口。createHttpClient 返回与 Electron session.fetch 形状一致的 fetch。
const { URL } = require('node:url')
const zlib = require('node:zlib')
const { h1Request, h2Request, REDIRECT_CODES } = require('./client')
const { createCookieJar } = require('./cookies')

// gzip/gunzip：站点层（如央视频 JCE 协议）所需的原始流压缩原语。
// 归属网络层而非密码层，因为压缩/解压与传输/响应体处理天然同源（client.js 已内置 node:zlib）。
// 站点模块仅通过 ctx.http.gzip / ctx.http.gunzip 访问，避免直接 require node:zlib，保持可移植性。
function gzipSync(data) {
  return new Uint8Array(zlib.gzipSync(data))
}
function gunzipSync(data) {
  return new Uint8Array(zlib.gunzipSync(data))
}

function createHttpClient(options) {
  options = options || {}
  const cfg = {
    chromeMajor: options.chromeMajor || '120',
    platform: options.platform || 'desktop',
    ua: options.ua,
    tls: options.tls,
    timeout: options.timeout || 15000,
    maxRedirects: options.maxRedirects !== undefined ? options.maxRedirects : 5,
    retries: options.retries || 0,
    http2: options.http2 !== undefined ? options.http2 : false,
    lookup: options.lookup
  }
  const jar = options.cookieJar || createCookieJar()

  function mergeHeaders(userHeaders) {
    return userHeaders || {}
  }

  // fetch 支持按请求分流客户端类型（opts.platform）：
  //   'desktop'（默认）桌面 Chrome UA + Windows sec-ch-ua；'mobile' 移动 Chrome UA + Android sec-ch-ua；
  //   'app' 原生 APP（不注入浏览器默认头，UA 由 opts.headers 显式指定，如央视频设备协议 cctv_app_tv）。
  // opts.ua 可单独覆盖 UA 字符串。UA 分流保证模拟桌面端与模拟 APP 的请求互不串味。
  async function fetch(url, opts) {
    opts = opts || {}
    let currentUrl = String(url)
    let method = (opts.method || 'GET').toUpperCase()
    let body = opts.body
    let redirects = 0
    let lastError = null

    for (let attempt = 0; attempt <= cfg.retries; attempt++) {
      try {
        redirects = 0
        currentUrl = String(url)
        while (true) {
          const u = new URL(currentUrl)
          const cookieStr = jar.getCookieString(u)
          const doReq = (cfg.http2 || (opts.http2 === true)) ? h2Request : h1Request
          const resp = await doReq(u, {
            method,
            headers: mergeHeaders(opts.headers),
            body,
            timeout: opts.timeout || cfg.timeout,
            tls: opts.tls || cfg.tls,
            chromeMajor: cfg.chromeMajor,
            platform: opts.platform || cfg.platform,
            ua: opts.ua || cfg.ua,
            lookup: opts.lookup || cfg.lookup,
            omitBrowserHeaders: opts.omitBrowserHeaders === true || opts.platform === 'app'
          }, cookieStr)

          // 回填 Cookie
          const setCookie = resp._headers && resp._headers['set-cookie']
          if (setCookie) {
            const arr = Array.isArray(setCookie) ? setCookie : [setCookie]
            for (const sc of arr) jar.parseSetCookie(u, sc)
          }

          // 重定向
          const location = resp._headers && resp._headers.location
          if (REDIRECT_CODES.includes(resp.status) && location) {
            if (redirects >= cfg.maxRedirects) return resp
            redirects++
            currentUrl = new URL(location, u).toString()
            if (resp.status === 303) { method = 'GET'; body = undefined }
            continue
          }
          return resp
        }
      } catch (e) {
        lastError = e
        if (attempt >= cfg.retries) throw e
        await new Promise((r) => setTimeout(r, 200 * (attempt + 1)))
      }
    }
    throw lastError || new Error('request failed')
  }

  // WebSocket 出口：站点层（如广东台会话握手）通过 ctx.http.ws 访问，避免直接依赖全局 WebSocket。
  // 返回与原生 WebSocket 同形状的对象（onopen/onmessage/onerror/onclose/send/close）。
  // opts 支持 { headers }，透传给原生 WebSocket 构造器（Node 22 / Electron 主进程内置 undici WebSocket）。
  function ws(url, opts) {
    const Ws = globalThis.WebSocket
    if (typeof Ws !== 'function') {
      throw new Error('当前运行环境不支持 WebSocket')
    }
    return new Ws(String(url), opts || undefined)
  }

  return {
    fetch,
    gzip: gzipSync,
    gunzip: gunzipSync,
    ws,
    getCookieString: (u) => jar.getCookieString(new URL(String(u))),
    setCookie: (u, sc) => jar.parseSetCookie(new URL(String(u)), sc),
    clearCookies: () => jar.clear(),
    cookieJar: jar,
    config: cfg
  }
}

module.exports = { createHttpClient }