/**
 * MpegtsPlugin — FLV / MPEG-TS 解封装引擎
 *
 * 封装 mpegts.js（flv.js 的分支）：负责 FLV 与 MPEG-TS 容器的解封装，
 * 通过 MediaSource 供 <video> 解码。直播场景默认开启低延迟追帧。
 */

import mpegts from 'mpegts.js'
import { logger } from '@/utils/logger'
import { BasePluginInstance } from '../base'
import type { MediaFormat, PlayContext, PlayerPlugin } from '../types'

class MpegtsPluginInstance extends BasePluginInstance {
  readonly pluginId = 'mpegts'
  readonly kind = 'mse' as const
  private player: any = null
  private video: HTMLVideoElement | null = null

  attach(target: HTMLVideoElement | HTMLElement, context: PlayContext): void {
    if (!(target instanceof HTMLVideoElement)) {
      this.emit('error', new Error('[MpegtsPlugin] target must be an HTMLVideoElement'))
      return
    }
    if (!mpegts.isSupported || !mpegts.isSupported()) {
      this.emit('error', new Error('[MpegtsPlugin] MSE is not supported'))
      return
    }

    this.video = target
    const type = context.format === 'ts' ? 'mpegts' : 'flv'
    const player = mpegts.createPlayer(
      {
        type,
        url: context.url,
        isLive: context.isLive,
        cors: true,
        withCredentials: false,
      },
      {
        enableWorker: true,
        // 本地文件无网络抖动，无需 stash 追帧；在线流开启低延迟追帧（业界标准）。
        enableStashBuffer: context.isLive,
        stashInitialSize: context.isLive ? 2048 : 0,
        isLive: context.isLive,
        liveBufferLatencyChasing: context.isLive,
        liveBufferLatencyChasingOnPaused: false,
        liveBufferLatencyMinRemain: 5,
        liveBufferLatencyMaxLatency: 180,
        liveSync: false,
      },
    )
    this.player = player

    player.on(mpegts.Events.ERROR, (errType: string, errDetail: string) => {
      logger.warn('[MpegtsPlugin] error:', errType, errDetail)
      this.emit('error', errType, errDetail)
    })
    player.on(mpegts.Events.METADATA_ARRIVED, () => this.emit('ready'))
    player.on(mpegts.Events.MEDIA_INFO, (info?: any) => {
      this.emit('canplay', info)
    })

    player.attachMediaElement(target)
    player.load()
  }

  destroy(): void {
    const player = this.player
    this.player = null
    if (player) {
      try { player.detachMediaElement() } catch (_) {}
      try { player.unload() } catch (_) {}
      try { player.destroy() } catch (_) {}
    }
    if (this.video) {
      // 不 removeAttribute('src') + load()：detachMediaElement() 已清理 MediaSource，
      // 再次 load 只会破坏 captureStream 音轨捕获管道，导致切源后悬浮窗无声。
      this.video = null
    }
  }
}

export const mpegtsPlugin: PlayerPlugin = {
  id: 'mpegts',
  name: 'mpegts.js',
  kind: 'mse',
  formats: ['flv', 'ts'],
  priority: 90,
  supportsLive: true,
  usesMse: true,
  packageName: 'mpegts.js',
  description: 'FLV / MPEG-TS 解封装 + MSE',
  isAvailable: () => typeof mpegts !== 'undefined' && !!mpegts.isSupported && mpegts.isSupported(),
  canPlay: (format: MediaFormat) => format === 'flv' || format === 'ts',
  create: () => new MpegtsPluginInstance(),
}