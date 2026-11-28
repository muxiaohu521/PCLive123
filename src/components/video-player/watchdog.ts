/**
 * video-player — 超时 / 看门狗
 *
 * 源切换超时、停滞（stall）检测与统一重载入口。视频流解析模式的播放地址
 * 多为一次性 token，重载前会优先重新解析获取全新地址。
 */

import { state, STALL_RELOAD_COOLDOWN_MS, STALL_STABLE_RESET_MS, STALL_RELOAD_SWITCH_THRESHOLD, SOURCE_TIMEOUT_MS } from './state'
import { ctx } from './context'
import { logger } from '@/utils/logger'
import { loadUrl } from './loader'

export function clearSourceTimeout(): void {
  if (state.sourceTimeout !== null) {
    clearTimeout(state.sourceTimeout)
    state.sourceTimeout = null
  }
}

export function clearStallWatchdog(): void {
  if (state._stallWatchdog !== null) {
    clearTimeout(state._stallWatchdog)
    state._stallWatchdog = null
  }
}

export function isHlsBufferStallError(details: string): boolean {
  return details === 'bufferStalledError' || details === 'bufferSeekOverHole' || details === 'bufferNudgeOnStall'
}

// 一次性 token 过期后 CDN 对请求返回 401/403/410，hls.js 上报 networkError
// （fragLoadError/levelLoadError/manifestLoadError）。这类错误不会触发 mediaError 缓冲分支，
// 必须单独识别：只有明确的鉴权/过期状态码才触发重载，避免把瞬时网络抖动误判为 token 过期。
export function isHlsTokenExpiredNetworkError(data: any): boolean {
  if (!data || data.type !== 'networkError') return false
  const code = data.response && data.response.code
  if (code !== 401 && code !== 403 && code !== 410) return false
  // 分片级加载失败（fragLoadError）≠ token 过期：直播 m3u8 分片随窗口滚动，
  // 滑出窗口的旧分片会被 CDN 及时清理，请求瞬间 403。hls.js 会自行跳过坏分片、
  // 刷新清单后继续播放，无需整流重载；若误判为 token 过期整流重载，重载后清单仍
  // 引用同一坏分片 → 再次 403 → 无限重载死循环、播放反复重启。
  // 仅清单/级别加载失败（manifestLoadError/levelLoadError）才代表清单 token 真正过期。
  if (data.details === 'fragLoadError') return false
  return true
}

// `<video>` 元素的 waiting/stalled 事件仅当 video 元素自身直连网络源（auto/hardware
// 的 hls.js / mpegts.js / 原生播放）时才具有「停滞检测」意义。
// 软解/外置 FFmpeg 由 video 元素读取本地转码流、FFmpeg 内部自行重连；MPV/VLC 则完全
// 脱离 video 元素。这些模式下 waiting/stalled 多为启动期/分离期的假信号，若据此触发
// reloadForStall 会把 FFmpeg/MPV/VLC 会话杀掉重开，形成无限重载循环。
export function isStallReloadMode(): boolean {
  return ctx.store.decodeMode === 'auto' || ctx.store.decodeMode === 'hardware'
}

// 在线直播流的分片（segmented）格式：m3u8 / flv / ts。
// 这类流被上游截断（短流）时，mpegts.js/hls.js 会对 MediaSource 调 endOfStream()，
// 最终以 <video> 的 ended 事件「干净结束」收场（而非 error / stalled / waiting）。
// 只有这些格式才需要在 ended 后自动重连；mp4 / dash / torrent / audio 属于点播/长视频
// （网盘影视流等），播完即停是正常行为，不应触发重连。
const LIVE_SEGMENTED_FORMATS = new Set<string>(['m3u8', 'flv', 'ts'])

export function isLiveSegmentedFormat(format: string | null | undefined): boolean {
  return !!format && LIVE_SEGMENTED_FORMATS.has(format)
}

export function reloadForStall(reason: string): void {
  // 不再要求 hasEverPlayed：缓冲空洞/停滞（bufferSeekOverHole / bufferStalledError）
  // 常发生在直播边缘缺口，首帧前后都可能出现；此前的门槛会把这些情况全部漏掉。
  // 3 秒冷却仍会防止短时间内重复重载；waiting/stalled 监听层仍各自保留 hasEverPlayed 门槛。
  if (!state.lastLoadUrl) return
  if (ctx.store.activePlayMode === 'local') return
  const now = Date.now()
  const elapsed = now - state._lastStallReloadAt
  if (elapsed < STALL_RELOAD_COOLDOWN_MS) return

  // 距上次停滞重载已超过稳定时长，说明该源已稳定播放过一段，连续停滞被打断，计数归零，
  // 避免「偶发抖动 + 长时间稳定 + 偶发抖动」被累计成连续停滞而误切源。
  if (elapsed > STALL_STABLE_RESET_MS) state._stallReloadCount = 0

  // 本地多源（locallive）模式：坏源反复停滞时 reload 同一地址没有意义（直播源问题不会因
  // 重连消失），连续停滞达到阈值后自动切换到下一个备用源，打破「停滞 → 5 秒重载 → 又停滞」
  // 的无限循环。
  if (ctx.store.activePlayMode === 'locallive' && ctx.props.info.sourceNum > 1) {
    state._stallReloadCount++
    if (state._stallReloadCount >= STALL_RELOAD_SWITCH_THRESHOLD) {
      state._stallReloadCount = 0
      state._lastStallReloadAt = now
      logger.warn(`[VideoPlayer] ${reason}, switching to next source (locallive)`)
      ctx.emit('sourceTimeout')
      return
    }
  }

  state._lastStallReloadAt = now
  logger.warn(`[VideoPlayer] ${reason}, reloading stream`)
  void reloadStreamWithFreshToken(reason)
}

// 缓冲耗尽 / 卡住 / 播放中断后的统一重载入口。
// 视频流解析模式（官网直播源、央视频 CDN 等）的播放地址多为一次性 token，
// 直接重载旧地址会命中过期 token 导致重连失败、反复播放缓存。这里先重新解析拿到
// 全新地址，由 store.refreshSnifferStream 更新 externalPlayInfo + streamRefreshSeq
// 触发 props watch 完成重载；解析失败再回退到旧地址重载。
export async function reloadStreamWithFreshToken(reason: string): Promise<void> {
  const capturedGenId = state.loadGenerationId
  if (ctx.isExternalPlay.value) {
    // 一次性 token 过期（401/403/410）时，token 续签已完全由 Java LocalHttpProxy 内部
    // ManifestUrlRefresher 自动完成（无需 JS 层续签）。这里仅做「重新解析换全新 token 地址」
    // 的兜底：由 store.refreshSnifferStream 更新 externalPlayInfo + streamRefreshSeq
    // 触发 props watch 完成完整重载；解析失败再回退到旧地址重载。
    // 退避重试（网页版 player-api 换票接口偶发抖动），连续多次仍失败才回退重载旧地址。
    for (let attempt = 0; attempt < 3; attempt++) {
      if (capturedGenId !== state.loadGenerationId) return
      try {
        const fresh = await ctx.store.refreshSnifferStream()
        if (capturedGenId !== state.loadGenerationId) return
        if (fresh) return
        logger.warn(`[VideoPlayer] ${reason}: 重新解析未取得新地址 (attempt ${attempt + 1}/3)`)
      } catch (e) {
        logger.warn(`[VideoPlayer] ${reason}: 重新解析异常 (attempt ${attempt + 1}/3): ${e}`)
      }
      if (attempt < 2) {
        await new Promise((r) => setTimeout(r, 500 * (attempt + 1)))
      }
    }
  }
  if (capturedGenId !== state.loadGenerationId) return
  if (state.lastLoadUrl) loadUrl(state.lastLoadUrl, { ...state.lastLoadHeaders })
}

export function startStallWatchdog(): void {
  clearStallWatchdog()
  state._stallWatchdog = setTimeout(() => {
    state._stallWatchdog = null
    reloadForStall('Stall detected (>5s)')
  }, 5000)
}

export function startSourceTimeout(): void {
  clearSourceTimeout()
  if (ctx.props.info.sourceNum <= 1) return
  if (state.hasEverPlayed) return
  state.sourceTimeout = setTimeout(() => {
    state.sourceTimeout = null
    if (state.hasEverPlayed) return
    logger.warn('[VideoPlayer] Source timeout, switching to next source')
    ctx.emit('sourceTimeout')
  }, SOURCE_TIMEOUT_MS)
}