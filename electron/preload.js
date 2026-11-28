const { contextBridge, ipcRenderer } = require('electron')

const isDev = process.env.NODE_ENV === 'development' || process.argv.includes('--dev')

contextBridge.exposeInMainWorld('electronAPI', {
  isDev,
  minimize: () => ipcRenderer.send('window-minimize'),
  maximize: () => ipcRenderer.send('window-maximize'),
  close: () => ipcRenderer.send('window-close'),
  toggleFullscreen: () => ipcRenderer.send('window-toggle-fullscreen'),
  setFullscreen: (flag) => ipcRenderer.send('window-set-fullscreen', flag),
  isFullscreen: () => ipcRenderer.invoke('window-get-fullscreen'),
  onFullscreenChange: (callback) => {
    const handler = (_event, flag) => callback(flag)
    ipcRenderer.on('window-fullscreen-changed', handler)
    return () => ipcRenderer.removeListener('window-fullscreen-changed', handler)
  },

  getSources: () => ipcRenderer.invoke('get-sources'),
  saveSources: (list) => ipcRenderer.invoke('save-sources', list),
  getSourcesPath: () => ipcRenderer.invoke('get-sources-path'),
  getChannelCacheEntry: (url) => ipcRenderer.invoke('get-channel-cache-entry', url),
  setChannelCacheEntry: (url, entry) => ipcRenderer.invoke('set-channel-cache-entry', url, entry),
  deleteChannelCacheEntry: (url) => ipcRenderer.invoke('delete-channel-cache-entry', url),
  clearChannelCache: () => ipcRenderer.invoke('clear-channel-cache'),

  fetchUrl: (url, headers) => ipcRenderer.invoke('fetch-url', url, headers || {}),
  fetchUrlSpider: (url, headers) => ipcRenderer.invoke('fetch-url-spider', url, headers || {}),

  probeStream: (url, headers) => ipcRenderer.invoke('probe-stream', url, headers || {}),
  probeGatewayFormat: (url, headers) => ipcRenderer.invoke('probe-gateway-format', url, headers || {}),
  createStreamSession: (url, headers, detectedFormat) => ipcRenderer.invoke('create-stream-session', url, headers || {}, detectedFormat || null),
  closeStreamSession: (sessionId) => ipcRenderer.invoke('close-stream-session', sessionId),
  purgeStreamSegment: (sessionId, segUrl) => ipcRenderer.invoke('purge-stream-segment', sessionId, segUrl),
  registerVideoHeaders: (domainKey, domainName, headers) => ipcRenderer.invoke('register-video-headers', domainKey, domainName, headers || {}),
  unregisterVideoHeaders: (domainKey) => ipcRenderer.invoke('unregister-video-headers', domainKey),
  getHardwareDecodeStatus: () => ipcRenderer.invoke('get-hardware-decode-status'),

  setNetworkingConfig: (config) => ipcRenderer.invoke('set-networking-config', config || {}),
  clearNetworkingConfig: () => ipcRenderer.invoke('clear-networking-config'),

  openFileDialog: (options) => ipcRenderer.invoke('dialog:openFile', options || {}),
  openMediaFile: (options) => ipcRenderer.invoke('dialog:openMediaFile', options || {}),
  saveFileDialog: (options) => ipcRenderer.invoke('dialog:saveFile', options || {}),
  readFile: (filePath) => ipcRenderer.invoke('file:read', filePath),
  writeFile: (filePath, content) => ipcRenderer.invoke('file:write', filePath, content),
  fileExists: (filePath) => ipcRenderer.invoke('file:exists', filePath),
  openDirectory: () => ipcRenderer.invoke('dialog:openDirectory'),
  scanVideoDirectory: () => ipcRenderer.invoke('dialog:scanVideoDirectory'),
  sniffUrl: (pageUrl) => ipcRenderer.invoke('sniff-url', pageUrl),
  resolvePlayUrl: (siteMeta) => ipcRenderer.invoke('resolve-external-play-url', siteMeta),

  // 浏览器工具 webview 单页模式：上报 webContentsId 供主进程挂载 setWindowOpenHandler
  registerBrowserWebview: (webContentsId) => ipcRenderer.send('browser-webview-register', webContentsId),

  // 央视频 (yangshipin.cn) —— 提取官方频道链接
  yspExtractChannels: () => ipcRenderer.invoke('ysp-extract-channels'),

  // 央广云听广播 (radio.cn) —— 提取官方广播频道（纯 HTTP，不加载浏览器内核）
  radioFetchChannels: () => ipcRenderer.invoke('radio-fetch-channels'),

  createFloatWindow: (position) => ipcRenderer.invoke('create-float-window', position),
  closeFloatWindow: () => ipcRenderer.invoke('close-float-window'),
  isFloatWindowOpen: () => ipcRenderer.invoke('is-float-window-open'),
  getFloatWindowBounds: () => ipcRenderer.invoke('get-float-window-bounds'),
  toggleFloatFullscreen: () => ipcRenderer.invoke('toggle-float-fullscreen'),
  resizeFloatWindow: (size) => ipcRenderer.invoke('resize-float-window', size),
  setFloatBounds: (bounds) => ipcRenderer.send('set-float-bounds', bounds),
  moveFloatWindow: (pos) => ipcRenderer.send('move-float-window', pos),
  // 悬浮窗「副本播放」源描述同步（主窗口 → 悬浮窗），
  // 使悬浮窗独立播放与主窗口完全同步的内容（仅 Artplayer 直链源）。
  floatSourceUpdate: (source) => ipcRenderer.invoke('float-source-update', source),
  onFloatSourceUpdate: (callback) => {
    const handler = (_event, data) => callback(data)
    ipcRenderer.on('float-source-update', handler)
    return () => ipcRenderer.removeListener('float-source-update', handler)
  },

  // Mirror session - WebRTC signaling relay for float window video mirroring
  mirrorSignal: (data) => ipcRenderer.invoke('mirror:signal', data),
  onMirrorSignal: (callback) => {
    const handler = (_event, data) => callback(data)
    ipcRenderer.on('mirror:signal', handler)
    return () => ipcRenderer.removeListener('mirror:signal', handler)
  },

  dlnaDiscover: () => ipcRenderer.invoke('dlna-discover'),
  dlnaCast: (deviceIndex, videoUrl) => ipcRenderer.invoke('dlna-cast', deviceIndex, videoUrl),
  dlnaStop: (deviceIndex) => ipcRenderer.invoke('dlna-stop', deviceIndex),
  dlnaPause: (deviceIndex) => ipcRenderer.invoke('dlna-pause', deviceIndex),
  dlnaSetVolume: (deviceIndex, volume) => ipcRenderer.invoke('dlna-set-volume', deviceIndex, volume),

  tlv1Discover: (opts) => ipcRenderer.invoke('tlv1-discover', opts || {}),
  tlv1Cast: (deviceIndex, videoUrl, options) => ipcRenderer.invoke('tlv1-cast', deviceIndex, videoUrl, options || {}),
  tlv1Stop: (deviceIndex, sessionId) => ipcRenderer.invoke('tlv1-stop', deviceIndex, sessionId),
  tlv1Pause: (deviceIndex, sessionId, currentPosition) => ipcRenderer.invoke('tlv1-pause', deviceIndex, sessionId, currentPosition),
  tlv1Resume: (deviceIndex, sessionId) => ipcRenderer.invoke('tlv1-resume', deviceIndex, sessionId),
  tlv1Seek: (deviceIndex, positionSec, sessionId) => ipcRenderer.invoke('tlv1-seek', deviceIndex, positionSec, sessionId),
  tlv1SyncLocalChannels: (deviceIndex, channelsData) => ipcRenderer.invoke('tlv1-sync-local-channels', deviceIndex, channelsData),
  tlv1GetSubnets: () => ipcRenderer.invoke('tlv1-get-subnets'),
  tlv1GetLocalIps: () => ipcRenderer.invoke('tlv1-get-local-ips'),
  tlv1EmulatorStatus: () => ipcRenderer.invoke('tlv1-emulator-status'),
  tlv1EmulatorForward: () => ipcRenderer.invoke('tlv1-emulator-forward'),
  tlv1Connect: (ip) => ipcRenderer.invoke('tlv1-connect', ip),
  tlv1SelectAdb: () => ipcRenderer.invoke('tlv1-select-adb'),
  tlv1SetAdbPath: (path) => ipcRenderer.invoke('tlv1-set-adb-path', path),
  tlv1GetAdbPath: () => ipcRenderer.invoke('tlv1-get-adb-path'),
  tlv1OnLog: (callback) => {
    const handler = (_event, data) => callback(data)
    ipcRenderer.on('tlv1:log', handler)
    return () => ipcRenderer.removeListener('tlv1:log', handler)
  },
  tlv1OpenLogFile: () => ipcRenderer.invoke('tlv1:openLogFile'),

  ffmpegSelectPath: () => ipcRenderer.invoke('ffmpeg:selectPath'),
  ffmpegGetBuiltinPath: () => ipcRenderer.invoke('ffmpeg:getBuiltinPath'),
  ffmpegTest: (ffmpegPath) => ipcRenderer.invoke('ffmpeg:test', ffmpegPath),
  ffmpegCreateSession: (sourceUrl, headers, ffmpegPath, seekTime, inputFormat, decodeMode) => ipcRenderer.invoke('ffmpeg:createSession', sourceUrl, headers || {}, ffmpegPath, seekTime, inputFormat, decodeMode),
  ffmpegSeek: (sessionId, positionSec) => ipcRenderer.invoke('ffmpeg:seek', sessionId, positionSec),
  ffmpegCloseSession: (sessionId) => ipcRenderer.invoke('ffmpeg:closeSession', sessionId),
  onFfmpegStderr: (callback) => {
    const handler = (_event, data) => callback(data)
    ipcRenderer.on('ffmpeg:stderr', handler)
    return () => ipcRenderer.removeListener('ffmpeg:stderr', handler)
  },
  mpvSelectPath: () => ipcRenderer.invoke('mpv:selectPath'),
  mpvTest: (mpvPath) => ipcRenderer.invoke('mpv:test', mpvPath),
  mpvCreateSession: (sourceUrl, headers, mpvPath, seekTime) => ipcRenderer.invoke('mpv:createSession', sourceUrl, headers || {}, mpvPath, seekTime),
  mpvCloseSession: (sessionId) => ipcRenderer.invoke('mpv:closeSession', sessionId),
  onMpvPlaybackEnded: (callback) => {
    const handler = (_event, data) => callback(data)
    ipcRenderer.on('mpv:playbackEnded', handler)
    return () => ipcRenderer.removeListener('mpv:playbackEnded', handler)
  },
  vlcSelectPath: () => ipcRenderer.invoke('vlc:selectPath'),
  vlcTest: (vlcPath) => ipcRenderer.invoke('vlc:test', vlcPath),
  vlcCreateSession: (sourceUrl, headers, vlcPath, seekTime) => ipcRenderer.invoke('vlc:createSession', sourceUrl, headers || {}, vlcPath, seekTime),
  vlcCloseSession: (sessionId) => ipcRenderer.invoke('vlc:closeSession', sessionId),
  onVlcPlaybackEnded: (callback) => {
    const handler = (_event, data) => callback(data)
    ipcRenderer.on('vlc:playbackEnded', handler)
    return () => ipcRenderer.removeListener('vlc:playbackEnded', handler)
  },
  onMainDebugLog: (callback) => {
    const handler = (_event, line) => callback(line)
    ipcRenderer.on('main:debugLog', handler)
    return () => ipcRenderer.removeListener('main:debugLog', handler)
  },

  serveLocalFile: (filePath) => ipcRenderer.invoke('local-file:serve', filePath),
  closeLocalFileServer: (token) => ipcRenderer.invoke('local-file:close', token),

  readLocalChannels: () => ipcRenderer.invoke('local-channels:read'),
  writeLocalChannels: (data) => ipcRenderer.invoke('local-channels:write', data),

  // 央视频频道列表持久化
  readYspChannels: () => ipcRenderer.invoke('ysp-channels:read'),
  writeYspChannels: (data) => ipcRenderer.invoke('ysp-channels:write', data),
  openYspChannelsFile: () => ipcRenderer.invoke('ysp-channels:openFile'),
  getYspChannelsPath: () => ipcRenderer.invoke('ysp-channels:getPath'),

  // 央广云听广播频道列表持久化
  readRadioChannels: () => ipcRenderer.invoke('radio-channels:read'),
  writeRadioChannels: (data) => ipcRenderer.invoke('radio-channels:write', data),
  openRadioChannelsFile: () => ipcRenderer.invoke('radio-channels:openFile'),
  getRadioChannelsPath: () => ipcRenderer.invoke('radio-channels:getPath'),

  recordingSelectOutput: () => ipcRenderer.invoke('recording:selectOutput'),
  recordingStartStream: (params) => ipcRenderer.invoke('recording:startStream', params),
  recordingWriteChunk: (chunk) => ipcRenderer.invoke('recording:writeChunk', chunk),
  recordingFinishStream: () => ipcRenderer.invoke('recording:finishStream'),
  // 投屏镜像转码：渲染进程 MediaRecorder 编码的 WebM 视频分片流式喂给主进程 FFmpeg stdin
  castingWriteChunk: (chunk) => ipcRenderer.invoke('casting:writeChunk', chunk),
  castingFinishStream: () => ipcRenderer.invoke('casting:finishStream'),
  recordingPause: () => ipcRenderer.invoke('recording:pause'),
  recordingResume: () => ipcRenderer.invoke('recording:resume'),
  recordingStatus: () => ipcRenderer.invoke('recording:status'),
  recordingOpenFolder: (outputPath) => ipcRenderer.invoke('recording:openFolder', outputPath),
  onRecordingStopped: (callback) => {
    const handler = (_event, result) => callback(result || {})
    ipcRenderer.on('recording:stopped', handler)
    return () => ipcRenderer.removeListener('recording:stopped', handler)
  },

  // 流下载（多任务并发）
  downloadSelectFolder: () => ipcRenderer.invoke('download:selectFolder'),
  downloadStart: (params) => ipcRenderer.invoke('download:start', params),
  downloadStop: (taskId) => ipcRenderer.invoke('download:stop', taskId),
  downloadSetMaxConcurrent: (value) => ipcRenderer.invoke('download:setMaxConcurrent', value),
  downloadStatus: () => ipcRenderer.invoke('download:status'),
  downloadList: () => ipcRenderer.invoke('download:list'),
  downloadOpenFolder: (taskId, outputDir) => ipcRenderer.invoke('download:openFolder', taskId, outputDir),
  onDownloadProgress: (callback) => {
    const handler = (_event, data) => callback(data)
    ipcRenderer.on('download:progress', handler)
    return () => ipcRenderer.removeListener('download:progress', handler)
  },
  onDownloadDone: (callback) => {
    const handler = (_event, data) => callback(data)
    ipcRenderer.on('download:done', handler)
    return () => ipcRenderer.removeListener('download:done', handler)
  },

  rendererLog: (msg) => ipcRenderer.send('renderer:log', msg),
})