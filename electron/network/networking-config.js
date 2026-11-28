const { logInfo } = require('../core/logger')

// 网络配置 IPC：自定义 Hosts 映射与代理开关；customHosts Map 由 main.js 注入（与 net-fetch 共享）。
function registerNetworkingConfigHandlers(deps) {
  const { ipcMain, customHosts, setProxyConfig } = deps

// --- Networking Config IPC ---
ipcMain.handle('set-networking-config', async (_event, config) => {
  if (config.hosts && Array.isArray(config.hosts)) {
    customHosts.clear()
    for (const entry of config.hosts) {
      const parts = entry.split('=', 2)
      if (parts.length === 2) customHosts.set(parts[0].trim(), parts[1].trim())
    }
    logInfo(`NET: hosts set: ${customHosts.size} entries`)
  }
  if (config.proxy) {
    setProxyConfig(config.proxy)
    logInfo(`NET: proxy set: ${JSON.stringify(config.proxy)}`)
  }
  return true
})

ipcMain.handle('clear-networking-config', async () => {
  customHosts.clear()
  setProxyConfig(null)
  logInfo('NET: config cleared')
  return true
})
}

module.exports = { registerNetworkingConfigHandlers }