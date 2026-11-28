// 统一日志模块（从 main.js 抽出）：
// dev 输出详细日志（VERBOSE），prod 输出精简日志（DEBUG）。
// 同时写入本地日志文件，超过 10MB 自动轮转到 .old.log。
const path = require('path')
const fs = require('fs')

const isDev = process.env.NODE_ENV === 'development' || process.argv.includes('--dev')

const LOG_LEVEL = { ERROR: 0, WARN: 1, INFO: 2, DEBUG: 3, VERBOSE: 4 }
const LOG_LABEL = ['ERROR', 'WARN ', 'INFO ', 'DEBUG', 'TRACE']
const CURRENT_LOG_LEVEL = isDev ? LOG_LEVEL.VERBOSE : LOG_LEVEL.DEBUG

// 本地时间戳（含时区偏移）：toISOString() 固定返回 UTC（末尾 Z），在非零时区会显示慢 8 小时的日期，
// 例如北京时间 11-21 01:49 会被写成 11-20 17:49Z，导致日志日期错误。改用本地时间 + 偏移。
function formatLocalTimestamp(d) {
  const p = (n, len) => String(n).padStart(len || 2, '0')
  const off = -d.getTimezoneOffset()
  const sign = off >= 0 ? '+' : '-'
  const abs = Math.abs(off)
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
    'T' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds()) +
    '.' + p(d.getMilliseconds(), 3) + sign + p(Math.floor(abs / 60)) + ':' + p(abs % 60)
}

let logDir = null
let debugLogFile = null
const MAX_LOG_FILE_BYTES = 10 * 1024 * 1024 // 10MB：日志无轮转会无限增长，超过即轮转到 .old.log
let logBytesWritten = 0

// 由 main.js 在 dataDir 计算完成后调用一次，确定日志目录并写入会话头。
function initLogger(dataDir) {
  logDir = isDev ? path.join(__dirname, '..', '..', 'logs') : path.join(dataDir, 'logs')
  try { fs.mkdirSync(logDir, { recursive: true }) } catch (_) {}
  debugLogFile = path.join(logDir, 'pclive-debug.log')
  // 每次启动覆盖旧日志（而非追加），保证日志文件只保留本次会话内容。
  try { fs.writeFileSync(debugLogFile, '=== PCLive Session ' + formatLocalTimestamp(new Date()) + ' ===\n') } catch (_) {}
  try { logBytesWritten = fs.statSync(debugLogFile).size } catch (_) {}
}

function getLogFilePath() {
  return debugLogFile
}

function rotateDebugLogIfNeeded() {
  if (logBytesWritten < MAX_LOG_FILE_BYTES) return
  const oldFile = path.join(logDir, 'pclive-debug.old.log')
  try {
    if (fs.existsSync(oldFile)) fs.unlinkSync(oldFile)
    fs.renameSync(debugLogFile, oldFile)
  } catch (_) {}
  logBytesWritten = 0
  try { fs.appendFileSync(debugLogFile, '=== PCLive rotated ' + formatLocalTimestamp(new Date()) + ' ===\n') } catch (_) {}
}

function writeLog(level, msg) {
  if (level > CURRENT_LOG_LEVEL) return
  const label = LOG_LABEL[level] || '????'
  const line = `[${formatLocalTimestamp(new Date())}] [${label}] ${msg}`
  const fn = level <= LOG_LEVEL.WARN ? 'error' : 'log'
  console[fn](line)
  rotateDebugLogIfNeeded()
  try { fs.appendFileSync(debugLogFile, line + '\n') } catch (_) {}
  logBytesWritten += Buffer.byteLength(line) + 1
}

function logError(msg) { writeLog(LOG_LEVEL.ERROR, msg) }
function logWarn(msg)  { writeLog(LOG_LEVEL.WARN, msg) }
function logInfo(msg)  { writeLog(LOG_LEVEL.INFO, msg) }
function logDebug(msg) { writeLog(LOG_LEVEL.DEBUG, msg) }
function logVerbose(msg) { writeLog(LOG_LEVEL.VERBOSE, msg) }

// 主进程 debugLog 转发钩子：由 main.js 在主窗口创建后注入，
// 用于把主进程调试日志转发给渲染进程（对应 preload 的 onMainDebugLog / main:debugLog 通道）。
let debugRelay = null
function setDebugRelay(fn) { debugRelay = fn }

function debugLog(msg) {
  logDebug(msg)
  try { if (debugRelay) debugRelay(msg) } catch (_) {}
}

// URL 脱敏：把查询串中的一次性 token / 签名 / 凭证参数替换为 ***，避免写入日志文件。
// 仅影响日志输出，不影响实际请求。
const SENSITIVE_PARAM = /(token|sign|signature|key|auth|apikey|api_key|secret|password|passwd|credential|access_token)/i

function redactUrl(url) {
  if (typeof url !== 'string') return url
  // 仅对 http/https 做 URL 解析，避免把本地路径（如 D:\a b.mp4）误判为协议并转义空格。
  if (/^https?:\/\//i.test(url)) {
    try {
      const u = new URL(url)
      if (u.search) {
        const params = new URLSearchParams(u.search)
        const redacted = new URLSearchParams()
        for (const [k, v] of params) {
          redacted.append(k, (SENSITIVE_PARAM.test(k) && v) ? '***' : v)
        }
        u.search = redacted.toString()
      }
      return u.toString()
    } catch (_) {}
  }
  // 非 http(s) 或解析失败时退回简单正则脱敏
  return String(url).replace(/([?&](?:token|sign|signature|key|auth|secret|password|passwd|credential|access_token)=)[^&\s]+/gi, '$1***')
}

module.exports = {
  initLogger,
  getLogFilePath,
  logError,
  logWarn,
  logInfo,
  logDebug,
  logVerbose,
  debugLog,
  setDebugRelay,
  redactUrl,
}