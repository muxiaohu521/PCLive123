const { logInfo, logError } = require('../core/logger')

// 文件对话框与文件读写 IPC：选择直播源/媒体文件、导出、读写文本、扫描视频目录。
// 无共享状态，主窗口通过 getMainWindow 注入。
function registerFileIoHandlers(deps) {
  const { ipcMain, dialog, getMainWindow, fs, path, authorizedPathsFile } = deps

  // 文本读写的安全上限：防止被攻破的渲染进程读取超大文件拖垮内存、或写入异常内容
  const MAX_READ_BYTES = 50 * 1024 * 1024   // 50MB：字幕/文本/小文件足够
  const MAX_WRITE_BYTES = 20 * 1024 * 1024  // 20MB：M3U 导出等文本内容足够

  // 路径入参校验：仅接受非空字符串；返回解析后的绝对路径（非法返回 null）
  function resolveSafePath(filePath) {
    if (typeof filePath !== 'string' || filePath.trim() === '') return null
    try { return path.resolve(filePath) } catch (_) { return null }
  }

  // ===== 对话框授权白名单 =====
  // 渲染进程只能读写「用户通过系统文件对话框主动选择过的路径」。
  // 目的：渲染进程一旦被 XSS 攻破，无法借 file:read / file:write / file:exists
  // 任意读取（如私钥、其他应用配置）或覆盖本机文件。
  // 白名单持久化到磁盘，使「重启后自动恢复上次字幕 / 媒体文件」仍然可用。
  const MAX_AUTHORIZED_FILES = 300
  const MAX_AUTHORIZED_DIRS = 100
  const authorizedFiles = new Set()
  const authorizedDirs = new Set()

  function loadAuthorizedPaths() {
    if (!authorizedPathsFile) return
    try {
      const data = JSON.parse(fs.readFileSync(authorizedPathsFile, 'utf8'))
      if (Array.isArray(data.files)) for (const f of data.files) if (typeof f === 'string') authorizedFiles.add(f)
      if (Array.isArray(data.dirs)) for (const d of data.dirs) if (typeof d === 'string') authorizedDirs.add(d)
    } catch (_) {}
  }

  function persistAuthorizedPaths() {
    if (!authorizedPathsFile) return
    try {
      fs.mkdirSync(path.dirname(authorizedPathsFile), { recursive: true })
      const tmp = authorizedPathsFile + '.tmp'
      fs.writeFileSync(tmp, JSON.stringify({ files: [...authorizedFiles], dirs: [...authorizedDirs] }), 'utf8')
      fs.renameSync(tmp, authorizedPathsFile)
    } catch (e) {
      logError('FILE: persist authorized paths error: ' + e.message)
    }
  }

  // 精确授权单个文件；超出上限时按插入顺序淘汰最旧条目
  function authorizeFile(filePath) {
    const resolved = resolveSafePath(filePath)
    if (!resolved) return null
    if (!authorizedFiles.has(resolved)) {
      authorizedFiles.add(resolved)
      if (authorizedFiles.size > MAX_AUTHORIZED_FILES) {
        authorizedFiles.delete(authorizedFiles.values().next().value)
      }
      persistAuthorizedPaths()
    }
    return resolved
  }

  // 授权整个目录（用于「选择导出目录」「扫描视频目录」等场景）
  function authorizeDir(dirPath) {
    const resolved = resolveSafePath(dirPath)
    if (!resolved) return null
    if (!authorizedDirs.has(resolved)) {
      authorizedDirs.add(resolved)
      if (authorizedDirs.size > MAX_AUTHORIZED_DIRS) {
        authorizedDirs.delete(authorizedDirs.values().next().value)
      }
      persistAuthorizedPaths()
    }
    return resolved
  }

  // 判断路径是否已授权：命中精确文件，或位于已授权目录之下
  function isAuthorized(resolved) {
    if (!resolved) return false
    if (authorizedFiles.has(resolved)) return true
    for (const dir of authorizedDirs) {
      const rel = path.relative(dir, resolved)
      if (rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)) return true
    }
    return false
  }

  loadAuthorizedPaths()

// --- File Dialog & I/O ---
ipcMain.handle('dialog:openFile', async (_event, options = {}) => {
  logInfo('dialog:openFile 收到请求, title=' + (options.title || '') + ', filters=' + JSON.stringify(options.filters?.map(f => f.name) || []))
  const result = await dialog.showOpenDialog(getMainWindow(), {
    title: options.title || '选择直播源文件',
    filters: options.filters || [
      { name: '直播源文件', extensions: ['json', 'm3u', 'm3u8', 'txt'] },
      { name: '所有文件', extensions: ['*'] }
    ],
    properties: ['openFile']
  })
  logInfo('dialog:openFile showOpenDialog result: canceled=' + result.canceled + ', filePaths.length=' + (result.filePaths?.length || 0))
  if (result.canceled || result.filePaths.length === 0) return null
  const filePath = result.filePaths[0]
  logInfo('dialog:openFile selected: ' + filePath)
  authorizeFile(filePath)
  try {
    const stat = fs.statSync(filePath)
    if (!stat.isFile()) return { filePath, fileName: path.basename(filePath) }
    if (stat.size > MAX_READ_BYTES) {
      logError('dialog:openFile file too large, returning path only: ' + stat.size)
      return { filePath, fileName: path.basename(filePath) }
    }
    const content = fs.readFileSync(filePath, 'utf8')
    return { filePath, content, fileName: path.basename(filePath) }
  } catch (e) {
    // 二进制文件或读取失败 — 仍返回路径供调用方使用
    logError('dialog:openFile read error (non-text, returning path): ' + e.message)
    return { filePath, fileName: path.basename(filePath) }
  }
})

// 专门用于选择视频/媒体文件，不读取文件内容
ipcMain.handle('dialog:openMediaFile', async (_event, options = {}) => {
  logInfo('dialog:openMediaFile 收到请求, title=' + (options.title || ''))
  const result = await dialog.showOpenDialog(getMainWindow(), {
    title: options.title || '选择媒体文件',
    filters: options.filters || [
      { name: '媒体文件', extensions: ['mp4', 'mkv', 'avi', 'mov', 'wmv', 'flv', 'webm', 'm4v', 'ts', 'mts', 'm2ts', 'ogv', '3gp', '3g2', 'asf', 'vob', 'rmvb', 'divx', 'mp3', 'm4a', 'aac', 'wav', 'flac', 'opus', 'wma', 'ape', 'alac', 'aiff', 'aif', 'ogg', 'oga', 'amr', 'awb', 'ac3', 'eac3', 'dts', 'dtshd', 'pcm', 'lpcm', 'spx'] },
      { name: '所有文件', extensions: ['*'] }
    ],
    properties: ['openFile']
  })
  logInfo('dialog:openMediaFile showOpenDialog result: canceled=' + result.canceled + ', filePaths.length=' + (result.filePaths?.length || 0))
  if (result.canceled || result.filePaths.length === 0) return null
  const filePath = result.filePaths[0]
  logInfo('dialog:openMediaFile selected: ' + filePath)
  authorizeFile(filePath)
  return { filePath, fileName: path.basename(filePath) }
})

ipcMain.handle('dialog:saveFile', async (_event, options = {}) => {
  const result = await dialog.showSaveDialog(getMainWindow(), {
    title: options.title || '导出直播源',
    defaultPath: options.defaultPath || 'pclive_channels.m3u',
    filters: options.filters || [
      { name: 'M3U 播放列表', extensions: ['m3u', 'm3u8'] },
      { name: 'JSON 直播源', extensions: ['json'] },
      { name: 'TXT 文本', extensions: ['txt'] }
    ]
  })
  if (result.canceled || !result.filePath) return null
  // 保存对话框返回的路径视为用户授权：后续 file:write 才能写入该文件
  authorizeFile(result.filePath)
  const text = typeof options.content === 'string' ? options.content : ''
  if (Buffer.byteLength(text, 'utf8') > MAX_WRITE_BYTES) return { error: 'content too large' }
  try {
    fs.writeFileSync(result.filePath, text, 'utf8')
    return { filePath: result.filePath, success: true }
  } catch (e) {
    logError('FILE: saveFile write error: ' + e.message)
    return { error: e.message }
  }
})

ipcMain.handle('file:read', async (_event, filePath) => {
  const resolved = resolveSafePath(filePath)
  if (!resolved) return { error: 'invalid file path' }
  if (!isAuthorized(resolved)) return { error: 'path not authorized' }
  try {
    const stat = fs.statSync(resolved)
    if (!stat.isFile()) return { error: 'not a file' }
    if (stat.size > MAX_READ_BYTES) return { error: 'file too large' }
    const content = fs.readFileSync(resolved, 'utf8')
    return { filePath: resolved, content, fileName: path.basename(resolved), success: true }
  } catch (e) {
    logError('FILE: read error: ' + e.message)
    return { error: e.message }
  }
})

ipcMain.handle('file:exists', async (_event, filePath) => {
  const resolved = resolveSafePath(filePath)
  if (!isAuthorized(resolved)) return false
  return fs.existsSync(resolved)
})

ipcMain.handle('file:write', async (_event, filePath, content) => {
  const resolved = resolveSafePath(filePath)
  if (!resolved) return { error: 'invalid file path' }
  if (!isAuthorized(resolved)) return { error: 'path not authorized' }
  const text = typeof content === 'string' ? content : ''
  if (Buffer.byteLength(text, 'utf8') > MAX_WRITE_BYTES) return { error: 'content too large' }
  try {
    try { fs.mkdirSync(path.dirname(resolved), { recursive: true }) } catch (_) {}
    fs.writeFileSync(resolved, text, 'utf8')
    return { success: true, filePath: resolved }
  } catch (e) {
    logError('FILE: write error: ' + e.message)
    return { error: e.message }
  }
})

ipcMain.handle('dialog:openDirectory', async (_event) => {
  const result = await dialog.showOpenDialog(getMainWindow(), {
    title: '选择导出目录',
    properties: ['openDirectory', 'createDirectory']
  })
  if (result.canceled || !result.filePaths || result.filePaths.length === 0) return null
  authorizeDir(result.filePaths[0])
  return { directoryPath: result.filePaths[0] }
})

ipcMain.handle('dialog:scanVideoDirectory', async (_event) => {
  const result = await dialog.showOpenDialog(getMainWindow(), {
    title: '选择包含视频的文件夹',
    properties: ['openDirectory']
  })
  if (result.canceled || !result.filePaths || result.filePaths.length === 0) return null

  const dirPath = result.filePaths[0]
  authorizeDir(dirPath)
  // 媒体扩展名（视频 + 音频）：目录扫描需与前端「导入文件」过滤器、FormatDetector.AUDIO_EXTS 对齐，
  // 否则音频文件（mp3/flac/wav 等）会在扫描阶段被静默丢弃，导致「导入文件夹」无法导入音频。
  const mediaExts = [
    '.mp4', '.mkv', '.avi', '.mov', '.wmv', '.flv', '.webm', '.m4v', '.ts', '.mts', '.m2ts', '.ogv', '.3gp', '.3g2', '.asf', '.vob', '.rmvb', '.divx',
    '.mp3', '.m4a', '.aac', '.wav', '.flac', '.opus', '.wma', '.ape', '.alac', '.aiff', '.aif', '.ogg', '.oga', '.amr', '.awb', '.ac3', '.eac3', '.dts', '.dtshd', '.pcm', '.lpcm', '.spx'
  ]

  function scanDir(dir) {
    let results = []
    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true })
      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name)
        if (entry.isDirectory()) {
          results = results.concat(scanDir(fullPath))
        } else if (entry.isFile()) {
          const ext = path.extname(entry.name).toLowerCase()
          if (mediaExts.includes(ext)) {
            try {
              const stat = fs.statSync(fullPath)
              results.push({ name: entry.name, filePath: fullPath, size: stat.size })
            } catch (_) {
              results.push({ name: entry.name, filePath: fullPath, size: 0 })
            }
          }
        }
      }
    } catch (e) {
      logError('SCAN_DIR: error reading ' + dir + ': ' + (e.message || e))
    }
    return results
  }

  const files = scanDir(dirPath)
  logInfo('SCAN_DIR: found ' + files.length + ' media files in ' + dirPath)
  return { directoryPath: dirPath, files }
})
}

module.exports = { registerFileIoHandlers }