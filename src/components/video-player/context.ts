/**
 * video-player — 组件上下文
 *
 * 存放只能在组件 setup 作用域内获得的依赖（props / emit / store / playerEl /
 * 字幕 / 悬浮窗等），由 useVideoPlayer 在初始化时填充，拆分后的各功能模块
 * 通过 ctx 统一访问，避免在模块间层层透传参数。
 */

import type { ComputedRef, Ref } from 'vue'
import { useAppStore } from '@/store'
import type { VideoPlayerProps, VideoPlayerEmits } from './types'

export interface MirrorControlHandler {
  togglePlay: () => void
  closeFloat: () => void
}

export interface PlayerContext {
  props: VideoPlayerProps
  emit: VideoPlayerEmits
  store: ReturnType<typeof useAppStore>
  playerEl: Ref<HTMLElement | null>
  isExternalPlay: ComputedRef<boolean>
  subtitleEnabled: Ref<boolean>
  subtitleVttUrl: Ref<string | null>
  toggleSubtitle: () => void
  destroySubtitle: () => void
  openFloatWindow: (art?: unknown) => Promise<void>
  closeFloatWindow: () => Promise<void>
  setControlHandler: (handler: MirrorControlHandler) => void
  destroyMirror: () => void
}

export const ctx: PlayerContext = {} as PlayerContext