/**
 * useCastMirror — 投屏「镜像转码」推流 composable
 *
 * 主程序镜像模式：把主窗口 <video> 画面绘制到离屏画布（固定 30fps），从画布 captureStream
 * 取「ID 全程恒定」的视频轨，叠加 PlaybackStreamHub 的投屏镜像音轨分支
 * （elementSrc → castGain → castDest，跟随主界面音量/静音、天然跟随主窗口播放内容），
 * 用 MediaRecorder 编码成 WebM（视频 + 音频）后经 casting:writeChunk 流式写入主进程，
 * 由主进程 FFmpeg 转码（H.264 + AAC）推给 TVLive 设备。
 *
 * 关键设计（与录屏模块 useRecorder 一致）：
 * - 画布视频轨 ID 恒定：切频道 / 切线路无需重建 MediaRecorder（画布持续绘制最新画面即可），
 *   彻底避免「stop 旧会话再 start 新会话」导致电视端瞬间失去轨道而崩溃。
 * - 音轨来自 elementSrc 的 castGain → castDest 分支：与主程序完全同步（音量大小/静音/暂停/
 *   跳转均一致，由 setMainVolume 同步增益）；切源过渡期间 elementSrc 短暂无数据即静音，
 *   符合「坏源静音」要求。
 * - 过渡期间画布不重绘、保留上一帧内容，实现「静止画上一视频最后一帧」。
 *
 * 生命周期：镜像推流与单次投屏会话同生命周期。切频道 / 切线路时 MediaRecorder 与画布
 * 均保持不动，仅画面 / 声音内容随主窗口自动更新，无需任何重建。
 *
 * 异常兜底：MediaRecorder 编码失败 / 意外停止 / FFmpeg stdin 断开时，通过 onCastMirrorFailure
 * 通知订阅方（DlnaPanel），由订阅方负责清理会话并按需自动重连。
 */

import { logger } from '@/utils/logger'
import { playbackStreamHub } from '@/services/PlaybackStreamHub'

let recorder: MediaRecorder | null = null
let gen = 0
// 镜像推流异常回调（模块级单例）：DlnaPanel 订阅后可在推流中断时清理会话并自动重连
let failureHandler: ((reason: string) => void) | null = null

// 离屏画布视频轨（ID 恒定）：切频道 / 切线路无需重建 MediaRecorder
let castCanvas: HTMLCanvasElement | null = null
let castCanvasCtx: CanvasRenderingContext2D | null = null
let castCanvasTrack: CanvasCaptureMediaStreamTrack | null = null
let rafId: number | null = null
let lastDrawTime = 0
const CAST_FPS = 30
// 画布最长边上限：4K 等超大源统一压到 1080p 以内，避免画布 / 编码开销过大
const MAX_CAST_CANVAS_SIDE = 1920

function pickMimeType(): string {
  const candidates = [
    'video/webm;codecs=vp8,opus',
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=h264,opus',
    'video/webm;codecs=vp8',
    'video/webm',
  ]
  for (const m of candidates) {
    try {
      if (MediaRecorder.isTypeSupported(m)) return m
    } catch (_) {}
  }
  return ''
}

/** 订阅镜像推流异常（MediaRecorder 编码失败 / 意外停止 / FFmpeg stdin 断开），返回取消订阅函数 */
function onCastMirrorFailure(cb: (reason: string) => void): () => void {
  failureHandler = cb
  return () => {
    if (failureHandler === cb) failureHandler = null
  }
}

/** 创建离屏画布并取 captureStream(0) 视频轨（仅在 requestFrame 时出帧），画布尺寸取主窗口视频的原始分辨率 */
function ensureCastCanvas(): boolean {
  if (castCanvas) return true
  try {
    const el = playbackStreamHub.getVideoElement()
    const vw = el?.videoWidth || 0
    const vh = el?.videoHeight || 0
    let width = 1280
    let height = 720
    if (vw > 0 && vh > 0) {
      const scale = Math.min(1, MAX_CAST_CANVAS_SIDE / Math.max(vw, vh))
      width = Math.max(2, Math.round(vw * scale))
      height = Math.max(2, Math.round(vh * scale))
    }
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')
    if (!ctx) return false
    ctx.fillStyle = '#000'
    ctx.fillRect(0, 0, width, height)
    castCanvas = canvas
    castCanvasCtx = ctx
    const videoTracks = canvas.captureStream(0).getVideoTracks()
    if (!videoTracks.length) return false
    castCanvasTrack = videoTracks[0] as CanvasCaptureMediaStreamTrack
    logger.log(`[CastMirror][canvas] 已创建离屏画布 ${width}x${height}（源=${vw}x${vh || '-'}）`)
    return true
  } catch (e) {
    logger.warn('[CastMirror][canvas] 创建离屏画布失败:', e)
    return false
  }
}

/**
 * 把当前主窗口视频帧绘制到离屏画布：最长边等比缩放到画布内（contain）、居中、黑边填充。
 * 若当前没有有效帧（切频道过渡 / 坏源 / 尚未加载新帧），则不重绘、保留画布上一帧内容，
 * 实现「静止画上一视频最后一帧」的效果。
 */
function paintCastCanvas(): void {
  const ctx = castCanvasCtx
  const canvas = castCanvas
  if (!ctx || !canvas) return
  const el = playbackStreamHub.getVideoElement()
  if (!el || el.videoWidth <= 0 || el.videoHeight <= 0) return
  ctx.fillStyle = '#000'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  const vw = el.videoWidth
  const vh = el.videoHeight
  const scale = Math.min(canvas.width / vw, canvas.height / vh)
  const dw = Math.round(vw * scale)
  const dh = Math.round(vh * scale)
  const dx = Math.round((canvas.width - dw) / 2)
  const dy = Math.round((canvas.height - dh) / 2)
  try {
    ctx.drawImage(el, dx, dy, dw, dh)
  } catch (_) {}
}

function stopDrawLoop(): void {
  if (rafId !== null) {
    cancelAnimationFrame(rafId)
    rafId = null
  }
}

function startDrawLoop(): void {
  stopDrawLoop()
  lastDrawTime = 0
  const step = (now: number) => {
    rafId = requestAnimationFrame(step)
    if (!recorder || recorder.state === 'inactive') return
    if (now - lastDrawTime < 1000 / CAST_FPS) return
    lastDrawTime = now
    paintCastCanvas()
    try { castCanvasTrack?.requestFrame() } catch (_) {}
  }
  rafId = requestAnimationFrame(step)
}

function disposeCanvas(): void {
  stopDrawLoop()
  if (castCanvasTrack) {
    try { castCanvasTrack.stop() } catch (_) {}
    castCanvasTrack = null
  }
  castCanvas = null
  castCanvasCtx = null
}

/** 组装固定输出流：离屏画布视频轨（ID 恒定）+ hub 投屏镜像分支音轨（ID 恒定） */
function buildCastStream(): MediaStream | null {
  if (!ensureCastCanvas() || !castCanvasTrack) return null
  const tracks: MediaStreamTrack[] = [castCanvasTrack]
  const audioTrack = playbackStreamHub.getCastAudioTrack()
  if (audioTrack) tracks.push(audioTrack)
  else logger.warn('[CastMirror] 当前无法获取投屏镜像音轨（音频图尚未就绪），仅推视频')
  return new MediaStream(tracks)
}

/** 停止本地 MediaRecorder 并通知主进程结束收流（不抛错，镜像停止失败不应影响主流程） */
async function stopCastMirror(): Promise<void> {
  gen++
  playbackStreamHub.setCastMirrorActive(false)
  const rec = recorder
  recorder = null
  if (rec && rec.state !== 'inactive') {
    // 主动停止：解绑回调，避免触发 onstop / onerror 的异常判定
    rec.onstop = null
    rec.onerror = null
    try { rec.stop() } catch (_) {}
  }
  disposeCanvas()
  try { await window.electronAPI?.castingFinishStream() } catch (_) {}
}

/** 启动镜像推流：画布视频轨 + 镜像音轨 → MediaRecorder 编码 → casting:writeChunk 流式喂给主进程 */
async function startCastMirror(): Promise<boolean> {
  const api = window.electronAPI
  if (!api) return false

  const stream = buildCastStream()
  if (!stream || stream.getVideoTracks().length === 0) {
    logger.warn('[CastMirror] 当前播放模式无法获取视频流（外部播放器 / 网页版不支持镜像投屏）')
    disposeCanvas()
    return false
  }

  const myGen = ++gen
  const mimeType = pickMimeType()
  let rec: MediaRecorder
  try {
    rec = new MediaRecorder(stream, mimeType ? { mimeType } : {})
  } catch (_) {
    rec = new MediaRecorder(stream)
  }

  // 连续写入失败计数：达到阈值判定主进程 FFmpeg stdin 已断开
  let writeFailCount = 0
  let failed = false

  // 统一异常收尾：仅对当前代会话生效一次，清理本地 recorder 引用、结束主进程收流，再通知订阅方
  const fail = (reason: string) => {
    if (failed || myGen !== gen) return
    failed = true
    logger.warn('[CastMirror] 镜像推流异常中断: ' + reason)
    if (recorder === rec) recorder = null
    try { void api.castingFinishStream() } catch (_) {}
    failureHandler?.(reason)
  }

  rec.ondataavailable = async (e: BlobEvent) => {
    if (e.data && e.data.size > 0) {
      try {
        const buf = await e.data.arrayBuffer()
        const r = await api.castingWriteChunk(buf)
        if (r && r.success) {
          writeFailCount = 0
        } else {
          writeFailCount++
          if (writeFailCount >= 3) fail('FFmpeg 输入管道已断开')
        }
      } catch (_) {
        writeFailCount++
        if (writeFailCount >= 3) fail('投屏数据写入失败')
      }
    }
  }

  // MediaRecorder 编码错误（轨道异常 / 浏览器不支持编码等）
  rec.onerror = () => {
    fail('MediaRecorder 编码异常')
  }

  // 主动 stop 时 onstop 已被 stopCastMirror 置 null；此处触发即视为意外停止
  rec.onstop = () => {
    if (myGen !== gen) return
    fail('MediaRecorder 意外停止')
  }

  // 250ms 分片：直播投屏对延迟敏感，比录屏（1000ms）更细的切分粒度可降低端到端延迟
  try {
    rec.start(250)
  } catch (e) {
    logger.warn('[CastMirror] MediaRecorder start 失败:', e)
    return false
  }
  recorder = rec
  playbackStreamHub.setCastMirrorActive(true)
  startDrawLoop()
  logger.log('[CastMirror] 镜像推流已启动 mimeType=' + (mimeType || 'default') + ' 含音轨=' + (stream.getAudioTracks().length > 0))
  return true
}

export function useCastMirror() {
  return { startCastMirror, stopCastMirror, onCastMirrorFailure }
}