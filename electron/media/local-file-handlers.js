const { logInfo } = require('../core/logger')

// 本地文件 HTTP 服务 IPC：local-file:serve / local-file:close。
// 依赖 local-file-server 模块与 generateId，均由 main.js 注入。
function registerLocalFileHandlers(deps) {
  const { ipcMain, ensureLocalFileServer, registerLocalFile, unregisterLocalFile, getLocalFileUrl, generateId } = deps

ipcMain.handle('local-file:serve', async (_event, filePath) => {
  try {
    await ensureLocalFileServer()
    const token = generateId()
    registerLocalFile(token, filePath)
    const proxyUrl = getLocalFileUrl(token)
    logInfo(`LOCAL-FILE-SVR: serve ${filePath} as ${proxyUrl}`)
    return { success: true, token, proxyUrl }
  } catch (e) {
    return { success: false, error: e.message }
  }
})

ipcMain.handle('local-file:close', async (_event, token) => {
  unregisterLocalFile(token)
  logInfo(`LOCAL-FILE-SVR: close ${token}`)
  return true
})
}

module.exports = { registerLocalFileHandlers }
