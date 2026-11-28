/**
 * video-player — Artplayer 实例创建与销毁
 *
 * createPlayer 组装播放器实例、注册内置引擎插件、绑定统一事件与自定义控件；
 * destroyPlayer 释放实例与全部会话 / 监听器。
 */

import { state } from './state'
import { ctx } from './context'
import { logger } from '@/utils/logger'
import Artplayer from 'artplayer'
import { pluginRegistry, registerBuiltinPlugins } from '@/player-plugins'
import { AUDIO_EXTS, getLocalExt } from '@/services/FormatDetector'
import { playbackStreamHub } from '@/services/PlaybackStreamHub'
import { disposeActiveEngine, disposeAudioPlayer, playViaPlugin } from './engine'
import { closeCurrentSession, cleanupFfmpegPatches } from './session'
import { cleanupLocalEndedDetector } from './local-playback'
import { setupMainAudioIsolation, applyMainVolume } from './audio'
import { getSubtitleStyle, updateSubtitleIndicator } from './subtitle-display'
import { addCustomControls } from './controls'
import { closePopup } from './popup'
import {
  clearSourceTimeout,
  clearStallWatchdog,
  reloadForStall,
  reloadStreamWithFreshToken,
  isStallReloadMode,
  isLiveSegmentedFormat,
  startStallWatchdog,
} from './watchdog'
import { clearAutoSafetyTimer, triggerAutoFallback } from './auto-fallback'
import { stopCurrentPlayback, loadUrl } from './loader'

// ── 画面比例 / 画面翻转选项扩展 ──
// Artplayer 内置的 ASPECT_RATIO / FLIP 为静态常量，设置面板渲染时从 constructor 读取，
// 因此必须在实例创建前覆写。aspectRatio 的 setter 已支持任意 "w:h"（内部 split(":")
// 后按容器宽高比计算 video 宽高），flip 则通过容器 data-flip 属性 + CSS transform 生效。
const EXTENDED_ASPECT_RATIO = [
  'default',
  '4:3',
  '16:11',
  '16:9',
  '21:9',
  '9:16',
]

const EXTENDED_FLIP = ['normal', 'horizontal', 'vertical', 'rotate90', 'rotate270']

// flip 值经 i18n 首字母大写后作为翻译 key（rotate90 → Rotate90），
// 内置语言包无该 key，需在实例创建前通过 option.i18n 注入中文翻译。
const EXTENDED_FLIP_I18N: Record<string, string> = {
  Rotate90: '90°',
  Rotate270: '270°',
}

// 90°/270° 旋转：CSS 静态 transform 会让画面因宽高互换而被容器裁剪，需按容器宽高比
// 动态缩放（contain）。监听 flip 事件与窗口 resize，在 rotate90/rotate270 时写入内联
// transform，其余模式清除内联、交由 Artplayer 内置 CSS（horizontal/vertical）生效。
function setupFlipRotateHandler(): void {
  if (!state.art) return
  const video = state.art.video as HTMLVideoElement
  const $player = state.art.template.$player as HTMLElement

  // flip 值 → 旋转角度；其余模式走 Artplayer 内置 CSS，不在此处理。
  const ROTATE_DEG: Record<string, number> = { rotate90: 90, rotate270: 270 }

  const applyRotate = (deg: number) => {
    const w = $player.clientWidth
    const h = $player.clientHeight
    if (w <= 0 || h <= 0) return
    // 旋转后画面宽高互换，取 min(宽/高, 高/宽) 保证完整居中显示（contain）。
    const s = Math.min(w / h, h / w)
    video.style.transform = `rotate(${deg}deg) scale(${s})`
  }
  const clearRotate = () => {
    video.style.transform = ''
  }

  state.art.on('flip', (flip: string) => {
    const deg = ROTATE_DEG[flip]
    if (deg) applyRotate(deg)
    else clearRotate()
  })

  const onResize = () => {
    if (!state.art) return
    const deg = ROTATE_DEG[state.art.flip]
    if (deg) applyRotate(deg)
  }
  window.addEventListener('resize', onResize)

  state._flipRotateCleanup = () => {
    window.removeEventListener('resize', onResize)
    clearRotate()
  }
}

// ── 创建 Artplayer 实例 ──

async function createPlayer(): Promise<void> {
  if (!ctx.playerEl.value) return
  await destroyPlayer()
  Artplayer.CONTROL_HIDE_TIME = 3000

  // 注册内置播放引擎插件（幂等），并输出能力报告，便于定位引擎可用性与路由决策。
  registerBuiltinPlugins()
  const capabilityReport = pluginRegistry.report()
  logger.info(
    `[VideoPlayer] 播放引擎插件体系就绪: ${capabilityReport
      .map((c) => `${c.id}=${c.available ? '可用' : '不可用'}`)
      .join(' ')}`,
  )

  const playerOptions: Record<string, unknown> = {
    container: ctx.playerEl.value as HTMLDivElement,
    autoplay: true,
    autoSize: false,
    autoMini: false,
    loop: false,
    flip: true,
    playbackRate: true,
    aspectRatio: true,
    setting: true,
    hotkey: true,
    pip: true,
    mutex: true,
    backdrop: true,
    fullscreen: true,
    fullscreenWeb: true,
    screenshot: false,
    miniProgressBar: false,
    playsInline: true,
    fastForward: true,
    autoOrientation: true,
    airplay: false,
    theme: '#4fc3f7',
    lang: 'zh-cn',
    // 补充扩展翻转选项的中文翻译（rotate180 → 旋转180°）。菜单 html 在实例构造期即
    // 用 i18n.get 求值，故必须通过 option.i18n 在 new 之前注入，而非创建后 update。
    i18n: { 'zh-cn': EXTENDED_FLIP_I18N },
    subtitle: {
      type: 'vtt',
      style: getSubtitleStyle(),
    },
    moreVideoAttr: {
      preload: 'auto',
      // 注意：用驼峰 crossOrigin（HTMLMediaElement 的 IDL 属性名是 crossOrigin，
      // 全小写 crossorigin 只对 setAttribute 生效、对属性赋值无效）。
      crossOrigin: 'anonymous',
    },
    customType: {
      // 统一路由：所有格式的拉流 / 协议解析均由 pluginRegistry.resolve() 自动选择引擎，
      // 播放器层仅声明「目标格式」与「是否直播流」，不再硬编码任何引擎实现。
      m3u8(video: HTMLVideoElement, url: string) {
        if (!url) return
        logger.info(`[VideoPlayer] ${ctx.store.decodeMode}: HLS → hls.js MSE 解封装`)
        playViaPlugin(video, url, 'm3u8', state.currentIsLive)
      },
      mp4(video: HTMLVideoElement, url: string) {
        if (!url) return
        const isAudio = AUDIO_EXTS.has(getLocalExt(url))
        if (isAudio) {
          logger.info(`[VideoPlayer] ${ctx.store.decodeMode}: 音频 → Web Audio 软解 (audio)`)
          playViaPlugin(video, url, 'audio', false)
        } else {
          logger.info(`[VideoPlayer] ${ctx.store.decodeMode}: mp4 → 原生播放 (native)`)
          playViaPlugin(video, url, 'mp4', false)
        }
      },
      flv(video: HTMLVideoElement, url: string) {
        if (!url) return
        logger.info(`[VideoPlayer] ${ctx.store.decodeMode}: FLV → mpegts.js MSE 解封装`)
        playViaPlugin(video, url, 'flv', state.currentIsLive)
      },
      ts(video: HTMLVideoElement, url: string) {
        logger.info(`[VideoPlayer] ${ctx.store.decodeMode}: TS → mpegts.js MSE 解封装`)
        playViaPlugin(video, url, 'ts', state.currentIsLive)
      },
      dash(video: HTMLVideoElement, url: string) {
        if (!url) return
        logger.info(`[VideoPlayer] ${ctx.store.decodeMode}: DASH → dash.js MSE 解封装`)
        playViaPlugin(video, url, 'dash', false)
      },
      torrent(video: HTMLVideoElement, url: string) {
        if (!url) return
        logger.info(`[VideoPlayer] ${ctx.store.decodeMode}: torrent → WebTorrent 流式播放`)
        playViaPlugin(video, url, 'torrent', false)
      },
    },
  }

  // 覆写画面比例 / 画面翻转选项（必须在实例创建前覆写静态常量）。
  Artplayer.ASPECT_RATIO = EXTENDED_ASPECT_RATIO
  Artplayer.FLIP = EXTENDED_FLIP

  state.art = new Artplayer(playerOptions as any)
  // 90° 旋转需按容器宽高比动态缩放（纯 CSS 无法表达），实例创建后挂 JS 处理。
  setupFlipRotateHandler()

  // 主界面音频统一接入 PlaybackStreamHub：唯一一条 createMediaElementSource 分支为
  // 「主界面扬声器增益通路 + 悬浮窗镜像音轨通路」，从源头切断主界面音量/静音对
  // 悬浮窗/投屏/录屏/画中画音频的污染（规避 Chromium 对 captureStream 音轨的截断）。
  playbackStreamHub.attachVideoElement(state.art.video as HTMLVideoElement)
  // 拦截 <video>.volume / <video>.muted：逻辑音量落到 store，原生值恒 1 / false。
  setupMainAudioIsolation(state.art.video as HTMLVideoElement)

  // 主界面音量初始化：Artplayer 创建后立刻应用 store 的音量 / 静音。
  applyMainVolume()

  // 关键：必须在任何 src 加载前把 CORS 授权写到 <video> 上。
  ;(state.art.video as HTMLVideoElement).crossOrigin = 'anonymous'
  ;(state.art.video as HTMLVideoElement).setAttribute('crossorigin', 'anonymous')

  // ── 统一控制栏显示/隐藏逻辑 ──
  {
    const $player = state.art.template.$player as HTMLElement
    const CONTROL_HIDE_DELAY = 3000
    let inBarZone = false
    let hideTimer: ReturnType<typeof setTimeout> | null = null

    // 控制栏弹出的小控件浮层（音量面板 / 设置面板）同样视为「在控制区」：
    // 否则鼠标移到浮层上（超出底部 25% 判定区）会误触发自动隐藏，导致音量无法正常拖动。
    const isOverFloatingPanel = (e: MouseEvent): boolean => {
      // 设置面板：隐藏时 display:none（0×0），天然排除隐藏态；显示时（.art-setting-show）按区域判定
      const settings = $player.querySelector<HTMLElement>('.art-settings')
      if (settings) {
        const r = settings.getBoundingClientRect()
        if (r.width > 0 && r.height > 0 &&
          e.clientX >= r.left && e.clientX <= r.right &&
          e.clientY >= r.top && e.clientY <= r.bottom) {
          return true
        }
      }
      // 音量面板：始终 display:flex（仅 opacity / pointer-events 切换），
      // 用 pointer-events 判断可见态，避免透明隐藏态仍占位被误判为控制区
      const volume = $player.querySelector<HTMLElement>('.art-volume-panel')
      if (volume && getComputedStyle(volume).pointerEvents === 'auto') {
        const r = volume.getBoundingClientRect()
        if (r.width > 0 && r.height > 0 &&
          e.clientX >= r.left && e.clientX <= r.right &&
          e.clientY >= r.top && e.clientY <= r.bottom) {
          return true
        }
      }
      return false
    }

    const isOverBar = (e: MouseEvent): boolean => {
      const rect = $player.getBoundingClientRect()
      if (rect.height <= 0) return false
      // 控制栏显示区域：底部约 25% 高度，且不超过 110px（覆盖控制条 + 进度条）
      const zoneHeight = Math.min(rect.height * 0.25, 110)
      if (rect.bottom - e.clientY <= zoneHeight) return true
      // 弹出的小控件浮层（音量面板 / 设置面板）同样保持控制栏可见
      return isOverFloatingPanel(e)
    }

    const setBar = (show: boolean) => {
      if (state.art && state.art.controls) state.art.controls.show = show
    }

    const clearHideTimer = () => {
      if (hideTimer) { clearTimeout(hideTimer); hideTimer = null }
    }

    const scheduleHide = () => {
      if (hideTimer) clearTimeout(hideTimer)
      hideTimer = setTimeout(() => {
        hideTimer = null
        setBar(false)
      }, CONTROL_HIDE_DELAY)
    }

    const syncBar = () => {
      setBar(inBarZone || !!hideTimer)
    }

    const onPlayerMouseMove = (e: MouseEvent) => {
      const inZone = isOverBar(e)
      if (inZone) {
        inBarZone = true
        clearHideTimer()
      } else if (inBarZone) {
        inBarZone = false
        scheduleHide()
      }
      syncBar()
    }

    const onPlayerClick = (e: MouseEvent) => {
      if (isOverBar(e)) {
        inBarZone = true
        clearHideTimer()
      } else {
        inBarZone = false
        clearHideTimer()
      }
      syncBar()
    }

    const onPlayerMouseLeave = () => {
      if (inBarZone) {
        inBarZone = false
        scheduleHide()
      }
      syncBar()
    }

    const onDocMouseOut = (e: MouseEvent) => {
      if (!e.relatedTarget) {
        if (inBarZone) {
          inBarZone = false
          scheduleHide()
        }
        syncBar()
      }
    }

    const onWindowBlur = () => {
      if (inBarZone) {
        inBarZone = false
        scheduleHide()
      }
      syncBar()
    }

    $player.addEventListener('mousemove', onPlayerMouseMove)
    $player.addEventListener('click', onPlayerClick)
    $player.addEventListener('mouseleave', onPlayerMouseLeave)
    document.addEventListener('mouseout', onDocMouseOut)
    window.addEventListener('blur', onWindowBlur)

    state._controlsLeaveCleanup = () => {
      $player.removeEventListener('mousemove', onPlayerMouseMove)
      $player.removeEventListener('click', onPlayerClick)
      $player.removeEventListener('mouseleave', onPlayerMouseLeave)
      document.removeEventListener('mouseout', onDocMouseOut)
      window.removeEventListener('blur', onWindowBlur)
      clearHideTimer()
    }
  }

  if (!ctx.props.url) {
    state.art.loading.show = false
    state.art.on('loading', (loadingState: boolean) => {
      if (loadingState && !ctx.props.url) {
        state.art!.loading.show = false
      }
    })
  }

  addCustomControls()

  state.art.on('ready', () => {
    clearSourceTimeout()
    state.loadRetries = 0
    state.loadGenerationId++
    state.confirmedFormat = state.currentFormat
    // 回写当前线路确认的媒体格式到「最后播放」记忆，供启动恢复时回填，
    // 避免无后缀网关 URL 重新探测导致用错播放引擎。
    ctx.store.recordPlaybackFormat(state.currentFormat)
    updateSubtitleIndicator()
  })
  // 每次媒体源加载完成都重新发布 <video> 的捕获流（video:loadedmetadata 每次切源都会触发）。
  state.art.on('video:loadedmetadata', () => { playbackStreamHub.publishVideoElement(state.art?.video as HTMLVideoElement | null) })
  state.art.on('play', () => { clearSourceTimeout(); clearStallWatchdog(); clearAutoSafetyTimer(); state.hasEverPlayed = true; ctx.emit('playing') })
  state.art.on('pause', () => { if (!state.art?.playing) ctx.emit('pause') })
  state.art.on('ended', () => {
    if (state._localEndedFired) return
    if (ctx.store.activePlayMode === 'local') { state._localEndedFired = true }
    const video = state.art?.video as HTMLVideoElement | null
    if (video && !state.hasEverPlayed && video.duration < 2 && ctx.store.decodeMode === 'ffmpeg') {
      logger.warn('[VideoPlayer] global ended ignored (FFmpeg premature end, duration < 2s, not yet played)')
      return
    }
    // 在线直播流（分片格式 m3u8/flv/ts）被上游截断（短流）后以 ended「干净结束」：
    // 这是直播断流而非长视频播完，应自动重连/切源；mp4/dash/torrent 等点播（网盘影视流）
    // 播完即停是正常行为，继续走 ctx.emit('ended') 交由上层处理。
    if (ctx.store.activePlayMode !== 'local' && isStallReloadMode() && isLiveSegmentedFormat(state.currentFormat) && state.currentIsLive) {
      reloadForStall('live stream ended (short stream reconnect)')
      return
    }
    logger.info('[VideoPlayer] art ended')
    ctx.emit('ended')
  })

  state.art.on('error', (_ev?: unknown, reconnectCount?: number) => {
    if (state._errorRetryTimer) { clearTimeout(state._errorRetryTimer); state._errorRetryTimer = null }

    // 记录真实的 <video> 原生错误：Artplayer 的 error 事件源于 video:error（原生视频元素 error），
    // 而不是 hls.js 插件错误。此前的日志只打印「playback error」，丢失了 MediaError.code，
    // 导致「有缓冲仍卡顿 → 重连」的根因无法区分：解码失败(3) / 网络(2) / 源不支持(4) / 中止(1)。
    const video = state.art?.video as HTMLVideoElement | null
    const mediaError = video?.error ?? null
    let bufferedDesc = ''
    try {
      if (video && video.buffered.length > 0) {
        bufferedDesc = Array.from({ length: video.buffered.length }, (_, i) =>
          `${video.buffered.start(i).toFixed(1)}~${video.buffered.end(i).toFixed(1)}`,
        ).join(',')
      }
    } catch (_) { /* buffered 读取失败不影响诊断 */ }
    logger.warn(
      `[VideoPlayer] art error: code=${mediaError?.code ?? 'n/a'} message=${mediaError?.message ?? 'n/a'} ` +
      `readyState=${video?.readyState ?? 'n/a'} currentTime=${video ? video.currentTime.toFixed(1) : 'n/a'} ` +
      `duration=${video ? (Number.isFinite(video.duration) ? video.duration.toFixed(1) : String(video.duration)) : 'n/a'} ` +
      `buffered=[${bufferedDesc}] hasEverPlayed=${state.hasEverPlayed} artReconnectCount=${reconnectCount ?? 'n/a'}`,
    )

    if (state.hasEverPlayed && state.lastLoadUrl) {
      const delay = 3000
      logger.warn(`[VideoPlayer] playback error, reconnecting in ${delay}ms`)
      const capturedGenId = state.loadGenerationId
      state._errorRetryTimer = setTimeout(() => {
        state._errorRetryTimer = null
        if (capturedGenId !== state.loadGenerationId) return
        // 播放中断后重连：视频流解析模式优先重新解析获取全新 token。
        void reloadStreamWithFreshToken('playback error (reconnect)')
      }, delay)
      return
    }

    if (ctx.store.decodeMode === 'auto' && !state.hasEverPlayed && state._autoFallbackUrl) {
      logger.warn('[VideoPlayer] auto: error before play, 触发回退链')
      triggerAutoFallback().catch(() => {})
      return
    }

    state.loadRetries++
    if (state.loadRetries <= state.maxLoadRetries && state.lastLoadUrl) {
      const delay = Math.min(500 * Math.pow(2, state.loadRetries - 1), 5000)
      logger.warn(`[VideoPlayer] error, retry ${state.loadRetries}/${state.maxLoadRetries} in ${delay}ms`)
      const retryUrl = state.lastLoadUrl
      const retryHeaders = { ...state.lastLoadHeaders }
      const capturedGenId = state.loadGenerationId
      state._errorRetryTimer = setTimeout(() => {
        state._errorRetryTimer = null
        if (capturedGenId !== state.loadGenerationId) return
        loadUrl(retryUrl, retryHeaders)
      }, delay)
      return
    }

    clearSourceTimeout()
    stopCurrentPlayback()
    ctx.emit('error')
  })

  if (state.art.video) {
    const video = state.art.video as HTMLVideoElement
    const onWaiting = () => {
      if (!isStallReloadMode()) return
      if (state.hasEverPlayed) startStallWatchdog()
    }
    const onPlaying = () => {
      clearStallWatchdog()
      if (!state.hasEverPlayed) {
        state.hasEverPlayed = true
        clearSourceTimeout()
        ctx.emit('playing')
      }
    }
    const onCanplay = () => {
      clearStallWatchdog()
      clearSourceTimeout()
    }
    const onStalled = () => {
      if (!isStallReloadMode()) return
      if (!state.hasEverPlayed) return
      reloadForStall('stalled (buffer exhausted)')
    }
    video.addEventListener('waiting', onWaiting)
    video.addEventListener('playing', onPlaying)
    video.addEventListener('canplay', onCanplay)
    video.addEventListener('stalled', onStalled)
    state._videoEventListenersCleanup = () => {
      video.removeEventListener('waiting', onWaiting)
      video.removeEventListener('playing', onPlaying)
      video.removeEventListener('canplay', onCanplay)
      video.removeEventListener('stalled', onStalled)
    }
  }

  // 跳转播放同步：用于同步投屏等外部设备。
  state.art.on('video:seeking', () => {
    ctx.emit('seek', state.art?.currentTime ?? 0)
  })
}

// ── 销毁 Artplayer 实例 ──

async function destroyPlayer(): Promise<void> {
  closePopup()
  clearSourceTimeout()
  clearStallWatchdog()
  if (state._errorRetryTimer) { clearTimeout(state._errorRetryTimer); state._errorRetryTimer = null }
  state.loadRetries = 0
  state.loadGenerationId++
  state.hasEverPlayed = false
  state.lastPlayMode = null
  state.controlsAdded = false
  clearAutoSafetyTimer()
  await closeCurrentSession()
  ctx.destroyMirror()
  ctx.destroySubtitle()
  disposeAudioPlayer()
  cleanupLocalEndedDetector()
  cleanupFfmpegPatches()
  if (state._ffmpegStderrCleanup) { state._ffmpegStderrCleanup(); state._ffmpegStderrCleanup = null }
  if (state._mainDebugLogCleanup) { state._mainDebugLogCleanup(); state._mainDebugLogCleanup = null }
  if (state._videoEventListenersCleanup) { state._videoEventListenersCleanup(); state._videoEventListenersCleanup = null }
  if (state._controlsLeaveCleanup) { state._controlsLeaveCleanup(); state._controlsLeaveCleanup = null }
  if (state._flipRotateCleanup) { state._flipRotateCleanup(); state._flipRotateCleanup = null }
  if (state.art) {
    disposeActiveEngine(state.art.video as HTMLVideoElement)
    state.art.destroy()
    state.art = null
  }
  playbackStreamHub.detachVideoElement()
  playbackStreamHub.publishVideoElement(null)
  state.sourceInfoEl = undefined
  state.lastLoadUrl = ''
  state.lastLoadHeaders = {}
}

export { createPlayer, destroyPlayer }