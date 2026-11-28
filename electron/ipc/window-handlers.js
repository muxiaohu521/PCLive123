const { debugLog } = require('../core/logger')

// 主窗口控制与直播源文件管理 IPC：最小化/最大化/关闭/全屏、sources.json 读写与路径查询。
function registerWindowHandlers(deps) {
  const { ipcMain, getMainWindow, loadSourcesFile, saveSourcesFile, sourcesFilePath } = deps

// 渲染进程日志转发：单条长度与每秒条数双重限制。
// 渲染进程被 XSS 攻破后可直接调用该通道，无限制会导致日志文件被瞬间刷爆（磁盘占满）。
const MAX_LOG_CHARS = 4096
const LOG_RATE_WINDOW_MS = 1000
const LOG_RATE_MAX = 200
let logWindowStart = 0
let logWindowCount = 0
let logDropped = 0

ipcMain.on('renderer:log', (_event, msg) => {
  if (typeof msg !== 'string') return
  const now = Date.now()
  if (now - logWindowStart >= LOG_RATE_WINDOW_MS) {
    if (logDropped > 0) debugLog(`RENDERER: 日志限流，丢弃 ${logDropped} 条`)
    logWindowStart = now
    logWindowCount = 0
    logDropped = 0
  }
  if (++logWindowCount > LOG_RATE_MAX) { logDropped++; return }
  const text = msg.length > MAX_LOG_CHARS ? msg.slice(0, MAX_LOG_CHARS) + '...(truncated)' : msg
  debugLog(`RENDERER: ${text}`)
})

ipcMain.on('window-minimize', () => getMainWindow()?.minimize())
ipcMain.on('window-maximize', () => {
  if (getMainWindow()?.isMaximized()) {
    getMainWindow().unmaximize()
  } else {
    getMainWindow()?.maximize()
  }
})
ipcMain.on('window-close', () => getMainWindow()?.close())

// --- 窗口全屏（网页线路/长江云等站点全屏依赖此通道） ---
// 使用 BrowserWindow.setFullScreen 而不是渲染进程的 DOM requestFullscreen：
// 1) DOM 全屏要求“用户手势”激活，由 webview(guest) 内点击触发的全屏请求
//    无法在宿主文档里获得激活状态，会被直接拒绝；
// 2) webview 抢走键盘焦点时宿主渲染进程收不到 F11，只能由主进程统一处理。
ipcMain.on('window-toggle-fullscreen', () => {
  const w = getMainWindow()
  if (!w) return
  w.setFullScreen(!w.isFullScreen())
})
ipcMain.on('window-set-fullscreen', (_event, flag) => {
  const w = getMainWindow()
  if (!w) return
  w.setFullScreen(!!flag)
})
ipcMain.handle('window-get-fullscreen', () => (getMainWindow() ? getMainWindow().isFullScreen() : false))

// --- Source List File Management ---
ipcMain.handle('get-sources', () => loadSourcesFile())
// 异步通道：避免 sendSync 同步阻塞渲染进程主线程（大列表 writeFileSync+renameSync 会导致 UI 卡顿）
ipcMain.handle('save-sources', async (_event, list) => saveSourcesFile(list))
ipcMain.handle('get-sources-path', () => sourcesFilePath)
}

module.exports = { registerWindowHandlers }