const { logInfo, logError, logDebug } = require('../core/logger')

// 频道列表文件管理：本地 verified_channels.json 与央视频 ysp_channels.json 的读写/迁移/定位。
// 纯文件 IO，无共享状态，仅注入 Electron 环境依赖。
function registerChannelFileHandlers(deps) {
  const { ipcMain, app, path, fs, shell } = deps

// --- Local Channels (本地直播源 verified_channels.json) ---
// 与 sources.json 一致：EXE 旁边（便携版）/ 项目根目录（开发版），Vite 零干扰
const localChannelsPath = app.isPackaged
  ? path.join(path.dirname(app.getPath('exe')), 'data', 'verified_channels.json')
  : path.join(__dirname, '..', '..', 'data', 'verified_channels.json')

// 旧路径（首次启动自动迁移）
const legacyChannelsPaths = [
  path.join(__dirname, '..', '..', 'public', 'sources', 'verified_channels.json'),
  app.isPackaged ? path.join(__dirname, '..', '..', 'dist', 'sources', 'verified_channels.json') : null,
].filter(Boolean)

function ensureLocalChannelsFile() {
  if (fs.existsSync(localChannelsPath)) return
  for (const legacy of legacyChannelsPaths) {
    if (fs.existsSync(legacy)) {
      logInfo(`LOCAL-CHANNELS: migrating from ${legacy}`)
      fs.copyFileSync(legacy, localChannelsPath)
      return
    }
  }
}

ipcMain.handle('local-channels:read', () => {
  try {
    ensureLocalChannelsFile()
    if (fs.existsSync(localChannelsPath)) {
      const data = JSON.parse(fs.readFileSync(localChannelsPath, 'utf8'))
      logInfo(`LOCAL-CHANNELS: read ${Array.isArray(data?.lives) ? data.lives.length : 0} channels`)
      return data
    }
    return { lives: [] }
  } catch (e) {
    logError(`LOCAL-CHANNELS: read error: ${e.message}`)
    return { lives: [], error: e.message }
  }
})

ipcMain.handle('local-channels:write', (_event, data) => {
  try {
    fs.writeFileSync(localChannelsPath, JSON.stringify(data, null, 2), 'utf8')
    logInfo(`LOCAL-CHANNELS: wrote ${Array.isArray(data?.lives) ? data.lives.length : 0} channels`)
    return true
  } catch (e) {
    logError(`LOCAL-CHANNELS: write error: ${e.message}`)
    return false
  }
})

// --- 央视频频道列表 (ysp_channels.json) ---
const yspChannelsPath = app.isPackaged
  ? path.join(path.dirname(app.getPath('exe')), 'data', 'ysp_channels.json')
  : path.join(__dirname, '..', '..', 'data', 'ysp_channels.json')

ipcMain.handle('ysp-channels:read', () => {
  try {
    logDebug(`YSP-CHANNELS: read requested, path=${yspChannelsPath}`)
    const dir = path.dirname(yspChannelsPath)
    if (!fs.existsSync(dir)) {
      logDebug(`YSP-CHANNELS: read creating dir ${dir}`)
      fs.mkdirSync(dir, { recursive: true })
    }
    if (fs.existsSync(yspChannelsPath)) {
      const raw = fs.readFileSync(yspChannelsPath, 'utf8')
      logDebug(`YSP-CHANNELS: read file raw length=${raw.length}`)
      const data = JSON.parse(raw)
      logInfo(`YSP-CHANNELS: read ${Array.isArray(data?.channels) ? data.channels.length : 0} channels from ${yspChannelsPath}`)
      return data
    }
    logDebug('YSP-CHANNELS: file not found, returning empty')
    return { channels: [] }
  } catch (e) {
    logError(`YSP-CHANNELS: read error: ${e.message}`)
    return { channels: [], error: e.message }
  }
})

ipcMain.handle('ysp-channels:write', (_event, data) => {
  try {
    logDebug(`YSP-CHANNELS: write received data type=${typeof data} keys=${Object.keys(data||{}).join(',')}`)
    const chanCount = Array.isArray(data?.channels) ? data.channels.length : -1
    logDebug(`YSP-CHANNELS: write channels count=${chanCount} path=${yspChannelsPath}`)
    if (chanCount > 0) {
      data.channels.forEach((c, i) => logDebug(`YSP-CHANNELS:   [${i}] name="${c?.name}" url="${(c?.url||'').substring(0,60)}"`))
    }
    const dir = path.dirname(yspChannelsPath)
    if (!fs.existsSync(dir)) {
      logDebug(`YSP-CHANNELS: creating dir ${dir}`)
      fs.mkdirSync(dir, { recursive: true })
    }
    const json = JSON.stringify(data, null, 2)
    logDebug(`YSP-CHANNELS: json length=${json.length}`)
    fs.writeFileSync(yspChannelsPath, json, 'utf8')
    logInfo(`YSP-CHANNELS: wrote ${chanCount} channels => ${yspChannelsPath}`)
    return true
  } catch (e) {
    logError(`YSP-CHANNELS: write error: ${e.message} stack=${e.stack}`)
    return false
  }
})

ipcMain.handle('ysp-channels:openFile', () => {
  try {
    shell.showItemInFolder(yspChannelsPath)
    logInfo('YSP-CHANNELS: opened file location')
    return true
  } catch (e) {
    logError(`YSP-CHANNELS: openFile error: ${e.message}`)
    return false
  }
})

ipcMain.handle('ysp-channels:getPath', () => {
  return yspChannelsPath
})

// --- 央广云听广播频道列表 (radio_channels.json) ---
const radioChannelsPath = app.isPackaged
  ? path.join(path.dirname(app.getPath('exe')), 'data', 'radio_channels.json')
  : path.join(__dirname, '..', '..', 'data', 'radio_channels.json')

ipcMain.handle('radio-channels:read', () => {
  try {
    const dir = path.dirname(radioChannelsPath)
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
    if (fs.existsSync(radioChannelsPath)) {
      const data = JSON.parse(fs.readFileSync(radioChannelsPath, 'utf8'))
      logInfo(`RADIO-CHANNELS: read ${Array.isArray(data?.channels) ? data.channels.length : 0} channels`)
      return data
    }
    return { channels: [] }
  } catch (e) {
    logError(`RADIO-CHANNELS: read error: ${e.message}`)
    return { channels: [], error: e.message }
  }
})

ipcMain.handle('radio-channels:write', (_event, data) => {
  try {
    const dir = path.dirname(radioChannelsPath)
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(radioChannelsPath, JSON.stringify(data, null, 2), 'utf8')
    logInfo(`RADIO-CHANNELS: wrote ${Array.isArray(data?.channels) ? data.channels.length : 0} channels`)
    return true
  } catch (e) {
    logError(`RADIO-CHANNELS: write error: ${e.message}`)
    return false
  }
})

ipcMain.handle('radio-channels:getPath', () => {
  return radioChannelsPath
})

ipcMain.handle('radio-channels:openFile', () => {
  try {
    shell.showItemInFolder(radioChannelsPath)
    logInfo('RADIO-CHANNELS: opened file location')
    return true
  } catch (e) {
    logError(`RADIO-CHANNELS: openFile error: ${e.message}`)
    return false
  }
})
}

module.exports = { registerChannelFileHandlers }