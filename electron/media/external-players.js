const { logInfo, logError, redactUrl } = require('../core/logger')

function registerExternalPlayerHandlers(deps) {
  const { ipcMain, mpvSessions, vlcSessions, getMainWindow, generateId, spawn, execFile, dialog, path, normalizeFileUrl } = deps

  // MPV / VLC 弹窗播放器「选路径 / 关会话」流程完全一致，仅标题/会话表/日志标签随播放器变化，
  // 收敛为两个公共辅助函数，消除四份几乎相同的 IPC handler。
  async function selectPlayerPath(label) {
    const result = await dialog.showOpenDialog(getMainWindow(), {
      title: `选择 ${label} 可执行文件`,
      filters: [
        { name: `${label} 可执行文件`, extensions: process.platform === 'win32' ? ['exe'] : ['*'] },
        { name: '所有文件', extensions: ['*'] },
      ],
      properties: ['openFile'],
    })
    if (result.canceled || result.filePaths.length === 0) {
      return { success: false, path: '' }
    }
    return { success: true, path: result.filePaths[0] }
  }

  function closePlayerSession(sessions, sessionId, label) {
    const session = sessions.get(sessionId)
    if (session) {
      session.active = false
      try { session.proc.kill('SIGTERM') } catch (_) {}
      sessions.delete(sessionId)
      logInfo(`${label} SESSION CLOSE: ${sessionId}`)
    }
    return true
  }

// ============ MPV 弹窗播放 ============
ipcMain.handle('mpv:selectPath', async (_event) => selectPlayerPath('MPV'))

ipcMain.handle('mpv:test', async (_event, mpvPath) => {
  return new Promise((resolve) => {
    execFile(mpvPath, ['--version'], { timeout: 8000 }, (err, stdout, stderr) => {
      if (err) {
        resolve({ success: false, version: '', error: err.message || String(err) })
        return
      }
      const output = stdout || stderr || ''
      const match = output.match(/mpv\s+(\S+)/i)
      const version = match ? match[1] : ''
      resolve({ success: true, version })
    })
  })
})

ipcMain.handle('mpv:createSession', async (_event, sourceUrl, headers, mpvPath, seekTime) => {
  logInfo(`MPV: createSession src=${redactUrl(sourceUrl || '').substring(0, 80)} seek=${seekTime || 0}`)
  const sessionId = generateId()
  const isLocalFile = sourceUrl && sourceUrl.startsWith('file://')
  let inputUrl = sourceUrl
  if (isLocalFile) {
    inputUrl = normalizeFileUrl(sourceUrl)
  }

  const args = [
    '--force-window=yes',
    '--keep-open=no',
    '--no-terminal',
  ]

  if (!isLocalFile && headers && typeof headers === 'object') {
    const ua = headers['User-Agent'] || headers['user-agent']
    if (ua) args.push('--user-agent=' + String(ua))
    const referer = headers['Referer'] || headers['referer']
    if (referer) args.push('--referrer=' + String(referer))
  }

  if (seekTime && seekTime > 0) {
    args.push('--start=' + String(seekTime))
  }

  args.push(inputUrl)

  const cmdPreview = args.map(a => /\s/.test(a) ? '"' + a + '"' : a).join(' ')
  logInfo(`MPV: spawn cmd: ${mpvPath} ${cmdPreview}`)

  let mpvProc
  try {
    mpvProc = spawn(mpvPath, args, { stdio: 'ignore' })
  } catch (e) {
    logError(`MPV: spawn failed, error=${e.message}`)
    return { success: false, error: 'spawn failed: ' + e.message }
  }

  const session = {
    active: true,
    proc: mpvProc,
    sessionId,
    sourceUrl,
    startTime: Date.now(),
  }
  mpvSessions.set(sessionId, session)

  logInfo(`MPV: process spawned, pid=${mpvProc.pid}, sessionId=${sessionId}, activeSessions=${mpvSessions.size}`)

  mpvProc.on('error', (err) => {
    logError(`MPV: spawn ERROR, sessionId=${sessionId}, error=${err.message}`)
    session.active = false
    mpvSessions.delete(sessionId)
  })

  mpvProc.on('close', (code) => {
    logInfo(`MPV: ${sessionId} exited, code=${code}`)
    session.active = false
    if (getMainWindow() && !getMainWindow().isDestroyed()) {
      getMainWindow().webContents.send('mpv:playbackEnded', { sessionId, exitCode: code })
    }
    try { mpvSessions.delete(sessionId) } catch (_) {}
  })

  return { success: true, sessionId }
})

ipcMain.handle('mpv:closeSession', async (_event, sessionId) => closePlayerSession(mpvSessions, sessionId, 'MPV'))

// ============ VLC 弹窗播放 ============

ipcMain.handle('vlc:selectPath', async (_event) => selectPlayerPath('VLC'))

ipcMain.handle('vlc:test', async (_event, vlcPath) => {
  return new Promise((resolve) => {
    execFile(vlcPath, ['--version'], { timeout: 8000 }, (err, stdout, stderr) => {
      if (err) {
        resolve({ success: false, version: '', error: err.message || String(err) })
        return
      }
      const output = stdout || stderr || ''
      const match = output.match(/VLC media player\s+(\S+)/i) || output.match(/(\d+\.\d+\.\d+)/)
      const version = match ? match[1] : output.split('\n')[0]
      resolve({ success: true, version })
    })
  })
})

ipcMain.handle('vlc:createSession', async (_event, sourceUrl, headers, vlcPath, seekTime) => {
  logInfo(`VLC: createSession src=${redactUrl(sourceUrl || '').substring(0, 80)} seek=${seekTime || 0}`)
  const sessionId = generateId()
  const isLocalFile = sourceUrl && sourceUrl.startsWith('file://')
  let inputUrl = sourceUrl
  if (isLocalFile) {
    let filePath = normalizeFileUrl(sourceUrl)
    if (process.platform === 'win32') {
      filePath = path.normalize(filePath)
    }
    inputUrl = filePath
  }

  const args = [
    '--play-and-exit',
    '--no-video-title-show',
    '--no-qt-privacy-ask',
  ]

  if (!isLocalFile) {
    if (headers && typeof headers === 'object') {
      const ua = headers['User-Agent'] || headers['user-agent']
      if (ua) args.push('--http-user-agent', String(ua))
      const referer = headers['Referer'] || headers['referer']
      if (referer) args.push('--http-referrer', String(referer))
    }
    args.push('--network-caching=3000')
  }

  if (seekTime && seekTime > 0) {
    args.push('--start-time=' + String(seekTime))
  }

  args.push(inputUrl)

  const cmdPreview = args.map(a => /\s/.test(a) ? '"' + a + '"' : a).join(' ')
  logInfo(`VLC: spawn cmd: ${vlcPath} ${cmdPreview}`)

  let vlcProc
  try {
    vlcProc = spawn(vlcPath, args, { stdio: 'ignore' })
  } catch (e) {
    logError(`VLC: spawn failed, error=${e.message}`)
    return { success: false, error: 'spawn failed: ' + e.message }
  }

  const session = {
    active: true,
    proc: vlcProc,
    sessionId,
    sourceUrl,
    startTime: Date.now(),
  }
  vlcSessions.set(sessionId, session)

  logInfo(`VLC: process spawned, pid=${vlcProc.pid}, sessionId=${sessionId}, activeSessions=${vlcSessions.size}`)

  vlcProc.on('error', (err) => {
    logError(`VLC: spawn ERROR, sessionId=${sessionId}, error=${err.message}`)
    session.active = false
    vlcSessions.delete(sessionId)
  })

  vlcProc.on('close', (code) => {
    logInfo(`VLC: ${sessionId} exited, code=${code}`)
    session.active = false
    if (getMainWindow() && !getMainWindow().isDestroyed()) {
      getMainWindow().webContents.send('vlc:playbackEnded', { sessionId, exitCode: code })
    }
    try { vlcSessions.delete(sessionId) } catch (_) {}
  })

  return { success: true, sessionId }
})

ipcMain.handle('vlc:closeSession', async (_event, sessionId) => closePlayerSession(vlcSessions, sessionId, 'VLC'))
}

module.exports = { registerExternalPlayerHandlers }