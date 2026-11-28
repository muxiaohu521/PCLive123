// sites/common.js —— 站点层共享工具（可移植，不依赖 Node 专属 API / 浏览器内核）
const { b64decodeUtf8 } = require('../engine-core/helpers')

// 默认桌面 UA，与 net/fingerprint 层默认 chromeMajor=120 对齐；解析器可被 ctx.opts.ua 覆盖。
const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'

// 第三方换票网关直链识别：这些地址本身是「换取 FLV 流的换票入口」，服务端 302 到官方 CDN 返回真实流。
function isGatewayFlvUrl(url) {
  if (!url || typeof url !== 'string') return false
  try {
    const parsed = new URL(url)
    const path = decodeURIComponent(parsed.pathname)
    const host = parsed.hostname
    if (/^\/(huya|douyu|douyin|yy|bilibili)\/\d+$/.test(path)) return true
    if (/^\/(huya|douyu|yy)\.php\b/i.test(path)) return true
    if (/^live\.(ottiptv|metshop|iill)\.cc$/.test(host) && /\/(huya|douyu|douyin|yy)\//.test(path)) return true
    if (/^(www\.)?goodiptv\.club$/.test(host) && /\/(huya|douyu|yy|bilibili)\//.test(path)) return true
  } catch (_) {}
  return false
}

function guessFormatFromUrl(url) {
  if (isGatewayFlvUrl(url)) return 'flv'
  const lower = url.split('?')[0].split('#')[0].toLowerCase()
  if (lower.endsWith('.m3u8') || lower.endsWith('.m3u')) return 'm3u8'
  if (lower.endsWith('.flv')) return 'flv'
  if (lower.endsWith('.mp4') || lower.endsWith('.mov') || lower.endsWith('.webm') || lower.endsWith('.mkv')) return 'mp4'
  if (lower.endsWith('.ts') || lower.endsWith('.m2ts')) return 'ts'
  if (lower.endsWith('.mpd')) return 'mpd'
  if (lower.endsWith('.avi') || lower.endsWith('.wmv') || lower.endsWith('.m4v')) return 'mp4'
  if (/^rtmp[s]?:\/\//i.test(url)) return 'rtmp'
  if (/^rtsp:\/\//i.test(url)) return 'rtsp'
  if (/m3u8/i.test(url)) return 'm3u8'
  if (/mp4/i.test(url)) return 'mp4'
  if (/flv/i.test(url)) return 'flv'
  return 'unknown'
}

// 流地址合法性硬性校验（排除法，避免误杀不带后缀的合法流）
const UNPLAYABLE_STATIC_RE = /\.(css|js|mjs|json|png|jpe?g|gif|svg|ico|bmp|webp|woff2?|ttf|otf|eot|map|html?|xml|txt)(\?|#|$)/i
const UNPLAYABLE_EMBED_RE = /\/\/(?:[^/]+\/)*(?:embed|player)\//i
const UNPLAYABLE_API_RE = /\/api\//i
const MEDIA_SUFFIX_TEST_RE = /\.(m3u8|m3u|mp4|flv|mpd|ts|m2ts|mov|webm|mkv|m4v)(\?|#|$)/i
const LOCAL_PROXY_TEST_RE = /^http:\/\/127\.0\.0\.1:\d+\//i

function isUnplayableStreamUrl(url) {
  if (!url || typeof url !== 'string') return true
  const trimmed = url.trim()
  if (trimmed.length < 8) return true
  if (LOCAL_PROXY_TEST_RE.test(trimmed)) return false
  if (/^(rtmp[s]?|rtsp):\/\//i.test(trimmed)) return false
  if (!/^https?:\/\//i.test(trimmed)) return true
  const hasMediaSuffix = MEDIA_SUFFIX_TEST_RE.test(trimmed)
  if (UNPLAYABLE_STATIC_RE.test(trimmed)) return true
  if (UNPLAYABLE_EMBED_RE.test(trimmed) && !hasMediaSuffix) return true
  if (UNPLAYABLE_API_RE.test(trimmed) && !hasMediaSuffix) return true
  try {
    const pathname = new URL(trimmed).pathname
    if (!hasMediaSuffix && pathname.endsWith('/')) return true
  } catch (_) {
    return true
  }
  return false
}

// 通用 HTML 正则提取（纯 JS，零 Buffer 依赖），对 SPA 播放器资源/网页型地址做排除。
function extractVideoUrlsFromHtml(html, baseUrl) {
  const found = []
  const seen = new Set()

  const patterns = [
    { regex: /(https?:\/\/[^\s"'<>\[\]{}|\\^`]+?\.m3u8[^\s"'<>\[\]{}|\\^`]*)/gi },
    { regex: /(https?:\/\/[^\s"'<>\[\]{}|\\^`]+?\.mp4[^\s"'<>\[\]{}|\\^`]*)/gi },
    { regex: /(https?:\/\/[^\s"'<>\[\]{}|\\^`]+?\.flv[^\s"'<>\[\]{}|\\^`]*)/gi },
    { regex: /(https?:\/\/[^\s"'<>\[\]{}|\\^`]+?\.mpd[^\s"'<>\[\]{}|\\^`]*)/gi },
    { regex: /(https?:\/\/[^\s"'<>\[\]{}|\\^`]+?\.ts[^\s"'<>\[\]{}|\\^`]*)/gi },
    { regex: /(rtmp[ts]?:\/\/[^\s"'<>\[\]{}|\\^`]+)/gi },
    { regex: /(rtsp:\/\/[^\s"'<>\[\]{}|\\^`]+)/gi },
    { regex: /"url"\s*:\s*"(https?:\/\/[^"]*?(?:m3u8|mp4|flv|stream|live|play|hls)[^"]*)"/gi },
    { regex: /'url'\s*:\s*'(https?:\/\/[^']*?(?:m3u8|mp4|flv|stream|live|play|hls)[^']*)'/gi },
    { regex: /"src"\s*:\s*"(https?:\/\/[^"]*?(?:m3u8|mp4|flv|stream|live|play|hls)[^"]*)"/gi },
    { regex: /"video_url"\s*:\s*"(https?:\/\/[^"]+?)"/gi },
    { regex: /"stream_url"\s*:\s*"(https?:\/\/[^"]+?)"/gi },
    { regex: /"play_url"\s*:\s*"(https?:\/\/[^"]+?)"/gi },
    { regex: /"playurl"\s*:\s*"(https?:\/\/[^"]+?)"/gi },
    { regex: /"file"\s*:\s*"(https?:\/\/[^"]+?)"/gi },
    { regex: /"hls_url"\s*:\s*"(https?:\/\/[^"]+?)"/gi },
    { regex: /"flv_url"\s*:\s*"(https?:\/\/[^"]+?)"/gi },
    { regex: /[?&](?:url|src|video|play|stream|live|file)=((?:https?:)?\/\/[^&\s"'<>\[\]{}]+)/gi },
    { regex: /(thunder:\/\/[^\s"'<>]+)/gi },
    { regex: /(magnet:\?xt=urn:btih:[^\s"'<>]+)/gi },
    { regex: /var\s+\w+\s*=\s*["'](https?:\/\/[^"']+?(?:m3u8|mp4|flv|stream|live)[^"']*?)["']/gi },
    { regex: /let\s+\w+\s*=\s*["'](https?:\/\/[^"']+?(?:m3u8|mp4|flv|stream|live)[^"']*?)["']/gi },
    { regex: /const\s+\w+\s*=\s*["'](https?:\/\/[^"']+?(?:m3u8|mp4|flv|stream|live)[^"']*?)["']/gi },
    { regex: /(https?:\/\/[^\s"'<>`]+?\/(?:player|embed|video|play|live)\/[^\s"'<>`]+)/gi },
  ]

  for (const { regex } of patterns) {
    let match
    while ((match = regex.exec(html)) !== null) {
      let url = match[1] || match[0]
      url = url.replace(/[,;:!?)\]}>`\s]+$/, '').trim()
      if (url && url.length > 10 && !seen.has(url)) {
        seen.add(url)
        found.push(url)
      }
    }
  }

  // 解码 atob(base64) 得到完整 URL
  const b64Matches = html.matchAll(/atob\s*\(\s*["']([A-Za-z0-9+/=]{20,})["']\s*\)/g)
  for (const bm of b64Matches) {
    try {
      const decoded = b64decodeUtf8(bm[1])
      if (/^https?:\/\//i.test(decoded) && !seen.has(decoded)) {
        seen.add(decoded)
        found.push(decoded)
      }
    } catch (_) {}
  }

  const STATIC_RESOURCE_RE = /\.(css|js|mjs|json|png|jpe?g|gif|svg|ico|bmp|webp|woff2?|ttf|otf|eot|map|html?|xml|txt)(\?|#|$)/i
  const EMBED_PAGE_RE = /\/\/(?:[^/]+\/)*(?:embed|player)\//i
  const MEDIA_SUFFIX_RE = /\.(m3u8|m3u|mp4|flv|mpd|ts|m2ts|mov|webm|mkv|m4v)(\?|#|$)/i
  const kept = found.filter(u => {
    if (STATIC_RESOURCE_RE.test(u)) return false
    if (EMBED_PAGE_RE.test(u) && !MEDIA_SUFFIX_RE.test(u)) return false
    return true
  })

  if (baseUrl) {
    const baseClean = baseUrl.replace(/\/$/, '')
    return kept.filter(u => {
      const cleanU = u.replace(/\/$/, '')
      return cleanU !== baseClean && cleanU !== baseClean + '/'
    })
  }
  return kept
}

// 主播放列表下钻：若当前 m3u8 仍含 #EXT-X-STREAM-INF（单变体主列表），
// 其变体 URI 为相对路径，直接交给播放器会因相对路径解析错误导致 404。
// 逐层下钻到真正的媒体播放列表（不含 #EXT-X-STREAM-INF）后返回其 URL。
async function resolveMediaPlaylist(http, m3u8Url, headers) {
  let current = m3u8Url
  for (let depth = 0; depth < 4; depth++) {
    const resp = await http.fetch(current, { headers })
    if (!resp || resp.status !== 200) return null
    const text = await resp.text()
    if (text.indexOf('#EXT-X-STREAM-INF') < 0) return current
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
    if (lines.length === 0) return null
    let variant = lines[0]
    if (!/^https?:\/\//i.test(variant)) {
      variant = current.substring(0, current.lastIndexOf('/') + 1) + variant
    }
    current = variant
  }
  return null
}

module.exports = {
  DEFAULT_UA,
  guessFormatFromUrl,
  isUnplayableStreamUrl,
  isGatewayFlvUrl,
  extractVideoUrlsFromHtml,
  resolveMediaPlaylist,
}