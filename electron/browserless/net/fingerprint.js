// fingerprint.js —— 浏览器网络指纹：Header 顺序 + TLS/JA3 近似配置 + UA 生成（可配置，可移植）
// 无浏览器内核环境下，用 Node 网络栈尽力模拟 Chrome 的 TLS 握手与 Header 顺序，降低被反爬识别的概率。

function buildUa(chromeMajor, platform) {
  const v = chromeMajor || '120'
  if (platform === 'mobile') {
    return `Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v}.0.0.0 Mobile Safari/537.36`
  }
  return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v}.0.0.0 Safari/537.36`
}

function buildSecChUa(chromeMajor) {
  const v = chromeMajor || '120'
  return `"Not.A/Brand";v="8", "Chromium";v="${v}", "Google Chrome";v="${v}"`
}

// 默认 Header 顺序（Chrome 典型 GET 请求顺序；Host/Connection/Content-Length 由 Node 自动补充）
const DEFAULT_HEADER_ORDER = [
  'sec-ch-ua',
  'sec-ch-ua-mobile',
  'sec-ch-ua-platform',
  'upgrade-insecure-requests',
  'user-agent',
  'accept',
  'sec-fetch-site',
  'sec-fetch-mode',
  'sec-fetch-user',
  'sec-fetch-dest',
  'referer',
  'accept-encoding',
  'accept-language',
  'cookie'
]

function defaultHeaders(cfg) {
  cfg = cfg || {}
  const ua = cfg.ua || buildUa(cfg.chromeMajor, cfg.platform)
  return {
    'sec-ch-ua': buildSecChUa(cfg.chromeMajor),
    'sec-ch-ua-mobile': cfg.platform === 'mobile' ? '?1' : '?0',
    'sec-ch-ua-platform': cfg.platform === 'mobile' ? '"Android"' : '"Windows"',
    'upgrade-insecure-requests': '1',
    'user-agent': ua,
    'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7',
    'sec-fetch-site': 'none',
    'sec-fetch-mode': 'navigate',
    'sec-fetch-user': '?1',
    'sec-fetch-dest': 'document',
    'accept-encoding': 'gzip, deflate, br, zstd',
    'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8'
  }
}

// 合并用户自定义 Header，保持默认顺序；自定义键若已存在则原位覆盖（大小写不敏感），否则追加到末尾。
// cfg.omitBrowserHeaders 为 true 时不注入 Chrome 默认头（用于设备协议等模拟非浏览器客户端 API 的请求）。
function buildHeaders(cfg, overrides) {
  const defaults = (cfg && cfg.omitBrowserHeaders) ? {} : defaultHeaders(cfg)
  const merged = Object.assign({}, defaults, overrides || {})
  const lowerToActual = new Map()
  for (const k of Object.keys(merged)) {
    const lk = k.toLowerCase()
    if (!lowerToActual.has(lk)) lowerToActual.set(lk, k)
  }
  const order = []
  const seen = new Set()
  for (const lk of DEFAULT_HEADER_ORDER) {
    const actual = lowerToActual.get(lk)
    if (actual) { order.push(actual); seen.add(lk) }
  }
  for (const k of Object.keys(merged)) {
    const lk = k.toLowerCase()
    if (!seen.has(lk)) { order.push(k); seen.add(lk) }
  }
  const out = []
  for (const k of order) {
    const v = merged[k]
    if (v !== undefined && v !== null) out.push([k, String(v)])
  }
  return out
}

// TLS 指纹近似配置（Node/OpenSSL 能控制的部分）。Chrome 现代版本主要用 TLS1.3 + X25519 + 少量 AES-GCM。
function tlsOptions(cfg) {
  cfg = cfg || {}
  return {
    minVersion: cfg.minVersion || 'TLSv1.2',
    maxVersion: cfg.maxVersion || 'TLSv1.3',
    ecdhCurve: 'X25519:prime256v1:secp384r1',
    // OpenSSL 密码串，尽量贴近 Chrome 的 TLS1.3/AES-GCM 优先
    ciphers: cfg.ciphers || [
      'TLS_AES_128_GCM_SHA256',
      'TLS_AES_256_GCM_SHA384',
      'TLS_CHACHA20_POLY1305_SHA256',
      'ECDHE-ECDSA-AES128-GCM-SHA256',
      'ECDHE-RSA-AES128-GCM-SHA256',
      'ECDHE-ECDSA-AES256-GCM-SHA384',
      'ECDHE-RSA-AES256-GCM-SHA384'
    ].join(':'),
    honorCipherOrder: true
  }
}

module.exports = { buildHeaders, buildSecChUa, tlsOptions }