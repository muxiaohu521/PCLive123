const dns = require('dns')
// 双栈自动择优：不再 ipv4first 锁死。Node 20+ 默认 autoSelectFamily=true（RFC 8305 Happy Eyeballs），
// 域名连接会在 IPv6/IPv4 间自动择优并快速回退；此处显式 verbatim，仅按系统解析顺序返回，不做人为 IPv4 排序。
dns.setDefaultResultOrder('verbatim')

const { app, BrowserWindow, ipcMain, dialog, session, net, shell, webContents, screen } = require('electron')
const path = require('path')
const fs = require('fs')
const http = require('http')
const https = require('https')
const { URL } = require('url')
const zlib = require('zlib')
const dlna = require('./casting/dlna')
const tvlive = require('./casting/tvlive')
const logger = require('./core/logger')
const { logError, logWarn, logInfo, logDebug, logVerbose, debugLog } = logger
const { getCookiesForUrl } = require('./core/cookies')
const { initHardware, getHardwareDecodeStatus, prewarmHardwareDecodeStatus } = require('./core/hardware')
initHardware(app)
const { initSources, loadSourcesFile, saveSourcesFile } = require('./core/sources')
const { stripGhProxy, getFastestGitHubMirrors } = require('./network/github-mirrors')
const { initNetFetch, resolveUrl, getIpFamily, fetchUrlWithDns, fetchUrlSpider, buildReqHeaders } = require('./network/net-fetch')
const { probeContentType, inferFormatFromUrl } = require('./network/content-probe')
const { initProxyFetch, doProxyFetch, netFetchResponseAdapter } = require('./network/proxy-fetch')
const { safeCorsOrigin } = require('./core/cors')
const { ensureLocalFileServer, registerLocalFile, unregisterLocalFile, getLocalFileUrl, closeLocalFileServer } = require('./media/local-file-server')
const { initStreamPipe, pipeLiveStream } = require('./media/stream-pipe')
const { initDownload, downloadDirectToFile } = require('./media/download')
const { initDownloadHelpers, resolveDefaultDownloadDir, downloadTimestamp, forceKillProcessTree } = require('./media/download-helpers')
const { closeHbtvBrowser } = require('./browserless/hbtv-browser')
const { registerDlnaHandlers } = require('./casting/dlna-handlers')
const { registerSnifferHandlers } = require('./sniffer/sniffer-handlers')
const { initDownloadHandlers } = require('./media/download-handlers')

tvlive.setLogCallback(({ level, msg, data, time }) => {
  const line = `[tlv1] [${level}] [${time}] ${msg}`
  if (level === 'ERRO') logError(line)
  else if (level === 'WARN') logWarn(line)
  else logInfo(line)
  // 同时转发到投屏面板日志栏（level 映射为面板的 INFO/WARN/ERROR/DEBUG）
  const map = { ERRO: 'ERROR', WARN: 'WARN', INFO: 'INFO', DEBG: 'DEBUG' }
  try {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('tlv1:log', { level: map[level] || 'INFO', msg: `[tlv] ${msg}`, time })
    }
  } catch (_) {}
})
dlna.setLogCallback((level, msg) => {
  if (level === 'ERROR') logError(msg)
  else if (level === 'WARN') logWarn(msg)
  else logInfo(msg)
})
const sniffer = require('./sniffer/sniffer')
const yspHandler = require('./browserless/ysp_handler')
const { BROWSER_UA, MOBILE_UA } = require('./core/ua')
const os = require('os')
const { createStreamProxy } = require('./stream/stream-proxy')
const { startJavaService, stopJavaService } = require('./shared/java-resolver')

const isDev = process.env.NODE_ENV === 'development' || process.argv.includes('--dev')

// 官网直播源（YSP）与官网广播源（央广云听）共用的 webview 持久化分区。
// 二者是同一个模块（互斥运行：切换频道仅切换网页 URL，共用同一浏览器内核与播放控制），
// 因此共用同一分区。该分区与工具箱浏览器（persist:browser）彻底隔离，可同时运行、
// 互不污染 cookie / 缓存 / 存储。分区为持久化类型，重启应用后登录态仍会保留。
const PLAYER_PARTITION = 'persist:ysp-radio'

// 应用图标：开发态与打包态同路径（打包时 build/ 会复制进 resources/app/build/）。
// 旧代码写死 '../public/icon.png'，但项目里既没有 public/ 也没有任何 png 文件，
// 而 Electron 对不存在的 icon 是静默忽略的 —— 不报错、不告警，直接用默认图标，
// 属于「打包后无声退化」。这里显式判存在，缺失时传 undefined 交给 Electron 默认行为。
const appIconPath = (() => {
  try {
    const p = path.join(__dirname, '../build/icon.png')
    return fs.existsSync(p) ? p : undefined
  } catch (_) {
    return undefined
  }
})()

// 共享 keep-alive Agent：直播流播放时 m3u8 与各分片请求复用同一条 TLS 连接，
// 避免对同一 CDN 在短时间内新建大量连接触发 403 限流（央视频 *.ysp.cctv.cn 尤甚）。
// 空闲连接被 CDN 主动关闭导致的 ECONNRESET 已由 doProxyFetchNode 的 retry 逻辑兜底。
const httpKeepAliveAgent = new http.Agent({ keepAlive: true, maxSockets: 50, keepAliveMsecs: 30000 })
const httpsKeepAliveAgent = new https.Agent({ keepAlive: true, maxSockets: 50, keepAliveMsecs: 30000 })


// 便携优先 + 只读回退：数据尽量放在程序同目录（便携式），若目录只读（如安装进
// Program Files）则回退到系统 userData（%APPDATA%），避免日志/配置/录制写盘失败。
function isDirWritable(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true })
    const probe = path.join(dir, '.pclive-write-test')
    fs.writeFileSync(probe, '1')
    fs.unlinkSync(probe)
    return true
  } catch (_) {
    return false
  }
}

const portableBaseDir = app.isPackaged
  ? path.dirname(app.getPath('exe'))
  : path.join(__dirname, '..')

const dataBaseDir = isDev
  ? app.getPath('userData')
  : (isDirWritable(portableBaseDir) ? portableBaseDir : app.getPath('userData'))

const dataDir = (() => {
  if (isDev) return app.getPath('userData')
  const dir = path.join(dataBaseDir, 'cache')
  app.setPath('userData', dir)
  return dir
})()

logger.initLogger(dataDir)

const Store = require('electron-store')

function generateId() {
  return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10)
}

const sourcesFilePath = isDev
  ? path.join(__dirname, '..', 'data', 'sources.json')
  : path.join(dataBaseDir, 'data', 'sources.json')

initSources(sourcesFilePath)

const store = new Store({
  name: 'pclive-data',
  defaults: {
    windowBounds: { width: 1280, height: 800 },
    liveSourceList: [],
    currentSourceName: '',
    volume: 0.8
  }
})

let mainWindow = null

// 模块级共享状态：FFmpeg / 外部播放器 / 录屏 / 下载会话，供 whenReady 内注册与
// window-all-closed 清理共用（各 handler 不各自持有独立副本）。
const { spawn, execFile } = require('child_process')
const ffmpegSessions = new Map()
const mpvSessions = new Map()
const vlcSessions = new Map()
let cachedFFmpegPath = null
let stopRecordingInternal = () => {}
let downloadHandlers = null

function createWindow() {
  logDebug('WINDOW: creating main window')
  const { width, height } = store.get('windowBounds', { width: 1280, height: 800 })

  mainWindow = new BrowserWindow({
    width,
    height,
    minWidth: 960,
    minHeight: 600,
    frame: false,
    titleBarStyle: 'hidden',
    icon: appIconPath,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true,
      webSecurity: true,  // 荔枝网等站点在 webSecurity=false 时会被服务端下发非法 token，导致 m3u8 403
      allowRunningInsecureContent: true
    }
  })

  if (isDev) {
    // 开发模式下把主进程 debugLog 转发到渲染进程调试台，与 preload 的 onMainDebugLog 通道对齐
    logger.setDebugRelay((msg) => {
      try { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('main:debugLog', msg) } catch (_) {}
    })
  }

  if (isDev) {
    mainWindow.loadURL('http://localhost:5173')
    mainWindow.webContents.openDevTools()
  } else {
    mainWindow.loadFile(path.join(__dirname, '../dist/index.html'))
  }

  mainWindow.webContents.on('did-finish-load', () => {
    logDebug('WINDOW: main window loaded')
  })

  mainWindow.on('resize', () => {
    if (!mainWindow || mainWindow.isFullScreen()) return
    const [w, h] = mainWindow.getSize()
    store.set('windowBounds', { width: w, height: h })
  })

  // 全屏状态变化同步到渲染进程（用于隐藏标题栏、让播放区真正铺满屏幕）
  mainWindow.on('enter-full-screen', () => {
    mainWindow?.webContents.send('window-fullscreen-changed', true)
  })
  mainWindow.on('leave-full-screen', () => {
    mainWindow?.webContents.send('window-fullscreen-changed', false)
  })

  mainWindow.on('closed', () => {
    mainWindow = null
    // 长江云换票会话需随主窗口关闭一并销毁（释放 Cookie Jar / 会话缓存）
    closeHbtvBrowser()
    stopRecordingInternal()
  })
}

// ============ DNS-over-HTTPS + Hosts Mapping + Proxy ============
const customHosts = new Map()
let proxyConfig = null

initNetFetch({ customHosts, httpKeepAliveAgent, httpsKeepAliveAgent })

const proxyFetchHeaderInjections = new Map() // url -> { Referer, ... }
initProxyFetch({ net, proxyFetchHeaderInjections, httpKeepAliveAgent, httpsKeepAliveAgent })
initStreamPipe({ net, httpKeepAliveAgent, httpsKeepAliveAgent, proxyFetchHeaderInjections })
initDownload({ net, httpKeepAliveAgent, httpsKeepAliveAgent, proxyFetchHeaderInjections })
initDownloadHelpers({ app, appDir: __dirname })

// ============ 请求伪装三层分工（禁止裸 Node 直连公网敏感站点） ============
// 全项目面向公网的请求按「浏览器真实性」分三层，逐层降级，永不以裸 Node 直连敏感站点：
//   第一层 · 真实浏览器内核（Electron 专属）：BrowserWindow + sniffer-preload.js 隐身补丁，
//     只做必须由浏览器完成的事——加载首页、跑 JS 挑战、产出会话 Cookie/凭证
//     （央视频 ysp_handler.js / ysp_net_probe.js）。湖北台已从本层迁移到纯 Node，见 hbtv-browser.js。
//   第二层 · 真 Chromium 网络栈（Electron 专属）：net.request 走真实 BoringSSL，
//     TLS/JA3/HTTP2/UA/Sec-CH-UA 全部来自同一内核、天然一致，是数据请求（清单/分片）主路径。
//   第三层 · Node 原生栈 + TLS 近似（可移植兜底）：doProxyFetchNode / browserless-net 等，
//     复用 browserless/net/fingerprint.js 的 ciphers/ecdhCurve + buildHeaders 保序浏览器头，
//     仅在 Chromium 栈失败时兜底；央视频 CDN（*.ysp.cctv.cn）被硬性禁止短路到本层。
// 规则：会话凭证一旦由第一层产出，后续数据请求永不回落到第一层；凭证失效才重跑浏览器。
const streamProxy = createStreamProxy({
  fetch: netFetchResponseAdapter,
  pipeLiveStream,
  ua: BROWSER_UA,
})

// 通用会话代理入口：generic 站点（虎牙/斗鱼等换票网关）与非 m3u8 流统一走此代理。
// 分片（.ts）只校验官网 Referer/Origin，由代理层注入浏览器化头并透传。
function createStreamSession(baseUrl, headers, detectedFormat) {
  return streamProxy.createSession(baseUrl, headers || {}, detectedFormat)
}

function closeStreamSession(sessionId) {
  streamProxy.closeSession(sessionId)
}

app.commandLine.appendSwitch('disable-features', 'BlockInsecurePrivateNetworkRequests,BlockAutoplay')
// 央视频 CDN（*.ysp.cctv.cn）的 IPv6 边缘节点对同一 token 恒定 403（仅 IPv4 节点稳定 200），
// 而 Chromium 网络栈默认走 RFC 8305 Happy Eyeballs（IPv6 优先），命中 IPv6 后会陷入
// 「解析成功 → m3u8 拉取 403 → 续签 → 再解析」死循环。这里全局启用 ipv4first：把 IPv4 排到
// IPv6 之前，IPv4 连通后不再尝试 IPv6，从根源规避 IPv6 伪 403（对其它 CDN 无副作用）。
app.commandLine.appendSwitch('dns-result-order', 'ipv4first')
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required')

app.whenReady().then(() => {
  logDebug('APP: ready, starting services')
  createWindow()

  // 启动本地 Java 解析服务（共享解析引擎，Electron 侧经 127.0.0.1:17800 HTTP 桥接调用）。
  // 异步启动不阻塞窗口加载；解析入口 ensureRunning 会兜底等待服务就绪。
  startJavaService().catch((err) => {
    logWarn('APP: Java 解析服务启动失败: ' + (err && err.message))
  })

  // Map of active video header injections: key → { domainName, Referer, Origin, ... }
  const videoHeaderDomains = new Map()

  // 为指定会话统一挂载「权限放行 + 请求头注入 + CORS 响应头补齐」。
  // 官网直播源（YSP）与官网广播源（央广云听）是同一模块（互斥运行，共用同一内核），
  // 共用持久化分区 PLAYER_PARTITION；该分区与工具箱浏览器（persist:browser）及主窗口
  // 默认会话彻底隔离，可同时运行、互不污染 cookie / 缓存 / 存储。
  // 分区会话与默认会话相互独立，因此需为每个会话分别挂载同样的处理器。
  function setupPlayerSession(ses) {
    // 为所有响应注入完整 CORS 头，保证 HLS.js/mpegts.js 直链播放与 webview 网页播放
    // 的跨域媒体请求均能通过。此前仅挂在 defaultSession，现同步到官网直播/广播分区。
    ses.webRequest.onHeadersReceived((details, callback) => {
      callback({
        responseHeaders: {
          ...details.responseHeaders,
          'Access-Control-Allow-Origin': ['*'],
          'Access-Control-Allow-Methods': ['GET, POST, OPTIONS'],
          'Access-Control-Allow-Headers': ['*'],
        }
      })
    })

    // 统一放行渲染进程权限请求（网页版 webview 的媒体 / 通知等），
    // 本项目为本地桌面应用，此前未设置权限处理器（Electron 默认宽松），保持宽松即可。
    ses.setPermissionRequestHandler((_wc, _permission, callback) => {
      callback(true)
    })

    ses.webRequest.onBeforeSendHeaders((details, callback) => {
      if (!details.requestHeaders['User-Agent']) {
        details.requestHeaders['User-Agent'] = BROWSER_UA
      }
      // 代理拉流专用：doProxyFetch 里被 setHeader 跳过的 Referer（https-on-http 会被
      // Chromium 降级拦截）在此注入。webRequest 注入不受该拦截，Node.js 原生栈也
      // 不受该拦截，这就是两者行为差异的根因。
      const proxyInj = proxyFetchHeaderInjections.get(details.url)
      if (proxyInj) {
        for (const [k, v] of Object.entries(proxyInj)) {
          if (v) details.requestHeaders[k] = v
        }
        callback({ requestHeaders: details.requestHeaders })
        return
      }
      // Inject Referer/Origin for registered video CDN domains
      // This is the standard Electron approach — works for <video>, XHR, fetch, etc.
      let reqHost = ''
      try { reqHost = new URL(details.url).hostname } catch (_) {}
      const reqHostClean = reqHost.toLowerCase().replace(/^\[|\]$/g, '')
      const isLoopbackHost = reqHostClean === 'localhost' || reqHostClean === '::1' || /^127\./.test(reqHostClean)
      // 本地回环地址（本地代理/本地文件/FFmpeg 服务）不注入视频请求头：
      // 覆盖浏览器真实 Origin 会让本地代理回显错误 CORS 头，触发 hls.js 跨域失败。
      if (!isLoopbackHost) {
        for (const [_key, injection] of videoHeaderDomains) {
          const domainName = injection.domainName || ''
          if (domainName && (reqHost.includes(domainName) || details.url.includes(domainName))) {
            for (const [k, v] of Object.entries(injection)) {
              if (k !== 'domainName' && v) {
                details.requestHeaders[k] = v
              }
            }
            break
          }
        }
      }
      callback({ requestHeaders: details.requestHeaders })
    })

    ses.webRequest.onHeadersReceived((details, callback) => {
      const responseHeaders = details.responseHeaders || {}
      if (!responseHeaders['access-control-allow-origin'] && !responseHeaders['Access-Control-Allow-Origin']) {
        responseHeaders['Access-Control-Allow-Origin'] = ['*']
      }
      callback({ responseHeaders })
    })
  }

  // 主窗口默认会话：渲染进程 HLS.js 直链播放 + 未指定分区的 webview
  setupPlayerSession(session.defaultSession)
  // 官网直播源 + 官网广播源共用分区：与默认会话、工具箱浏览器彻底隔离
  setupPlayerSession(session.fromPartition(PLAYER_PARTITION))

  // 硬解能力只在程序启动时查询一次并缓存，之后所有硬解调用直接复用该结果。
  // 该调用是异步的、不 await，因此不会阻塞主进程，也不影响 webview 页面加载。
  // 硬解信息对 webview 网页播放毫无用处（网页用自己的播放内核），此模块只服务于
  // 本地纯 NODE 视频流播放器。
  prewarmHardwareDecodeStatus()

  // --- Dev-mode: periodic memory monitoring ---
  if (isDev) {
    const memInterval = setInterval(() => {
      const mem = process.memoryUsage()
      const heapUsedMB = (mem.heapUsed / 1024 / 1024).toFixed(1)
      const heapTotalMB = (mem.heapTotal / 1024 / 1024).toFixed(1)
      const rssMB = (mem.rss / 1024 / 1024).toFixed(1)
      logVerbose(`MEMORY: heap=${heapUsedMB}/${heapTotalMB}MB rss=${rssMB}MB`)
    }, 60000)
    memInterval.unref()
  }

  // --- Dev-mode self-diagnostic ---
  // 原启动时无条件对多个线路源发起 HTTP 自检，属于启动阶段误触发网络请求。
  // 已移除：线路连通性应在用户主动发起「连通性测试」时检查，而非启动时自检。

  app.on('certificate-error', (event, _webContents, _url, _error, _cert, callback) => {
    console.warn('Certificate error ignored for:', _url)
    event.preventDefault()
    callback(true)
  })

  // webview 单页模式：拦截页面内 target=_blank / window.open 请求，
  // 拒绝弹出新窗口，改为在当前 webview 内跳转。Electron 已移除 webview 的
  // new-window 事件，主进程 setWindowOpenHandler 是官方替代方案。
  //
  // 说明：webview 必须设置 allowpopups 属性，弹窗请求才会被派发到主进程；
  // 否则 target=_blank 链接会在渲染层被静默拦截，处理器根本不会被调用。
  // 这里由渲染进程在 webview dom-ready 时上报 webContentsId，主进程据此
  // 精确定位对应 webview。该机制统一用于工具箱浏览器（partition=persist:browser）、
  // 官网直播源/广播源（同一模块，互斥运行，共用 partition=persist:ysp-radio）
  // 的各 webview 元素，均按 webContentsId 精确定位，互不干扰。
  ipcMain.on('browser-webview-register', (_event, id) => {
    const contents = webContents.fromId(id)
    if (!contents || contents.isDestroyed() || contents.getType() !== 'webview') return
    contents.setWindowOpenHandler(({ url }) => {
      if (url && url !== 'about:blank') {
        setImmediate(() => contents.loadURL(url).catch(() => {}))
      }
      return { action: 'deny' }
    })
  })

  // 仅在开发环境转发渲染进程控制台消息，避免生产环境日志无限膨胀
  if (isDev) {
    mainWindow.webContents.on('console-message', (_e, lvl, msg) => {
      debugLog(`R[${lvl}] ${msg}`)
    })
  }

  const { registerWindowHandlers } = require('./ipc/window-handlers')
  registerWindowHandlers({ ipcMain, getMainWindow: () => mainWindow, loadSourcesFile, saveSourcesFile, sourcesFilePath })

  const { registerChannelCacheHandlers } = require('./ipc/channel-cache')
  registerChannelCacheHandlers({ ipcMain, app, path, fs })

  const { registerChannelFileHandlers } = require('./ipc/channel-files')
  registerChannelFileHandlers({ ipcMain, app, path, fs, shell })

  const { registerNetworkingConfigHandlers } = require('./network/networking-config')
  registerNetworkingConfigHandlers({ ipcMain, customHosts, setProxyConfig: (v) => { proxyConfig = v } })

  const { registerFileIoHandlers } = require('./ipc/file-io')
  registerFileIoHandlers({
    ipcMain, dialog, getMainWindow: () => mainWindow, fs, path,
    // 文件读写授权白名单持久化位置：与 cache 数据目录同源，随便携目录策略变化
    authorizedPathsFile: path.join(dataDir, 'authorized-paths.json'),
  })

  const { registerStreamHandlers } = require('./stream/stream-handlers')
  registerStreamHandlers({
    ipcMain, isDev,
    fetchUrlWithDns, fetchUrlSpider,
    stripGhProxy, getFastestGitHubMirrors,
    probeContentType, inferFormatFromUrl,
    createStreamSession, closeStreamSession,
    streamProxy, getHardwareDecodeStatus,
    videoHeaderDomains, BROWSER_UA,
  })

  registerDlnaHandlers({ ipcMain, dlna })

  const { initTlv1Handlers } = require('./casting/tlv1-handlers')
  initTlv1Handlers({
    ipcMain, tvlive, http, fs, path, os, spawn, execFile,
    generateId, getMainWindow: () => mainWindow, dialog, shell,
    ffmpegSessions, setCachedFFmpegPath: (v) => { cachedFFmpegPath = v },
  })

  const { registerFloatWindowHandlers } = require('./ipc/float-window')
  registerFloatWindowHandlers({ ipcMain, BrowserWindow, path, fs, isDev, getMainWindow: () => mainWindow, appDir: __dirname, screen })

  registerSnifferHandlers({ ipcMain, sniffer, yspHandler, fetchUrlWithDns, MOBILE_UA, http, https })

  // ============ FFmpeg / 媒体 IPC handlers ============
  const { initFfmpegUtils, buildFfmpegHeaderArgs, isHlsInputUrl, buildFfmpegNetworkArgs, resolveBuiltinFfmpegPath, probeDuration } = require('./media/ffmpeg-utils')
  initFfmpegUtils({ app, path, fs, execFile, __dirname })
  const { registerFfmpegHandlers } = require('./media/ffmpeg-handlers')
  registerFfmpegHandlers({
    ipcMain, dialog, getMainWindow: () => mainWindow, generateId, spawn, execFile,
    ffmpegSessions, setCachedFFmpegPath: (v) => { cachedFFmpegPath = v },
    resolveBuiltinFfmpegPath, buildFfmpegHeaderArgs, isHlsInputUrl, buildFfmpegNetworkArgs, probeDuration,
    normalizeFileUrl, sniffer, http, safeCorsOrigin, path, fs,
  })

  const { registerLocalFileHandlers } = require('./media/local-file-handlers')
  registerLocalFileHandlers({ ipcMain, ensureLocalFileServer, registerLocalFile, unregisterLocalFile, getLocalFileUrl, generateId })

  function normalizeFileUrl(fileUrl) {
    let p = decodeURIComponent(fileUrl.replace(/^file:\/\/+/, ''))
    if (process.platform === 'win32') {
      p = p.replace(/^\/+/, '')
    }
    return p
  }

  const { registerExternalPlayerHandlers } = require('./media/external-players')
  registerExternalPlayerHandlers({ ipcMain, mpvSessions, vlcSessions, getMainWindow: () => mainWindow, generateId, spawn, execFile, dialog, path, normalizeFileUrl })

  const { createRecordingModule } = require('./media/recording')
  stopRecordingInternal = createRecordingModule({
    ipcMain, getMainWindow: () => mainWindow, dialog, shell, fs, os, path, spawn,
    forceKillProcessTree, resolveBuiltinFfmpegPath, getCachedFFmpegPath: () => cachedFFmpegPath,
    resolveDefaultDownloadDir, downloadTimestamp,
  }).stopRecordingInternal

  downloadHandlers = initDownloadHandlers({
    ipcMain, net, dialog, shell, fs, path, http, https, zlib, spawn,
    logInfo, logError, logWarn, logVerbose,
    doProxyFetch, buildReqHeaders, resolveUrl, getIpFamily,
    resolveBuiltinFfmpegPath, buildFfmpegHeaderArgs, buildFfmpegNetworkArgs,
    downloadDirectToFile, getCookiesForUrl, sniffer,
    getMainWindow: () => mainWindow, httpKeepAliveAgent, httpsKeepAliveAgent, proxyFetchHeaderInjections,
  })
})

app.on('window-all-closed', () => {
  logInfo('APP: window-all-closed, cleaning up sessions')
  stopRecordingInternal()
  downloadHandlers.abortAllDownloads()
  closeHbtvBrowser()
  stopJavaService()
  streamProxy.closeAllSessions()
  for (const [id, fs] of ffmpegSessions) {
    fs.active = false
    try { fs.proc.kill('SIGTERM') } catch (_) {}
    try { fs.server.close() } catch (_) {}
  }
  ffmpegSessions.clear()
  for (const [id, ms] of mpvSessions) {
    ms.active = false
    try { ms.proc.kill('SIGTERM') } catch (_) {}
  }
  mpvSessions.clear()
  for (const [id, vs] of vlcSessions) {
    vs.active = false
    try { vs.proc.kill('SIGTERM') } catch (_) {}
  }
  vlcSessions.clear()
  closeLocalFileServer()
  app.quit()
})

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow()
  }
})