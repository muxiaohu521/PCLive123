export const LOG_LEVEL = { ERROR: 0, WARN: 1, INFO: 2, DEBUG: 3 } as const
type LogLevel = (typeof LOG_LEVEL)[keyof typeof LOG_LEVEL]

let currentLevel: LogLevel = LOG_LEVEL.DEBUG

const isDev = typeof window !== 'undefined' && (window.electronAPI?.isDev ?? import.meta.env.DEV)

function formatMsg(args: unknown[]): string {
  return args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')
}

// 本地时间戳（含时区偏移）：toISOString() 固定返回 UTC（末尾 Z），在非零时区会显示慢 8 小时的日期，
// 与主进程 logger.js 保持一致，避免渲染进程日志日期错误。
function formatLocalTimestamp(d: Date): string {
  const p = (n: number, len = 2) => String(n).padStart(len, '0')
  const off = -d.getTimezoneOffset()
  const sign = off >= 0 ? '+' : '-'
  const abs = Math.abs(off)
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}${sign}${p(Math.floor(abs / 60))}:${p(abs % 60)}`
}

function writeLog(level: LogLevel, method: 'log' | 'warn' | 'error' | 'info' | 'debug', args: unknown[]): void {
  const msg = formatMsg(args)
  const ts = formatLocalTimestamp(new Date())
  const fullMsg = `[${ts}] ${msg}`

  // 转发到主进程日志文件：开发环境全量转发便于联调；
  // 生产环境仅转发 WARN/ERROR，避免 DEBUG/INFO 持续写盘导致日志文件快速膨胀。
  if (window.electronAPI?.rendererLog && (isDev || level <= LOG_LEVEL.WARN)) {
    window.electronAPI.rendererLog(fullMsg)
  }

  if (level <= LOG_LEVEL.WARN) {
    console[method](...args)
    return
  }
  if (isDev && level <= currentLevel) {
    console[method](...args)
  }
}

export const logger = {
  setLevel(level: LogLevel): void {
    currentLevel = level
  },

  log(...args: unknown[]): void {
    writeLog(LOG_LEVEL.DEBUG, 'log', args)
  },
  warn(...args: unknown[]): void {
    writeLog(LOG_LEVEL.WARN, 'warn', args)
  },
  info(...args: unknown[]): void {
    writeLog(LOG_LEVEL.INFO, 'info', args)
  },
  error(...args: unknown[]): void {
    writeLog(LOG_LEVEL.ERROR, 'error', args)
  },
  debug(...args: unknown[]): void {
    writeLog(LOG_LEVEL.DEBUG, 'debug', args)
  },
}