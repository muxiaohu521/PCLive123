const http = require('http')
const https = require('https')
const { URL } = require('url')
const { buildReqHeaders, getIpFamily, resolveUrl, ALLOW_INSECURE_TLS } = require('./net-fetch')
const { tlsOptions } = require('../browserless/net/fingerprint')
const { parseSetCookie, extractSetCookieHeaders } = require('../core/cookies')

function probeContentType(url, headers, forStreaming) {
  return new Promise((resolve) => {
    try {
      probeContentTypeCore(url, headers || {}, 20, resolve, forStreaming)
    } catch (e) {
      resolve({ contentType: '', isPlaylist: false, isFlv: false, finalUrl: url })
    }
  })
}

function probeContentTypeCore(url, headers, redirectsLeft, resolve, forStreaming) {
  if (redirectsLeft <= 0) return resolve({ contentType: '', isPlaylist: false, isFlv: false, finalUrl: url })
  if (!/^https?:\/\//i.test(url)) return resolve({ contentType: '', isPlaylist: false, isFlv: false, finalUrl: url })

  let parsed
  try { parsed = new URL(url) } catch (_) { return resolve({ contentType: '', isPlaylist: false, isFlv: false, finalUrl: url }) }

  const httpMod = parsed.protocol === 'https:' ? https : http
  const sendHeaders = buildReqHeaders(parsed, headers)

  // HEAD-first probe: follow redirects, check Content-Type header (no body consumed, safe for one-time tokens)
  const req = httpMod.request(parsed, {
    method: 'HEAD',
    headers: sendHeaders,
    rejectUnauthorized: !ALLOW_INSECURE_TLS,
    family: getIpFamily(parsed),
    timeout: forStreaming ? 0 : 8000,
    ...(parsed.protocol === 'https:' ? tlsOptions() : {}),
  }, res => {
    const status = res.statusCode || 200
    const ct = (res.headers['content-type'] || res.headers['Content-Type'] || '').toLowerCase()
    const loc = (res.headers['location'] || res.headers['Location'] || '')

    // Parse Set-Cookie from HEAD response (some servers set cookies on redirect check)
    const setCookieData = extractSetCookieHeaders(res.headers)
    if (setCookieData) {
      try { parseSetCookie(setCookieData, parsed.href) } catch (_) {}
    }

    if ([301, 302, 303, 307, 308].includes(status) && loc) {
      res.destroy()
      const nextUrl = resolveUrl(parsed.href, loc)
      probeContentTypeCore(nextUrl, headers, redirectsLeft - 1, resolve, forStreaming)
      return
    }

    // Detect format from Content-Type header (NO body consumed)
    if (ct.includes('application/vnd.apple.mpegurl') || ct.includes('application/x-mpegurl') || ct.includes('audio/mpegurl')) {
      res.destroy()
      return resolve({ contentType: ct, isPlaylist: true, isFlv: false, finalUrl: parsed.href })
    }
    if (ct.includes('video/x-flv') || ct.includes('video/flv')) {
      res.destroy()
      return resolve({ contentType: ct, isPlaylist: false, isFlv: true, finalUrl: parsed.href })
    }
    if (ct.includes('video/mp2t') || ct.includes('video/mpeg') || ct.includes('video/mp4')) {
      res.destroy()
      return resolve({ contentType: ct, isPlaylist: false, isFlv: false, finalUrl: parsed.href })
    }

    // Ambiguous Content-Type — fall back to GET + body-read (only for non-streaming probes)
    res.destroy()
    if (forStreaming) {
      // Don't consume body for streaming token URLs; guess from URL pattern
      const urlLower = parsed.pathname.toLowerCase()
      if (urlLower.endsWith('.m3u8') || urlLower.endsWith('.m3u')) {
        return resolve({ contentType: ct, isPlaylist: true, isFlv: false, finalUrl: parsed.href })
      }
      if (urlLower.endsWith('.flv')) {
        return resolve({ contentType: ct, isPlaylist: false, isFlv: true, finalUrl: parsed.href })
      }
      if (urlLower.endsWith('.mp4') || urlLower.endsWith('.mov') || urlLower.endsWith('.webm') || urlLower.endsWith('.mkv')) {
        return resolve({ contentType: 'video/mp4', isPlaylist: false, isFlv: false, finalUrl: parsed.href })
      }
      if (urlLower.endsWith('.ts') || urlLower.endsWith('.m2ts')) {
        return resolve({ contentType: 'video/mp2t', isPlaylist: false, isFlv: false, finalUrl: parsed.href })
      }
      // Can't determine — resolve as unknown, caller must handle
      return resolve({ contentType: ct, isPlaylist: false, isFlv: false, finalUrl: parsed.href })
    }

    probeContentTypeCoreGet(url, headers, redirectsLeft, resolve)
  })

  req.on('error', () => {
    // HEAD failed (some servers don't support it) — fall back to GET probe
    probeContentTypeCoreGet(url, headers, redirectsLeft, resolve)
  })
  if (forStreaming) {
    req.on('socket', (s) => { s.setNoDelay(true) })
    req.setTimeout(0)
  } else {
    req.setTimeout(8000, () => { req.destroy(); resolve({ contentType: '', isPlaylist: false, isFlv: false, finalUrl: parsed.href }) })
  }
  req.end()
}

function probeContentTypeCoreGet(url, headers, redirectsLeft, resolve) {
  if (redirectsLeft <= 0) return resolve({ contentType: '', isPlaylist: false, isFlv: false, finalUrl: url })
  if (!/^https?:\/\//i.test(url)) return resolve({ contentType: '', isPlaylist: false, isFlv: false, finalUrl: url })

  let parsed
  try { parsed = new URL(url) } catch (_) { return resolve({ contentType: '', isPlaylist: false, isFlv: false, finalUrl: url }) }

  const httpMod = parsed.protocol === 'https:' ? https : http
  const sendHeaders = buildReqHeaders(parsed, headers)

  const req = httpMod.get(parsed, {
    headers: sendHeaders,
    rejectUnauthorized: !ALLOW_INSECURE_TLS,
    family: getIpFamily(parsed),
    timeout: 8000,
    ...(parsed.protocol === 'https:' ? tlsOptions() : {}),
  }, res => {
    const status = res.statusCode || 200
    const ct = (res.headers['content-type'] || res.headers['Content-Type'] || '').toLowerCase()
    const loc = (res.headers['location'] || res.headers['Location'] || '')

    // Parse Set-Cookie from GET probe response
    const setCookieData = extractSetCookieHeaders(res.headers)
    if (setCookieData) {
      try { parseSetCookie(setCookieData, parsed.href) } catch (_) {}
    }

    if ([301, 302, 303, 307, 308].includes(status) && loc) {
      res.destroy()
      const nextUrl = resolveUrl(parsed.href, loc)
      probeContentTypeCoreGet(nextUrl, headers, redirectsLeft - 1, resolve)
      return
    }

    const chunks = []
    let resolved = false

    res.on('data', (chunk) => {
      if (resolved) return
      chunks.push(chunk)
      const totalSize = chunks.reduce((s, c) => s + c.length, 0)

      if (totalSize >= 4096) {
        resolved = true
        res.destroy()
        const buf = Buffer.concat(chunks)
        const str = buf.toString('utf8').substring(0, 4096)
        const isPlaylist = str.startsWith('#EXTM3U') || str.includes('\n#EXTM3U')
        const isFlv = buf[0] === 0x46 && buf[1] === 0x4C && buf[2] === 0x56
        resolve({ contentType: ct, isPlaylist, isFlv, finalUrl: parsed.href })
      }
    })

    res.on('end', () => {
      if (resolved) return
      resolved = true
      const buf = Buffer.concat(chunks)
      const str = buf.toString('utf8')
      let isPlaylist = str.startsWith('#EXTM3U') || str.includes('\n#EXTM3U')
      let isFlv = buf.length >= 3 && buf[0] === 0x46 && buf[1] === 0x4C && buf[2] === 0x56
      if (!isPlaylist && !isFlv) {
        const urlLower = parsed.pathname.toLowerCase()
        if (urlLower.endsWith('.m3u8') || urlLower.endsWith('.m3u')) isPlaylist = true
        else if (urlLower.endsWith('.flv')) isFlv = true
      }
      resolve({ contentType: ct, isPlaylist, isFlv, finalUrl: parsed.href })
    })

    res.on('error', () => {
      if (!resolved) { resolved = true; resolve({ contentType: ct, isPlaylist: false, isFlv: false, finalUrl: parsed.href }) }
    })
  })

  req.on('error', () => {
    resolve({ contentType: '', isPlaylist: false, isFlv: false, finalUrl: parsed.href })
  })
  req.setTimeout(8000, () => { req.destroy(); resolve({ contentType: '', isPlaylist: false, isFlv: false, finalUrl: parsed.href }) })
}

// 依据最终 URL 后缀与已知站点路径规则推断流格式，供 probe-stream / probe-gateway-format 共用
function inferFormatFromUrl(url, finalUrl, format) {
  if (format !== 'unknown') return format

  if (finalUrl) {
    const lower = finalUrl.split('?')[0].split('#')[0].toLowerCase()
    if (lower.endsWith('.m3u8') || lower.endsWith('.m3u')) return 'm3u8'
    if (lower.endsWith('.flv')) return 'flv'
    if (lower.endsWith('.mp4') || lower.endsWith('.mov') || lower.endsWith('.webm') || lower.endsWith('.mkv')) return 'mp4'
    if (lower.endsWith('.ts') || lower.endsWith('.m2ts')) return 'ts'
  }

  try {
    const p = new URL(url)
    const pathLower = p.pathname.toLowerCase()
    const hostLower = p.hostname.toLowerCase()
    if (/\.php\b/.test(pathLower)) {
      if (/\/(huya|douyu|yy)\.php\b/.test(pathLower)) format = 'flv'
      else format = 'm3u8'
    }
    if (/^live\.(ottiptv|metshop|iill)\.cc$/.test(hostLower) && /\/(huya|douyu|douyin|yy)\//.test(pathLower)) format = 'flv'
    if (/\.(ottiptv|metshop|iill)\.cc$/.test(hostLower) && /\/(huya|douyu|douyin|yy)\//.test(pathLower)) format = 'flv'
    if (/8505255\.xyz$/.test(hostLower)) format = 'm3u8'
    if (hostLower === 'live.264788.xyz') format = 'm3u8'
    if (/\.iill\.top$/.test(hostLower)) format = 'm3u8'
    if (hostLower === 'rihou.cc' && /\/tv\//.test(pathLower)) {
      const decodedPath = decodeURIComponent(pathLower)
      if (decodedPath.includes('[mg]')) format = 'm3u8'
    }
    if (format === 'unknown' && /(188766|52tb|migu)\.xyz$/i.test(hostLower)) format = 'm3u8'
    if (format === 'unknown' && /goodiptv\.club$/.test(hostLower) && /\.php\b/.test(pathLower)) format = 'm3u8'
    if (format === 'unknown' && /cntv\.sbs$/.test(hostLower)) format = 'm3u8'
    if (format === 'unknown' && /\blitenews\.cn$/.test(hostLower)) format = 'm3u8'
    if (format === 'unknown' && /\/pltv\//i.test(pathLower)) format = 'm3u8'
    if (format === 'unknown' && /^\/\d{6,}\//.test(pathLower)) format = 'm3u8'
    if (format === 'unknown' && /^\/(huya|douyu|douyin|yy|bilibili)\/\d+$/.test(pathLower)) format = 'flv'
  } catch (_) {}

  return format
}

module.exports = { probeContentType, inferFormatFromUrl }