/**
 * video-player — 共享播放器状态单例
 *
 * 原 VideoPlayer.vue 内所有模块级 let 变量统一收敛到本对象，供拆分后的各功能模块
 * 读写。播放器主界面全局仅存在一个实例，模块级单例可安全共享状态。
 */

import type Artplayer from 'artplayer'
import type { SoftwareAudioPlayer } from '@/services/AudioPlayer'
import type { PluginInstance } from '@/player-plugins'
import { StreamSessionManager } from '@/services/StreamSessionManager'
import { NetworkInterceptor } from '@/services/NetworkInterceptor'

// ── 共享常量 ──

export const MAX_RETRIES_PER_LINE = 3
export const AUTO_SAFETY_TIMEOUT_MS = 15000
export const SOURCE_TIMEOUT_MS = 10000
export const STALL_RELOAD_COOLDOWN_MS = 3000
// 距上次停滞重载超过该时长，视为该源已稳定恢复，连续停滞计数归零（防止偶发抖动被累计误切源）
export const STALL_STABLE_RESET_MS = 60000
// 本地多源（locallive）模式下，连续停滞重载达到该次数后自动切换下一个备用源
export const STALL_RELOAD_SWITCH_THRESHOLD = 2
// 连续 fragParsingError（分片解析失败）达到该次数且期间无一个分片成功缓冲时，
// 判定为坏源并触发整流重载（locallive 模式下连续触发会切换下一个备用源）。
export const FRAG_PARSE_ERROR_BREAK_THRESHOLD = 5

// ── 会话管理服务（跨模块共用，只实例化一次） ──

export const sessionManager = new StreamSessionManager()
export const networkInterceptor = new NetworkInterceptor()

type CleanupFn = (() => void) | null
type TimerHandle = ReturnType<typeof setTimeout> | null

export interface PlayerState {
  art: Artplayer | null
  sourceInfoEl: HTMLElement | undefined
  controlsAdded: boolean
  loadRetries: number
  maxLoadRetries: number
  lastLoadUrl: string
  lastLoadHeaders: Record<string, string>
  loadGenerationId: number
  _playLocalFileGen: number
  lastPlayMode: 'local' | 'channel' | 'sniffer' | 'locallive' | null
  lastDecodeMode: string | null
  _stallWatchdog: TimerHandle
  _lastStallReloadAt: number
  _stallReloadCount: number
  _fragParseErrorCount: number
  _autoSafetyTimer: TimerHandle
  _autoFallbackUrl: string | null
  _autoFallbackHeaders: Record<string, string> | null
  _autoFallbackGenId: number
  _autoFallbackRunning: Promise<boolean> | null
  confirmedFormat: string | null
  currentFormat: string
  // 当前实际播放地址（本地代理地址 127.0.0.1/session/xxx/stream，或直连 CDN 地址）。
  // 切换解码模式时复用此地址重建引擎，绝不重新解析/清缓存/重建代理会话（避免重新换 token 触发风控）。
  currentPlayUrl: string
  // 当前源的最终容器格式（finalFormat，如 m3u8/ts/flv/mp4），复用代理地址重建引擎时跳过格式探测。
  currentPlayFormat: string
  // 当前源的原始 URL 小写路径（代理改写后原始扩展会丢失，音频/原生解码判断需要它）。
  currentSourcePath: string
  // 当前源的原始 URL 扩展名（如 mp3/m3u8/mp4），音频流判断依赖它。
  currentSourceExt: string
  // 当前播放源是否为直播流：false 时点播流（flv/ts/mp4/dash/torrent）启用正常时间跳转与有限时长
  currentIsLive: boolean
  hasEverPlayed: boolean
  sourceTimeout: TimerHandle
  audioPlayer: SoftwareAudioPlayer | null
  activeEngineInstance: PluginInstance | null
  lastAudioVolume: number
  lastAudioMuted: boolean
  _ffmpegDurationCleanup: CleanupFn
  _ffmpegSeekOffset: number
  _ffmpegSeekCleanup: CleanupFn
  _ffmpegCurrentTimeCleanup: CleanupFn
  _ffmpegSeeking: boolean
  _ffmpegSuppressNextSeek: boolean
  _ffmpegSuppressSeekTimer: TimerHandle
  _ffmpegUserSeekTarget: number
  _ffmpegRestartScheduler: ((target: number) => void) | null
  _ffmpegQueuedSeek: number
  _ffmpegOptimisticTarget: number
  _localEndedDetectorCleanup: CleanupFn
  _localEndedFired: boolean
  _videoEventListenersCleanup: CleanupFn
  _controlsLeaveCleanup: CleanupFn
  _flipRotateCleanup: CleanupFn
  _errorRetryTimer: TimerHandle
  _ffmpegStderrCleanup: CleanupFn
  _mainDebugLogCleanup: CleanupFn
  activePopup: HTMLDivElement | null
  activePopupAnchor: HTMLElement | null
}

export const state: PlayerState = {
  art: null,
  sourceInfoEl: undefined,
  controlsAdded: false,
  loadRetries: 0,
  maxLoadRetries: 0,
  lastLoadUrl: '',
  lastLoadHeaders: {},
  loadGenerationId: 0,
  _playLocalFileGen: 0,
  lastPlayMode: null,
  lastDecodeMode: null,
  _stallWatchdog: null,
  _lastStallReloadAt: 0,
  _stallReloadCount: 0,
  _fragParseErrorCount: 0,
  _autoSafetyTimer: null,
  _autoFallbackUrl: null,
  _autoFallbackHeaders: null,
  _autoFallbackGenId: 0,
  _autoFallbackRunning: null,
  confirmedFormat: null,
  currentFormat: '',
  currentPlayUrl: '',
  currentPlayFormat: '',
  currentSourcePath: '',
  currentSourceExt: '',
  currentIsLive: false,
  hasEverPlayed: false,
  sourceTimeout: null,
  audioPlayer: null,
  activeEngineInstance: null,
  lastAudioVolume: 0.8,
  lastAudioMuted: false,
  _ffmpegDurationCleanup: null,
  _ffmpegSeekOffset: 0,
  _ffmpegSeekCleanup: null,
  _ffmpegCurrentTimeCleanup: null,
  _ffmpegSeeking: false,
  _ffmpegSuppressNextSeek: false,
  _ffmpegSuppressSeekTimer: null,
  _ffmpegUserSeekTarget: 0,
  _ffmpegRestartScheduler: null,
  _ffmpegQueuedSeek: 0,
  _ffmpegOptimisticTarget: 0,
  _localEndedDetectorCleanup: null,
  _localEndedFired: false,
  _videoEventListenersCleanup: null,
  _controlsLeaveCleanup: null,
  _flipRotateCleanup: null,
  _errorRetryTimer: null,
  _ffmpegStderrCleanup: null,
  _mainDebugLogCleanup: null,
  activePopup: null,
  activePopupAnchor: null,
}