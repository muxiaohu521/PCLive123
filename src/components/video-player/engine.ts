/**
 * video-player — 拉流 / 协议解析引擎统一入口
 *
 * 所有「拉流/协议解析引擎」（hls.js / mpegts.js / dash.js / webtorrent / native / audio）
 * 统一通过 pluginRegistry.resolve() 按格式自动路由；插件实例以结构化事件上抛，
 * 播放器层只负责解码模式策略（硬解禁止降级 / auto 回退链 / 停滞重载 / token 过期重载）。
 */

import { state, sessionManager, FRAG_PARSE_ERROR_BREAK_THRESHOLD } from './state'
import { ctx } from './context'
import { logger } from '@/utils/logger'
import { pluginRegistry } from '@/player-plugins'
import type { MediaFormat, PlayContext } from '@/player-plugins'
import { clearSourceTimeout, reloadForStall, isHlsBufferStallError, isHlsTokenExpiredNetworkError, startStallWatchdog, startSourceTimeout } from './watchdog'
import { tryFfmpegStreamFallback } from './ffmpeg'
import { triggerAutoFallback } from './auto-fallback'

// ── 解码引擎清理 ──

function disposeActiveEngine(video: HTMLVideoElement | null): void {
  if (state.activeEngineInstance) {
    try { state.activeEngineInstance.destroy() } catch (_) { /* */ }
    state.activeEngineInstance = null
  }
  disposeAudioPlayer()
  // 关键修复：不在此处 removeAttribute('src') + load()。
  //   若这里 load()，会让 <video> 进入「空 src + load」中间态，破坏 captureStream 的音频捕获管道，
  //   导致切频道后新音轨成为「僵尸轨道」（readyState=live 却不再产出数据），悬浮窗镜像因此永远无声。
  //   各插件 destroy() 已移除 removeAttribute+load，切源统一交由后续 switchUrl / 引擎 attach 直接覆盖 src，
  //   让 captureStream 走「追加新轨道」路径，旧轨道由 PlaybackStreamHub.pruneStaleTracks 统一摘除。
  void video
}

function disposeAudioPlayer(): void {
  if (state.audioPlayer) {
    state.audioPlayer.destroy()
    state.audioPlayer = null
  }
}

function playViaPlugin(
  video: HTMLVideoElement,
  url: string,
  format: MediaFormat,
  isLive = true,
): void {
  if (!url) return
  const mode = ctx.store.decodeMode
  if (mode === 'ffmpeg') {
    logger.warn(`[VideoPlayer] ffmpeg mode: ${format} customType 不应走插件引擎, FFmpeg 在 doLoad 中直接处理`)
    return
  }

  const allowFallback = mode === 'auto'
  state.currentFormat = format

  const context: PlayContext = {
    url,
    headers: { ...state.lastLoadHeaders },
    format,
    decodeMode: mode,
    isLive,
    allowFallback,
    volume: state.lastAudioVolume,
    muted: state.lastAudioMuted,
  }

  const plugin = pluginRegistry.resolve(format, context)
  if (!plugin) {
    logger.warn(`[VideoPlayer] 无可用插件引擎: format=${format}, mode=${mode}`)
    if (allowFallback) triggerAutoFallback().catch(() => {})
    return
  }

  // 销毁上一会话引擎（attach → destroy 对称）
  disposeActiveEngine(video)

  const instance = plugin.create(context)
  state.activeEngineInstance = instance

  // 音频引擎暴露底层 Web Audio 播放器，供主界面音量/静音正向同步
  if (plugin.id === 'audio') {
    state.audioPlayer = (instance as any).player ?? null
  }

  instance.on?.('ready', () => {
    clearSourceTimeout()
    if (plugin.id === 'audio') {
      state.currentFormat = 'mp4'
      state.loadGenerationId++
      state.confirmedFormat = 'mp4'
    }
  })
  instance.on?.('canplay', () => {
    clearSourceTimeout()
    // 分片成功缓冲（FRAG_BUFFERED）说明源仍在正常产出有效分片，重置坏源熔断计数
    state._fragParseErrorCount = 0
  })
  instance.on?.('playing', () => { state.hasEverPlayed = true; ctx.emit('playing') })
  instance.on?.('pause', () => ctx.emit('pause'))
  instance.on?.('ended', () => ctx.emit('ended'))
  instance.on?.('segmentPlayed', (info: any) => {
    // 直播流分片播放完毕清理：仅直播流（state.currentIsLive）触发清理代理层已播放分片的
    // 预取缓存；点播流保留缓存以支持时间线回跳回看，绝不触发清理。
    if (!state.currentIsLive) return
    const segUrl = info && typeof info.url === 'string' ? info.url : ''
    if (!segUrl) return
    // 仅清理经本地代理改写后的分片地址（127.0.0.1/session/.../seg/...），
    // 直连/Java LocalHttpProxy 分片不进入代理预取缓存，无需清理。
    if (!/^https?:\/\/127\.0\.0\.1:\d+\/session\//.test(segUrl)) return
    void sessionManager.purgeSegment(segUrl)
  })
  instance.on?.('error', (...args: any[]) => {
    handlePluginError(plugin.id, video, url, allowFallback, args)
  })
  instance.on?.('fatal', (...args: any[]) => {
    handlePluginFatal(plugin.id, video, allowFallback, args)
  })

  instance.attach(video, context)
}

// 非致命插件错误：只做引擎专属策略处理（停滞重载 / token 过期重载 / 网络 watchdog），
// 跨模式回退统一由 fatal 事件驱动，避免瞬时抖动误触发回退链。
function handlePluginError(
  pluginId: string,
  video: HTMLVideoElement,
  url: string,
  allowFallback: boolean,
  args: any[],
): void {
  if (pluginId === 'hls') {
    const data = args[0]
    // token 过期（401/403/410）需要整流重载换取新 token，优先级最高
    if (data && isHlsTokenExpiredNetworkError(data)) {
      reloadForStall(`HLS network token expired (${data.response?.code})`)
      return
    }
    if (data && isHlsBufferStallError(data.details)) {
      // bufferSeekOverHole 是 hls.js 检测到缓冲空洞后主动 nudge 跳过并已自行修复的正常自愈动作，
      // 不代表播放失败，直接忽略，避免直播播放到边缘时被高频误判为卡顿而反复整流重载。
      if (data.details === 'bufferSeekOverHole') return
      // bufferStalledError / bufferNudgeOnStall 是瞬时停滞信号，交给停滞看门狗（5 秒宽限）：
      // 期间若恢复播放（playing/canplay）会清除看门狗，只有持续停滞才整流重载，
      // 避免把瞬时网络抖动误判为需要重载的错误。
      if (state.hasEverPlayed) startStallWatchdog()
      return
    }
    // 连续分片解析失败熔断：坏源返回垃圾 TS 分片时 hls.js 会逐个上报 fragParsingError 并自行
    // 跳过继续加载；若持续无一个分片成功缓冲（FRAG_BUFFERED → canplay），说明该源已坏。
    // 整流重载换取新地址，locallive 模式下连续触发会自动切换下一个备用源，打破「坏源 → 黑屏」。
    if (data && data.details === 'fragParsingError') {
      state._fragParseErrorCount++
      if (state._fragParseErrorCount >= FRAG_PARSE_ERROR_BREAK_THRESHOLD) {
        state._fragParseErrorCount = 0
        reloadForStall(`连续 ${FRAG_PARSE_ERROR_BREAK_THRESHOLD} 次 fragParsingError（坏源熔断）`)
      } else {
        logger.debug(`[VideoPlayer] HLS fragParsingError ${state._fragParseErrorCount}/${FRAG_PARSE_ERROR_BREAK_THRESHOLD}`)
      }
      return
    }
    // 其余非致命错误（mediaError / mediaSourceRequiresReset）已由引擎内部 recoverMediaError 处理
    return
  }
  if (pluginId === 'mpegts') {
    if (args[0] === 'networkError' && state.hasEverPlayed) startStallWatchdog()
    return
  }
  // dash / webtorrent / native / audio
  const err = args[0]
  logger.warn(`[VideoPlayer] ${pluginId} error:`, (err as any)?.message ?? err)
  if (pluginId === 'audio') {
    disposeActiveEngine(video)
    if (allowFallback) {
      logger.info('[VideoPlayer] auto: AudioPlayer 播放失败, 回退 FFmpeg')
      tryFfmpegStreamFallback(video, url)
    } else {
      logger.warn(`[VideoPlayer] ${ctx.store.decodeMode} mode: AudioPlayer 播放失败, 禁止跨模式回退`)
    }
    return
  }
  if (allowFallback) {
    disposeActiveEngine(video)
    triggerAutoFallback().catch(() => {})
  } else {
    logger.error(`[VideoPlayer] ${ctx.store.decodeMode} mode: ${pluginId} 拉流失败, 禁止跨模式回退`)
  }
}

// 致命插件错误：auto 触发回退链（软解 → 外部）；hardware / software 禁止跨模式降级。
function handlePluginFatal(
  pluginId: string,
  video: HTMLVideoElement,
  allowFallback: boolean,
  args: any[],
): void {
  const data = args[0] as any
  const details = data?.details
  logger.warn(`[VideoPlayer] ${pluginId} fatal:`, details ?? data)
  if (pluginId === 'hls') {
    clearSourceTimeout()
    // 网络层致命错误（fragLoadError / levelLoadError / manifestLoadError 等）≠ GPU 解码失败：
    // 这是 CDN 一次性 token 过期导致分片/清单拉取失败，hls.js 重试耗尽后上抛 fatal=true。
    // fatal=true 意味着 hls.js 已自我销毁（MediaSource 已停、缓冲已清空），token 续签已由
    // Java LocalHttpProxy 内部 ManifestUrlRefresher 自动完成，此处完整重载重建引擎换取全新 token。
    // 软解 FFmpeg 读取的是同一本地代理会话（同一过期 token），回退软解同样拿不到流，
    // 只会造成解码模式无谓切换 + 播放中断。
    if (data?.type === 'networkError') {
      reloadForStall(`HLS fatal network error ${details ?? ''}（整流重载换新 token）`)
      return
    }
    if (ctx.store.decodeMode === 'software') {
      disposeActiveEngine(video)
      logger.warn('[VideoPlayer] software mode: HLS fatal, software mode forbids FFmpeg fallback')
    } else if (allowFallback) {
      disposeActiveEngine(video)
      triggerAutoFallback().catch(() => {})
    } else {
      // 硬件模式禁止软解降级。走到这里的已排除网络层错误，只剩真正 MSE 编解码层
      // 致命错误（fragParsingError / bufferAppendError 等），才属于 GPU 硬解无法解码。
      logger.error(`[VideoPlayer] 硬解失败: ${details ?? 'unknown'} - GPU 硬件解码器无法解码该流, 硬解模式禁止软解降级`)
    }
  }
}

function playViaSwitchUrl(fmt: string, url: string, allowSourceTimeout = true): void {
  state.art!.type = fmt
  // 切源/重载即重置「本源是否已起播」标记：否则上一个源已播放会让 hasEverPlayed 恒为 true，
  // startSourceTimeout 的 hasEverPlayed 门槛会一刀切关闭新源的超时保护，坏源下永远不切下一个备用源。
  state.hasEverPlayed = false
  // 源超时切源保护仅在「加载新源」时启用；切换解码模式（纯本地行为，复用同一代理源）
  // 必须禁用，否则 10s 未起播会触发 sourceTimeout → 切源 → 重新解析，越界访问代理层。
  if (allowSourceTimeout) startSourceTimeout()
  state.art!.switchUrl(url)
}

export { disposeActiveEngine, disposeAudioPlayer, playViaPlugin, handlePluginError, handlePluginFatal, playViaSwitchUrl }