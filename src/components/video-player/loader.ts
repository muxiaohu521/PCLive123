/**
 * video-player — 核心加载逻辑
 *
 * stopCurrentPlayback / loadUrl / doLoad：格式检测、代理、解码模式路由。
 */

import { state, sessionManager, networkInterceptor, MAX_RETRIES_PER_LINE } from './state'
import { ctx } from './context'
import { logger } from '@/utils/logger'
import {
  AUDIO_EXTS,
  getLocalExt,
  isDashExt,
  isDirectFormat,
  isNativeExt,
  isRedirectGateway,
  isTorrentUrl,
  isUnsupportedProtocol,
  probeGatewayFormat,
  probeFinalFormat,
} from '@/services/FormatDetector'
import { disposeActiveEngine, disposeAudioPlayer, playViaPlugin, playViaSwitchUrl } from './engine'
import { closeCurrentSession, closeDecodeSessions, cleanupFfmpegPatches } from './session'
import { cleanupLocalEndedDetector, playLocalFile } from './local-playback'
import { startMpv, startVlc } from './external-players'
import { logHardwareStatus } from './hardware'
import { clearAutoSafetyTimer, playViaFfmpegSoftware, startAutoSafetyTimer } from './auto-fallback'
import { clearSourceTimeout, clearStallWatchdog } from './watchdog'

function stopCurrentPlayback(): void {
  if (!state.art) return
  const video = state.art.video as HTMLVideoElement | null
  if (video) {
    try { video.pause() } catch (_) {}
    try { video.currentTime = 0 } catch (_) {}
    try {
      const v = video as any
      if (v.srcObject) { v.srcObject = null }
    } catch (_) {}
  }
  disposeActiveEngine(video)
  // 切换频道/线路时显式清空旧源残留的 MSE 缓冲，确保不残留旧频道/线路画面。
  clearResidualMediaBuffer(video)
}

// 兜底清空切换源后残留的 MSE 缓冲。
// 各引擎 destroy() 已通过协议库 detachMedia 清空 MediaSource（hls.js 会一并
// removeAttribute('src') + load()，此时 video.src 已为空，本函数自然跳过）；
// 但 mpegts.js / dash.js 只清内部引用、不回收 <video>.src 上的 blob URL。这里检测：
// 若 src 仍指向 blob:，说明旧 MediaSource 尚未被浏览器关闭，removeAttribute('src') + load()
// 会触发浏览器关闭旧 MediaSource、清空全部 SourceBuffer，避免旧分片缓冲残留。
// 不破坏 captureStream 管道：切源产生的同类僵尸轨道由 PlaybackStreamHub.pruneStaleTracks 统一摘除。
function clearResidualMediaBuffer(video: HTMLVideoElement | null): void {
  if (!video) return
  try {
    const src = video.src || video.currentSrc
    if (src && src.startsWith('blob:')) {
      video.removeAttribute('src')
      video.load()
    }
  } catch (_) { /* 忽略清空失败，后续引擎 attach 会覆盖 src */ }
}

async function loadUrl(url: string, headers: Record<string, string>): Promise<void> {
  if (!state.art || !url) return
  clearSourceTimeout()
  clearStallWatchdog()
  clearAutoSafetyTimer()
  if (state._errorRetryTimer) { clearTimeout(state._errorRetryTimer); state._errorRetryTimer = null }
  const modeChanged = state.lastPlayMode !== null && state.lastPlayMode !== ctx.store.activePlayMode
  const decodeChanged = state.lastDecodeMode !== null && state.lastDecodeMode !== ctx.store.decodeMode
  const isNewUrl = url !== state.lastLoadUrl
  if (isNewUrl || modeChanged || decodeChanged) {
    state.loadRetries = 0
    state.maxLoadRetries = MAX_RETRIES_PER_LINE
    state.loadGenerationId++
    state.confirmedFormat = null
    state.hasEverPlayed = false
    state._lastStallReloadAt = 0
    state._stallReloadCount = 0
    state._fragParseErrorCount = 0
    cleanupLocalEndedDetector()
    cleanupFfmpegPatches()
    state._ffmpegSeeking = false
    state._ffmpegSuppressNextSeek = false
  }
  stopCurrentPlayback()
  await closeCurrentSession()
  state.lastPlayMode = ctx.store.activePlayMode
  state.lastDecodeMode = ctx.store.decodeMode
  state.lastLoadUrl = url
  state.lastLoadHeaders = { ...headers }
  doLoad(url, state.lastLoadHeaders)
}

async function doLoad(url: string, headers: Record<string, string>): Promise<void> {
  const genId = state.loadGenerationId
  const externalPlay = ctx.isExternalPlay.value
  const playMode = ctx.store.activePlayMode

  if (url.startsWith('file://')) {
    if (playMode !== 'local') {
      logger.warn(`[VideoPlayer] file:// URL received but activePlayMode=${playMode}, redirecting to local play`)
    }
    if (genId !== state.loadGenerationId) return
    // 本地文件不走本地代理，清空代理地址：切换解码模式时回退完整 loadUrl 流程（重新 playLocalFile）。
    state.currentPlayUrl = ''
    state.currentPlayFormat = ''
    state.currentSourcePath = ''
    state.currentSourceExt = ''
    // 断点续播：restoreLastPlay 写入的待 seek 秒数，起播时消费一次
    const seek = (ctx.store.pendingLocalSeek as number) || 0
    if (seek > 0) ctx.store.pendingLocalSeek = 0
    await playLocalFile(url, seek > 0 ? seek : undefined)
    return
  }

  if (playMode === 'local') {
    logger.warn(`[VideoPlayer] local playMode but non-file URL: ${url.substring(0, 80)}... — treating as streaming`)
  }

  disposeAudioPlayer()
  cleanupLocalEndedDetector()
  cleanupFfmpegPatches()
  state._ffmpegSeeking = false
  state._ffmpegSuppressNextSeek = false

  const unsupportedProto = isUnsupportedProtocol(url)
  if (unsupportedProto) {
    logger.warn('[VideoPlayer] Unsupported protocol:', unsupportedProto, url)
    ctx.emit('error')
    return
  }

  if (!headers['Referer'] && !headers['referer']) {
    try {
      const parsed = new URL(url)
      const hostname = parsed.hostname
      if (/\.bdstatic\.com$/.test(hostname)) {
        headers['Referer'] = 'https://haokan.baidu.com/'
      } else {
        headers['Referer'] = parsed.origin + '/'
      }
    } catch (_) {}
  }

  if (isRedirectGateway(url)) {
    try {
      const parsed = new URL(url)
      headers['Referer'] = parsed.origin + '/'
      headers['Origin'] = parsed.origin
    } catch (_) {}
  }

  // ── 格式检测与路由 ──
  let finalUrl = url
  const lowerPath = finalUrl.split('?')[0].split('#')[0].toLowerCase()
  let finalFormat = ''
  // store 层已确认/回填的格式（channelFormats 线路级 / externalPlayInfo.format），
  // 仅在 URL 无明确格式后缀时兜底采用，避免无后缀网关 URL 重新探测导致插件路由错误。
  const storeFormat = ctx.store.currentFormat

  // BitTorrent（magnet: / .torrent）无 HTTP 语义，标记后跳过代理与 HEAD 探测，直接走插件体系
  const isTorrent = isTorrentUrl(url)

  const hasCustomHeaders = !!(headers['Referer'] || headers['referer'] || headers['Origin'] || headers['origin'])
  const directFmt = isDirectFormat(lowerPath)
  const hasFormatExt = lowerPath.endsWith('.m3u8') || lowerPath.endsWith('.m3u') ||
    lowerPath.endsWith('.flv') || lowerPath.endsWith('.ts') ||
    lowerPath.endsWith('.m2ts') || lowerPath.endsWith('.mts') ||
    isNativeExt(lowerPath) || isDashExt(lowerPath) || isTorrent

  if (state.confirmedFormat) {
    finalFormat = state.confirmedFormat
  } else if (isTorrent) {
    finalFormat = 'torrent'
  } else if (lowerPath.endsWith('.m3u8') || lowerPath.endsWith('.m3u')) {
    finalFormat = 'm3u8'
  } else if (lowerPath.endsWith('.flv')) {
    finalFormat = 'flv'
  } else if (lowerPath.endsWith('.ts') || lowerPath.endsWith('.m2ts')) {
    finalFormat = 'ts'
  } else if (isDashExt(lowerPath)) {
    finalFormat = 'dash'
  } else if (isNativeExt(lowerPath)) {
    finalFormat = 'mp4'
  } else if (storeFormat) {
    finalFormat = storeFormat
  } else {
    const isGateway = isRedirectGateway(url)
    // ── 新: 网关两步探测 ──
    // 第一步: HEAD请求 + 重定向跟随 → 仅获取格式 (不消费body, 不消耗一次性token)
    // 第二步: 从原始URL重新发起连接播放 (不重用第一步的重定向终点URL)
    if (isGateway) {
      const probeGatewayFn = window.electronAPI?.probeGatewayFormat
        ? (u: string, h: Record<string, string>) => window.electronAPI!.probeGatewayFormat(u, h)
        : undefined
      if (probeGatewayFn) {
        const probeResult = await probeGatewayFormat(finalUrl, headers, probeGatewayFn)
        if (genId !== state.loadGenerationId) return
        if (probeResult.format !== 'unknown') {
          finalFormat = probeResult.format
          logger.info(`[VideoPlayer] gateway probe: format=${finalFormat} for ${url.substring(0, 80)}`)
        }
      }
    }
    // 非网关 URL 或网关探测失败 → 回退 probeFinalFormat
    if (!finalFormat) {
      const probeStreamFn = window.electronAPI?.probeStream
        ? (u: string, h: Record<string, string>) => window.electronAPI!.probeStream(u, h)
        : undefined
      const probeResult = await probeFinalFormat(finalUrl, headers, probeStreamFn)
      if (genId !== state.loadGenerationId) return
      finalFormat = probeResult.format
      if (probeResult.finalUrl && probeResult.finalUrl !== finalUrl) {
        const probeLower = probeResult.finalUrl.split('?')[0].split('#')[0].toLowerCase()
        if (isNativeExt(probeLower)) {
          finalFormat = 'mp4'
        } else if (probeLower.endsWith('.flv')) {
          finalFormat = 'flv'
        } else if (probeLower.endsWith('.m3u8') || probeLower.endsWith('.m3u')) {
          finalFormat = 'm3u8'
        } else if (probeLower.endsWith('.ts') || probeLower.endsWith('.m2ts')) {
          finalFormat = 'ts'
        }
      }

      // 探测阶段已跟随重定向拿到重定向终点 URL（probeResult.finalUrl），
      // 但绝不把重定向终点作为播放 URL：一次性 TOKEN 网关（如 IP:port/数字ID 的中转）
      // 每次请求原始 URL 都会签发全新 TOKEN，而探测阶段已消耗掉当时的 TOKEN，
      // 若直接复用 probeResult.finalUrl 播放会命中 502。
      // 保持原始 URL，由本地代理在真正播放时重新跟随重定向、签发全新 TOKEN。
    }
  }

  // 在线视频流、音频流解析模块（sniffer 模式，externalPlay=true）产出的所有流统一经本地代理
  // 转发，覆盖直播（m3u8/flv/ts）、点播（mpd/mp4）与无扩展名音频流（resolvePlayUrl 解析出的流
  // 地址统一携带一次性 token / 需要 Referer/Origin/UA/UID 等请求头，绝不能直连——XHR 无法设置
  // Referer 等禁止头，直连会 403/触发风控）。普通频道/本地直播模式（channel/locallive）下，
  // 直播流（m3u8/ts/flv）、在线音频流（mp3/m4a/aac/wav/flac 等直接音频 URL）与无扩展名的换票
  // 网关 URL 同样走代理。主进程会为每一个 playlist 与分片请求注入解析器返回的请求头
  // （Referer/Origin/UA/UID 等），并把分片地址改写成 127.0.0.1，从根上规避渲染进程的跨域
  // 与禁止头限制。央视频等站点（ysp.cctv.cn 及 IP:端口换票网关）依赖代理统一注入请求头、
  // 标准连接池取流与清单过期续签，绝不能直连（缺头直连会 403/触发风控）。音频流同理：
  // SoftwareAudioPlayer 用 fetch 直连 CDN 会缺失 Referer/Origin/UA 等请求头，同样有风控/403 风险。
  // BitTorrent（magnet/.torrent）无 HTTP 语义，跳过代理直接走插件体系。
  const urlAudioExt = getLocalExt(url)
  const isAudioStream = AUDIO_EXTS.has(urlAudioExt)
  const isLiveStream = finalFormat === 'm3u8' || finalFormat === 'ts' || finalFormat === 'flv'
  // 央视频等站点：解析阶段已在 Java 侧创建 LocalHttpProxy，
  // 返回 127.0.0.1:port/proxy.m3u8，清单拉取/分片转发/清单过期续签已由 Java 单层代理完成。
  // 该本地地址自带 CORS 头，必须直接交给播放器，绝不能再走 stream-proxy 套一层——双层代理会让
  // hls.js → JS 控制层 → Java 代理重复预取/续签，且 generic 分支会把 127.0.0.1 再当普通流二次建代理。
  const isJavaLocalProxy = (() => {
    try {
      const u = new URL(finalUrl)
      const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '')
      return (h === 'localhost' || h === '::1' || /^127\./.test(h)) && u.pathname === '/proxy.m3u8'
    } catch (_) { return false }
  })()
  const needProxy = !sessionManager.currentProxySessionId && !isTorrent && !isJavaLocalProxy &&
    (isLiveStream || isAudioStream || externalPlay || !hasFormatExt)
  if (needProxy) {
    try {
      await closeCurrentSession()
      const sess = await sessionManager.createProxySession(finalUrl, headers, finalFormat)
      if (genId !== state.loadGenerationId) return
      if (sess && sess.proxyUrl) {
        logger.info(`[VideoPlayer] stream mode: 直播流经本地代理播放 ${finalFormat} → ${sess.proxyUrl}`)
        finalUrl = sess.proxyUrl
      }
    } catch (e) {
      logger.warn('[VideoPlayer] stream proxy failed, fallback direct:', e)
    }
  }

  if (((externalPlay) || (directFmt && !externalPlay)) && hasCustomHeaders) {
    await networkInterceptor.registerForDirectPlay(finalUrl, headers, externalPlay)
  }

  if (genId !== state.loadGenerationId || !state.art) return

  // 保存当前实际播放地址与源信息，供切换解码模式复用（切换解码模式是纯本地行为，
  // 直接复用本地代理地址重建引擎，绝不重新解析/重建代理会话/重新探测格式）。
  state.currentPlayUrl = finalUrl
  state.currentPlayFormat = finalFormat
  state.currentSourcePath = lowerPath
  state.currentSourceExt = urlAudioExt

  await routeDecodeEngine(finalUrl, headers, finalFormat, lowerPath, urlAudioExt)
}

/**
 * 解码引擎路由：根据当前解码模式 + 已确定的格式，把给定播放地址交给对应引擎。
 * 独立成函数供 doLoad 与切换解码模式（reloadForDecodeChange）复用——两者只是
 * 「地址从哪来」不同（新加载来自格式检测+代理，切解码模式复用已保存的代理地址），
 * 引擎选择逻辑完全一致。
 *
 * initialLoad 仅首次加载（doLoad）为 true，用于开关「首次加载专属保护机制」：
 *  1) auto 模式的安全兜底回退链（硬解失败 → 软解 → 外部解码器）与 15s 安全定时器；
 *  2) 拉流引擎（auto/hardware）的源超时切源保护（10s 未起播切换下一源）。
 * 切换解码模式是纯本地播放行为（仅重建解码引擎、复用代理会话），必须传 false 禁用
 * 这些保护，否则它们会越界触发软解/外部回退或切源重新解析，进而重新拉取代理层。
 */
async function routeDecodeEngine(
  url: string,
  headers: Record<string, string>,
  format: string,
  sourcePath: string,
  sourceExt: string,
  initialLoad = true,
): Promise<void> {
  const genId = state.loadGenerationId
  const finalUrl = url
  const finalFormat = format
  const lowerPath = sourcePath
  const urlAudioExt = sourceExt
  const isAudioStream = AUDIO_EXTS.has(sourceExt)

  // ── 外置 FFmpeg 模式: 复用上面格式检测+代理, 固定外置 FFmpeg 解码/转封装 ──
  if (ctx.store.decodeMode === 'ffmpeg') {
    if (!ctx.store.ffmpegPath) {
      logger.warn('[VideoPlayer] ffmpeg: 外置 FFmpeg 不可用 (ffmpegPath 为空), 无法播放')
      return
    }
    disposeAudioPlayer()
    try {
      logger.info(`[VideoPlayer] ffmpeg: .${finalFormat} → 外置 FFmpeg 转封装/解码, creating session for ${finalUrl.substring(0, 120)}`)
      const result = await sessionManager.createFfmpegSession(finalUrl, headers, ctx.store.ffmpegPath)
      if (genId !== state.loadGenerationId) return
      if (result && result.success && result.proxyUrl && state.art) {
        state.currentFormat = 'mp4'
        const video = state.art.video as HTMLVideoElement
        logger.info(`[VideoPlayer] ffmpeg: session created, proxyUrl=${result.proxyUrl}`)
        video.src = result.proxyUrl
        video.play().catch(() => {})
        state.hasEverPlayed = true
        return
      }
      logger.warn('[VideoPlayer] ffmpeg: session failed:', result?.error)
    } catch (e) {
      logger.warn('[VideoPlayer] ffmpeg: session create error:', e)
    }
    return
  }

  // ── MPV 模式: 通过 webview 内嵌 MPV 直接播放 ──
  if (ctx.store.decodeMode === 'mpv') {
    logger.info(`[VideoPlayer] doLoad: MPV mode, mpvPath=${ctx.store.mpvPath || '(EMPTY!)'}, url=${finalUrl.substring(0, 120)}`)
    if (!ctx.store.mpvPath) {
      logger.warn('[VideoPlayer] doLoad: MPV mode selected but mpvPath is EMPTY! Configure MPV path in Settings.')
      return
    }
    const vid = state.art!.video as HTMLVideoElement
    vid.pause()
    vid.removeAttribute('src')
    vid.load()
    disposeActiveEngine(vid)
    disposeAudioPlayer()

    try {
      await startMpv(finalUrl, headers, ctx.store.mpvPath, genId, state.loadGenerationId)
    } catch (e) {
      logger.warn(`[VideoPlayer] doLoad: MPV EXCEPTION: ${e}`)
    }
    return
  }

  // ── VLC 模式: 弹窗播放 ──
  if (ctx.store.decodeMode === 'vlc') {
    logger.info(`[VideoPlayer] doLoad: VLC mode, vlcPath=${ctx.store.vlcPath || '(EMPTY!)'}, url=${finalUrl.substring(0, 120)}`)
    if (!ctx.store.vlcPath) {
      logger.warn('[VideoPlayer] doLoad: VLC mode selected but vlcPath is EMPTY! Configure VLC path in Settings.')
      return
    }
    const vid = state.art!.video as HTMLVideoElement
    vid.pause()
    vid.removeAttribute('src')
    vid.load()
    disposeActiveEngine(vid)
    disposeAudioPlayer()

    try {
      await startVlc(finalUrl, headers, ctx.store.vlcPath, genId, state.loadGenerationId)
    } catch (e) {
      logger.warn(`[VideoPlayer] doLoad: VLC EXCEPTION: ${e}`)
    }
    return
  }

  // ── 统一路由：按格式分类，再叠加解码模式 ──
  // 硬解/软解与容器格式正交：原生解码（hardware/auto 首步）统一由
  // <video> + MSE 解封装承担，软解统一走 FFmpeg CPU 软解码，音频统一走 Web Audio。
  // 音频判断必须基于原始 URL 扩展名：音频流走本地代理后 finalUrl 会被改写成
  // 127.0.0.1/session/xxx/stream，getLocalExt(finalUrl) 会误判为 'stream'，导致音频流
  // 被当成视频流路由。这里复用 needProxy 阶段基于原始 url 算出的扩展名做兜底。
  const onlineExt = urlAudioExt || getLocalExt(finalUrl)
  const isAudio = isAudioStream || AUDIO_EXTS.has(onlineExt)
  const isNativeVideo = (finalFormat === 'mp4' || isNativeExt(lowerPath)) && !isAudio
  const isStream = finalFormat === 'm3u8' || finalFormat === 'flv' || finalFormat === 'ts' || finalFormat === 'dash' || finalFormat === 'torrent'

  // 同步当前源是否直播：点播流（flv/ts/dash/torrent）为 false 时，
  // mpegts.js/hls.js 关闭直播追帧、启用有限时长与 HTTP Range 时间跳转。
  state.currentIsLive = !!ctx.store.currentIsLive

  if (ctx.store.decodeMode === 'software') {
    state.currentFormat = finalFormat
    const video = state.art!.video as HTMLVideoElement
    disposeActiveEngine(video)
    if (genId !== state.loadGenerationId) return
    if (isAudio) {
      // 音频统一走 Web Audio，与容器格式无关
      logger.info(`[VideoPlayer] software: .${onlineExt} → Web Audio`)
      playViaPlugin(video, finalUrl, 'audio', false)
    } else {
      // 全格式统一走 FFmpeg CPU 软解码（libx264 重编码）
      logger.info(`[VideoPlayer] software: .${finalFormat} → FFmpeg CPU 软解`)
      await playViaFfmpegSoftware(finalUrl, headers, genId, state.loadGenerationId, finalFormat)
    }
    return
  }

  // ── 硬解 / 自动模式：优先原生解码 ──
  if (ctx.store.decodeMode === 'auto' && initialLoad) {
    // 失败后由 error/safety 回调触发软解 → 外部解码器回退
    state._autoFallbackUrl = finalUrl
    state._autoFallbackHeaders = { ...headers }
    state._autoFallbackGenId = state.loadGenerationId
    startAutoSafetyTimer()
  }
  void logHardwareStatus()
  if (genId !== state.loadGenerationId) return

  const video = state.art!.video as HTMLVideoElement
  if (isAudio) {
    logger.info(`[VideoPlayer] .${onlineExt} → Web Audio`)
    playViaPlugin(video, finalUrl, 'audio', false)
    return
  }

  disposeActiveEngine(video)
  if (isNativeVideo) {
    // mp4/mkv 等原生容器：直接交给 <video>，由 Chromium 自行调度硬解/软解
    logger.info(`[VideoPlayer] .${finalFormat} → 原生 video 解码`)
    state.currentFormat = finalFormat
    video.src = finalUrl
    video.play().catch(() => {})
  } else {
    // m3u8/flv/ts/dash/torrent/未知 → 拉流引擎（MSE 解封装），解码统一交给 <video>
    const fmt = isStream ? finalFormat : 'm3u8'
    logger.info(`[VideoPlayer] .${finalFormat} → 拉流引擎 (MSE 解封装)`)
    state.currentFormat = fmt
    playViaSwitchUrl(fmt, finalUrl, initialLoad)
  }
}

/**
 * 切换解码模式专用重建：复用已有代理会话与代理地址，仅重建解码引擎。
 *
 * 解码模式（auto/hardware/software/mpv/vlc/ffmpeg）与播放源 URL/网络连接完全正交，
 * 切换解码模式属于纯本地播放行为：绝不触发重新解析/清缓存/重建代理会话
 * （重建代理会话会重新解析取新地址，徒增上游请求），也绝不重新探测格式。
 * 只有服务器/网站无法连接、播放卡顿、手动刷新等故障才允许触发重新解析/重载（watchdog 负责）。
 */
async function reloadForDecodeChange(): Promise<void> {
  if (!state.art) return
  const url = state.currentPlayUrl
  if (!url) {
    // 本地文件（不走代理，currentPlayUrl 已被清空）或尚未成功加载过在线流：
    // 回退完整 loadUrl 流程，让 playLocalFile / 格式检测按当前解码模式重建。
    if (state.lastLoadUrl) await loadUrl(state.lastLoadUrl, state.lastLoadHeaders)
    return
  }
  const headers = state.lastLoadHeaders

  logger.info(`[VideoPlayer] decode mode switched → rebuild engine on existing url: ${url.substring(0, 100)}`)

  // 复用 loadUrl 切换解码模式时的本地状态重置，但跳过 closeCurrentSession（保留代理会话）
  // 与跳过重新 doLoad（复用保存的代理地址 + 格式）。递增代际以隔离旧引擎的异步回调。
  clearSourceTimeout()
  clearStallWatchdog()
  clearAutoSafetyTimer()
  if (state._errorRetryTimer) { clearTimeout(state._errorRetryTimer); state._errorRetryTimer = null }
  state.loadRetries = 0
  state.maxLoadRetries = MAX_RETRIES_PER_LINE
  state.loadGenerationId++
  state.hasEverPlayed = false
  state._lastStallReloadAt = 0
  state._stallReloadCount = 0
  state._fragParseErrorCount = 0
  state._autoFallbackUrl = null
  state._autoFallbackHeaders = null
  state._autoFallbackGenId = 0
  state.confirmedFormat = null
  cleanupLocalEndedDetector()
  cleanupFfmpegPatches()
  state._ffmpegSeeking = false
  state._ffmpegSuppressNextSeek = false
  // 同步 lastDecodeMode：切换解码模式已在此走「纯本地重建」，后续 loadUrl 的 decodeChanged
  // 判断不应再因模式变化触发重置（避免切解码模式后再切源/刷新时重复走重置分支）。
  state.lastDecodeMode = ctx.store.decodeMode

  stopCurrentPlayback()

  // 关闭旧解码器主进程会话（FFmpeg/MPV/VLC），但保留代理会话——复用上游连接与已预缓冲
  // 分片，绝不重新换 token。随后用同一代理地址按新解码模式重建引擎。
  await closeDecodeSessions()

  await routeDecodeEngine(url, headers, state.currentPlayFormat, state.currentSourcePath, state.currentSourceExt, false)
}

export { stopCurrentPlayback, loadUrl, doLoad, reloadForDecodeChange }