const { loadSourcesFile } = require('../core/sources')

// 频道缓存：直播源解析结果按源名称（或 url md5）独立落盘，避免频繁解析。
// 纯文件读写，无共享状态，仅注入 Electron 环境依赖与 sources 读取函数。
function registerChannelCacheHandlers(deps) {
  const { ipcMain, app, path, fs } = deps

// --- Channel Cache (直播源解析缓存，每个源独立JSON文件，按源名称命名) ---
const channelCacheDir = app.isPackaged
  ? path.join(path.dirname(app.getPath('exe')), 'data', 'cache')
  : path.join(__dirname, '..', '..', 'data', 'cache')
try { fs.mkdirSync(channelCacheDir, { recursive: true }) } catch (_) {}

function safeCacheName(name) {
  return name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/\s+/g, '_')
}

function cacheNameForUrl(url) {
  const sources = loadSourcesFile()
  if (!sources) return null
  for (const s of sources) {
    if (s.url === url) return safeCacheName(s.name) || null
  }
  return null
}

function cacheFileForUrl(url) {
  const name = cacheNameForUrl(url)
  if (name) {
    return path.join(channelCacheDir, `${name}.json`)
  }
  const crypto = require('crypto')
  const hash = crypto.createHash('md5').update(url).digest('hex')
  return path.join(channelCacheDir, `${hash}.json`)
}

ipcMain.handle('get-channel-cache-entry', (_event, url) => {
  try {
    const file = cacheFileForUrl(url)
    if (!fs.existsSync(file)) return null
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch { return null }
})

ipcMain.handle('set-channel-cache-entry', (_event, url, entry) => {
  try {
    fs.writeFileSync(cacheFileForUrl(url), JSON.stringify(entry), 'utf8')
    return true
  } catch { return false }
})

function cacheMd5FileForUrl(url) {
  const crypto = require('crypto')
  const hash = crypto.createHash('md5').update(url).digest('hex')
  return path.join(channelCacheDir, `${hash}.json`)
}

ipcMain.handle('delete-channel-cache-entry', (_event, url) => {
  try {
    const file = cacheFileForUrl(url)
    const md5File = cacheMd5FileForUrl(url)
    if (fs.existsSync(file)) fs.unlinkSync(file)
    if (md5File !== file && fs.existsSync(md5File)) fs.unlinkSync(md5File)
    return true
  } catch { return false }
})

ipcMain.handle('clear-channel-cache', () => {
  try {
    const files = fs.readdirSync(channelCacheDir)
    for (const f of files) {
      if (!f.endsWith('.json')) continue
      try { fs.unlinkSync(path.join(channelCacheDir, f)) } catch (_) {}
    }
    return true
  } catch { return false }
})
}

module.exports = { registerChannelCacheHandlers }