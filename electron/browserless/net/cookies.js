// cookies.js —— 极简 Cookie Jar（按域名+路径存储，支持 Set-Cookie 解析与回填），零依赖
function createCookieJar() {
  const store = new Map() // key: domain|path|name -> { value, expires, secure }

  function domainMatch(host, domain) {
    if (!domain) return true
    domain = domain.replace(/^\./, '')
    return host === domain || host.endsWith('.' + domain)
  }

  function pathMatch(path, cookiePath) {
    if (!cookiePath || cookiePath === '/') return true
    if (path === cookiePath) return true
    return path.startsWith(cookiePath) && cookiePath.endsWith('/')
  }

  function parseSetCookie(url, setCookieHeader) {
    if (!setCookieHeader) return
    const host = url.hostname.toLowerCase()
    const path = url.pathname || '/'
    for (const raw of String(setCookieHeader).split(/,(?=\s*[A-Za-z0-9_-]+=)/)) {
      const parts = raw.split(';')
      const firstEq = parts[0].indexOf('=')
      if (firstEq <= 0) continue
      const name = parts[0].slice(0, firstEq).trim()
      const value = parts[0].slice(firstEq + 1).trim()
      let domain = null, cookiePath = null, expires = null, secure = false
      for (let i = 1; i < parts.length; i++) {
        const kv = parts[i].trim()
        const eq = kv.indexOf('=')
        const k = (eq > 0 ? kv.slice(0, eq) : kv).toLowerCase()
        const v = eq > 0 ? kv.slice(eq + 1) : ''
        if (k === 'domain') domain = v.replace(/^\./, '')
        else if (k === 'path') cookiePath = v
        else if (k === 'expires') expires = new Date(v).getTime()
        else if (k === 'secure') secure = true
      }
      if (expires && expires < Date.now()) continue
      if (domain && !domainMatch(host, domain)) continue
      const key = `${domain || host}|${cookiePath || '/'}|${name}`
      store.set(key, { name, value, domain, path: cookiePath, expires, secure })
    }
  }

  function getCookieString(url) {
    const host = url.hostname.toLowerCase()
    const path = url.pathname || '/'
    const now = Date.now()
    const matched = []
    for (const [key, c] of store.entries()) {
      if (c.expires && c.expires < now) { store.delete(key); continue }
      if (!domainMatch(host, c.domain || host)) continue
      if (!pathMatch(path, c.path)) continue
      if (c.secure && url.protocol !== 'https:') continue
      matched.push(`${c.name}=${c.value}`)
    }
    return matched.join('; ')
  }

  function getAll() {
    return Array.from(store.values())
  }

  function clear() { store.clear() }

  return { parseSetCookie, getCookieString, getAll, clear }
}

module.exports = { createCookieJar }