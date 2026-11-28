// java-resolver.js —— Electron 主进程 ↔ 本地 Java 解析服务（ParseServer）桥接层。
//
// 共享解析逻辑统一由 shared 模块的 Java 源码（com/ysplayer/parser）承载：
//   桌面端（本桥接层）→ 本地 HTTP 服务 127.0.0.1:17800 调用；
//   安卓端（YSPlayer1.6）→ 直接运行同一套字节码。
// 单源权威、跨端一致，替代原 browserless 可移植 JS 解析引擎。
//
// 对外接口与原 browserless-resolver.js 完全对齐：
//   resolvePageUrl(pageUrl, opts)          -> Promise<[{ url, headers }]>
//   clearCache(id)                         -> Promise<void>
//   fetchChannelList(id)                   -> Promise<[{ id, name, streamUrl }] | null>
//
// 生命周期：main.js 启动时 startJavaService()，退出时 stopJavaService()；
// 解析入口惰性 ensureRunning 兜底（服务未起则自动拉起）。

const { spawn } = require('child_process')
const path = require('path')
const fs = require('fs')
const http = require('http')
const { logInfo, logWarn } = require('../core/logger')

const HOST = '127.0.0.1'
const PORT = 17800
const MAIN_CLASS = 'com.ysplayer.server.ParseServer'
const STARTUP_TIMEOUT_MS = 20000

// 解析 Java 运行时目录（build/ 字节码 + lib/ 依赖 jar）：
//   开发态 / 便携版：__dirname 即 electron/shared，文件在真实磁盘，直接可用；
//   NSIS 安装版（electron-builder）：字节码与 jar 经 extraResources 放到
//   resources/shared（asar 内路径对 java.exe 不可见，必须指向 asar 外真实目录）。
function resolveSharedDir() {
  const marker = path.join('build', 'com', 'ysplayer', 'server', 'ParseServer.class')
  // 打包态优先 asar 外真实目录（resourcesPath），避免命中 asar 内副本：
  // java.exe 无法读取 app.asar 内的路径，必须指向 extraResources 复制出的真实文件。
  if (process.resourcesPath) {
    const resDir = path.join(process.resourcesPath, 'shared')
    if (fs.existsSync(path.join(resDir, marker))) return resDir
  }
  if (fs.existsSync(path.join(__dirname, marker))) return __dirname
  return __dirname
}
const SHARED_DIR = resolveSharedDir()

// 浏览器指纹 HTTP 桥接脚本（供 Java 侧 DesktopPlatform.NodeBrowserNet 调用）。
// 广东台等强校验 TLS 指纹的站点在桌面端经此脚本走 browserless 栈解析。
//
// 打包态差异：Java 侧用裸 node 子进程执行该脚本（DesktopPlatform.findNodeBinary），
// 而裸 node 读不到 app.asar 内的路径。因此 NSIS 安装版必须指向 extraResources
// 复制到 resources/browserless 的真实文件；开发态与便携版 __dirname 本就是真实
// 目录（app/electron/shared），回退到相对路径即可。
function resolveBridgeScript() {
  const rel = path.join('browserless', 'gdtv-bridge.js')
  if (process.resourcesPath) {
    const external = path.join(process.resourcesPath, rel)
    if (fs.existsSync(external)) return external
  }
  return path.join(__dirname, '..', rel)
}
const BRIDGE_SCRIPT = resolveBridgeScript()

// ==================== 本地 HTTP 客户端 ====================

function httpRequest(method, pathname, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const data = body ? Buffer.from(JSON.stringify(body)) : null
    const req = http.request({
      host: HOST,
      port: PORT,
      path: pathname,
      method,
      headers: data
        ? { 'Content-Type': 'application/json', 'Content-Length': data.length }
        : {},
    }, (res) => {
      let raw = ''
      res.setEncoding('utf8')
      res.on('data', (c) => { raw += c })
      res.on('end', () => {
        try { resolve(raw ? JSON.parse(raw) : null) }
        catch (_) { resolve(null) }
      })
    })
    req.on('error', reject)
    req.setTimeout(timeoutMs || 30000, () => {
      req.destroy(new Error(`HTTP timeout: ${method} ${pathname}`))
    })
    if (data) req.write(data)
    req.end()
  })
}

function healthCheck() {
  return httpRequest('GET', '/health', null, 1500)
    .then((r) => !!(r && r.status === 'ok'))
    .catch(() => false)
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

// ==================== Java 服务进程管理 ====================

let child = null
let startPromise = null
let stderrTail = ''

function findJavaBinary() {
  // 1) 优先内置精简 JRE（随产物分发，保证目标机器免装 JDK）：
  //    开发态/便携版：electron/jre/（相对本文件为 ../jre）
  //    NSIS 安装版：resources/jre/（extraResources 从 electron/jre 复制而来）
  const bundledCandidates = []
  // 打包态优先 asar 外真实目录（resourcesPath），避免命中 asar 内副本无法 spawn。
  if (process.resourcesPath) {
    bundledCandidates.push(path.join(process.resourcesPath, 'jre', 'bin', 'java.exe'))
  }
  bundledCandidates.push(path.join(__dirname, '..', 'jre', 'bin', 'java.exe'))
  for (const c of bundledCandidates) {
    if (fs.existsSync(c)) return c
  }
  // 2) 开发机系统 JDK17 兜底
  if (fs.existsSync('C:\\Program Files\\JDK17\\bin\\java.exe')) {
    return 'C:\\Program Files\\JDK17\\bin\\java.exe'
  }
  // 3) JAVA_HOME
  if (process.env.JAVA_HOME) {
    const jh = path.join(process.env.JAVA_HOME, 'bin', 'java.exe')
    if (fs.existsSync(jh)) return jh
  }
  // 4) PATH 兜底
  return 'java'
}

function classpath() {
  return [
    path.join(SHARED_DIR, 'build'),
    path.join(SHARED_DIR, 'lib', 'json-20180813.jar'),
  ].join(path.delimiter)
}

async function startJavaService() {
  if (child && child.exitCode == null && await healthCheck()) return true
  if (startPromise) return startPromise

  startPromise = (async () => {
    const javaBin = findJavaBinary()
    const cp = classpath()

    // 预检依赖，失败给出可读错误，避免子进程秒退后只能看到空 stderr。
    const buildMarker = path.join(SHARED_DIR, 'build', 'com', 'ysplayer', 'server', 'ParseServer.class')
    const jsonJar = path.join(SHARED_DIR, 'lib', 'json-20180813.jar')
    if (!fs.existsSync(jsonJar)) throw new Error(`Java 解析服务依赖缺失: ${jsonJar}`)
    if (!fs.existsSync(buildMarker)) throw new Error('Java 解析服务未编译（缺少 ParseServer.class）')

    stderrTail = ''
    // stdin/stdout 均 ignore：stdout 必须丢弃而非 pipe。Java 侧 LogUtil 的 D/I 级日志走
    // System.out（央视等 TS 代理按分片高频打印），若 stdout 走 pipe 且无人消费，Windows
    // 匿名管道缓冲区（约 64KB）写满后 System.out.println 会阻塞，使整个解析服务 hang，
    // 所有 /parse 超时。Java 日志已由 LogUtil 落文件，stdout 冗余可直接丢弃；stderr 供
    // 下方 stderrTail 消费用于启动失败诊断。

    // Java 侧 NodeBrowserNet 用 findNodeBinary() 拉起桥接子进程，其逻辑为：
    // 优先读 NODE_BINARY 环境变量，否则回退到系统 PATH 的 "node"。
    // 目标用户机器通常没有独立 Node，因此这里显式注入内置 Electron 二进制作为
    // Node 运行时（ELECTRON_RUN_AS_NODE=1 使其以纯 Node 模式执行桥接脚本），
    // 避免桥接在无 Node 机器上静默失败。开发者若已自行设置 NODE_BINARY 则尊重其选择。
    const spawnEnv = Object.assign({}, process.env)
    if (!spawnEnv.NODE_BINARY) spawnEnv.NODE_BINARY = process.execPath
    if (spawnEnv.ELECTRON_RUN_AS_NODE == null) spawnEnv.ELECTRON_RUN_AS_NODE = '1'

    child = spawn(javaBin, ['-cp', cp, '-Dysp.browser.bridge=' + BRIDGE_SCRIPT, MAIN_CLASS, String(PORT)], {
      cwd: SHARED_DIR,
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
      env: spawnEnv,
    })

    child.stderr.on('data', (c) => {
      stderrTail = (stderrTail + c.toString()).slice(-4000)
    })
    child.on('error', (err) => {
      stderrTail = (stderrTail + '\n' + (err && err.message)).slice(-4000)
    })
    child.on('exit', (code, signal) => {
      logWarn(`[java-resolver] Java 解析服务退出 code=${code} signal=${signal}`)
      child = null
    })

    const deadline = Date.now() + STARTUP_TIMEOUT_MS
    while (Date.now() < deadline) {
      if (await healthCheck()) {
        logInfo('[java-resolver] Java 解析服务已就绪')
        return true
      }
      if (!child || child.exitCode != null) {
        throw new Error(`Java 解析服务启动失败（退出码 ${child ? child.exitCode : 'unknown'}）：${stderrTail}`)
      }
      await sleep(200)
    }
    throw new Error(`Java 解析服务启动超时：${stderrTail}`)
  })()

  try {
    return await startPromise
  } finally {
    startPromise = null
  }
}

function stopJavaService() {
  if (child) {
    try { child.kill() } catch (_) { /* ignore */ }
    child = null
  }
  startPromise = null
}

async function ensureRunning() {
  if (child && child.exitCode == null) return true
  if (await healthCheck()) return true
  return startJavaService()
}

// ==================== resolver ====================

function createJavaResolver(options) {
  options = options || {}

  // Java /parse 返回 -> [{ url, headers }]
  function normalize(r) {
    if (!r || !r.success) return []
    const url = r.url
    if (!url || typeof url !== 'string') return []
    return [{ url, headers: r.headers || {} }]
  }

  async function resolvePageUrl(pageUrl, opts) {
    opts = opts || {}
    if (!pageUrl) return []
    try {
      await ensureRunning()
      if (opts.forceRefresh) {
        // Java 侧无 forceRefresh 参数，通过「清缓存」强制重新解析（对齐续签强制刷新语义）。
        await httpRequest('POST', '/clear-cache')
      }
      const result = await httpRequest('POST', '/parse', {
        url: pageUrl,
        userAgent: opts.ua || options.ua || '',
      })
      return normalize(result)
    } catch (err) {
      logWarn(`[java-resolver] resolvePageUrl 异常: ${err && err.message}`)
      return []
    }
  }

  // Java 侧统一清全部解析缓存（id 仅作语义保留）。返回 Promise 供调用方串行化清缓存与解析。
  function clearCache(id) {
    return ensureRunning()
      .then(() => httpRequest('POST', '/clear-cache'))
      .then(() => undefined)
      .catch((err) => {
        logWarn(`[java-resolver] clearCache 异常: ${err && err.message}`)
        return undefined
      })
  }

  async function fetchChannelList(id) {
    if (id !== 'cnr-radio') return null
    try {
      await ensureRunning()
      const r = await httpRequest('GET', `/channel-list?ua=${encodeURIComponent(options.ua || '')}`)
      return r && r.success && Array.isArray(r.channels) ? r.channels : null
    } catch (err) {
      logWarn(`[java-resolver] fetchChannelList 异常: ${err && err.message}`)
      return null
    }
  }

  return { resolvePageUrl, clearCache, fetchChannelList }
}

module.exports = { createJavaResolver, startJavaService, stopJavaService }