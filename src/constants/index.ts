export const STORAGE_KEYS = {
  SOURCES: 'pclive_sources',
  CURRENT_SOURCE: 'pclive_current_source',
  CHANNEL_STATE: 'pclive_channel_state',
  VOLUME: 'pclive_volume',
  FLOAT_AUDIO: 'pclive_float_audio',
  SOURCE_STATS: 'pclive_source_stats',
  DECODE_MODE: 'pclive_decode_mode',
  FFMPEG_PATH: 'pclive_ffmpeg_path',
  MPV_PATH: 'pclive_mpv_path',
  VLC_PATH: 'pclive_vlc_path',
  LOCAL_VIDEOS: 'pclive_local_videos',
  LOCAL_VIDEO_BRANCHES: 'pclive_local_video_branches',
  LOCAL_VIDEO_ACTIVE_BRANCH: 'pclive_local_video_active_branch',
  LOCAL_PLAY_MODE: 'pclive_local_play_mode',
  SHORTCUTS: 'pclive_shortcuts',
  CAST_QUALITY: 'pclive_cast_quality',
  CAST_FORMAT: 'pclive_cast_format',
  CAST_MODE: 'pclive_cast_mode',
  CAST_ADB_PATH: 'pclive_cast_adb_path',
  RECORDING_QUALITY: 'pclive_recording_quality',
  RECORDING_OUTPUT_PATH: 'pclive_recording_output_path',
  DOWNLOAD_OUTPUT_DIR: 'pclive_download_output_dir',
  DOWNLOAD_CLEANUP_MODE: 'pclive_download_cleanup_mode',
  DOWNLOAD_MAX_CONCURRENT: 'pclive_download_max_concurrent',
  // 六个模块各自记忆的最后选中状态（切换模块时保存，切回时恢复）
  MODULE_STATES: 'pclive_module_states',
  // 程序退出/启动时记忆的最后一次播放内容（频道+线路+播放时间）
  LAST_PLAY: 'pclive_last_play',
} as const

export function isElectron(): boolean {
  return typeof window !== 'undefined' && window.electronAPI !== undefined
}

export function hasElectronAPI(): boolean {
  return typeof window !== 'undefined' && window.electronAPI !== undefined
    && typeof window.electronAPI.getSources === 'function'
    && typeof window.electronAPI.saveSources === 'function'
}

export const SUPPORTED_VIDEO_EXTENSIONS = [
  '.mp4', '.mkv', '.avi', '.mov', '.wmv', '.flv',
  '.webm', '.m4v', '.ts', '.mts', '.m2ts', '.ogv',
  '.3gp', '.3g2', '.asf', '.vob', '.rmvb', '.divx',
  '.mp3', '.m4a', '.aac', '.wav', '.flac', '.opus',
  '.wma', '.ape', '.alac', '.aiff', '.aif', '.ogg',
  '.oga', '.amr', '.awb', '.ac3', '.eac3', '.dts', '.dtshd', '.pcm', '.lpcm', '.spx',
] as const

export const PLAY_MODES = {
  SINGLE_LOOP: 'single_loop',
  SEQUENTIAL: 'sequential',
  RANDOM: 'random',
} as const

export type PlayMode = typeof PLAY_MODES[keyof typeof PLAY_MODES]

export const PLAY_MODE_LABELS: Record<PlayMode, string> = {
  single_loop: '单曲循环',
  sequential: '顺序播放',
  random: '随机播放',
}

export function filePathToUrl(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/')
  const drivePrefix = /^([A-Za-z]):/i
  let pathPart = normalized.replace(drivePrefix, (_, letter) => `/${letter}:`)
  if (!pathPart.startsWith('/')) pathPart = '/' + pathPart
  const encoded = pathPart.split('/').map(encodeURIComponent).join('/')
  return 'file://' + encoded
}

export interface LocalVideoItem {
  name: string
  filePath: string
  size: number
  addedAt: number
  /** 所属文件夹分组路径（通过「导入文件夹」加入时写入；单文件导入为空，视为未分组） */
  group?: string
}

export interface LocalVideoBranch {
  id: string
  name: string
  videos: LocalVideoItem[]
}

export const DECODE_MODES = {
  AUTO: 'auto',
  HARDWARE: 'hardware',
  SOFTWARE: 'software',
  MPV: 'mpv',
  VLC: 'vlc',
  FFMPEG: 'ffmpeg',
} as const

export type DecodeMode = typeof DECODE_MODES[keyof typeof DECODE_MODES]

export const DECODE_MODE_LABELS: Record<DecodeMode, string> = {
  auto: '自动',
  hardware: '硬解',
  software: '软解',
  mpv: 'MPV',
  vlc: 'VLC',
  ffmpeg: 'FFmpeg',
}

export interface SourceItem {
  name: string
  url: string
}

export interface YspRoute {
  name: string
  url: string
  type?: string
}

export interface YspChannelItem {
  name: string
  routes: YspRoute[]
}

export interface RadioRoute {
  name: string
  url: string
  type?: string
}

export interface RadioChannelItem {
  name: string
  routes: RadioRoute[]
}

export const APP_CONFIG = {
  MAX_REDIRECTS: 8,
  FETCH_TIMEOUT: 30000,
} as const