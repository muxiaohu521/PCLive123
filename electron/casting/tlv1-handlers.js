// TVLive 1.1 专用投屏模块：设备发现 / 投屏 / seek / ADB 转发 / 本地频道同步等全量 IPC 处理器。
// Electron/Node/共享状态依赖由 main.js 通过 initTlv1Handlers(deps) 注入；
// 静态依赖 ../core/logger ../core/cors ../media/ffmpeg-utils ../core/ua（同一缓存实例）。
const logger = require('../core/logger')
const { logError, logWarn, logInfo, logDebug } = logger
const { safeCorsOrigin } = require('../core/cors')
const { resolveBuiltinFfmpegPath, buildFfmpegHeaderArgs, buildFfmpegNetworkArgs, isHlsInputUrl } = require('../media/ffmpeg-utils')
const { BROWSER_UA } = require('../core/ua')

function initTlv1Handlers(deps) {
  const {
    ipcMain, tvlive, http, fs, path, os, spawn, execFile,
    generateId, getMainWindow, dialog, shell,
    ffmpegSessions, setCachedFFmpegPath,
  } = deps

  // 投屏面板日志：同时写入本地日志文件，并推送到渲染进程「投屏」面板的日志栏。
  // level 使用 INFO / WARN / ERROR / DEBUG，与面板样式 dlna-log-<level> 对应。
  function tlv1Log(level, msg, data) {
    const lvl = String(level || 'INFO').toUpperCase()
    if (lvl === 'ERROR') logError(msg)
    else if (lvl === 'WARN') logWarn(msg)
    else if (lvl === 'DEBUG') logDebug(msg)
    else logInfo(msg)
    try {
      if (getMainWindow() && !getMainWindow().isDestroyed()) {
        getMainWindow().webContents.send('tlv1:log', {
          level: lvl,
          msg,
          data,
          time: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
        })
      }
    } catch (_) {}
  }

  // --- TVLive 1.1 专用投屏 ---

  let cachedTVLiveDevices = []
  // 镜像转码模式会话：记录当前 FFmpeg stdin，供渲染进程 casting:writeChunk 流式写入 WebM 音视频分片
  let mirrorCastSession = { sessionId: null, stdin: null }

  ipcMain.handle('tlv1-discover', async (_event, opts) => {
    try {
      const expanded = !!(opts && opts.expanded)
      const devices = await tvlive.discoverTVLiveDevices(expanded ? 60000 : 30000, { expanded })
      cachedTVLiveDevices = devices
      logInfo('TVLive: discovered ' + devices.length + ' device(s), expanded=' + expanded)
      return { success: true, devices }
    } catch (e) {
      logError('TVLive: discover error: ' + e.message)
      return { success: false, error: e.message, devices: [] }
    }
  })

  ipcMain.handle('tlv1-cast', async (_event, deviceIndex, videoUrl, options) => {
    const { format = 'auto', quality = 'original', position = 0, headers = {}, inputFormat = '', mode = 'mirror' } = options || {}
    // 镜像模式（默认）：画面来自主程序镜像转码（离屏画布视频轨 + castDest 音轨 → WebM stdin），
    // 固定 MPEG-TS 低延迟输出，音视频恒转码为 H.264 + AAC 随流携带（同一管道、天然同步）。
    // 独立拉流模式（旧逻辑）：FFmpeg 从传入 URL 独立拉流转码，音轨随流携带。
    const isMirror = mode === 'mirror'
    const useHls = !isMirror && format !== 'mpegts'
    // 两种模式都恒转码为 H.264：
    // - mirror：WebM(VP8/VP9) 无法封装进 MPEG-TS，必须转码；
    // - direct：源流可能是 HEVC/VP9/AV1 等，TVLive 设备仅保证 H.264 可播，故同样恒转码。
    // 「原画」仅表示不缩放分辨率（仍转码 H.264），非原画才按预设分辨率缩放。
    const needReencode = true
    // 两种模式音频均随视频流携带（恒转码为 AAC）：镜像模式的 WebM 已含 castDest 音轨分支
    // （与画面同管道、天然同步），独立拉流模式源音轨随流转 AAC。不再使用 audio 直链分离拉取。
    const audioUrlFinal = ''
    let child = null
    let mirrorServer = null
    let mirrorPort = 0
    let sessionId = generateId()
    try {
      tlv1Log('INFO', `========== 开始投屏 session=${sessionId} ==========`)
      tlv1Log('INFO', `入参: mode=${mode} format=${format} quality=${quality} position=${position} headersKeys=${Object.keys(headers || {}).join(',') || '(无)'} inputFormat=${inputFormat || '(空)'} audioUrl=${audioUrlFinal ? '(已提供)' : '(无)'}`)
      tlv1Log('INFO', `源地址: ${String(videoUrl || '').substring(0, 200)}`)
      const devices = cachedTVLiveDevices.length > 0
        ? cachedTVLiveDevices
        : await tvlive.discoverTVLiveDevices()
      if (deviceIndex < 0 || deviceIndex >= devices.length) {
        return { success: false, error: 'Device not found' }
      }
      const device = devices[deviceIndex]
      tlv1Log('INFO', `目标设备: ${device.deviceName} @ ${device.host}:${device.port} model=${device.deviceModel || ''} mfr=${device.manufacturer || ''}`)

      // 投屏目标解析：模拟器走 adb reverse + 127.0.0.1，真实设备走局域网 IP 直连。
      // 统一复用 tvlive 的判定逻辑，覆盖市面上所有常见安卓模拟器，同时兼容真机 / TV 盒子。
      const castTarget = tvlive.resolveCastTarget(device)
      let isEmulatorDevice = castTarget.isEmulatorDevice
      let lanIp = castTarget.lanIp
      let fallbackLanIp = castTarget.fallbackLanIp
      tlv1Log('INFO', `目标解析: isEmulator=${isEmulatorDevice} lanIp=${lanIp} fallbackLanIp=${fallbackLanIp || '(无)'}`)

      // 投屏转码统一使用项目内置 FFmpeg（data/ffmpeg/ffmpeg.exe），找不到时再回退系统 PATH / resources 根目录。
      let ffmpegPath = resolveBuiltinFfmpegPath()
      if (!ffmpegPath) {
        try {
          const exts = process.platform === 'win32' ? ['', '.exe'] : ['']
          for (const ext of exts) {
            try {
              const p = path.join(process.resourcesPath, 'ffmpeg' + ext)
              if (fs.existsSync(p)) { ffmpegPath = p; break }
            } catch (_) {}
          }
          if (!ffmpegPath) {
            try {
              const result = await new Promise((res) => {
                execFile('where', ['ffmpeg'], { timeout: 3000 }, (e, stdout) => {
                  if (!e && stdout) res(stdout.trim().split('\n')[0])
                  else res(null)
                })
              })
              if (result) ffmpegPath = result
            } catch (_) {}
          }
        } catch (_) {}
      }
      if (!ffmpegPath) {
        return { success: false, error: 'FFmpeg未找到，请确认项目内置 data/ffmpeg 或设置 FFmpeg 路径' }
      }
      setCachedFFmpegPath(ffmpegPath)
      tlv1Log('INFO', `FFmpeg 路径: ${ffmpegPath}`)

      let inputUrl = videoUrl
      let isLocalFile = false
      if (videoUrl.startsWith('file://')) {
        let fp = decodeURIComponent(videoUrl.replace(/^file:\/\//, ''))
        if (fp.startsWith('/') && fp.length > 2 && fp.charAt(2) === ':') fp = fp.substring(1)
        inputUrl = fp
        isLocalFile = true
      } else if (/^[A-Za-z]:[/\\]/.test(videoUrl)) {
        inputUrl = videoUrl
        isLocalFile = true
      }
      tlv1Log('INFO', `输入解析: isLocalFile=${isLocalFile} inputUrl=${String(inputUrl).substring(0, 200)}`)

      // 源流为直播源时，必须携带与原播放一致的请求头（Referer / UA / 自定义头等），
      // 否则防盗链源会被源站拒绝，导致 FFmpeg 拉不到流 → 接收端黑屏。
      // 复用 buildFfmpegHeaderArgs：UA 走 user_agent，其余请求头拼进 headers（恒定注入禁缓存头）。
      const effectiveHeaders = { ...(headers && typeof headers === 'object' ? headers : {}) }
      if (!effectiveHeaders['User-Agent'] && !effectiveHeaders['user-agent']) {
        effectiveHeaders['User-Agent'] = BROWSER_UA
      }
      const headerArgs = buildFfmpegHeaderArgs(effectiveHeaders, isLocalFile)

      // HLS 输入判定：显式格式或地址扩展名任一命中即为 HLS。
      // 网络参数统一复用 buildFfmpegNetworkArgs，与播放 / 下载模块完全一致，
      // 避免对 HLS 列表误用 -reconnect_streamed（短响应读完整即 EOF，会导致重连抖动甚至拉流失败）。
      const isHlsInput = !isLocalFile && isHlsInputUrl(inputUrl, inputFormat)
      const networkArgs = buildFfmpegNetworkArgs(isLocalFile, isHlsInput)

      const qualityScale = { '1080p': 1080, '720p': 720, '480p': 480, '360p': 360 }

      const hlsDir = useHls ? fs.mkdtempSync(path.join(os.tmpdir(), 'tlv-hls-')) : null
      const playlistFile = useHls ? path.join(hlsDir, 'playlist.m3u8') : null

      // 镜像模式：stdin 读 WebM 音视频流，恒转码为 h264（VP8/VP9 无法进 MPEG-TS），
      // 音轨转 AAC 随流携带（与画面同管道、天然同步），不再走 audio 直链分离拉取。
      // 独立拉流模式：同样恒转码为 h264（源流可能是 HEVC/VP9 等，TVLive 设备仅保证 H.264 可播），
      // 音轨转 AAC 随流携带。
      const scaleArgs = qualityScale[quality] ? ['-vf', `scale=-2:${qualityScale[quality]}`] : []
      const videoCodecArgs = [
        '-c:v', 'libx264',
        '-preset', 'ultrafast',
        ...(isMirror ? ['-tune', 'zerolatency'] : []),
        '-crf', '23',
        ...scaleArgs,
      ]

      const extraVideoArgs = isMirror
        ? []
        : ['-preset', 'ultrafast', '-crf', '23', ...scaleArgs]

      // -ss 仅对本地文件有效，网络直播流无法seek，跳过；镜像模式实时跟随，无 seek
      const seekArgs = (!isMirror && isLocalFile && position > 0) ? ['-ss', String(position)] : []

      let rawArgs
      if (isMirror) {
        // 镜像模式：画面源是渲染进程 MediaRecorder 编码的 WebM 分片（离屏画布视频轨 + castDest 音轨，
        // 经 casting:writeChunk 写入 stdin）。-f webm 读 stdin，-map 0:v:0 / 0:a:0? 同时取音视频轨，
        // 音轨转 AAC 随流携带（与画面同管道、天然同步），输出交给下方 mpegts 封装。
        rawArgs = [
          '-fflags', '+genpts+discardcorrupt',
          '-f', 'webm',
          '-i', 'pipe:0',
          '-map', '0:v:0',
          '-map', '0:a:0?',
          ...videoCodecArgs,
          '-pix_fmt', 'yuv420p',
          '-c:a', 'aac', '-b:a', '128k', '-ar', '44100', '-ac', '2',
        ]
      } else {
        rawArgs = [
          '-fflags', '+genpts+discardcorrupt',
          '-avoid_negative_ts', 'make_zero',
          ...headerArgs,
          ...networkArgs,
          ...seekArgs,
          '-i', inputUrl,
          '-map', '0:v:0', '-map', '0:a:0?',
          ...videoCodecArgs,
          '-c:a', 'aac', '-b:a', '128k', '-ar', '44100', '-ac', '2',
        ]
      }

      // 本地文件=VOD模式(keep all segments + ENDLIST)
      // 网络流=LIVE模式(sliding window + omit_endlist)
      let ffArgs
      if (useHls) {
        if (isLocalFile) {
          ffArgs = [
            ...rawArgs,
            '-f', 'hls',
            '-hls_time', '2',
            '-hls_list_size', '0',
            '-hls_segment_filename', path.join(hlsDir, 'seg_%03d.ts'),
            playlistFile,
          ]
        } else {
          ffArgs = [
            ...rawArgs,
            '-f', 'hls',
            '-hls_time', '2',
            '-hls_list_size', '6',
            '-hls_flags', 'omit_endlist',
            '-hls_segment_filename', path.join(hlsDir, 'seg_%03d.ts'),
            playlistFile,
          ]
        }
      } else {
        ffArgs = [
          ...rawArgs,
          '-f', 'mpegts',
          '-',
        ]
      }

      tlv1Log('INFO', `FFmpeg 输出: ${useHls ? 'HLS(m3u8+ts)' : 'MPEG-TS(裸流)'}`)
      tlv1Log('INFO', `FFmpeg 完整命令: ${[path.basename(ffmpegPath), ...ffArgs.map(a => (/\s/.test(a) ? `"${a}"` : a))].join(' ')}`)

      child = spawn(ffmpegPath, ffArgs, {
        stdio: [isMirror ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })

      let stderrAcc = ''
      let ffmpegExited = false

      child.stderr.on('data', (d) => {
        const txt = d.toString()
        stderrAcc += txt
        if (stderrAcc.length > 8192) stderrAcc = stderrAcc.slice(-4096)
        // 实时透传 FFmpeg 日志到投屏面板，便于排查拉流 / 编码问题
        txt.split(/\r?\n/).forEach((line) => {
          const t = line.trim()
          if (!t) return
          tlv1Log('DEBUG', `[ffmpeg] ${t}`)
        })
      })

      child.on('error', (err) => {
        logError(`TVLive: ffmpeg spawn error: ${err.message}`)
        tlv1Log('ERROR', `FFmpeg 启动失败: ${err.message}`)
        ffmpegExited = true
      })

      child.on('exit', (code) => {
        ffmpegExited = true
        logInfo(`TVLive: ffmpeg ${useHls ? 'HLS' : 'MPEG-TS'} session ${sessionId} exited code=${code}`)
        tlv1Log(code === 0 ? 'INFO' : 'ERROR', `FFmpeg 退出 code=${code}`)
        // mirrorServer 保持运行 — TV端VOD模式会自然播完(ENDLIST)，LIVE模式等待用户手动停止
        // 资源清理统一由 tlv1-stop handler 和 session 替换时处理
      })

      if (useHls) {
        // ======== HLS 静态文件服务器 ========
        const mimeTypes = {
          '.m3u8': 'application/vnd.apple.mpegurl',
          '.ts': 'video/mp2t',
        }

        mirrorServer = http.createServer(async (req, res) => {
          const clientIp = req.socket.remoteAddress
          const reqPath = (req.url || '/').split('?')[0]
          const fileName = reqPath === '/' ? 'playlist.m3u8' : path.basename(reqPath)
          const filePath = path.join(hlsDir, fileName)
          tlv1Log('DEBUG', `镜像服务收到请求: ${clientIp} ${req.method} ${req.url || '/'} -> ${fileName}${fs.existsSync(filePath) ? ' [命中]' : ' [未生成]'}`)

          if (req.method === 'OPTIONS') {
            res.writeHead(204, {
              'Access-Control-Allow-Origin': safeCorsOrigin(req),
              'Access-Control-Allow-Methods': 'GET, OPTIONS',
              'Access-Control-Allow-Headers': '*',
            })
            res.end()
            return
          }

          const ext = path.extname(fileName).toLowerCase()

          if (!fs.existsSync(filePath)) {
            if (ext === '.m3u8') {
              const deadline = Date.now() + 5000
              let ready = false
              while (Date.now() < deadline && !ffmpegExited) {
                if (fs.existsSync(filePath)) { ready = true; break }
                await new Promise(r => setTimeout(r, 200))
              }
              if (ready) {
                tlv1Log('INFO', `HLS 列表已就绪 (等待 ${((Date.now() - deadline + 5000) / 1000).toFixed(1)}s)，客户端 ${clientIp}`)
              } else {
                tlv1Log('WARN', `HLS 列表 5 秒仍未就绪，客户端 ${clientIp}（说明 FFmpeg 没有产出画面，请查看上方 [ffmpeg] 日志）`)
              }
            }
            if (!fs.existsSync(filePath)) {
              tlv1Log('WARN', `HLS 文件未生成: ${fileName}，客户端 ${clientIp} -> 返回 404`)
              res.writeHead(404, { 'Access-Control-Allow-Origin': safeCorsOrigin(req) })
              res.end('not ready')
              return
            }
          }

          const contentType = mimeTypes[ext] || 'application/octet-stream'

          try {
            const stat = fs.statSync(filePath)
            const cacheControl = ext === '.m3u8' ? 'no-cache' : 'public, max-age=5'

            res.writeHead(200, {
              'Content-Type': contentType,
              'Content-Length': stat.size,
              'Access-Control-Allow-Origin': safeCorsOrigin(req),
              'Cache-Control': cacheControl,
            })

            const stream = fs.createReadStream(filePath)
            stream.pipe(res)
            stream.on('error', () => { try { res.end() } catch (_) {} })
            req.on('close', () => { stream.destroy() })
          } catch (e) {
            logError(`TVLive: HLS serve error: ${e.message}`)
            try { res.writeHead(500, { 'Access-Control-Allow-Origin': safeCorsOrigin(req) }) } catch (_) {}
            try { res.end('internal error') } catch (_) {}
          }
        })
      } else {
        // ======== MPEG-TS 管道流服务器 ========
        const clients = new Set()
        const preBuffer = []
        let firstStdoutLogged = false

        child.stdout.on('data', (chunk) => {
          if (!firstStdoutLogged) {
            firstStdoutLogged = true
            tlv1Log('INFO', `FFmpeg 已开始输出 MPEG-TS 数据 (首包 ${chunk.length} 字节)`)
          }
          preBuffer.push(chunk)
          for (const client of clients) {
            try { client.write(chunk) } catch (_) { clients.delete(client) }
          }
          while (preBuffer.reduce((s, c) => s + c.length, 0) > 512 * 1024) {
            preBuffer.shift()
          }
        })

        mirrorServer = http.createServer((req, res) => {
          const clientIp = req.socket.remoteAddress
          tlv1Log('INFO', `MPEG-TS 客户端接入: ${clientIp} ${req.method} ${req.url || '/'}`)

          if (req.method === 'OPTIONS') {
            res.writeHead(204, {
              'Access-Control-Allow-Origin': safeCorsOrigin(req),
              'Access-Control-Allow-Methods': 'GET, OPTIONS',
              'Access-Control-Allow-Headers': '*',
            })
            res.end()
            return
          }

          if (ffmpegExited && preBuffer.length === 0 && (!child.stdout || child.stdout.destroyed)) {
            tlv1Log('WARN', `MPEG-TS 流不可用，客户端 ${clientIp} -> 503`)
            res.writeHead(503, { 'Access-Control-Allow-Origin': safeCorsOrigin(req) })
            res.end('stream unavailable')
            return
          }

          const preBufLen = preBuffer.reduce((s, c) => s + c.length, 0)
          tlv1Log('INFO', `MPEG-TS 开始推流给 ${clientIp}，当前客户端数=${clients.size + 1} 预缓冲=${preBufLen} 字节`)

          res.writeHead(200, {
            'Content-Type': 'video/mp2t',
            'Access-Control-Allow-Origin': safeCorsOrigin(req),
            'Cache-Control': 'no-cache',
          })

          for (const chunk of preBuffer) res.write(chunk)
          clients.add(res)
          req.on('close', () => {
            clients.delete(res)
            tlv1Log('DEBUG', `MPEG-TS 客户端断开: ${clientIp} 剩余=${clients.size}`)
          })
        })
      }

      mirrorPort = await new Promise((resolveProxy, rejectProxy) => {
        mirrorServer.listen(0, '0.0.0.0', () => {
          resolveProxy(mirrorServer.address().port)
        })
        mirrorServer.on('error', rejectProxy)
        setTimeout(() => rejectProxy(new Error('mirror server start timeout')), 5000)
      })
      tlv1Log('INFO', `镜像服务已监听 0.0.0.0:${mirrorPort}`)

      // 模拟器设备：建立ADB反向转发，让模拟器内127.0.0.1:{mirrorPort} → PC {mirrorPort}
      if (isEmulatorDevice) {
        try {
          const reverseResult = await tvlive.setupAdbReverse(mirrorPort)
          if (reverseResult.success) {
            lanIp = '127.0.0.1'
            tlv1Log('INFO', `ADB 反向转发建立成功 (${reverseResult.serial})，模拟器访问 127.0.0.1:${mirrorPort}`)
          } else if (fallbackLanIp) {
            // 桥接模式的模拟器等：reverse 失败时回退局域网 IP 直连
            lanIp = fallbackLanIp
            tlv1Log('WARN', `ADB 反向转发失败(${reverseResult.error})，回退局域网IP ${fallbackLanIp}`)
          } else {
            tlv1Log('ERROR', `ADB 反向转发失败: ${reverseResult.error}，模拟器可能无法访问镜像流`)
          }
        } catch (e) {
          tlv1Log('ERROR', `ADB 反向转发异常: ${e.message}`)
          if (fallbackLanIp) lanIp = fallbackLanIp
        }
      }

      const proxyUrl = useHls
        ? `http://${lanIp}:${mirrorPort}/playlist.m3u8`
        : `http://${lanIp}:${mirrorPort}/stream`

      tlv1Log('INFO', `推流地址: ${proxyUrl}`)

      ffmpegSessions.set(sessionId, {
        active: true,
        proc: child,
        server: mirrorServer,
        sessionId,
        mode: isMirror ? 'mirror' : 'direct',
        hlsDir: hlsDir || undefined,
        // 供 tlv1-seek 重启 FFmpeg 使用
        isLocalFile,
        useHls,
        needReencode,
        quality,
        ffmpegPath,
        inputUrl,
        lanIp,
        mirrorPort,
        device,
        isEmulatorDevice,
        codec: needReencode ? 'libx264' : 'copy',
        extraVideoArgs,
        networkArgs,
        headerArgs,
      })

      // 镜像模式：登记当前会话的 stdin，供渲染进程 casting:writeChunk 流式写入 WebM 视频分片
      if (isMirror) {
        mirrorCastSession = { sessionId, stdin: child.stdin }
      }

      logInfo(`TVLive: cast ${isMirror ? '镜像转码' : (useHls ? 'HLS' : 'MPEG-TS')} ${needReencode ? quality : '原画'} ${proxyUrl} to ${device.deviceName} (${device.host})`)

      await tvlive.castToTVLiveDevice(device, proxyUrl, audioUrlFinal)
      tlv1Log('INFO', `已向设备下发 do=push 指令成功，等待接收端拉流（观察上方是否有「镜像服务收到请求」）`)
      logInfo(`TVLive: cast SUCCESS to device[${deviceIndex}] (${device.deviceName})`)
      return { success: true, sessionId, proxyUrl }
    } catch (e) {
      logError('TVLive: cast error: ' + e.message)
      tlv1Log('ERROR', `投屏失败: ${e.message}`)
      try { child.kill('SIGTERM') } catch (_) {}
      try { mirrorServer.close() } catch (_) {}
      if (hlsDir) try { fs.rmSync(hlsDir, { recursive: true, force: true }) } catch (_) {}
      if (ffmpegSessions.has(sessionId)) ffmpegSessions.delete(sessionId)
      // 镜像模式投屏失败：清理登记的 stdin，避免残留已销毁的管道
      if (mirrorCastSession.sessionId === sessionId) {
        mirrorCastSession = { sessionId: null, stdin: null }
      }
      return { success: false, error: e.message }
    }
  })

  // ======== 镜像转码：接收渲染进程 MediaRecorder 编码的 WebM 音视频分片，喂给 FFmpeg stdin ========
  ipcMain.handle('casting:writeChunk', async (_event, chunk) => {
    const s = mirrorCastSession
    if (!s || !s.stdin || s.stdin.destroyed) return { success: false }
    try {
      const buf = Buffer.from(chunk)
      // 背压：FFmpeg stdin 缓冲满时等待 drain 再返回，让渲染进程逐块 await 自然限速，
      // 避免 FFmpeg 消费慢于编码输出时分片在内存中无界堆积。
      if (!s.stdin.write(buf)) {
        await new Promise((resolve) => {
          const done = () => {
            try { s.stdin.off('drain', done) } catch (_) {}
            try { s.stdin.off('close', done) } catch (_) {}
            try { s.stdin.off('error', done) } catch (_) {}
            resolve()
          }
          s.stdin.once('drain', done)
          s.stdin.once('close', done)
          s.stdin.once('error', done)
        })
      }
      return { success: true }
    } catch (e) {
      logError('TVLive: casting writeChunk error: ' + e.message)
      return { success: false }
    }
  })

  ipcMain.handle('casting:finishStream', async () => {
    const s = mirrorCastSession
    if (s && s.stdin && !s.stdin.destroyed) {
      try { s.stdin.end() } catch (_) {}
    }
    mirrorCastSession = { sessionId: null, stdin: null }
    return { success: true }
  })

  ipcMain.handle('tlv1-stop', async (_event, deviceIndex, sessionId) => {
    try {
      const devices = cachedTVLiveDevices.length > 0
        ? cachedTVLiveDevices
        : await tvlive.discoverTVLiveDevices()
      if (deviceIndex >= 0 && deviceIndex < devices.length) {
        await tvlive.stopTVLiveDevice(devices[deviceIndex])
        logInfo('TVLive: stop device[' + deviceIndex + ']')
      }
      if (sessionId && ffmpegSessions.has(sessionId)) {
        const sess = ffmpegSessions.get(sessionId)
        try { sess.proc.kill('SIGTERM') } catch (_) {}
        try { sess.server.close() } catch (_) {}
        if (sess.hlsDir) {
          setTimeout(() => {
            try { fs.rmSync(sess.hlsDir, { recursive: true, force: true }) } catch (_) {}
          }, 3000)
        }
        sess.active = false
        ffmpegSessions.delete(sessionId)
        // 镜像模式：清理登记的 stdin，避免后续 writeChunk 写入已销毁的管道
        if (mirrorCastSession.sessionId === sessionId) {
          try { if (mirrorCastSession.stdin && !mirrorCastSession.stdin.destroyed) mirrorCastSession.stdin.end() } catch (_) {}
          mirrorCastSession = { sessionId: null, stdin: null }
        }
      }
      return { success: true }
    } catch (e) {
      logError('TVLive: stop error: ' + e.message)
      return { success: false, error: e.message }
    }
  })

  ipcMain.handle('tlv1-pause', async (_event, _deviceIndex, sessionId, currentPosition) => {
    try {
      if (!sessionId || !ffmpegSessions.has(sessionId)) {
        return { success: false, error: 'session not found' }
      }
      const sess = ffmpegSessions.get(sessionId)
      if (sess.mode === 'mirror') {
        // 镜像模式实时跟随主程序画面，无法暂停，直接忽略
        tlv1Log('INFO', '镜像模式忽略暂停指令（画面实时跟随主程序）')
        return { success: true, message: 'mirror mode: no pause' }
      }
      if (!sess.active) return { success: true, message: 'already paused' }

      // 保存暂停位置
      sess.pausedPosition = typeof currentPosition === 'number' ? Math.round(currentPosition) : 0
      sess.active = false

      // 杀死 FFmpeg，保留 mirrorServer 和 hlsDir
      try { sess.proc.kill('SIGTERM') } catch (_) {}

      // 通知TV端停止播放
      try { await tvlive.stopTVLiveDevice(sess.device) } catch (_) {}

      logInfo(`TVLive: paused session ${sessionId} at ${sess.pausedPosition}s`)
      return { success: true }
    } catch (e) {
      logError('TVLive: pause error: ' + e.message)
      return { success: false, error: e.message }
    }
  })

  ipcMain.handle('tlv1-resume', async (_event, deviceIndex, sessionId) => {
    try {
      if (!sessionId || !ffmpegSessions.has(sessionId)) {
        return { success: false, error: 'session not found' }
      }
      const sess = ffmpegSessions.get(sessionId)
      if (sess.mode === 'mirror') {
        tlv1Log('INFO', '镜像模式忽略恢复指令（画面实时跟随主程序）')
        return { success: true, message: 'mirror mode: no resume' }
      }
      if (sess.active) return { success: true, message: 'already active' }

      const newPos = sess.pausedPosition || 0
      logInfo(`TVLive: resume session ${sessionId} from ${newPos}s`)

      // 重建 FFmpeg 进程（复用已有的 server / hlsDir / ffmpegPath / inputUrl）
      const seekArgs = (sess.isLocalFile && newPos > 0) ? ['-ss', String(newPos)] : []
      const rawArgs = [
        '-loglevel', 'error',
        '-fflags', '+genpts+discardcorrupt',
        '-avoid_negative_ts', 'make_zero',
        ...(sess.headerArgs || []),
        ...sess.networkArgs,
        ...seekArgs,
        '-i', sess.inputUrl,
        '-map', '0:v:0', '-map', '0:a:0?',
        '-c:v', sess.codec,
        ...sess.extraVideoArgs,
        '-c:a', 'aac', '-b:a', '128k', '-ar', '44100', '-ac', '2',
      ]

      let ffArgs
      let newChild = null
      let newServer = null

      if (sess.useHls) {
        // 清理 HLS 旧分片
        if (sess.hlsDir) {
          try {
            const oldFiles = fs.readdirSync(sess.hlsDir)
            for (const f of oldFiles) {
              if (f.endsWith('.ts') || f.endsWith('.m3u8')) {
                try { fs.unlinkSync(path.join(sess.hlsDir, f)) } catch (_) {}
              }
            }
          } catch (_) {}
        }

        const playlistFile = path.join(sess.hlsDir, 'playlist.m3u8')
        if (sess.isLocalFile) {
          ffArgs = [
            ...rawArgs,
            '-f', 'hls', '-hls_time', '2',
            '-hls_list_size', '0',
            '-hls_segment_filename', path.join(sess.hlsDir, 'seg_%03d.ts'),
            playlistFile,
          ]
        } else {
          ffArgs = [
            ...rawArgs,
            '-f', 'hls', '-hls_time', '2',
            '-hls_list_size', '6', '-hls_flags', 'omit_endlist',
            '-hls_segment_filename', path.join(sess.hlsDir, 'seg_%03d.ts'),
            playlistFile,
          ]
        }
        newChild = spawn(sess.ffmpegPath, ffArgs, {
          // HLS 模式输出到文件（playlistFile），stdout 无数据，直接忽略避免管道阻塞隐患
          stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true,
        })
        newChild.stderr.on('data', () => {})
        newChild.on('exit', (code) => {
          logInfo(`TVLive: resumed ffmpeg(HLS) exited code=${code} (sessionId=${sessionId})`)
        })
        newChild.on('error', (err) => {
          logError(`TVLive: resumed ffmpeg(HLS) error: ${err.message}`)
        })
        sess.proc = newChild
      } else {
        // MPEG-TS 模式：重建管道服务器
        ffArgs = [...rawArgs, '-f', 'mpegts', '-']
        newChild = spawn(sess.ffmpegPath, ffArgs, {
          stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
        })

        try { sess.server.close() } catch (_) {}

        const tsClients = new Set()
        const tsPreBuffer = []
        let tsExited = false

        newChild.stdout.on('data', (chunk) => {
          tsPreBuffer.push(chunk)
          for (const client of tsClients) {
            try { client.write(chunk) } catch (_) { tsClients.delete(client) }
          }
          while (tsPreBuffer.reduce((s, c) => s + c.length, 0) > 512 * 1024) {
            tsPreBuffer.shift()
          }
        })
        newChild.stderr.on('data', () => {})
        newChild.on('exit', (code) => {
          tsExited = true
          logInfo(`TVLive: resumed ffmpeg(MPEG-TS) exited code=${code} (sessionId=${sessionId})`)
        })
        newChild.on('error', (err) => {
          logError(`TVLive: resumed ffmpeg(MPEG-TS) error: ${err.message}`)
        })

        newServer = http.createServer((req, res) => {
          if (req.method === 'OPTIONS') {
            res.writeHead(204, {
              'Access-Control-Allow-Origin': safeCorsOrigin(req), 'Access-Control-Allow-Methods': 'GET, OPTIONS',
              'Access-Control-Allow-Headers': '*',
            })
            res.end()
            return
          }
          if (tsExited && tsPreBuffer.length === 0 && (!newChild.stdout || newChild.stdout.destroyed)) {
            res.writeHead(503, { 'Access-Control-Allow-Origin': safeCorsOrigin(req) })
            res.end('stream unavailable')
            return
          }
          res.writeHead(200, {
            'Content-Type': 'video/mp2t', 'Access-Control-Allow-Origin': safeCorsOrigin(req),
            'Cache-Control': 'no-cache',
          })
          for (const chunk of tsPreBuffer) res.write(chunk)
          tsClients.add(res)
          req.on('close', () => { tsClients.delete(res) })
        })
        sess.mirrorPort = 0
        newServer.listen(0, '0.0.0.0', () => {
          sess.mirrorPort = newServer.address().port
        })
        // Wait for server to bind
        await new Promise((resolveListen) => {
          let waited = false
          const check = setInterval(() => {
            if (sess.mirrorPort !== 0) {
              clearInterval(check)
              if (!waited) { waited = true; resolveListen() }
            }
          }, 100)
          setTimeout(() => { clearInterval(check); if (!waited) { waited = true; resolveListen() } }, 5000)
        })
        sess.proc = newChild
        sess.server = newServer
      }

      // 等待 FFmpeg 准备好
      await new Promise(r => setTimeout(r, 800))

      // 构造 URL 并推送到 TV 设备
      const proxyUrl = sess.useHls
        ? `http://${sess.lanIp}:${sess.mirrorPort}/playlist.m3u8`
        : `http://${sess.lanIp}:${sess.mirrorPort}/stream`

      await tvlive.castToTVLiveDevice(sess.device, proxyUrl)
      sess.active = true
      logInfo(`TVLive: resumed SUCCESS session ${sessionId} url=${proxyUrl}`)
      return { success: true, sessionId, proxyUrl }
    } catch (e) {
      logError('TVLive: resume error: ' + e.message)
      try { if (newChild) newChild.kill('SIGTERM') } catch (_) {}
      try { if (newServer) newServer.close() } catch (_) {}
      const sess = ffmpegSessions.get(sessionId)
      if (sess) sess.active = false
      return { success: false, error: e.message }
    }
  })

  ipcMain.handle('tlv1-get-subnets', async () => {
    try {
      const subnets = tvlive.getLocalSubnets()
      return { success: true, subnets }
    } catch (e) {
      return { success: false, error: e.message, subnets: [] }
    }
  })

  ipcMain.handle('tlv1-get-local-ips', async () => {
    try {
      const ips = tvlive.getLocalIpAddresses()
      return { success: true, ips }
    } catch (e) {
      return { success: false, error: e.message, ips: [] }
    }
  })

  ipcMain.handle('tlv1-emulator-status', async () => {
    try {
      const status = await tvlive.getEmulatorStatus()
      return { success: true, ...status }
    } catch (e) {
      return { success: false, error: e.message, available: false }
    }
  })

  // PC → TV 播放跳转同步：重启 FFmpeg 从新位置编码
  ipcMain.handle('tlv1-seek', async (_event, _deviceIndex, positionSec, sessionId) => {
    try {
      if (!sessionId || !ffmpegSessions.has(sessionId)) {
        return { success: false, error: 'session not found' }
      }
      const sess = ffmpegSessions.get(sessionId)
      if (!sess || !sess.active || !sess.device) {
        return { success: false, error: 'session inactive' }
      }

      // 镜像模式实时跟随主程序画面，无 seek 概念
      if (sess.mode === 'mirror') {
        tlv1Log('INFO', '镜像模式忽略 seek 指令（画面实时跟随主程序）')
        return { success: true }
      }

      // 网络流不支持 seek（源不可定位）
      if (!sess.isLocalFile) {
        logInfo(`TVLive: seek skipped — network stream cannot be restarted with -ss (sessionId=${sessionId})`)
        return { success: true }
      }

      const newPos = Math.round(positionSec)
      logInfo(`TVLive: seek restart FFmpeg from ${newPos}s (sessionId=${sessionId})`)

      // 1. 杀掉旧 FFmpeg 进程
      try { sess.proc.kill('SIGTERM') } catch (_) { /* 忽略 */ }

      // 2. 清理 HLS 旧分片
      if (sess.hlsDir) {
        try {
          const oldFiles = fs.readdirSync(sess.hlsDir)
          for (const f of oldFiles) {
            if (f.endsWith('.ts') || f.endsWith('.m3u8')) {
              try { fs.unlinkSync(path.join(sess.hlsDir, f)) } catch (_) { /* 忽略 */ }
            }
          }
        } catch (_) { /* 忽略 */ }
      }

      // 3. 构建新的 FFmpeg 参数（仅 -ss 不同，其余与首次投屏 rawArgs 一致）
      const seekArgs = (sess.isLocalFile && newPos > 0) ? ['-ss', String(newPos)] : []
      const rawArgs = [
        '-loglevel', 'error',
        '-fflags', '+genpts+discardcorrupt',
        '-avoid_negative_ts', 'make_zero',
        ...(sess.headerArgs || []),
        ...sess.networkArgs,
        ...seekArgs,
        '-i', sess.inputUrl,
        '-map', '0:v:0', '-map', '0:a:0?',
        '-c:v', sess.codec,
        ...sess.extraVideoArgs,
        '-c:a', 'aac', '-b:a', '128k', '-ar', '44100', '-ac', '2',
      ]

      const useHls = sess.useHls
      let ffArgs
      let newChild

      if (useHls) {
        // ======== HLS 模式：复用已有服务器，仅重启 FFmpeg ========
        const playlistFile = path.join(sess.hlsDir, 'playlist.m3u8')
        if (sess.isLocalFile) {
          ffArgs = [
            ...rawArgs,
            '-f', 'hls', '-hls_time', '2',
            '-hls_list_size', '0',
            '-hls_segment_filename', path.join(sess.hlsDir, 'seg_%03d.ts'),
            playlistFile,
          ]
        } else {
          ffArgs = [
            ...rawArgs,
            '-f', 'hls', '-hls_time', '2',
            '-hls_list_size', '6', '-hls_flags', 'omit_endlist',
            '-hls_segment_filename', path.join(sess.hlsDir, 'seg_%03d.ts'),
            playlistFile,
          ]
        }
        newChild = spawn(sess.ffmpegPath, ffArgs, {
          // HLS 模式输出到文件（playlistFile），stdout 无数据，直接忽略避免管道阻塞隐患
          stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true,
        })
        newChild.stderr.on('data', () => { /* 静默消费 */ })
        newChild.on('exit', (code) => {
          logInfo(`TVLive: seek-restarted ffmpeg(HLS) exited code=${code} (sessionId=${sessionId})`)
        })
        newChild.on('error', (err) => {
          logError(`TVLive: seek-restarted ffmpeg(HLS) error: ${err.message}`)
        })
        sess.proc = newChild
        // 服务器保持不变，新 FFmpeg 写入同一 hlsDir
      } else {
        // ======== MPEG-TS 模式：必须重建服务器+FFmpeg（管道绑定） ========
        ffArgs = [...rawArgs, '-f', 'mpegts', '-']
        newChild = spawn(sess.ffmpegPath, ffArgs, {
          stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
        })

        // 关闭旧服务器
        try { sess.server.close() } catch (_) { /* 忽略 */ }

        // 重建 MPEG-TS 管道服务器
        const tsClients = new Set()
        const tsPreBuffer = []
        let tsExited = false

        newChild.stdout.on('data', (chunk) => {
          tsPreBuffer.push(chunk)
          for (const client of tsClients) {
            try { client.write(chunk) } catch (_) { tsClients.delete(client) }
          }
          while (tsPreBuffer.reduce((s, c) => s + c.length, 0) > 512 * 1024) {
            tsPreBuffer.shift()
          }
        })

        newChild.stderr.on('data', () => { /* 静默消费 */ })
        newChild.on('exit', (code) => {
          tsExited = true
          logInfo(`TVLive: seek-restarted ffmpeg(MPEG-TS) exited code=${code} (sessionId=${sessionId})`)
        })
        newChild.on('error', (err) => {
          logError(`TVLive: seek-restarted ffmpeg(MPEG-TS) error: ${err.message}`)
        })

        const newServer = http.createServer((req, res) => {
          if (req.method === 'OPTIONS') {
            res.writeHead(204, {
              'Access-Control-Allow-Origin': safeCorsOrigin(req), 'Access-Control-Allow-Methods': 'GET, OPTIONS',
              'Access-Control-Allow-Headers': '*',
            })
            res.end()
            return
          }
          if (tsExited && tsPreBuffer.length === 0 && (!newChild.stdout || newChild.stdout.destroyed)) {
            res.writeHead(503, { 'Access-Control-Allow-Origin': safeCorsOrigin(req) })
            res.end('stream unavailable')
            return
          }
          res.writeHead(200, {
            'Content-Type': 'video/mp2t',
            'Access-Control-Allow-Origin': safeCorsOrigin(req), 'Cache-Control': 'no-cache',
          })
          for (const chunk of tsPreBuffer) res.write(chunk)
          tsClients.add(res)
          req.on('close', () => { tsClients.delete(res) })
        })

        // 尽量复用原端口，失败则换新端口
        const newPort = await new Promise((resolveProxy) => {
          newServer.on('error', () => {
            newServer.listen(0, '0.0.0.0', () => resolveProxy(newServer.address().port))
          })
          newServer.listen(sess.mirrorPort, '0.0.0.0', () => resolveProxy(newServer.address().port))
          setTimeout(() => resolveProxy(0), 5000)
        })
        if (newPort === 0) {
          try { newChild.kill('SIGTERM') } catch (_) { /* 忽略 */ }
          try { newServer.close() } catch (_) { /* 忽略 */ }
          return { success: false, error: 'MPEG-TS server restart timeout' }
        }
        if (newPort !== sess.mirrorPort) {
          logInfo(`TVLive: MPEG-TS seek server port changed ${sess.mirrorPort} → ${newPort}`)
          sess.mirrorPort = newPort
        }
        sess.proc = newChild
        sess.server = newServer
      }

      // 6. 通知 TV 重新加载流（stop + push）
      const proxyUrl = useHls
        ? `http://${sess.lanIp}:${sess.mirrorPort}/playlist.m3u8`
        : `http://${sess.lanIp}:${sess.mirrorPort}/stream`

      try {
        await tvlive.stopTVLiveDevice(sess.device)
      } catch (_) { /* stop 可能失败（TV 已断开），忽略 */ }

      // 短暂延迟让 TV 释放旧播放器
      await new Promise(r => setTimeout(r, 800))

      try {
        await tvlive.castToTVLiveDevice(sess.device, proxyUrl)
      } catch (e) {
        logError(`TVLive: seek re-push failed: ${e.message}`)
        return { success: false, error: `re-push failed: ${e.message}` }
      }

      logInfo(`TVLive: seek restart SUCCESS from ${newPos}s (sessionId=${sessionId})`)
      return { success: true }
    } catch (e) {
      logError('TVLive: seek error: ' + e.message)
      return { success: false, error: e.message }
    }
  })

  ipcMain.handle('tlv1-emulator-forward', async () => {
    try {
      const result = await tvlive.setupEmulatorForwarding()
      return { success: true, ...result }
    } catch (e) {
      return { success: false, error: e.message, setup: false }
    }
  })

  ipcMain.handle('tlv1-connect', async (_event, ip) => {
    try {
      const device = await tvlive.connectToIP(ip)
      // 同步到后端缓存，确保前后端deviceIndex一致
      const existIdx = cachedTVLiveDevices.findIndex(d =>
        (d.host === device.host) || (d.displayHost === device.host) || (d.host === device.displayHost)
      )
      if (existIdx >= 0) {
        cachedTVLiveDevices[existIdx] = device
      } else {
        cachedTVLiveDevices.unshift(device)
      }
      return { success: true, device }
    } catch (e) {
      return { success: false, error: e.message }
    }
  })

  // --- ADB 路径管理 ---
  ipcMain.handle('tlv1-select-adb', async () => {
    const result = await dialog.showOpenDialog(getMainWindow(), {
      title: '选择 ADB 可执行文件',
      filters: [
        { name: 'ADB 可执行文件 (adb.exe)', extensions: ['exe'] },
        { name: '所有文件', extensions: ['*'] },
      ],
      properties: ['openFile'],
    })
    if (result.canceled || result.filePaths.length === 0) {
      return { success: false, path: '' }
    }
    const adbPath = result.filePaths[0]
    // 校验是否为有效 ADB
    const testResult = await tvlive.testAdbPath(adbPath)
    if (testResult.success) {
      tvlive.setAdbPath(adbPath)
      logInfo('TVLive: 手动指定ADB: ' + adbPath + ' (v' + testResult.version + ')')
      return { success: true, path: adbPath, version: testResult.version }
    } else {
      return { success: false, path: '', error: '所选文件不是有效的ADB: ' + (testResult.error || '无法执行') }
    }
  })

  ipcMain.handle('tlv1-set-adb-path', async (_event, adbPath) => {
    if (adbPath && adbPath.trim()) {
      const testResult = await tvlive.testAdbPath(adbPath)
      if (testResult.success) {
        tvlive.setAdbPath(adbPath)
        logInfo('TVLive: ADB路径已设置: ' + adbPath)
        return { success: true }
      } else {
        return { success: false, error: testResult.error || '无效的ADB路径' }
      }
    } else {
      tvlive.setAdbPath(null)
      logInfo('TVLive: ADB路径已清除，恢复自动检测')
      return { success: true }
    }
  })

  ipcMain.handle('tlv1-get-adb-path', async () => {
    const adbPath = tvlive.getAdbPath()
    const isOverride = tvlive.isAdbOverridden()
    return { success: true, path: adbPath, isOverride }
  })

  ipcMain.handle('tlv1:openLogFile', async () => {
    try {
      const logFile = logger.getLogFilePath()
      if (fs.existsSync(logFile)) {
        const err = await shell.openPath(logFile)
        if (err) return { success: false, error: err }
        return { success: true, path: logFile }
      }
      return { success: false, error: '日志文件不存在' }
    } catch (e) {
      return { success: false, error: e.message }
    }
  })

  ipcMain.handle('tlv1-sync-local-channels', async (_event, deviceIndex, channelsData) => {
    try {
      const devices = cachedTVLiveDevices.length > 0
        ? cachedTVLiveDevices
        : await tvlive.discoverTVLiveDevices()
      if (deviceIndex < 0 || deviceIndex >= devices.length) {
        logError(`TVLive sync-local-channels: invalid deviceIndex ${deviceIndex}`)
        return { success: false, error: '设备索引无效' }
      }
      const device = devices[deviceIndex]
      const result = await tvlive.syncLocalChannelsToDevice(device, channelsData)
      logInfo(`TVLive sync-local-channels: 同步完成 ${device.deviceName} count=${result.count}`)
      return { success: true, count: result.count }
    } catch (e) {
      logError(`TVLive sync-local-channels: ${e.message}`)
      return { success: false, error: e.message }
    }
  })
}

module.exports = { initTlv1Handlers }