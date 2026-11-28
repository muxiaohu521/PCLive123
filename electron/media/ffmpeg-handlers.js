const { logInfo, logError, logWarn, logDebug, debugLog, redactUrl } = require('../core/logger')

// FFmpeg 会话管理 IPC 处理器：软解/转封装建链、进度回传、关闭与本地文件动态 seek。
// 共享状态 ffmpegSessions 由 main.js 注入（tlv1 投屏同样复用该 Map）。
function registerFfmpegHandlers(deps) {
  const {
    ipcMain, dialog, getMainWindow, generateId, spawn, execFile,
    ffmpegSessions, setCachedFFmpegPath,
    resolveBuiltinFfmpegPath, buildFfmpegHeaderArgs, isHlsInputUrl, buildFfmpegNetworkArgs, probeDuration,
    normalizeFileUrl, sniffer, http, safeCorsOrigin, path, fs,
  } = deps

// FFmpeg 活动会话上限：每个会话对应一个真实子进程，超出时淘汰最旧会话
const MAX_FFMPEG_SESSIONS = 6

// fMP4 分片最大时长（微秒，5 秒）。-movflags frag_keyframe 只在视频关键帧处切分：
// 纯音频（无视频流）或关键帧稀疏的视频会一直缓冲到 EOF 才产出首个分片，
// 导致会话长时间无数据、甚至 15s 超时。用 -frag_duration 按时间周期切分，
// 保证音频/视频都能增量流出；到点即切，最后一个分片允许不足 5 秒。
const FRAG_DURATION_US = '5000000'

ipcMain.handle('ffmpeg:selectPath', async (_event) => {
  const result = await dialog.showOpenDialog(getMainWindow(), {
    title: '选择 FFmpeg 可执行文件',
    filters: [
      { name: 'FFmpeg 可执行文件', extensions: process.platform === 'win32' ? ['exe'] : ['*'] },
      { name: '所有文件', extensions: ['*'] },
    ],
    properties: ['openFile'],
  })
  if (result.canceled || result.filePaths.length === 0) {
    return { success: false, path: '' }
  }
  return { success: true, path: result.filePaths[0] }
})

ipcMain.handle('ffmpeg:getBuiltinPath', async () => {
  return resolveBuiltinFfmpegPath()
})

ipcMain.handle('ffmpeg:test', async (_event, ffmpegPath) => {
  return new Promise((resolve) => {
    execFile(ffmpegPath, ['-version'], { timeout: 8000 }, (err, stdout, stderr) => {
      if (err) {
        resolve({ success: false, version: '', error: err.message || String(err) })
        return
      }
      const output = stdout || stderr || ''
      const match = output.match(/ffmpeg version\s+(\S+)/i)
      const version = match ? match[1] : ''
      resolve({ success: true, version })
    })
  })
})

ipcMain.handle('ffmpeg:createSession', async (_event, sourceUrl, headers, ffmpegPath, seekTime, inputFormat, decodeMode) => {
  // 内置 FFmpeg 仅供软解（decodeMode='software'）使用；
  // 外置 FFmpeg（用户选择）用于转封装等其他模式。两者互斥隔离，绝不互相回退。
  if (!ffmpegPath && decodeMode === 'software') {
    ffmpegPath = resolveBuiltinFfmpegPath()
    if (ffmpegPath) logInfo(`FFMPEG: software mode using builtin ffmpeg ${ffmpegPath}`)
  }
  setCachedFFmpegPath(ffmpegPath)
  if (!ffmpegPath) {
    return { success: false, error: 'FFmpeg未找到，请确认已内置或设置 FFmpeg 路径' }
  }
  logDebug(`IPC ffmpeg:createSession: src=${(sourceUrl||'').substring(0, 80)} seek=${seekTime||0} fmt=${inputFormat||'auto'}`)

  // 会话数量上限：每个 FFmpeg 会话都对应一个真实子进程（CPU/内存开销大）。
  // 正常使用会经 ffmpeg:closeSession 释放；上限用于兜住「渲染进程异常未关闭旧会话」
  // 或「渲染进程被攻破后无限创建会话」导致 FFmpeg 进程堆积。
  if (ffmpegSessions.size >= MAX_FFMPEG_SESSIONS) {
    const oldestId = ffmpegSessions.keys().next().value
    const old = oldestId ? ffmpegSessions.get(oldestId) : null
    if (old) {
      old.active = false
      try { old.proc.kill('SIGTERM') } catch (_) {}
      try { old.server.close() } catch (_) {}
      ffmpegSessions.delete(oldestId)
      logWarn(`FFMPEG: 会话数达上限 ${MAX_FFMPEG_SESSIONS}，淘汰最旧会话 ${oldestId}`)
    }
  }

  const sessionId = generateId()

  let inputUrl = sourceUrl
  let isLocalFile = false
  if (sourceUrl.startsWith('file://')) {
    inputUrl = normalizeFileUrl(sourceUrl)
    isLocalFile = true
  }

  logInfo(`FFMPEG: createSession sourceUrl=${redactUrl(sourceUrl)} inputUrl=${redactUrl(inputUrl)} isLocalFile=${isLocalFile} seekTime=${seekTime}`)

  // 视频流解析模式严禁加载网页：FFmpeg 只接受真实媒体流地址。
  // 若上游解析器误把网页/CSS/JSON 接口传进来，直接拒绝，避免 spawn 后再报 Invalid data。
  if (!isLocalFile && sniffer.isUnplayableStreamUrl(inputUrl)) {
    logError(`FFMPEG: reject non-media url (网页/静态资源/接口) inputUrl=${redactUrl(inputUrl)}`)
    return { success: false, error: `不是有效的媒体流地址：${inputUrl}` }
  }

  var probedDuration = null
  if (isLocalFile) {
    try {
      fs.accessSync(inputUrl, fs.constants.R_OK)
      logInfo(`FFMPEG: local file accessible: ${inputUrl}`)
    } catch (e) {
      logError(`FFMPEG: local file NOT accessible: ${inputUrl} - ${e.message}`)
      return { success: false, error: `File not accessible: ${inputUrl} - ${e.message}` }
    }
    const ffprobePath = path.join(path.dirname(ffmpegPath), process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe')
    probedDuration = await probeDuration(ffprobePath, inputUrl)
  }

  // 与安卓版 IJK 的 applyOptions 完全一致：
  // 1) UA 走独立的 user_agent 选项；
  // 2) 其余请求头统一拼进 headers 选项，并恒定注入 Cache-Control / Pragma 禁缓存。
  // 复用 buildFfmpegHeaderArgs：UA 走 user_agent，其余请求头统一拼进 headers，
  // 并恒定注入 Cache-Control / Pragma 禁缓存（下载模块同样复用，保证策略一致）。
  const headerArgs = buildFfmpegHeaderArgs(headers, isLocalFile)

  // HLS 输入判定：显式格式或地址扩展名任一命中即为 HLS。
  // 本地代理地址（/session/xxx/stream）没有扩展名，因此软解/回退链必须把真实格式传进来。
  const isHlsInput = !isLocalFile && isHlsInputUrl(sourceUrl, inputFormat)

  // 网络输入参数逐项对齐安卓版 IJK（IjkVideoPlayer.applyOptions），
  // 复用 buildFfmpegNetworkArgs（下载模块同样复用，保证重连策略一致）。
  const networkArgs = buildFfmpegNetworkArgs(isLocalFile, isHlsInput)

  const movFlags = 'frag_keyframe+empty_moov+default_base_moof'

  // 解码方式与容器格式正交：
  // - 'copy'（硬解/转封装）：视频码流原样透传，交给 Chromium 的 GPU 专用解码电路硬解；
  // - 'software'（软解）：由 FFmpeg 的 CPU 通用处理器软解码，再重编码为 H.264 供 video 元素播放。
  const videoCodecArgs = (decodeMode === 'software')
    ? ['-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '23', '-maxrate', '4M', '-bufsize', '8M']
    : ['-c:v', 'copy']

  // 只接受已知容器格式，避免前端把 'unknown' 之类的探测结果透传成 `-f unknown` 导致 FFmpeg 直接报错。
  // HLS 不在这里强制指定：本地代理在 CDN 直接返回 TS 二进制时会走透传分支，
  // 强制 hls 解复用器会报 Invalid data；交给 FFmpeg 按内容探测更稳（探测只多一次列表请求，被代理短缓存吸收）。
  const inputFormatArgs = []
  if (!isLocalFile && typeof inputFormat === 'string' && inputFormat) {
    const fmtMap = { flv: 'flv', live_flv: 'live_flv', ts: 'mpegts', mpegts: 'mpegts', mp4: 'mp4' }
    const ffFmt = fmtMap[inputFormat.toLowerCase()]
    if (ffFmt) inputFormatArgs.push('-f', ffFmt)
  }

  // 转封装（-c:v copy）时 -ss 只能落在关键帧：FFmpeg 文档明确说明
  // 「stream copy 时关键帧到目标点之间的片段会被保留」。
  // 而音频走 -c:a aac 重编码，默认 accurate_seek 会把这段精确裁掉，
  // 结果视频从关键帧起播、音频从目标点起播，两者错位最多一个 GOP，
  // 播放器在起播瞬间反复对齐 → 表现为新时间点附近抖一下。
  // 用 -noaccurate_seek 让音频也保留到关键帧，音画严格同步。
  const seekAccurateArgs = (decodeMode === 'software') ? [] : ['-noaccurate_seek']
  const seekInputArgs = (isLocalFile && typeof seekTime === 'number' && seekTime > 0)
    ? [...seekAccurateArgs, '-ss', String(seekTime)]
    : []

  const ffmpegArgs = [
    '-fflags', '+genpts+discardcorrupt',
    '-avoid_negative_ts', 'make_zero',
    ...headerArgs,
    ...networkArgs,
    ...seekInputArgs,
    ...inputFormatArgs,
    '-i', inputUrl,
    '-map', '0:v:0?', '-map', '0:a:0?',
    ...videoCodecArgs,
    '-c:a', 'aac', '-b:a', '128k',
    '-frag_duration', FRAG_DURATION_US,
    '-f', 'mp4',
    '-movflags', movFlags,
    '-',
  ]
  logInfo(`FFMPEG: spawn ${ffmpegPath} ${ffmpegArgs.map(a => a.includes(' ') ? `"${a}"` : a).join(' ')}`)
logInfo(`FFMPEG: input=${redactUrl(inputUrl)}, sessionId=${sessionId}, isLocal=${isLocalFile}, movFlags=${movFlags}`)

  let ffmpegProc
  try {
    ffmpegProc = spawn(ffmpegPath, ffmpegArgs, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
  } catch (e) {
    return { success: false, error: 'spawn failed: ' + e.message }
  }

  const MAX_BUFFER_BYTES = 16 * 1024 * 1024
  const sessionState = {
    bufferChunks: [],
    bufferBytes: 0,
    bufferEnded: false,
    activeResponses: [],
    stderrLines: [],
  }

  ffmpegProc.stderr?.on('data', (data) => {
    const text = data.toString()
    const lines = text.trim().split('\n')
    for (const line of lines) {
      sessionState.stderrLines.push(line)
      if (sessionState.stderrLines.length > 200) sessionState.stderrLines.shift()
    }
    debugLog(`FFMPEG: [stderr] ${text.trim().substring(0, 1000)}`)
    if (getMainWindow() && !getMainWindow().isDestroyed()) {
      getMainWindow().webContents.send('ffmpeg:stderr', { sessionId, lines: lines.filter(l => l.trim()) })
    }
    const errorKeywords = ['error', 'Error', 'ERROR', 'Invalid', 'failed', 'Failed', 'FAILED', 'No such', 'Permission denied', 'Unable', 'not found', 'Unsupported']
    const trimmed = text.trim()
    if (errorKeywords.some(kw => trimmed.includes(kw))) {
      logWarn(`FFMPEG: [stderr-error] ${trimmed.substring(0, 500)}`)
    }
  })

  const ffmpegServer = http.createServer((req, res) => {
    debugLog(`FFMPEG: HTTP request ${req.method} ${req.url} from ${req.socket?.remoteAddress}`)
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': safeCorsOrigin(req),
        'Access-Control-Allow-Methods': 'GET, OPTIONS',
        'Access-Control-Allow-Headers': '*',
      })
      res.end()
      return
    }
    res.writeHead(200, {
      'Content-Type': 'video/mp4',
      'Access-Control-Allow-Origin': safeCorsOrigin(req),
      'Cache-Control': 'no-cache',
      'Accept-Ranges': 'none',
    })
    for (const chunk of sessionState.bufferChunks) {
      try { res.write(chunk) } catch (_) {}
    }
    if (sessionState.bufferEnded) {
      debugLog(`FFMPEG: HTTP response end (bufferEnded), chunks=${sessionState.bufferChunks.length}, bytes=${sessionState.bufferBytes}`)
      res.end()
    } else {
      sessionState.activeResponses.push(res)
      debugLog(`FFMPEG: HTTP response streaming, activeResponses=${sessionState.activeResponses.length}`)
      req.on('close', () => {
        const idx = sessionState.activeResponses.indexOf(res)
        if (idx >= 0) sessionState.activeResponses.splice(idx, 1)
        debugLog(`FFMPEG: HTTP client disconnected, remaining=${sessionState.activeResponses.length}`)
      })
    }
  })

  return new Promise((resolve) => {
    let resolved = false
    let serverPort = 0
    let serverProxyUrl = ''

    function failResolve(errorMsg) {
      if (resolved) return
      resolved = true
      try { ffmpegProc.kill('SIGTERM') } catch (_) {}
      try { ffmpegServer.close() } catch (_) {}
      const lastStderr = sessionState.stderrLines.slice(-30).join('\n')
      logError(`FFMPEG: FAIL ${errorMsg} stderr=${lastStderr.substring(0, 2000)}`)
      resolve({ success: false, error: errorMsg + (lastStderr ? '\nFFmpeg stderr:\n' + lastStderr : '') })
    }

    function tryResolve() {
      if (resolved) return
      if (serverPort && sessionState.bufferChunks.length > 0) {
        resolved = true
        ffmpegSessions.set(sessionId, {
          active: true,
          proc: ffmpegProc,
          server: ffmpegServer,
          sessionId,
          state: sessionState,
          isLocalFile,
          ffmpegPath,
          inputUrl,
          decodeMode,
          headerArgs,
          networkArgs,
          videoCodecArgs,
          inputFormatArgs,
          movFlags,
          duration: probedDuration,
          serverPort,
          serverProxyUrl,
        })
        logInfo(`FFMPEG SESSION CREATE: ${sessionId} on port ${serverPort}, buffer=${sessionState.bufferBytes}B`)
        resolve({ success: true, sessionId, proxyUrl: serverProxyUrl, port: serverPort, detectedFormat: 'mp4', duration: probedDuration })
      }
    }

    ffmpegProc.on('error', (err) => {
      logError(`FFMPEG: process spawn error: ${err.message}`)
      failResolve('FFmpeg process error: ' + err.message)
    })

    ffmpegProc.on('close', (code) => {
      const lastStd = sessionState.stderrLines.slice(-5).join(' | ')
      logInfo(`FFMPEG: process closed, code=${code}, resolved=${resolved}, bufferChunks=${sessionState.bufferChunks.length}, lastStderr=${lastStd.substring(0, 300)}`)
      if (!resolved) {
        if (code !== 0 && code !== null) {
          failResolve(`FFmpeg exited with code ${code}`)
        } else if (code === 0 && sessionState.bufferChunks.length === 0) {
          failResolve('FFmpeg exited with code 0 but produced no output')
        }
      }
      const s = ffmpegSessions.get(sessionId)
      if (s && s.proc === ffmpegProc) s.active = false
    })

    let stdoutChunkCount = 0
    ffmpegProc.stdout?.on('data', (chunk) => {
      const s = ffmpegSessions.get(sessionId)
      if (s && s.proc !== ffmpegProc) return
      sessionState.bufferChunks.push(chunk)
      sessionState.bufferBytes += chunk.length
      stdoutChunkCount++
      while (sessionState.bufferBytes > MAX_BUFFER_BYTES && sessionState.bufferChunks.length > 1) {
        const old = sessionState.bufferChunks.shift()
        sessionState.bufferBytes -= old.length
      }
      for (const res of sessionState.activeResponses) {
        try { res.write(chunk) } catch (_) {}
      }
      if (stdoutChunkCount === 1) {
        debugLog(`FFMPEG: first stdout data, chunkSize=${chunk.length}, totalBytes=${sessionState.bufferBytes}`)
      }
      if (stdoutChunkCount % 100 === 0) {
        debugLog(`FFMPEG: stdout progress, chunks=${stdoutChunkCount}, totalBytes=${sessionState.bufferBytes}, activeResponses=${sessionState.activeResponses.length}`)
      }
      tryResolve()
    })

    ffmpegProc.stdout?.on('end', () => {
      const s = ffmpegSessions.get(sessionId)
      if (s && s.proc !== ffmpegProc) return
      sessionState.bufferEnded = true
      debugLog(`FFMPEG: stdout end, totalChunks=${stdoutChunkCount}, totalBytes=${sessionState.bufferBytes}`)
      for (const res of sessionState.activeResponses) {
        try { res.end() } catch (_) {}
      }
      sessionState.activeResponses = []
    })

    ffmpegServer.listen(0, '0.0.0.0', () => {
      serverPort = ffmpegServer.address().port
      serverProxyUrl = `http://127.0.0.1:${serverPort}/stream`
      logInfo(`FFMPEG: server ready on port ${serverPort}, waiting for first data...`)
      tryResolve()
      setTimeout(() => {
        if (!resolved) {
          failResolve('FFmpeg produced no output within 15s')
        }
      }, 15000)
    })

    ffmpegServer.on('error', (e) => {
      logError(`FFMPEG: server error: ${e.message}`)
      resolve({ success: false, error: 'server error: ' + e.message })
    })
  })
})

ipcMain.handle('ffmpeg:closeSession', async (_event, sessionId) => {
  const s = ffmpegSessions.get(sessionId)
  if (s) {
    s.active = false
    try { s.proc.kill('SIGTERM') } catch (_) {}
    try { s.server.close() } catch (_) {}
    ffmpegSessions.delete(sessionId)
    logInfo(`FFMPEG SESSION CLOSE: ${sessionId}`)
  }
  return true
})

// 本地文件动态 seek：复用已有 HTTP 服务器，并改为「先预热、后切换」。
// 旧实现是「拉起新进程后立刻切换 video.src」，此时新进程尚未产出任何数据，
// video 元素只能空等，表现为画面卡住后突然起播 → 抖动。
// 新实现让新 FFmpeg 先在暂存区产出首批数据，确认可播后才提交并切换，
// 切换瞬间缓冲区已有数据，video 元素可立即出帧，过渡接近无缝。
ipcMain.handle('ffmpeg:seek', async (_event, sessionId, positionSec) => {
  const sess = ffmpegSessions.get(sessionId)
  if (!sess || !sess.state) {
    return { success: false, error: 'session not found' }
  }
  if (!sess.isLocalFile) {
    return { success: false, error: 'only local files support seek' }
  }

  const requestedPos = Math.max(0, Math.round(positionSec || 0))

  logInfo(`FFMPEG SEEK: restart from ${requestedPos}s decodeMode=${sess.decodeMode || 'copy'} (sessionId=${sessionId})`)

  const st = sess.state
  const oldProc = sess.proc

  // 仅 -ss 不同，其余参数与首次创建完全一致。
  // 转封装模式必须带 -noaccurate_seek：否则视频从关键帧起播、音频被精确裁到目标点，
  // 音画错位一个 GOP，起播瞬间会明显抖一下。
  const seekAccurateArgs = (sess.decodeMode === 'software') ? [] : ['-noaccurate_seek']
  const seekArgs = requestedPos > 0 ? [...seekAccurateArgs, '-ss', String(requestedPos)] : []
  const ffmpegArgs = [
    '-fflags', '+genpts+discardcorrupt',
    '-avoid_negative_ts', 'make_zero',
    ...sess.headerArgs,
    ...sess.networkArgs,
    ...seekArgs,
    ...sess.inputFormatArgs,
    '-i', sess.inputUrl,
    '-map', '0:v:0?', '-map', '0:a:0?',
    ...sess.videoCodecArgs,
    '-c:a', 'aac', '-b:a', '128k',
    '-frag_duration', FRAG_DURATION_US,
    '-f', 'mp4',
    '-movflags', sess.movFlags,
    '-',
  ]

  let newProc
  try {
    newProc = spawn(sess.ffmpegPath, ffmpegArgs, {
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    })
  } catch (e) {
    return { success: false, error: 'seek spawn failed: ' + e.message }
  }

  const MAX_BUFFER_BYTES = 16 * 1024 * 1024
  // 预热阈值：约 0.2~0.35 秒的 fMP4 数据。只求切换后立刻能出帧，
  // 阈值越大切换越晚、画面冻结越久，因此不宜过大。
  const PRIME_BYTES = 128 * 1024
  const PRIME_TIMEOUT_MS = 1500

  // 用 token 标记本次重启，避免旧进程残留回调污染新状态
  const token = {}
  sess.restartToken = token

  const staging = { chunks: [], bytes: 0, ended: false }
  let committed = false

  newProc.stderr?.on('data', (data) => {
    const text = data.toString()
    const lines = text.trim().split('\n')
    for (const line of lines) {
      st.stderrLines.push(line)
      if (st.stderrLines.length > 200) st.stderrLines.shift()
    }
    if (getMainWindow() && !getMainWindow().isDestroyed()) {
      getMainWindow().webContents.send('ffmpeg:stderr', { sessionId, lines: lines.filter(l => l.trim()) })
    }
  })

  return await new Promise((resolve) => {
    let settled = false
    let timer = null

    const finish = (payload) => {
      if (settled) return
      settled = true
      if (timer) { clearTimeout(timer); timer = null }
      resolve(payload)
    }

    // 提交：缓冲区就地换成预热好的数据，并切换进程与响应
    const commit = () => {
      if (committed) return
      committed = true
      // 先让新进程接管会话，旧进程回调随即失效
      sess.proc = newProc
      sess.active = true
      // 旧响应不能立刻 end：那会让旧 video 元素判定「流已结束」，
      // 触发 ended/pause 状态，表现为跳转瞬间闪一下暂停。
      // 这里只是把它们从写入列表摘出，让旧连接自然挂着（画面继续播已缓存的内容），
      // 等前端切换 src 时浏览器会自行断开；再兜底 1.5s 强制回收。
      const staleResponses = st.activeResponses
      st.activeResponses = []
      setTimeout(() => {
        for (const res of staleResponses) {
          try { res.end() } catch (_) {}
        }
      }, 1500)
      // HTTP 服务器闭包持有的是同一个 state 对象，因此必须就地替换内容
      st.bufferChunks = staging.chunks
      st.bufferBytes = staging.bytes
      st.bufferEnded = staging.ended
      try { oldProc && oldProc.kill('SIGTERM') } catch (_) {}
      logInfo(`FFMPEG SEEK COMMIT: ${sessionId} -> ${requestedPos}s, primed=${staging.bytes}B, stale=${staleResponses.length}, port=${sess.serverPort}`)
      finish({ success: true, sessionId, proxyUrl: sess.serverProxyUrl, duration: sess.duration })
    }

    newProc.stdout?.on('data', (chunk) => {
      if (sess.restartToken !== token) return
      if (!committed) {
        staging.chunks.push(chunk)
        staging.bytes += chunk.length
        if (staging.bytes >= PRIME_BYTES) commit()
        return
      }
      st.bufferChunks.push(chunk)
      st.bufferBytes += chunk.length
      while (st.bufferBytes > MAX_BUFFER_BYTES && st.bufferChunks.length > 1) {
        const old = st.bufferChunks.shift()
        st.bufferBytes -= old.length
      }
      for (const res of st.activeResponses) {
        try { res.write(chunk) } catch (_) {}
      }
    })

    newProc.stdout?.on('end', () => {
      if (sess.restartToken !== token) return
      if (!committed) {
        staging.ended = true
        if (staging.bytes > 0) commit()
        return
      }
      st.bufferEnded = true
      for (const res of st.activeResponses) {
        try { res.end() } catch (_) {}
      }
      st.activeResponses = []
    })

    newProc.on('close', (code) => {
      if (sess.restartToken !== token) return
      if (sess.proc === newProc) sess.active = false
      logInfo(`FFMPEG: seek-restarted process closed code=${code} (sessionId=${sessionId})`)
    })

    newProc.on('error', (err) => {
      logError(`FFMPEG: seek-restarted process error: ${err.message}`)
      if (!committed) finish({ success: false, error: 'seek process error: ' + err.message })
    })

    // 超时兜底：只要有数据就提交，否则回滚并保留旧进程，由前端降级全量重建
    timer = setTimeout(() => {
      if (committed) return
      if (staging.bytes > 0) {
        staging.ended = true
        commit()
      } else {
        sess.restartToken = null
        try { newProc.kill('SIGTERM') } catch (_) {}
        logWarn(`FFMPEG SEEK: no output within ${PRIME_TIMEOUT_MS}ms, rollback (sessionId=${sessionId})`)
        finish({ success: false, error: 'seek produced no output in time' })
      }
    }, PRIME_TIMEOUT_MS)
  })
})
}

module.exports = { registerFfmpegHandlers }