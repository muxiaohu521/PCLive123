// client.js —— HTTP 客户端：https(HTTP/1.1) + http2，浏览器化 Header 顺序/TLS 指纹，重定向/解压/超时/重试
const http = require('node:http')
const https = require('node:https')
const http2 = require('node:http2')
const zlib = require('node:zlib')
const { URL } = require('node:url')
const { bytesToUtf8 } = require('../crypto/encoding')
const { buildHeaders, tlsOptions } = require('./fingerprint')

const REDIRECT_CODES = [301, 302, 303, 307, 308]

// 浏览器化连接池：复用 TCP/TLS 连接（keep-alive），避免每个分片/清单请求都重新三次握手 + TLS 握手。
// maxSockets 对齐浏览器 HTTP/1.1 每 host 6 并发连接，天然充当「并行分片预取」的并发上限；
// keepAliveMsecs 拉长空闲连接存活时间，适配直播分片「间歇但有规律」的取流节奏。
const httpKeepAliveAgent = new http.Agent({ keepAlive: true, maxSockets: 6, maxFreeSockets: 6, keepAliveMsecs: 60000 })
const httpsKeepAliveAgent = new https.Agent({ keepAlive: true, maxSockets: 6, maxFreeSockets: 6, keepAliveMsecs: 60000 })

function decodeBody(buf, encoding) {
  const enc = (encoding || '').toLowerCase()
  if (enc === 'gzip' || enc === 'x-gzip') return zlib.gunzipSync(buf)
  if (enc === 'deflate') {
    try { return zlib.inflateSync(buf) } catch (_) { return zlib.inflateRawSync(buf) }
  }
  if (enc === 'br') return zlib.brotliDecompressSync(buf)
  return buf
}

class HttpResponse {
  constructor(status, headers, rawHeaders, body, url) {
    this._status = status
    this._headers = headers // 小写键 -> 值（set-cookie 为数组）
    this._rawHeaders = rawHeaders
    this._body = body // Uint8Array（已解压）
    this.url = url
  }
  get ok() { return this._status >= 200 && this._status < 400 }
  get status() { return this._status }
  get statusCode() { return this._status }
  get headers() {
    const h = Object.assign({}, this._headers)
    h.get = (name) => {
      const v = this._headers[String(name).toLowerCase()]
      return Array.isArray(v) ? v.join(', ') : v
    }
    return h
  }
  async text() { return bytesToUtf8(this._body) }
  async json() { return JSON.parse(await this.text()) }
  async arrayBuffer() {
    return this._body.buffer.slice(this._body.byteOffset, this._body.byteOffset + this._body.byteLength)
  }
}

function collectStream(stream) {
  return new Promise((resolve, reject) => {
    const chunks = []
    stream.on('data', (c) => chunks.push(c))
    stream.on('end', () => resolve(Buffer.concat(chunks)))
    stream.on('error', reject)
  })
}

// HTTP/1.1（http/https）单次请求
function h1Request(u, options, cookieString) {
  return new Promise((resolve, reject) => {
    const isHttps = u.protocol === 'https:'
    const lib = isHttps ? https : http
    const port = u.port || (isHttps ? 443 : 80)
    const req = lib.request({
      hostname: u.hostname,
      port,
      path: u.pathname + u.search,
      method: options.method || 'GET',
      ...(isHttps ? tlsOptions(options.tls) : {}),
      ...(options.lookup ? { lookup: options.lookup } : {}),
      agent: isHttps ? httpsKeepAliveAgent : httpKeepAliveAgent
    })
    // 按序设置 Header（保序）
    const pairs = buildHeaders(options, options.headers || {})
    for (const [k, v] of pairs) {
      if (k.toLowerCase() === 'host' || k.toLowerCase() === 'content-length') continue
      req.setHeader(k, v)
    }
    if (cookieString) req.setHeader('Cookie', cookieString)
    const timeout = options.timeout || 15000
    req.setTimeout(timeout, () => req.destroy(new Error('HTTP request timeout')))
    req.on('response', (res) => {
      collectStream(res).then((raw) => {
        const body = decodeBody(raw, res.headers['content-encoding'])
        resolve(new HttpResponse(res.statusCode || 0, res.headers, res.rawHeaders, new Uint8Array(body), u.toString()))
      }).catch(reject)
    })
    req.on('error', reject)
    if (options.body !== undefined && options.body !== null) {
      const bodyLen = typeof options.body === 'string'
        ? Buffer.byteLength(options.body, 'utf8')
        : (options.body.byteLength != null ? options.body.byteLength : options.body.length)
      req.setHeader('Content-Length', bodyLen)
      req.write(options.body)
    }
    req.end()
  })
}

// HTTP/2 单次请求
function h2Request(u, options, cookieString) {
  return new Promise((resolve, reject) => {
    const connectOpts = Object.assign({}, tlsOptions(options.tls))
    if (options.lookup) connectOpts.lookup = options.lookup
    const client = http2.connect(`https://${u.hostname}:${u.port || 443}`, connectOpts)
    let settled = false
    const timeout = options.timeout || 15000
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      client.destroy()
      reject(new Error('HTTP2 request timeout'))
    }, timeout)
    client.on('error', (e) => { if (!settled) { settled = true; clearTimeout(timer); reject(e) } })
    const reqHeaders = {
      ':method': options.method || 'GET',
      ':path': u.pathname + u.search,
      ':scheme': 'https',
      ':authority': u.hostname
    }
    for (const [k, v] of buildHeaders(options, options.headers || {})) {
      const lk = k.toLowerCase()
      if (['host', 'content-length', 'connection', 'keep-alive', 'transfer-encoding', 'upgrade'].includes(lk)) continue
      reqHeaders[lk] = v
    }
    if (cookieString) reqHeaders.cookie = cookieString
    const req = client.request(reqHeaders)
    let statusCode = 0
    let resHeaders = {}
    let rawHeaders = []
    req.on('response', (hdrs) => {
      statusCode = Number(hdrs[':status'] || 0)
      resHeaders = {}
      for (const k of Object.keys(hdrs)) if (k[0] !== ':') resHeaders[k.toLowerCase()] = hdrs[k]
    })
    req.on('error', (e) => { if (!settled) { settled = true; clearTimeout(timer); reject(e) } })
    collectStream(req).then((raw) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const body = decodeBody(raw, resHeaders['content-encoding'])
      client.close()
      resolve(new HttpResponse(statusCode, resHeaders, rawHeaders, new Uint8Array(body), u.toString()))
    }).catch((e) => { if (!settled) { settled = true; clearTimeout(timer); client.close(); reject(e) } })
    if (options.body) req.write(options.body)
    req.end()
  })
}

module.exports = { h1Request, h2Request, REDIRECT_CODES }