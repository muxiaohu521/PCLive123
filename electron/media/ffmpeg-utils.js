const { logWarn, logInfo } = require('../core/logger')

let deps = null
function initFfmpegUtils(d) { deps = d }

// 构建 FFmpeg 自定义请求头参数：UA 走 user_agent，其余请求头统一拼进 headers，
// 并恒定注入 Cache-Control / Pragma 禁缓存（与安卓版 IJK applyOptions 一致）。
// 供 ffmpeg:createSession 与下载模块复用，保证下载与播放使用完全相同的请求头策略。
function buildFfmpegHeaderArgs(headers, isLocalFile) {
  if (isLocalFile) return []
  const h = (headers && typeof headers === 'object') ? headers : {}
  const args = []
  const ua = h['User-Agent'] || h['user-agent']
  if (ua) args.push('-user_agent', String(ua))
  const headerLines = ['Cache-Control: no-cache, no-store', 'Pragma: no-cache']
  for (const [k, v] of Object.entries(h)) {
    if (k && v && k.toLowerCase() !== 'user-agent' && k.toLowerCase() !== 'cache-control' && k.toLowerCase() !== 'pragma') {
      headerLines.push(`${k}: ${String(v)}`)
    }
  }
  args.push('-headers', headerLines.join('\r\n') + '\r\n')
  return args
}

// HLS 输入判定：显式格式或地址扩展名任一命中即为 HLS。
function isHlsInputUrl(sourceUrl, inputFormat) {
  const hlsFmtRe = /^(m3u8|m3u|hls)$/i
  return (typeof inputFormat === 'string' && hlsFmtRe.test(inputFormat)) ||
    /\.(m3u8|m3u)(\?|#|$)/i.test(sourceUrl || '')
}

// 构建 FFmpeg 网络重连参数（逐项对齐安卓版 IJK），供 ffmpeg:createSession 与下载模块复用。
// 注意：HLS 播放列表是「读完整即 EOF」的短响应，绝不能用 -reconnect_streamed；
// HLS 的直播续播由 hls 解复用器自身的 -max_reload 负责，不需要 http 层重连。
function buildFfmpegNetworkArgs(isLocalFile, isHlsInput) {
  if (isLocalFile) {
    return [
      '-analyzeduration', '2000000',
      '-probesize', '5000000',
    ]
  }
  if (isHlsInput) {
    return [
      '-timeout', '60000000',
      '-max_reload', '100000',
      '-analyzeduration', '3000000',
      '-probesize', '1048576',
      '-rtbufsize', '16M',
    ]
  }
  return [
    '-reconnect', '1',
    '-reconnect_streamed', '1',
    '-reconnect_delay_max', '10',
    '-timeout', '60000000',
    '-analyzeduration', '3000000',
    '-probesize', '1048576',
    '-rtbufsize', '16M',
  ]
}

// 解析应用内置 FFmpeg 可执行文件路径（软解/转码默认使用该二进制）。
// 布局：开发态 <project>/data/ffmpeg/ffmpeg.exe；打包态 <app>/data/ffmpeg/ffmpeg.exe（extraResources 复制）。
function resolveBuiltinFfmpegPath() {
  const exeName = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'
  const candidates = []
  if (deps.app.isPackaged) {
    candidates.push(deps.path.join(deps.path.dirname(deps.app.getPath('exe')), 'data', 'ffmpeg', exeName))
  } else {
    candidates.push(deps.path.join(deps.__dirname, '..', 'data', 'ffmpeg', exeName))
  }
  // 兼容旧布局：resources 根目录直接放置 ffmpeg
  candidates.push(deps.path.join(process.resourcesPath, exeName))
  for (const p of candidates) {
    try {
      if (deps.fs.existsSync(p)) return p
    } catch (_) {}
  }
  return ''
}

function probeDuration(ffprobePath, filePath) {
  return new Promise((resolve) => {
    deps.execFile(ffprobePath, [
      '-v', 'error',
      '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1',
      filePath,
    ], { timeout: 15000 }, (err, stdout) => {
      if (err) {
        logWarn(`FFPROBE: error: ${err.message}`)
        resolve(null)
        return
      }
      const dur = parseFloat(String(stdout).trim())
      if (!isNaN(dur) && dur > 0) {
        logInfo(`FFPROBE: detected duration=${dur}s for ${filePath}`)
        resolve(dur)
      } else {
        logWarn(`FFPROBE: could not parse duration from "${String(stdout).trim()}"`)
        resolve(null)
      }
    })
  })
}

module.exports = { initFfmpegUtils, buildFfmpegHeaderArgs, isHlsInputUrl, buildFfmpegNetworkArgs, resolveBuiltinFfmpegPath, probeDuration }
