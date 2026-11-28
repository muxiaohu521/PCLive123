/**
 * HlsPlugin — HLS（m3u8）解封装引擎
 *
 * 封装 hls.js：负责 HLS 容器的解封装与 MediaSource 供给，真正的解码由
 * Chromium 调用本机 GPU 硬件解码器完成（硬解）或软件解码器完成（软解）。
 */

import Hls from 'hls.js'
import { logger } from '@/utils/logger'
import { BasePluginInstance } from '../base'
import type { MediaFormat, PlayContext, PlayerPlugin } from '../types'

// hls.js 的缓冲自愈事件：检测到缓冲空洞/停滞后会自行 nudge 跳过或继续加载分片。
// 这些事件 fatal 恒为 false，不应调用 recoverMediaError（那会重置 MediaSource、清空缓冲，
// 反而加剧直播卡顿），也不应由播放器层整流重载。
const BUFFER_SELF_HEAL_DETAILS = new Set(['bufferSeekOverHole', 'bufferStalledError', 'bufferNudgeOnStall'])

// 仅真正的 MSE append 层错误才需要 recoverMediaError 重置 MediaSource。
// fragParsingError（单个分片损坏/为空）由 hls.js 内部跳过该分片继续加载即可，
// 若对它调用 recoverMediaError 会重置 MediaSource、清空缓冲并重新触发 loadedmetadata，
// 进而反复重建 captureStream 管道，坏源下形成「解析失败 → 重置 → 重建 → 再失败」死循环。
const NEED_RECOVER_DETAILS = new Set([
  'bufferAppendError',
  'bufferAppendingError',
  'bufferFullError',
  'bufferAddCodecError',
  'bufferIncompatibleCodecsError',
  'mediaSourceRequiresReset',
])

class HlsPluginInstance extends BasePluginInstance {
  readonly pluginId = 'hls'
  readonly kind = 'mse' as const
  private hls: Hls | null = null
  private video: HTMLVideoElement | null = null
  private isLiveStream = false
  private onEnded: (() => void) | null = null
  private onSeeking: (() => void) | null = null

  attach(target: HTMLVideoElement | HTMLElement, context: PlayContext): void {
    if (!(target instanceof HTMLVideoElement)) {
      this.emit('error', new Error('[HlsPlugin] target must be an HTMLVideoElement'))
      return
    }
    if (!Hls.isSupported()) {
      this.emit('error', new Error('[HlsPlugin] MSE is not supported'))
      return
    }

    this.video = target
    // hls.js 仅承载硬解 / auto 首步（MSE 解封装 + GPU 解码）与本地 m3u8，
    // 软解 / FFmpeg 不经此引擎（由 FFmpeg 进程按业界标准自行缓冲）。
    // 在线流采用 hls.js 官方默认缓冲（30s / 60MB / liveSync 3）；本地文件无网络抖动，仅需极小缓冲。
    const isLocal = !context.isLive
    const hls = new Hls({
      enableWorker: true,
      lowLatencyMode: false,
      maxBufferLength: isLocal ? 5 : 30,
      maxMaxBufferLength: isLocal ? 30 : 600,
      maxBufferSize: (isLocal ? 10 : 60) * 1000 * 1000,
      liveSyncDurationCount: 3,
      // 直播「追帧回正」按需启用：默认 liveMaxLatencyDurationCount=16，让正常直播因网络卡顿
      // 落后 live edge 超过阈值时由 hls.js 自动追帧回实时（synchronizeToLiveEdge）。当用户
      // 手动 seek 回历史时间回看时，在 seeking 事件里临时把 hls.config.liveMaxLatencyDuration
      // 置为 Infinity 禁用追帧，使回看从该位置继续播放、不回正；用户 seek 回 live edge 附近
      // 时再恢复追帧。详见 attach() 里的 onSeeking 处理。
      liveMaxLatencyDurationCount: 16,
      // 央视频等站点走 Java LocalHttpProxy 本地代理（127.0.0.1），清单拉取失败时由代理内部
      // ManifestUrlRefresher 续签（并发去重、无冷却/退避，端口与分片地址跨 token 稳定）。
      // 代理层与浏览器一致：分片单次标准取流、不额外重试，重试完全交给 hls.js。
      // 因此 hls.js 侧保持低频重试（间隔 5 秒、次数 1），避免一个分片失败后高频打上游换票接口；
      // 三级超时抬到 25 秒，覆盖代理侧续签一次所需的耗时。
      manifestLoadingTimeOut: 25000,
      manifestLoadingMaxRetry: 1,
      manifestLoadingRetryDelay: 5000,
      levelLoadingTimeOut: 25000,
      levelLoadingMaxRetry: 1,
      levelLoadingRetryDelay: 5000,
      fragLoadingTimeOut: 25000,
      fragLoadingMaxRetry: 1,
      fragLoadingRetryDelay: 5000,
      xhrSetup: (xhr: XMLHttpRequest) => {
        for (const [k, v] of Object.entries(context.headers)) {
          try { xhr.setRequestHeader(k, v) } catch (_) { /* 忽略禁止头 */ }
        }
      },
    })
    this.hls = hls

    hls.on(Hls.Events.ERROR, (_event, data) => {
      // 缓冲空洞/停滞是 hls.js 直播播放的高频自愈事件，用 debug 级别记录避免刷屏
      if (BUFFER_SELF_HEAL_DETAILS.has(data.details)) {
        logger.debug('[HlsPlugin] error:', data.type, data.details, 'fatal:', data.fatal)
      } else {
        logger.warn('[HlsPlugin] error:', data.type, data.details, 'fatal:', data.fatal)
      }
      // MSE 编解码协商 / append 层错误（央视网 bufferAddCodecError 即此类）必须打印完整上下文：
      // mimeType 是 hls.js 从 TS 推导出的 codec 字符串，error 是 Chromium MSE addSourceBuffer/appendBuffer
      // 抛出的原始异常，二者是定位「解密后的合法流为何仍被 MSE 拒绝」的唯一依据。
      const errData = data as any
      if (
        errData.details === 'bufferAddCodecError' ||
        errData.details === 'bufferIncompatibleCodecsError' ||
        errData.details === 'bufferAppendError' ||
        errData.details === 'bufferAppendingError'
      ) {
        logger.error('[HlsPlugin] mse-negotiation:', JSON.stringify({
          details: errData.details,
          fatal: errData.fatal,
          mimeType: errData.mimeType,
          reason: errData.reason,
          error: errData.error?.message ?? String(errData.error ?? ''),
          sourceBufferName: errData.sourceBufferName,
          parent: errData.parent,
          frag: errData.frag ? { sn: errData.frag.sn, url: errData.frag.url } : undefined,
        }))
      }
      if (!data.fatal) {
        // 只有真正的 MSE append 层错误才需要 reset 恢复；缓冲空洞/停滞与分片解析失败
        // 都由 hls.js 内部自行跳过/继续加载，recoverMediaError 只会清空缓冲并触发
        // loadedmetadata 重建 captureStream 管道，加剧卡顿甚至形成死循环。
        if (NEED_RECOVER_DETAILS.has(data.details)) {
          try { hls.recoverMediaError() } catch (_) { /* 恢复失败则等待下次事件 */ }
        }
        // 非致命错误统一上抛（携带完整 data），交由播放器层识别 buffer 停滞 / token 过期等策略
        this.emit('error', data)
        return
      }
      // 致命错误：上抛 fatal 交由播放器层统一判定（auto 回退 / 其他模式禁止降级）
      this.emit('fatal', data)
    })
    hls.on(Hls.Events.LEVEL_LOADED, (_event, data) => {
      try {
        const details = (data && (data as any).details) as any
        if (details && typeof details.live === 'boolean') this.isLiveStream = details.live
      } catch (_) { /* 仅用于直播判定 */ }
    })
    hls.on(Hls.Events.MANIFEST_PARSED, () => {
      this.emit('ready')
    })
    hls.on(Hls.Events.FRAG_BUFFERED, (_event, data) => {
      this.emit('canplay')
      // 分片已缓冲 → 上报「分片播放完毕」事件（携带分片 URL 与序列号）。
      // 播放器层仅在直播流时据此清理代理层已播放分片的预取缓存；点播流忽略，
      // 以保留预取缓存支持时间线回跳回看。
      const frag = (data && (data as any).frag) as any
      if (frag) {
        this.emit('segmentPlayed', {
          url: typeof frag.url === 'string' ? frag.url : '',
          sn: typeof frag.sn === 'number' ? frag.sn : -1,
        })
      }
    })

    hls.attachMedia(target)
    hls.loadSource(context.url)

    // 直播流 ended 属于异常（缓冲耗尽/刷新失败），不应销毁实例；点播流 ended 上抛给播放器层。
    this.onEnded = () => {
      if (this.isLiveStream) {
        logger.warn('[HlsPlugin] live HLS ended, attempting to recover instead of destroy')
        try { hls.startLoad() } catch (_) { /* */ }
        try { target.play().catch(() => {}) } catch (_) { /* */ }
        target.addEventListener('ended', this.onEnded!, { once: true })
        return
      }
      try { hls.stopLoad() } catch (_) { /* */ }
      this.emit('ended')
    }
    target.addEventListener('ended', this.onEnded, { once: true })

    // 回看 vs 追帧的精细区分：用户「手动 seek」回历史时间后不回正，正常直播「卡顿落后」仍自动追帧。
    // hls.js 的追帧唯一入口是 synchronizeToLiveEdge，它只在播放列表刷新（LEVEL_UPDATED）时触发，
    // 判据是 currentTime < liveEdge - maxLatency。这里在 seeking 事件里动态切换 maxLatency：
    //  - 手动 seek 到 liveSyncPosition 之前（历史回看）→ liveMaxLatencyDuration=Infinity 禁用追帧；
    //  - 手动 seek 回 liveSyncPosition 之后（接近实时）→ 恢复 undefined，回落到默认 16 个分片。
    // seeking 由 hls.js 追帧自己触发时 currentTime≈liveSyncPosition，会走恢复分支，无副作用。
    this.onSeeking = () => {
      const cur = this.hls
      const media = this.video
      if (!cur || !media) return
      const liveSync = cur.liveSyncPosition
      if (liveSync == null) return // 点播流 / 清单未就绪，无需处理
      if (media.currentTime < liveSync) {
        cur.config.liveMaxLatencyDuration = Infinity
      } else {
        cur.config.liveMaxLatencyDuration = undefined
      }
    }
    target.addEventListener('seeking', this.onSeeking)
  }

  destroy(): void {
    const hls = this.hls
    this.hls = null
    if (this.video) {
      if (this.onEnded) this.video.removeEventListener('ended', this.onEnded)
      if (this.onSeeking) this.video.removeEventListener('seeking', this.onSeeking)
    }
    this.onEnded = null
    this.onSeeking = null
    if (hls) {
      try { hls.stopLoad() } catch (_) {}
      try { hls.detachMedia() } catch (_) {}
      try { hls.destroy() } catch (_) {}
    }
    if (this.video) {
      // 不 removeAttribute('src') + load()：hls.detachMedia() 已清理 MediaSource，
      // 再次 load 只会破坏 captureStream 音轨捕获管道，导致切源后悬浮窗无声。
      this.video = null
    }
  }
}

export const hlsPlugin: PlayerPlugin = {
  id: 'hls',
  name: 'hls.js',
  kind: 'mse',
  formats: ['m3u8'],
  priority: 90,
  supportsLive: true,
  usesMse: true,
  packageName: 'hls.js',
  description: 'HLS（m3u8）解封装 + MSE',
  isAvailable: () => typeof Hls !== 'undefined' && Hls.isSupported(),
  canPlay: (format: MediaFormat) => format === 'm3u8',
  create: () => new HlsPluginInstance(),
}