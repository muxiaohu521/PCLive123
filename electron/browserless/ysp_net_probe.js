/**
 * ysp_net_probe.js —— 央视频浏览器真实解析流程探针（独立运行，不依赖主应用）。
 *
 * 目的：用项目内置浏览器内核（BrowserWindow + Chromium 原生网络栈）真实播放一个央视频频道，
 *       通过 CDP Network 域完整记录「网页版」从页面加载到取流的每一步：
 *       CAPI(pg) → bkliveinfo 签名接口 → m3u8 清单 → TS 分片，
 *       包含每个请求的完整请求头、响应状态码、响应头与关键响应体。
 *
 * 产出 logs/ysp-net-probe.log，用于与「视频流解析版」（Java LocalHttpProxy 标准取流 + 本地代理）
 * 逐项比对，定位 CDN 风控差异。
 *
 * 用法（在项目根目录）：
 *   node_modules\.bin\electron.cmd electron\browserless\ysp_net_probe.js <pid> [时长秒]
 *   例：node_modules\.bin\electron.cmd electron\browserless\ysp_net_probe.js 600001859 45
 */
const { app, BrowserWindow } = require('electron')
const path = require('path')
const fs = require('fs')

const STEALTH_PRELOAD = path.join(__dirname, '../sniffer/sniffer-preload.js')
const LOG_PATH = path.join(__dirname, '..', '..', 'logs', 'ysp-net-probe.log')

const pid = String(process.argv[2] || '600001859')
const DURATION_SEC = Number(process.argv[3] || 45)
const PAGE_URL = 'https://www.yangshipin.cn/tv/home?pid=' + pid

// 本地时间戳（含时区偏移）：toISOString() 固定返回 UTC，非零时区下日期会慢 8 小时，改用本地时间 + 偏移。
function formatLocalTimestamp(d) {
  const p = (n, len) => String(n).padStart(len || 2, '0')
  const off = -d.getTimezoneOffset()
  const sign = off >= 0 ? '+' : '-'
  const abs = Math.abs(off)
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
    'T' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds()) +
    '.' + p(d.getMilliseconds(), 3) + sign + p(Math.floor(abs / 60)) + ':' + p(abs % 60)
}

function log(msg) {
  const line = '[' + formatLocalTimestamp(new Date()) + '] ' + msg
  console.log(line)
  try { fs.appendFileSync(LOG_PATH, line + '\n') } catch (_) {}
}

// 只记录与「取流解析」相关的请求，过滤掉图片/CSS/JS/字体等无关资源。
const INTEREST_HOST_RE = /(yangshipin\.cn|cctv\.cn|ysp\.cctv\.cn|cctv\.com|cdn\.)/i
const INTEREST_PATH_RE = /(\.m3u8|\.ts\b|\.flv|\.mp4|bkliveinfo|api\/oms|capi)/i
function isInteresting(url) {
  if (!url) return false
  try {
    const u = new URL(url)
    if (INTEREST_HOST_RE.test(u.hostname) && !/\.(css|js|png|jpe?g|gif|svg|ico|woff2?|ttf|map)(\?|$)/i.test(u.pathname)) return true
    return INTEREST_PATH_RE.test(url)
  } catch (_) { return INTEREST_PATH_RE.test(url) }
}

// 请求头精简（保留影响 CDN 判定的关键字段）
const REQ_HEADER_KEYS = [
  'user-agent', 'referer', 'origin', 'accept', 'accept-language', 'accept-encoding',
  'sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform', 'sec-fetch-site', 'sec-fetch-mode',
  'sec-fetch-dest', 'sec-fetch-user', 'cookie', 'host', 'range', 'x-requested-with',
  'uid', 'content-type', 'content-length',
]
const RES_HEADER_KEYS = [
  'content-type', 'content-length', 'content-encoding', 'content-range', 'accept-ranges',
  'access-control-allow-origin', 'access-control-allow-methods', 'access-control-allow-headers',
  'access-control-allow-credentials', 'server', 'x-cache', 'x-cache-lookup', 'via',
  'cache-control', 'expires', 'etag', 'last-modified', 'location',
]
function filterHeaders(headers, keys) {
  if (!headers) return {}
  const out = {}
  for (const [k, v] of Object.entries(headers)) {
    if (keys.includes(String(k).toLowerCase())) out[k] = v
  }
  return out
}

function fmtHeaders(h) {
  return JSON.stringify(h)
}

const collected = { req: 0, res: 0, bodies: [], errors: [] }

async function run() {
  app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required')
  app.commandLine.appendSwitch('disable-features', 'PreloadMediaEngagementData,MediaEngagementBypassAutoplayPolicies')

  await app.whenReady()

  log('PROBE-START pid=' + pid + ' duration=' + DURATION_SEC + 's url=' + PAGE_URL)
  log('PROBE-CHROME versions.chrome=' + process.versions.chrome + ' electron=' + process.versions.electron)

  const win = new BrowserWindow({
    width: 1280, height: 720, show: false,
    webPreferences: {
      preload: STEALTH_PRELOAD,
      nodeIntegration: false,
      contextIsolation: false,
      webSecurity: false,
      sandbox: false,
      javascript: true,
      images: true,
      plugins: true,
      autoplayPolicy: 'no-user-gesture-required',
    },
  })

  try {
    win.webContents.debugger.attach('1.3')
    log('PROBE-CDP attached')
  } catch (e) {
    log('PROBE-CDP attach failed: ' + e.message)
  }

  win.webContents.debugger.sendCommand('Network.enable', {
    maxTotalBufferSize: 128 * 1024 * 1024,
    maxResourceBufferSize: 16 * 1024 * 1024,
  }).catch((e) => log('PROBE Network.enable failed: ' + e.message))

  win.webContents.debugger.on('message', (_event, method, params) => {
    try {
      if (method === 'Network.requestWillBeSent') {
        const r = params.request || {}
        const url = r.url || ''
        if (!isInteresting(url)) return
        collected.req++
        const initiator = params.initiator ? (params.initiator.type || '') : ''
        log(`REQ #${collected.req} method=${r.method} initiator=${initiator} url=${url}`)
        log(`  REQ-HEADERS ${fmtHeaders(filterHeaders(r.headers, REQ_HEADER_KEYS))}`)
        if (r.postData) {
          const cap = /get_live_info/i.test(url) ? 4000 : 400
          log(`  REQ-POSTDATA ${String(r.postData).substring(0, cap)}`)
        }
      } else if (method === 'Network.responseReceived') {
        const resp = params.response || {}
        const url = resp.url || ''
        if (!isInteresting(url)) return
        collected.res++
        log(`RES #${collected.res} status=${resp.status} mime=${resp.mimeType} type=${params.type} url=${url}`)
        log(`  RES-HEADERS ${fmtHeaders(filterHeaders(resp.headers, RES_HEADER_KEYS))}`)
      } else if (method === 'Network.loadingFailed') {
        const url = (params || {}).url || ''
        if (isInteresting(url)) {
          collected.errors.push(url)
          log(`NET-FAIL url=${url} error=${params.errorText} blocked=${params.blockedReason || ''}`)
        }
      }
    } catch (e) {
      log('PROBE message handler error: ' + e.message)
    }
  })

  // 抓取 m3u8 / bkliveinfo 接口的响应体（TS 分片二进制过大，跳过）
  const requestMap = new Map() // requestId -> url
  win.webContents.debugger.on('message', async (_event, method, params) => {
    try {
      if (method === 'Network.requestWillBeSent') {
        requestMap.set(params.requestId, params.request && params.request.url)
      } else if (method === 'Network.loadingFinished') {
        const url = requestMap.get(params.requestId)
        if (!url) return
        const isApi = /get_live_info|player\/auth|\/open\/token/i.test(url)
        if (!/\.m3u8(\?|$)/i.test(url) && !isApi) return
        try {
          const body = await win.webContents.debugger.sendCommand('Network.getResponseBody', { requestId: params.requestId })
          const text = body && body.base64Encoded ? Buffer.from(body.body, 'base64').toString('utf8') : (body && body.body)
          let label = 'M3U8-BODY'
          if (/get_live_info/i.test(url)) label = 'GET_LIVE_INFO-BODY'
          else if (/player\/auth/i.test(url)) label = 'PLAYER_AUTH-BODY'
          else if (/open\/token/i.test(url)) label = 'OPEN_TOKEN-BODY'
          log(`${label} url=${url}\n${String(text).substring(0, 4000)}`)
          collected.bodies.push({ label, url, text: String(text) })
        } catch (e) {
          log(`BODY-FETCH-FAIL url=${url} err=${e.message}`)
        }
      }
    } catch (e) { /* ignore */ }
  })

  win.webContents.on('did-finish-load', () => {
    log('PAGE did-finish-load')
    // 页面加载完成后，尽力触发视频真实播放，让 hls.js 持续拉取清单与分片。
    const PLAY_SCRIPT = `
      (function(){
        var played = 0;
        function tryPlay(){
          var vids = document.querySelectorAll('video');
          for (var i=0;i<vids.length;i++){
            var v = vids[i];
            v.muted = true; v.defaultMuted = true;
            var p = v.play();
            if (p && p.catch) p.catch(function(){});
            played++;
          }
          return played;
        }
        tryPlay();
        setInterval(tryPlay, 2000);
      })()
    `
    win.webContents.executeJavaScript(PLAY_SCRIPT).catch(() => {})
    // 遍历 iframe 内的播放器（央视频播放器可能在 iframe 中）
    const IFRAME_SCRIPT = `
      (function(){
        function walk(doc, d){
          if(!doc || d>4) return;
          try {
            var vids = doc.querySelectorAll('video');
            for (var i=0;i<vids.length;i++){
              var v = vids[i]; v.muted = true; v.defaultMuted = true;
              var p = v.play(); if (p && p.catch) p.catch(function(){});
            }
            var frames = doc.querySelectorAll('iframe');
            for (var j=0;j<frames.length;j++){
              try { walk(frames[j].contentDocument || frames[j].contentWindow.document, d+1); } catch(e){}
            }
          } catch(e){}
        }
        walk(document, 0);
      })()
    `
    setTimeout(() => win.webContents.executeJavaScript(IFRAME_SCRIPT).catch(() => {}), 6000)
  })

  win.webContents.on('did-fail-load', (_e, code, desc) => log('PAGE did-fail-load code=' + code + ' desc=' + desc))

  win.loadURL(PAGE_URL, { userAgent: require('../core/ua').BROWSER_UA }).catch((e) => {
    log('PAGE loadURL error: ' + e.message)
  })

  setTimeout(async () => {
    log('PROBE-DONE req=' + collected.req + ' res=' + collected.res + ' bodies=' + collected.bodies.length + ' errors=' + collected.errors.length)
    for (const u of collected.errors) log('  NET-FAIL-SUMMARY url=' + u)
    try { win.webContents.debugger.detach() } catch (_) {}
    try { win.close() } catch (_) {}
    setTimeout(() => app.quit(), 300)
  }, DURATION_SEC * 1000)
}

run().catch((e) => {
  log('PROBE-FATAL ' + e.message)
  app.quit()
})