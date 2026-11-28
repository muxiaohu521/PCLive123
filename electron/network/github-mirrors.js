const http = require('http')
const https = require('https')
const { URL } = require('url')
const { BROWSER_UA } = require('../core/ua')
const { logInfo, debugLog } = require('../core/logger')
const { ALLOW_INSECURE_TLS } = require('./net-fetch')
const { tlsOptions } = require('../browserless/net/fingerprint')

// ============ GitHub Mirror Fallback ============
const GITHUB_MIRRORS = [
  'https://gh-proxy.org/',
  'https://mirror.ghproxy.com/',
  'https://gh.llkk.cc/',
  'https://gh.jiasu.in/',
  'https://github.moeyy.xyz/',
  'https://gh.con.sh/',
  'https://gh.api.99988866.xyz/',
]

function stripGhProxy(url) {
  for (const mirror of GITHUB_MIRRORS) {
    if (url.startsWith(mirror)) {
      const inner = url.substring(mirror.length)
      if (/^https?:\/\/(?:raw\.githubusercontent\.com|github\.com)\/.+/i.test(inner)) {
        return { strippedUrl: inner, wasProxied: true }
      }
      return { strippedUrl: inner, wasProxied: true }
    }
  }
  if (/^https?:\/\/(?:raw\.githubusercontent\.com|github\.com)\/.+/i.test(url)) {
    return { strippedUrl: url, wasProxied: false }
  }
  return { strippedUrl: url, wasProxied: false }
}

// Speed-test all GitHub mirrors concurrently, return top 2 fastest
let fastestGitHubMirrors = null
let mirrorSpeedTestRunning = false

async function getFastestGitHubMirrors(timeout = 3000) {
  if (fastestGitHubMirrors) return fastestGitHubMirrors
  // Simple mutex to prevent concurrent speed-tests
  while (mirrorSpeedTestRunning) {
    await new Promise(r => setTimeout(r, 50))
    if (fastestGitHubMirrors) return fastestGitHubMirrors
  }
  mirrorSpeedTestRunning = true
  try {
    const results = await Promise.allSettled(
      GITHUB_MIRRORS.map(m => testMirrorSpeed(m, timeout))
    )
    const valid = results
      .filter(r => r.status === 'fulfilled' && r.value[1] !== Infinity)
      .map(r => r.value)
      .sort((a, b) => a[1] - b[1])

    fastestGitHubMirrors = valid.slice(0, 2).map(v => v[0])
    if (fastestGitHubMirrors.length === 0) {
      fastestGitHubMirrors = GITHUB_MIRRORS.slice(0, 2)
    }
    logInfo('GH MIRROR speed test complete, top 2: ' + fastestGitHubMirrors.join(', '))
    return fastestGitHubMirrors
  } finally {
    mirrorSpeedTestRunning = false
  }
}

function testMirrorSpeed(mirror, timeout) {
  return new Promise((resolve) => {
    const start = Date.now()
    try {
      const parsed = new URL(mirror)
      const httpMod = parsed.protocol === 'https:' ? https : http
      const req = httpMod.request(parsed.href, {
        method: 'HEAD',
        timeout: timeout,
        rejectUnauthorized: !ALLOW_INSECURE_TLS,
        headers: { 'User-Agent': BROWSER_UA },
        ...(parsed.protocol === 'https:' ? tlsOptions() : {}),
      }, (res) => {
        res.resume()
        res.on('end', () => {
          const elapsed = Date.now() - start
          debugLog('GH MIRROR speed: ' + mirror + ' = ' + elapsed + 'ms')
          resolve([mirror, elapsed])
        })
      })
      req.on('error', () => resolve([mirror, Infinity]))
      req.on('timeout', () => {
        req.destroy()
        resolve([mirror, Infinity])
      })
      req.end()
    } catch (_) {
      resolve([mirror, Infinity])
    }
  })
}

module.exports = { stripGhProxy, getFastestGitHubMirrors }