// 共享 CookieJar（从 main.js 抽出）：
// 跨 Node http/https 与 Electron net.request 共享 Cookie。
// Key: domain (e.g. "example.com"), Value: Map<cookieName, {name, value, path, expires, secure, httpOnly, sameSite, domain}>
const cookieStore = new Map()

function cookieGetDomain(url) {
  try {
    const u = new URL(url)
    let hostname = u.hostname
    hostname = hostname.replace(/^\.+|\.+$/g, '')
    if (hostname.startsWith('.')) hostname = hostname.slice(1)
    return hostname
  } catch (_) { return null }
}

function cookieGetDomainVariants(hostname) {
  const parts = hostname.split('.')
  const variants = [hostname]
  for (let i = 1; i < parts.length - 1; i++) {
    variants.push('.' + parts.slice(i).join('.'))
  }
  if (parts.length > 1) {
    variants.push('.' + parts.slice(1).join('.'))
  }
  return variants
}

function cookiePathMatch(cookiePath, requestPath) {
  if (!cookiePath || cookiePath === '/') return true
  const rp = requestPath || '/'
  if (rp === cookiePath) return true
  if (rp.startsWith(cookiePath + '/')) return true
  if (cookiePath.endsWith('/') && rp.startsWith(cookiePath)) return true
  return false
}

function parseSetCookie(setCookieStr, requestUrl) {
  if (!setCookieStr) return []
  const domain = cookieGetDomain(requestUrl)
  if (!domain) return []
  const pathName = (() => { try { return new URL(requestUrl).pathname } catch (_) { return '/' } })()

  const results = []
  const cookies = Array.isArray(setCookieStr) ? setCookieStr : [setCookieStr]

  for (const raw of cookies) {
    const parts = raw.split(';').map(s => s.trim())
    const kv = parts[0].split('=')
    if (kv.length < 2) continue
    const name = kv[0].trim()
    const value = kv.slice(1).join('=').trim()
    if (!name) continue

    let path = '/'
    let expires = null
    let httpOnly = false
    let secure = false
    let sameSite = null
    let cookieDomain = null

    for (let i = 1; i < parts.length; i++) {
      const attr = parts[i]
      const eqIdx = attr.indexOf('=')
      const attrName = (eqIdx >= 0 ? attr.substring(0, eqIdx) : attr).trim().toLowerCase()
      const attrValue = eqIdx >= 0 ? attr.substring(eqIdx + 1).trim() : ''

      if (attrName === 'path') {
        path = attrValue || '/'
      } else if (attrName === 'domain') {
        cookieDomain = attrValue
      } else if (attrName === 'expires') {
        try { expires = new Date(attrValue).getTime() } catch (_) { expires = null }
      } else if (attrName === 'max-age') {
        try {
          const age = parseInt(attrValue, 10)
          if (!isNaN(age)) expires = Date.now() + age * 1000
        } catch (_) {}
      } else if (attrName === 'httponly') {
        httpOnly = true
      } else if (attrName === 'secure') {
        secure = true
      } else if (attrName === 'samesite') {
        sameSite = attrValue.toLowerCase()
      }
    }

    const storeDomain = cookieDomain || domain
    if (!storeDomain) continue

    // don't add secure cookies for http requests
    if (secure && requestUrl.startsWith && requestUrl.startsWith('http://')) continue

    const cookieObj = { name, value, path, expires, secure, httpOnly, sameSite, domain: storeDomain }

    results.push(cookieObj)

    if (!cookieStore.has(storeDomain)) {
      cookieStore.set(storeDomain, new Map())
    }
    cookieStore.get(storeDomain).set(name, cookieObj)
  }

  // Clean expired cookies periodically
  const now = Date.now()
  for (const [dom, cookies] of cookieStore) {
    for (const [n, c] of cookies) {
      if (c.expires && c.expires < now) {
        cookies.delete(n)
      }
    }
    if (cookies.size === 0) cookieStore.delete(dom)
  }

  return results
}

function getCookiesForUrl(url) {
  const hostname = cookieGetDomain(url)
  if (!hostname) return ''
  const pathName = (() => { try { return new URL(url).pathname } catch (_) { return '/' } })()
  const isSecure = url.startsWith('https://')
  const now = Date.now()

  const variants = cookieGetDomainVariants(hostname)
  const matched = new Map()

  for (const variant of variants) {
    const cookies = cookieStore.get(variant)
    if (!cookies) continue
    for (const [name, c] of cookies) {
      if (matched.has(name)) continue
      if (c.expires && c.expires < now) continue
      if (c.secure && !isSecure) continue
      if (!cookiePathMatch(c.path, pathName)) continue
      matched.set(name, c.value)
    }
  }

  if (matched.size === 0) return ''
  return Array.from(matched.entries()).map(([k, v]) => `${k}=${v}`).join('; ')
}

function extractSetCookieHeaders(headers) {
  if (!headers) return null
  const keys = Object.keys(headers)
  const candidates = keys.filter(k => k.toLowerCase() === 'set-cookie')
  if (candidates.length === 0) return null
  if (candidates.length === 1) return headers[candidates[0]]
  return candidates.map(k => headers[k]).flat()
}

module.exports = { parseSetCookie, getCookiesForUrl, extractSetCookieHeaders }