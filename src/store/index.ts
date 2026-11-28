import { ref, computed, watch } from 'vue'
import { defineStore } from 'pinia'
import { ChannelService } from '@/services/ChannelService'
import { logger } from '@/utils/logger'
import { STORAGE_KEYS, PLAY_MODES, filePathToUrl, hasElectronAPI, SUPPORTED_VIDEO_EXTENSIONS } from '@/constants'
import type { SourceItem, DecodeMode, LocalVideoItem, LocalVideoBranch, PlayMode, YspChannelItem, YspRoute, RadioChannelItem, RadioRoute } from '@/constants'
import type { LiveChannelGroup, LiveChannelItem, LiveSourceGroup } from '@/models/LiveChannelItem'
import {
  getChannelUrl,
  getChannelHeaders,
  nextSource,
  preSource,
} from '@/models/LiveChannelItem'

interface ChannelState {
  groupIndex: number
  livesIndex: number
  channelName: string
  channelIndex: number
  sourceUrl: string
}

// 六大模块各自记忆的最后选中状态（需求：切换模块时保存、切回时恢复）。
// 频道列表记录分组+频道+线路；本地视频记录分组+文件+播放时间；
// 本地直播源/官网直播源/官网广播源记录频道+线路；直播源管理记录当前源。
type ModuleId = 'channelList' | 'localVideo' | 'localLive' | 'ysp' | 'radio' | 'sourceManager'

interface ModuleMemoryState {
  channelList?: {
    groupIndex: number
    livesIndex: number
    channelName: string
    channelIndex: number
    sourceIndex: number
  }
  localVideo?: {
    branchId: string
    filePath: string
    time: number
  }
  localLive?: {
    channelIndex: number
    sourceIndex: number
  }
  ysp?: {
    channelIndex: number
    routeIndex: number
  }
  radio?: {
    channelIndex: number
    routeIndex: number
  }
  sourceManager?: {
    sourceUrl: string
  }
}

// 程序退出/启动时记忆的最后一次播放内容（需求：启动继续播放 + 断点续播）。
// mode 标识最后播放来自哪个模块；直播仅记录频道+线路，点播/本地额外记录播放时间。
interface LastPlayMemory {
  mode: '' | 'channel' | 'local' | 'locallive' | 'ysp' | 'radio' | 'sniffer'
  time: number
  // 上次播放成功时确认的媒体格式（m3u8/flv/ts/dash/mp4 等）。
  // 启动恢复时回填到对应线路，避免无后缀网关 URL 重新探测导致插件路由错误。
  format?: string
  // 频道列表（直播源）
  sourceUrl?: string
  groupIndex?: number
  livesIndex?: number
  channelName?: string
  channelIndex?: number
  sourceIndex?: number
  // 本地视频（含音频）
  branchId?: string
  filePath?: string
  // 本地直播源
  liveChannelIndex?: number
  liveSourceIndex?: number
  // 官网直播源
  yspChannelIndex?: number
  yspRouteIndex?: number
  // 官网广播源
  radioChannelIndex?: number
  radioRouteIndex?: number
}

interface SourceStat {
  channelCount: number
  parsedAt: number
}

interface SourceStatMap {
  [url: string]: SourceStat
}

interface LocalChannel {
  name: string
  urls: string[]
}

interface LocalChannelsData {
  lives: LocalChannel[]
}

function safeJsonParse<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback
  try {
    return JSON.parse(raw)
  } catch {
    return fallback
  }
}

function saveChannelState(state: ChannelState): void {
  localStorage.setItem(STORAGE_KEYS.CHANNEL_STATE, JSON.stringify(state))
}

function loadChannelState(): ChannelState | null {
  return safeJsonParse<ChannelState | null>(
    localStorage.getItem(STORAGE_KEYS.CHANNEL_STATE),
    null,
  )
}

function loadModuleStates(): ModuleMemoryState {
  return safeJsonParse<ModuleMemoryState>(
    localStorage.getItem(STORAGE_KEYS.MODULE_STATES),
    {},
  )
}

function saveModuleStates(states: ModuleMemoryState): void {
  localStorage.setItem(STORAGE_KEYS.MODULE_STATES, JSON.stringify(states))
}

function loadLastPlay(): LastPlayMemory {
  return safeJsonParse<LastPlayMemory>(
    localStorage.getItem(STORAGE_KEYS.LAST_PLAY),
    { mode: '', time: 0 },
  )
}

function saveLastPlay(mem: LastPlayMemory): void {
  localStorage.setItem(STORAGE_KEYS.LAST_PLAY, JSON.stringify(mem))
}

async function loadSourcesFromFile(): Promise<SourceItem[] | null> {
  if (hasElectronAPI()) {
    try {
      const list = await window.electronAPI!.getSources()
      return Array.isArray(list) ? list : null
    } catch (e) {
      logger.error('Failed to load sources from file:', e)
    }
  }
  // Browser/dev fallback: fetch sources.json via HTTP (served by Vite dev server)
  try {
    const resp = await fetch('/sources.json')
    if (resp.ok) {
      const list = await resp.json()
      if (Array.isArray(list)) {
        return list
      }
    }
  } catch (_) { /* ignore fetch errors in non-Electron env */ }
  return null
}

async function saveSourcesToFile(list: SourceItem[]): Promise<boolean> {
  if (hasElectronAPI()) {
    try {
      // sourceList 是 Vue 响应式 Proxy：Electron IPC 以结构化克隆传输参数，无法序列化 Proxy，
      // 直接传入会抛 "An object could not be cloned" 导致 sources.json 从未落盘。
      // 先经 JSON 往返转成纯数据（顺带剥离任何非可序列化字段）再跨进程写入。
      const plainList: SourceItem[] = JSON.parse(JSON.stringify(list))
      return (await window.electronAPI!.saveSources(plainList)) === true
    } catch (e) {
      logger.error('Failed to save sources to file:', e)
      return false
    }
  }
  return false
}

function loadCurrentSource(): string {
  return localStorage.getItem(STORAGE_KEYS.CURRENT_SOURCE) || ''
}

function saveCurrentSource(url: string): void {
  localStorage.setItem(STORAGE_KEYS.CURRENT_SOURCE, url)
}

function persistSourceList(list: SourceItem[]): void {
  // 异步落盘：saveSourcesToFile 内部已捕获异常，无需 await，避免阻塞调用方
  void saveSourcesToFile(list)
}

async function deleteSourceCache(url: string): Promise<void> {
  if (typeof window !== 'undefined' && window.electronAPI?.deleteChannelCacheEntry) {
    try {
      await window.electronAPI.deleteChannelCacheEntry(url)
      logger.log('deleteSourceCache: deleted cache for', url)
    } catch (e) {
      logger.warn('deleteSourceCache: failed to delete cache for', url, e)
    }
  }
}

function loadVolume(): number {
  const raw = localStorage.getItem(STORAGE_KEYS.VOLUME)
  if (raw) {
    const v = parseFloat(raw)
    if (!isNaN(v)) return v
  }
  return 0.8
}

function loadDecodeMode(): DecodeMode {
  const raw = localStorage.getItem(STORAGE_KEYS.DECODE_MODE)
  if (raw === 'hardware' || raw === 'software' || raw === 'auto' || raw === 'mpv' || raw === 'vlc' || raw === 'ffmpeg') return raw
  return 'auto'
}

function saveDecodeMode(mode: DecodeMode): void {
  localStorage.setItem(STORAGE_KEYS.DECODE_MODE, mode)
}

function loadFfmpegPath(): string {
  return localStorage.getItem(STORAGE_KEYS.FFMPEG_PATH) || ''
}

function saveFfmpegPath(path: string): void {
  if (path) {
    localStorage.setItem(STORAGE_KEYS.FFMPEG_PATH, path)
  } else {
    localStorage.removeItem(STORAGE_KEYS.FFMPEG_PATH)
  }
}

function loadMpvPath(): string {
  const val = localStorage.getItem(STORAGE_KEYS.MPV_PATH) || ''
  logger.info(`[Store] loadMpvPath: ${val ? val : '(empty)'}`)
  return val
}

function saveMpvPath(path: string): void {
  logger.info(`[Store] saveMpvPath: ${path ? path : '(cleared)'}`)
  if (path) {
    localStorage.setItem(STORAGE_KEYS.MPV_PATH, path)
  } else {
    localStorage.removeItem(STORAGE_KEYS.MPV_PATH)
  }
}

function loadVlcPath(): string {
  return localStorage.getItem(STORAGE_KEYS.VLC_PATH) || ''
}

function saveVlcPath(path: string): void {
  if (path) {
    localStorage.setItem(STORAGE_KEYS.VLC_PATH, path)
  } else {
    localStorage.removeItem(STORAGE_KEYS.VLC_PATH)
  }
}

function loadSourceStats(): Map<string, SourceStat> {
  const raw = localStorage.getItem(STORAGE_KEYS.SOURCE_STATS)
  if (!raw) return new Map()
  try {
    const obj: SourceStatMap = JSON.parse(raw)
    const map = new Map<string, SourceStat>()
    for (const [url, stat] of Object.entries(obj)) {
      map.set(url, stat)
    }
    return map
  } catch {
    return new Map()
  }
}

function saveSourceStats(stats: Map<string, SourceStat>): void {
  const obj: SourceStatMap = {}
  for (const [url, stat] of stats.entries()) {
    obj[url] = stat
  }
  localStorage.setItem(STORAGE_KEYS.SOURCE_STATS, JSON.stringify(obj))
}

// Channel source index memory: saves current source before switching channels.
// Max 50 entries, FIFO — oldest is evicted when limit exceeded.
const channelSourceMemory = new Map<string, number>()
const MAX_CHANNEL_SOURCE_MEMORY = 50

function saveChannelSourceIndex(channelName: string, sourceIndex: number): void {
  // Delete first if already exists (to refresh position as newest)
  channelSourceMemory.delete(channelName)
  channelSourceMemory.set(channelName, sourceIndex)
  // FIFO eviction: delete oldest entry when over limit
  if (channelSourceMemory.size > MAX_CHANNEL_SOURCE_MEMORY) {
    const oldest = channelSourceMemory.keys().next().value
    if (oldest) channelSourceMemory.delete(oldest)
  }
}

function restoreChannelSourceIndex(channel: LiveChannelItem): void {
  const saved = channelSourceMemory.get(channel.channelName)
  if (saved !== undefined && saved >= 0 && saved < channel.sourceNum) {
    channel.sourceIndex = saved
  }
}

function loadLocalVideoBranches(): LocalVideoBranch[] {
  const raw = safeJsonParse<LocalVideoBranch[] | null>(
    localStorage.getItem(STORAGE_KEYS.LOCAL_VIDEO_BRANCHES),
    null,
  )
  if (raw && Array.isArray(raw) && raw.length > 0) {
    return raw
  }
  // 迁移旧格式: 将旧的单个列表转换为默认分支
  const oldVideos = safeJsonParse<LocalVideoItem[]>(
    localStorage.getItem(STORAGE_KEYS.LOCAL_VIDEOS),
    [],
  )
  if (oldVideos.length > 0) {
    const defaultBranch: LocalVideoBranch = {
      id: generateBranchId(),
      name: '默认列表',
      videos: oldVideos.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN')),
    }
    // 清除旧格式数据
    localStorage.removeItem(STORAGE_KEYS.LOCAL_VIDEOS)
    return [defaultBranch]
  }
  return []
}

function generateBranchId(): string {
  return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10)
}

function saveLocalVideoBranches(branches: LocalVideoBranch[]): void {
  localStorage.setItem(STORAGE_KEYS.LOCAL_VIDEO_BRANCHES, JSON.stringify(branches))
}

function loadActiveLocalVideoBranchId(): string {
  return localStorage.getItem(STORAGE_KEYS.LOCAL_VIDEO_ACTIVE_BRANCH) || ''
}

function saveActiveLocalVideoBranchId(id: string): void {
  if (id) {
    localStorage.setItem(STORAGE_KEYS.LOCAL_VIDEO_ACTIVE_BRANCH, id)
  } else {
    localStorage.removeItem(STORAGE_KEYS.LOCAL_VIDEO_ACTIVE_BRANCH)
  }
}

function loadLocalPlayMode(): PlayMode {
  const raw = localStorage.getItem(STORAGE_KEYS.LOCAL_PLAY_MODE)
  if (raw === PLAY_MODES.SINGLE_LOOP || raw === PLAY_MODES.SEQUENTIAL || raw === PLAY_MODES.RANDOM) {
    return raw
  }
  return PLAY_MODES.SEQUENTIAL
}

function saveLocalPlayMode(mode: PlayMode): void {
  localStorage.setItem(STORAGE_KEYS.LOCAL_PLAY_MODE, mode)
}

function loadCastQuality(): 'original' | '1080p' | '720p' | '480p' | '360p' {
  const raw = localStorage.getItem(STORAGE_KEYS.CAST_QUALITY)
  if (raw === 'original' || raw === '1080p' || raw === '720p' || raw === '480p' || raw === '360p') return raw
  return 'original'
}

function loadCastFormat(): 'auto' | 'hls' | 'mpegts' {
  const raw = localStorage.getItem(STORAGE_KEYS.CAST_FORMAT)
  if (raw === 'auto' || raw === 'hls' || raw === 'mpegts') return raw
  return 'auto'
}

function loadCastMode(): 'mirror' | 'direct' {
  const raw = localStorage.getItem(STORAGE_KEYS.CAST_MODE)
  if (raw === 'mirror' || raw === 'direct') return raw
  return 'mirror'
}

function loadCastAdbPath(): string {
  return localStorage.getItem(STORAGE_KEYS.CAST_ADB_PATH) || ''
}

export const useAppStore = defineStore('app', () => {
  const sourceList = ref<SourceItem[]>([])
  const currentSource = ref<string>(loadCurrentSource())
  const channelGroups = ref<LiveChannelGroup[]>([])
  const currentGroupIndex = ref(0)
  const currentChannel = ref<LiveChannelItem | null>(null)
  const channelsLoading = ref(false)
  const livesGroups = ref<LiveSourceGroup[]>([])
  const currentLivesIndex = ref(0)

  const sourceStats = ref<Map<string, SourceStat>>(loadSourceStats())
  const sourceError = ref<string>('')
  const connectivityTesting = ref(false)
  const connectivityMode = ref<'all' | 'unparsed'>('unparsed')
  const connectivityProgress = ref({ current: 0, total: 0, currentName: '' })
  const showToolsDialog = ref(false)

  let connectAbortController: AbortController | null = null

  const volume = ref(loadVolume())
  const muted = ref(false)
  const playing = ref(false)
  const videoPaused = ref(true)
  // 主程序每次成功开始播放（@playing）自增一次：
  // 供投屏镜像模式在切换频道/线路后，等到「新源真正就绪」再平滑重投，
  // 避免坏源/加载慢期间直接销毁旧推流导致电视端崩溃。
  const playbackReadySeq = ref(0)
  function markPlaybackReady() {
    playbackReadySeq.value++
  }
  const showChannelList = ref(false)
  const showSourceManager = ref(false)
  const showLivesPanel = ref(false)
  const showYspPanel = ref(false)
  const externalPlayInfo = ref<{ url: string; headers: Record<string, string>; format: string; title: string; isLive?: boolean } | null>(null)
  // 当前 externalPlayInfo 是否来自「视频流解析线路」（applyYspRoute 解析结果）。
  // 只有来自线路的地址才能按线路元数据重新解析拿全新一次性 token。
  const externalPlayFromRoute = ref(false)
  const pendingSniffUrl = ref<{ url: string; format: string; name: string } | null>(null)
  const showDlna = ref(false)
  // 投屏参数（画质/格式/模式/ADB路径）：工具箱「投屏」页统一维护并持久化（点保存后永久生效）。
  // DlnaPanel 投屏面板读取同一份 store 值；面板内的修改仅当次会话临时生效，不写回本地。
  const castQuality = ref<'original' | '1080p' | '720p' | '480p' | '360p'>(loadCastQuality())
  const castFormat = ref<'auto' | 'hls' | 'mpegts'>(loadCastFormat())
  // 投屏模式：mirror=主程序镜像转码（默认，画面与主程序同步）；direct=独立拉流转码（旧逻辑）
  const castMode = ref<'mirror' | 'direct'>(loadCastMode())
  // 手动指定的 ADB 路径（永久配置）；为空表示由主进程自动探测
  const castAdbPath = ref<string>(loadCastAdbPath())
  // 播放器「工具」菜单快捷启动请求：下载/录屏直接开始（ts 用于触发重复请求）
  const toolQuickStart = ref<{ kind: 'download' | 'record'; ts: number } | null>(null)
  const showSyncTVPanel = ref(false)
  const showSettings = ref(false)
  const localChannelsData = ref<LocalChannelsData>({ lives: [] })
  const yspChannels = ref<YspChannelItem[]>([])
  const yspWebviewUrl = ref<string>('')
  const yspWebviewTitle = ref<string>('')
  const yspCurrentChannelIndex = ref(-1)
  const yspCurrentRouteIndex = ref(0)
  const yspIsStreamMode = ref(false)
  // 视频流解析模式的错误提示（该模式严禁回退网页，解析失败时只提示，不加载任何网页）
  const yspStreamError = ref<string>('')
  const showRadioPanel = ref(false)
  const radioChannels = ref<RadioChannelItem[]>([])
  const radioWebviewUrl = ref<string>('')
  const radioWebviewTitle = ref<string>('')
  const radioCurrentChannelIndex = ref(-1)
  const radioCurrentRouteIndex = ref(0)
  const radioIsStreamMode = ref(false)
  // 音频流解析模式的错误提示（该模式严禁回退网页，解析失败时只提示，不加载任何网页）
  const radioStreamError = ref<string>('')
  // 清空官网直播源播放状态（网页版 webview + 视频流解析）：切到其它模块播放时调用，
  // 避免网页播放控制条（YspPlayerBar）与流解析错误提示残留。
  function clearYspPlayState(): void {
    yspWebviewUrl.value = ''
    yspWebviewTitle.value = ''
    yspIsStreamMode.value = false
    yspStreamError.value = ''
  }

  // 清空官网广播源播放状态（网页版 webview + 音频流解析），作用同上。
  function clearRadioPlayState(): void {
    radioWebviewUrl.value = ''
    radioWebviewTitle.value = ''
    radioIsStreamMode.value = false
    radioStreamError.value = ''
  }
  const mpvActive = ref(false)
  const showLocalChannelsList = ref(false)
  const activeLocalLiveChannelIndex = ref(-1)
  const decodeMode = ref<DecodeMode>(loadDecodeMode())
  const ffmpegPath = ref<string>(loadFfmpegPath())
  // 内置 FFmpeg：仅供软解（decodeMode='software'）使用，与外置用户选择的 FFmpeg 互斥隔离。
  const builtinFfmpegPath = ref<string>('')
  const mpvPath = ref<string>(loadMpvPath())
  const vlcPath = ref<string>(loadVlcPath())
  const localVideoBranches = ref<LocalVideoBranch[]>(loadLocalVideoBranches())
  const activeLocalVideoBranchId = ref<string>(initActiveBranchId())

  function initActiveBranchId(): string {
    const saved = loadActiveLocalVideoBranchId()
    if (saved && localVideoBranches.value.some(b => b.id === saved)) {
      return saved
    }
    const firstId = localVideoBranches.value[0]?.id || ''
    saveActiveLocalVideoBranchId(firstId)
    return firstId
  }
  const localVideoList = computed<LocalVideoItem[]>(() => {
    const branch = localVideoBranches.value.find(b => b.id === activeLocalVideoBranchId.value)
    return branch?.videos || []
  })
  const localPlayMode = ref<PlayMode>(loadLocalPlayMode())
  const currentLocalVideo = ref<LocalVideoItem | null>(null)
  const showLocalVideoList = ref(false)
  const activePlayMode = ref<'local' | 'channel' | 'sniffer' | 'locallive' | null>(null)
  const localLiveChannelSourceIndex = ref(0)

  // ========== 记忆播放：六大模块状态 + 最后播放状态 ==========
  const moduleStates = ref<ModuleMemoryState>(loadModuleStates())
  const lastPlay = ref<LastPlayMemory>(loadLastPlay())
  // 当前正在播放内容的进度（秒），由 App.vue 的定时器每秒回写；
  // 仅在点播/本地（currentIsLive === false）时参与持久化，直播不记录时间。
  const playbackTime = ref(0)
  // 待恢复的本地断点续播位置（秒）：restoreLastPlay 写入，视频播放器起播时消费后清零
  const pendingLocalSeek = ref(0)

  // 当前激活的模块面板（互斥）：切换模块时触发旧模块保存、新模块恢复。
  // LivesPanel 是频道列表的线路源选择子面板，与 channelList 同属一个模块，避免切换 lives 后被旧状态覆盖。
  const activeModule = computed<ModuleId | null>(() => {
    if (showLocalVideoList.value) return 'localVideo'
    if (showLocalChannelsList.value) return 'localLive'
    if (showYspPanel.value) return 'ysp'
    if (showRadioPanel.value) return 'radio'
    if (showSourceManager.value) return 'sourceManager'
    if (showChannelList.value || showLivesPanel.value) return 'channelList'
    return null
  })

  const currentGroup = computed(() => {
    if (channelGroups.value.length === 0) return null
    const idx = Math.min(currentGroupIndex.value, channelGroups.value.length - 1)
    return channelGroups.value[idx]
  })

  const currentUrl = computed(() => {
    if (activePlayMode.value === 'local' || activePlayMode.value === 'sniffer') {
      return externalPlayInfo.value?.url || ''
    }
    if (activePlayMode.value === 'locallive') {
      const info = localChannelCurrentInfo.value
      if (!info) return ''
      const idx = Math.min(localLiveChannelSourceIndex.value, info.urls.length - 1)
      return info.urls[idx] || ''
    }
    if (activePlayMode.value === 'channel' && currentChannel.value) {
      const ch = currentChannel.value
      return ch.channelUrls?.[ch.sourceIndex] || ''
    }
    return ''
  })

  const currentHeaders = computed(() => {
    if (activePlayMode.value === 'local' || activePlayMode.value === 'sniffer' || activePlayMode.value === 'locallive') {
      return externalPlayInfo.value?.headers || {}
    }
    if (activePlayMode.value === 'channel' && currentChannel.value) {
      return getChannelHeaders(currentChannel.value)
    }
    return {}
  })

  const currentFormat = computed(() => {
    if (activePlayMode.value === 'local' || activePlayMode.value === 'sniffer' || activePlayMode.value === 'locallive') {
      return externalPlayInfo.value?.format || ''
    }
    if (activePlayMode.value === 'channel' && currentChannel.value) {
      const ch = currentChannel.value
      // 线路级确认格式优先：记忆恢复/播放成功按 sourceIndex 精确写入，切线路后仍精确。
      const lineFormat = ch.channelFormats?.[ch.sourceIndex] || ''
      if (lineFormat) return lineFormat
      // 源定义频道级格式（raw.format）次之。
      if (ch.channelFormat) return ch.channelFormat
      const url = getChannelUrl(ch)
      const lower = url.split('?')[0].split('#')[0].toLowerCase()
      if (lower.endsWith('.m3u8') || lower.endsWith('.m3u')) return 'm3u8'
      if (lower.endsWith('.flv')) return 'flv'
      if (lower.endsWith('.ts') || lower.endsWith('.m2ts')) return 'ts'
      if (/\.(mp4|mov|webm|mkv|m4v|3gp|3g2|ogv|ogg|oga|mp3|m4a|aac|wav|flac|opus|wma|ape|alac|aiff|aif|amr|awb|ac3|eac3|dts|dtshd|pcm|lpcm|spx)$/i.test(lower)) return 'mp4'
      return ''
    }
    return ''
  })

  // 当前播放源是否为直播流：点播流（网盘/bilibili/抖音/斗鱼等 VOD）为 false，
  // 应关闭直播专属低延迟追帧、启用 HTTP Range 时间跳转；TV 直播源为 true。
  const currentIsLive = computed<boolean>(() => {
    if (activePlayMode.value === 'local') return false
    if (activePlayMode.value === 'sniffer') {
      const info = externalPlayInfo.value
      if (!info) return false
      if (typeof info.isLive === 'boolean') return info.isLive
      // 未显式标记时按格式回退：m3u8/flv/ts 默认直播，mp4/dash/torrent 默认点播
      const fmt = (info.format || '').toLowerCase()
      return fmt === 'm3u8' || fmt === 'flv' || fmt === 'ts'
    }
    // channel / locallive 均为在线直播源
    return true
  })

  // 悬浮窗「副本播放」同步源描述：悬浮窗据此独立播放与主窗口完全一致的副本。
  // 仅 Artplayer 播放器（本地视频 / 在线联网视频 / 直播源 / 嗅探 / 视频流解析版）接入本接口。
  // 官网直播源的网页版（webview）不接入：它没有主窗口 <video>，也不参与录屏 / 悬浮窗 / 投屏 / 画中画。
  // - stream：内置解码 / 嗅探 / 直播源 / 外部播放器的直链源 → 悬浮窗独立拉流播放
  // - none：当前无播放
  const floatSource = computed<{
    type: 'none' | 'stream'
    url?: string
    headers?: Record<string, string>
    format?: string
  }>(() => {
    const url = currentUrl.value
    if (url) {
      return {
        type: 'stream',
        url,
        headers: currentHeaders.value,
        format: currentFormat.value,
      }
    }
    return { type: 'none' }
  })

  const sortedSourceList = computed(() => {
    const stats = sourceStats.value
    const valid: SourceItem[] = []
    const invalid: SourceItem[] = []

    for (const s of sourceList.value) {
      const stat = stats.get(s.url)
      if (stat && stat.channelCount > 0) {
        valid.push(s)
      } else {
        invalid.push(s)
      }
    }

    valid.sort((a, b) => {
      const ca = stats.get(a.url)!.channelCount
      const cb = stats.get(b.url)!.channelCount
      if (ca !== cb) return cb - ca
      return a.name.localeCompare(b.name, 'zh-CN')
    })

    invalid.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
    return [...valid, ...invalid]
  })

  const localChannelCurrentInfo = computed<LocalChannel | null>(() => {
    const list = localChannelsData.value.lives
    if (activeLocalLiveChannelIndex.value >= 0 && activeLocalLiveChannelIndex.value < list.length) {
      return list[activeLocalLiveChannelIndex.value]
    }
    return null
  })

  let _statsSaveTimer: ReturnType<typeof setTimeout> | null = null

function _doPersistSourceStats(): void {
    saveSourceStats(sourceStats.value)
  }

  function persistSourceStats(): void {
    if (_statsSaveTimer !== null) return
    _statsSaveTimer = setTimeout(() => {
      _statsSaveTimer = null
      _doPersistSourceStats()
    }, 2000)
  }

  function flushSourceStats(): void {
    if (_statsSaveTimer !== null) {
      clearTimeout(_statsSaveTimer)
      _statsSaveTimer = null
    }
    _doPersistSourceStats()
  }

  function playExternalUrl(url: string, headers: Record<string, string>, format: string, title: string, isLive?: boolean): void {
    externalPlayInfo.value = { url, headers: headers || {}, format, title, isLive }
    externalPlayFromRoute.value = false
    currentChannel.value = null
    currentLocalVideo.value = null
    activeLocalLiveChannelIndex.value = -1
    activePlayMode.value = 'sniffer'
    clearYspPlayState()
    clearRadioPlayState()
    // 视频流解析/嗅探：一次性 token 跨会话失效，仅记录当前状态（时间由 updatePlaybackTime 在非直播时回写）
    commitLastPlay({ mode: 'sniffer', time: 0 })
  }

  function clearExternalPlay(): void {
    externalPlayInfo.value = null
    externalPlayFromRoute.value = false
    activeLocalLiveChannelIndex.value = -1
    localLiveChannelSourceIndex.value = 0
    if (activePlayMode.value === 'sniffer' || activePlayMode.value === 'locallive') {
      activePlayMode.value = null
    }
  }

  function openMpv(): void {
    mpvActive.value = true
    logger.info('[Store] openMpv: MPV active')
  }

  function closeMpv(): void {
    logger.info(`[Store] closeMpv: was active=${mpvActive.value}`)
    mpvActive.value = false
  }

  function setDecodeMode(mode: DecodeMode): void {
    decodeMode.value = mode
    saveDecodeMode(mode)
  }

  function setFfmpegPath(path: string): void {
    ffmpegPath.value = path
    saveFfmpegPath(path)
  }

  async function initBuiltinFfmpeg(): Promise<void> {
    if (typeof window === 'undefined' || !window.electronAPI?.ffmpegGetBuiltinPath) return
    try {
      const p = await window.electronAPI.ffmpegGetBuiltinPath()
      if (p) {
        builtinFfmpegPath.value = p
        logger.info(`[Store] builtin ffmpeg resolved: ${p}`)
      } else {
        logger.warn('[Store] builtin ffmpeg not found')
      }
    } catch (e) {
      logger.warn('[Store] resolve builtin ffmpeg failed:', e)
    }
  }

  function setMpvPath(path: string): void {
    logger.info(`[Store] setMpvPath: ${path ? path : '(cleared)'}, previous: ${mpvPath.value ? mpvPath.value : '(empty)'}`)
    mpvPath.value = path
    saveMpvPath(path)
  }

  function setVlcPath(path: string): void {
    vlcPath.value = path
    saveVlcPath(path)
  }

  // 将当前永久 ADB 路径应用到主进程（空路径 = 清除手动覆盖、回落到自动探测）。
  async function applyCastAdbToMain(): Promise<void> {
    if (typeof window === 'undefined' || !window.electronAPI?.tlv1SetAdbPath) return
    const path = castAdbPath.value.trim()
    try {
      await window.electronAPI.tlv1SetAdbPath(path || null)
    } catch (e) {
      logger.warn('[Store] apply cast ADB path failed:', e)
    }
  }

  // 工具箱「投屏」页保存：把画质/格式/模式/ADB路径写入本地存储，并同步 ADB 到主进程（永久生效）。
  function saveCastSettings(): void {
    localStorage.setItem(STORAGE_KEYS.CAST_QUALITY, castQuality.value)
    localStorage.setItem(STORAGE_KEYS.CAST_FORMAT, castFormat.value)
    localStorage.setItem(STORAGE_KEYS.CAST_MODE, castMode.value)
    if (castAdbPath.value) {
      localStorage.setItem(STORAGE_KEYS.CAST_ADB_PATH, castAdbPath.value)
    } else {
      localStorage.removeItem(STORAGE_KEYS.CAST_ADB_PATH)
    }
    void applyCastAdbToMain()
  }

  // 启动时恢复本地保存的投屏配置：画质/格式/模式已在 store 初始化时读取，
  // 这里只需把永久 ADB 路径下发到主进程，保证重启后仍生效。
  async function initCastSettings(): Promise<void> {
    await applyCastAdbToMain()
  }

  const subtitleStyleVersion = ref(0)
  function bumpSubtitleStyleVersion(): void {
    subtitleStyleVersion.value++
  }

  async function initSources(): Promise<void> {
    if (!hasElectronAPI()) {
      // 浏览器/开发预览环境：无本地文件数据库，localStorage 仍是唯一持久化介质
      sourceList.value = safeJsonParse<SourceItem[]>(
        localStorage.getItem(STORAGE_KEYS.SOURCES),
        [],
      )
    } else {
      const fileSources = await loadSourcesFromFile()
      if (fileSources !== null) {
        // 文件存在（即使为空数组也以文件为准）：用户可能已主动删光所有源，
        // 此时绝不能再用 localStorage 里的陈旧数据“复活”它们
        sourceList.value = fileSources
        localStorage.removeItem(STORAGE_KEYS.SOURCES)
      } else {
        // 文件缺失或损坏：执行一次性迁移（旧 localStorage -> 文件）
        const legacySources = safeJsonParse<SourceItem[]>(
          localStorage.getItem(STORAGE_KEYS.SOURCES),
          [],
        )
        sourceList.value = legacySources
        if (legacySources.length > 0 && (await saveSourcesToFile(legacySources))) {
          localStorage.removeItem(STORAGE_KEYS.SOURCES)
        } else if (legacySources.length === 0) {
          localStorage.removeItem(STORAGE_KEYS.SOURCES)
        }
      }
    }
    if (sourceList.value.length > 0) {
      const exists = sourceList.value.some((s) => s.url === currentSource.value)
      if (!currentSource.value || !exists) {
        setCurrentSource(sourceList.value[0].url)
      }
    } else {
      if (currentSource.value) setCurrentSource('')
    }
  }

  async function parseSourceStat(source: SourceItem, signal?: AbortSignal): Promise<number> {
    try {
      const groups = await ChannelService.loadChannelsRobust(source.url, {
        signal,
        skipCache: true,
        maxRetries: 2,
        clearSeen: false,
      })
      if (signal?.aborted) return -1
      const totalCh = groups.reduce((sum, g) => sum + g.liveChannels.length, 0)
      sourceStats.value.set(source.url, { channelCount: totalCh, parsedAt: Date.now() })
      persistSourceStats()
      return totalCh
    } catch {
      if (signal?.aborted) return -1
      sourceStats.value.set(source.url, { channelCount: 0, parsedAt: Date.now() })
      persistSourceStats()
      return 0
    }
  }

  async function runConnectivityTest(mode: 'all' | 'unparsed'): Promise<void> {
    if (connectivityTesting.value) return
    connectivityTesting.value = true
    connectivityMode.value = mode

    connectAbortController = new AbortController()
    const connSignal = connectAbortController.signal
    const myController = connectAbortController

    try {
      const sources = [...sourceList.value]
      const stats = sourceStats.value

      const toParse: SourceItem[] = []
      for (const s of sources) {
        const stat = stats.get(s.url)
        if (mode === 'all') {
          toParse.push(s)
        } else if (!stat || stat.channelCount === 0) {
          toParse.push(s)
        }
      }

      if (toParse.length === 0) {
        return
      }

      connectivityProgress.value = { current: 0, total: toParse.length, currentName: '' }

      for (let i = 0; i < toParse.length; i++) {
        if (connSignal.aborted) break
        const s = toParse[i]
        connectivityProgress.value = {
          current: i + 1,
          total: toParse.length,
          currentName: s.name,
        }
        await yieldTick()

        const result = await parseSourceStat(s, connSignal)
        if (connSignal.aborted) break

        if (result === -1) break
      }

      flushSourceStats()
    } finally {
      if (connectAbortController === myController) {
        connectAbortController = null
      }
      connectivityTesting.value = false
      connectivityProgress.value = { current: 0, total: 0, currentName: '' }
    }
  }

  function cancelConnectivityTest(): void {
    connectAbortController?.abort()
    flushSourceStats()
    connectivityTesting.value = false
    connectivityProgress.value = { current: 0, total: 0, currentName: '' }
  }

  function setCurrentSource(url: string): void {
    currentSource.value = url
    saveCurrentSource(url)
  }

  function addSource(name: string, url: string): 'appended' | 'overwritten' {
    const existingIdx = sourceList.value.findIndex((s) => s.url === url)
    if (existingIdx >= 0) {
      sourceList.value[existingIdx] = { name, url }
      persistSourceList(sourceList.value)
      return 'overwritten'
    }
    sourceList.value.push({ name, url })
    persistSourceList(sourceList.value)
    return 'appended'
  }

  function removeSource(url: string): void {
    deleteSourceCache(url)
    sourceList.value = sourceList.value.filter((s) => s.url !== url)
    if (sourceStats.value.has(url)) {
      sourceStats.value.delete(url)
      persistSourceStats()
    }
    if (currentSource.value === url) {
      setCurrentSource(sourceList.value.length > 0 ? sourceList.value[0].url : '')
    }
    persistSourceList(sourceList.value)
  }

  function updateSource(oldUrl: string, name: string, url: string): void {
    const urlChanged = (url !== oldUrl)
    const idx = sourceList.value.findIndex((s) => s.url === oldUrl)
    if (idx >= 0) {
      sourceList.value[idx] = { name, url }
    }
    if (urlChanged) {
      deleteSourceCache(oldUrl)
    }
    if (idx >= 0) {
      persistSourceList(sourceList.value)
    }
    if (sourceStats.value.has(oldUrl)) {
      const stat = sourceStats.value.get(oldUrl)!
      sourceStats.value.delete(oldUrl)
      sourceStats.value.set(url, stat)
      persistSourceStats()
    }
    if (currentSource.value === oldUrl) {
      setCurrentSource(url)
    }
  }

  let loadAbortController: AbortController | null = null
  let loadGeneration = 0
  let loadingSourceUrl: string | null = null

  async function loadChannels(livesIndex?: number, skipCache: boolean = false): Promise<void> {
    const targetUrl = currentSource.value

    if (loadingSourceUrl === targetUrl) {
      return
    }

    loadAbortController?.abort()
    loadAbortController = new AbortController()
    loadingSourceUrl = targetUrl
    channelsLoading.value = true
    const signal = loadAbortController.signal
    const myController = loadAbortController
    const myGeneration = ++loadGeneration
    try {
      const saved = loadChannelState()
      const sameSource = saved && saved.sourceUrl === targetUrl
      const idx = livesIndex ?? (sameSource ? saved!.livesIndex : 0)
      currentLivesIndex.value = idx
      channelGroups.value = []
      sourceError.value = ''
      const result = await ChannelService.loadChannelsRobust(
        targetUrl,
        {
          sourceIndex: 0,
          livesGroupsRef: livesGroups,
          channelGroupsRef: channelGroups,
          signal,
          skipCache,
          maxRetries: 2,
          clearSeen: true,
        },
      )
      if (result.length > 0) {
        currentGroupIndex.value = 0
        if (sameSource) {
          restoreChannel(saved!)
        }
        if (livesIndex !== undefined && saved) {
          saveChannelState({ ...saved, livesIndex, sourceUrl: targetUrl })
        }
      } else {
        sourceError.value = `无法解析直播源，请检查源是否有效（查看控制台了解详情）`
      }
      if (!signal.aborted && (skipCache || result.length > 0)) {
        const totalCh = result.reduce((sum, g) => sum + g.liveChannels.length, 0)
        sourceStats.value.set(targetUrl, { channelCount: totalCh, parsedAt: Date.now() })
        persistSourceStats()
      }
    } catch (e: unknown) {
      if (!signal.aborted) {
        const msg = e instanceof Error ? e.message : String(e)
        if (msg.includes('timeout') || msg.includes('TIMEDOUT')) {
          sourceError.value = '直播源加载超时，请检查网络或源地址是否可用'
        } else {
          sourceError.value = `直播源加载失败: ${msg}`
        }
      }
    } finally {
      if (myGeneration === loadGeneration) {
        channelsLoading.value = false
        loadingSourceUrl = null
      }
      if (loadAbortController === myController) {
        loadAbortController = null
      }
    }
  }

  function restoreChannel(state: ChannelState): void {
    const groups = channelGroups.value
    if (state.groupIndex < groups.length) {
      const grp = groups[state.groupIndex]
      const ch = grp.liveChannels[state.channelIndex]
      if (ch && ch.channelName === state.channelName) {
        restoreChannelSourceIndex(ch)
        currentGroupIndex.value = state.groupIndex
        currentChannel.value = ch
        return
      }
    }
    for (let gi = 0; gi < groups.length; gi++) {
      const ch = groups[gi].liveChannels.find(
        (c) => c.channelName === state.channelName,
      )
      if (ch) {
        restoreChannelSourceIndex(ch)
        currentGroupIndex.value = gi
        currentChannel.value = ch
        return
      }
    }
  }

  function selectLives(index: number): void {
    if (index === currentLivesIndex.value) return
    currentLivesIndex.value = index
  }

  function selectChannel(channel: LiveChannelItem): void {
    externalPlayInfo.value = null
    currentLocalVideo.value = null
    activeLocalLiveChannelIndex.value = -1
    activePlayMode.value = 'channel'
    clearYspPlayState()
    clearRadioPlayState()
    if (currentChannel.value && currentChannel.value !== channel) {
      saveChannelSourceIndex(currentChannel.value.channelName, currentChannel.value.sourceIndex)
    }
    restoreChannelSourceIndex(channel)
    currentChannel.value = channel
    const pos = findChannelPosition(channel)
    if (pos) {
      saveChannelState({
        groupIndex: pos.groupIndex,
        livesIndex: currentLivesIndex.value,
        channelName: channel.channelName,
        channelIndex: pos.channelIndex,
        sourceUrl: currentSource.value,
      })
    }
    // 记忆最后播放的频道（直播仅记录频道+线路+分组，不记录时间）
    commitLastPlay({
      mode: 'channel',
      time: 0,
      sourceUrl: currentSource.value,
      groupIndex: pos?.groupIndex ?? currentGroupIndex.value,
      livesIndex: currentLivesIndex.value,
      channelName: channel.channelName,
      channelIndex: pos?.channelIndex ?? 0,
      sourceIndex: channel.sourceIndex,
    })
  }

  function switchNextSource(): void {
    if (!currentChannel.value) return
    nextSource(currentChannel.value)
    patchLastPlay({ sourceIndex: currentChannel.value.sourceIndex })
  }

  function switchPrevSource(): void {
    if (!currentChannel.value) return
    preSource(currentChannel.value)
    if (currentChannel.value) {
      patchLastPlay({ sourceIndex: currentChannel.value.sourceIndex })
    }
  }

  // ========== 记忆播放：模块状态保存/恢复 + 最后播放持久化 ==========

  // 在频道分组树中定位某个频道的位置（用于记忆分组+频道序号）
  function findChannelPosition(channel: LiveChannelItem): { groupIndex: number; channelIndex: number } | null {
    for (let gi = 0; gi < channelGroups.value.length; gi++) {
      const ci = channelGroups.value[gi].liveChannels.indexOf(channel)
      if (ci >= 0) return { groupIndex: gi, channelIndex: ci }
    }
    return null
  }

  // 完全覆盖并立即写盘「最后播放」记忆
  function commitLastPlay(mem: LastPlayMemory): void {
    lastPlay.value = mem
    saveLastPlay(mem)
  }

  // 局部更新「最后播放」记忆（用于线路切换等只改一个字段的场景）
  function patchLastPlay(patch: Partial<LastPlayMemory>): void {
    commitLastPlay({ ...lastPlay.value, ...patch })
  }

  // 播放成功（ready）后回写当前线路实际确认的媒体格式，供启动恢复时回填，
  // 避免无后缀网关 URL 重新探测导致插件路由错误。
  // 仅记录分片流格式（m3u8/flv/ts/dash）；mp4/audio 等点播格式 URL 后缀或本地文件已能确定，无需回填。
  function recordPlaybackFormat(format: string): void {
    if (!format || !lastPlay.value.mode) return
    if (format === 'm3u8' || format === 'flv' || format === 'ts' || format === 'dash') {
      patchLastPlay({ format })
      // 同步写入当前频道的线路级格式缓存，切线路后 currentFormat 仍按线路精确读取，
      // 彻底消除「频道级 channelFormat 在切线路后不更新」的近似粒度问题。
      const ch = currentChannel.value
      if (ch && Array.isArray(ch.channelFormats) && ch.sourceIndex >= 0 && ch.sourceIndex < ch.channelFormats.length) {
        ch.channelFormats[ch.sourceIndex] = format
      }
    }
  }

  // 保存指定模块当前选中状态（切换模块时调用）
  function saveModuleSnapshot(id: ModuleId): void {
    const s = moduleStates.value
    switch (id) {
      case 'channelList': {
        const ch = currentChannel.value
        if (ch) {
          const pos = findChannelPosition(ch)
          s.channelList = {
            groupIndex: currentGroupIndex.value,
            livesIndex: currentLivesIndex.value,
            channelName: ch.channelName,
            channelIndex: pos?.channelIndex ?? 0,
            sourceIndex: ch.sourceIndex,
          }
        }
        break
      }
      case 'localVideo': {
        const v = currentLocalVideo.value
        if (v) {
          s.localVideo = {
            branchId: activeLocalVideoBranchId.value,
            filePath: v.filePath,
            time: playbackTime.value,
          }
        }
        break
      }
      case 'localLive': {
        if (activeLocalLiveChannelIndex.value >= 0) {
          s.localLive = {
            channelIndex: activeLocalLiveChannelIndex.value,
            sourceIndex: localLiveChannelSourceIndex.value,
          }
        }
        break
      }
      case 'ysp': {
        if (yspCurrentChannelIndex.value >= 0) {
          s.ysp = {
            channelIndex: yspCurrentChannelIndex.value,
            routeIndex: yspCurrentRouteIndex.value,
          }
        }
        break
      }
      case 'radio': {
        if (radioCurrentChannelIndex.value >= 0) {
          s.radio = {
            channelIndex: radioCurrentChannelIndex.value,
            routeIndex: radioCurrentRouteIndex.value,
          }
        }
        break
      }
      case 'sourceManager': {
        if (currentSource.value) {
          s.sourceManager = { sourceUrl: currentSource.value }
        }
        break
      }
    }
    saveModuleStates(s)
  }

  // 恢复指定模块的选中状态（切回模块时调用，仅恢复选中/分组/线路，不触发播放）
  function restoreModuleSnapshot(id: ModuleId): void {
    const s = moduleStates.value
    switch (id) {
      case 'channelList': {
        const st = s.channelList
        if (!st) return
        if (st.livesIndex >= 0 && st.livesIndex < livesGroups.value.length) {
          currentLivesIndex.value = st.livesIndex
        }
        const groups = channelGroups.value
        let target: LiveChannelItem | null = null
        let gi = -1
        if (st.groupIndex < groups.length) {
          const ch = groups[st.groupIndex].liveChannels[st.channelIndex]
          if (ch && ch.channelName === st.channelName) { target = ch; gi = st.groupIndex }
        }
        if (!target) {
          for (let i = 0; i < groups.length; i++) {
            const ch = groups[i].liveChannels.find(c => c.channelName === st.channelName)
            if (ch) { target = ch; gi = i; break }
          }
        }
        if (target) {
          if (st.sourceIndex >= 0 && st.sourceIndex < target.sourceNum) target.sourceIndex = st.sourceIndex
          currentGroupIndex.value = gi
          currentChannel.value = target
        }
        break
      }
      case 'localVideo': {
        const st = s.localVideo
        if (!st) return
        if (st.branchId && localVideoBranches.value.some(b => b.id === st.branchId)) {
          activeLocalVideoBranchId.value = st.branchId
        }
        const v = localVideoList.value.find(v => v.filePath === st.filePath)
        if (v) {
          currentLocalVideo.value = v
          playbackTime.value = st.time || 0
          // 预埋断点续播位置，供用户随后点击该视频时自动跳转。
          // 仅当本地视频当前未在播放时才预埋：本地视频仍在播放（activePlayMode='local'）时
          // 切走再切回无需 seek，且能避免残留 seek 被误用到下一个文件/列表切换上。
          if (activePlayMode.value !== 'local') {
            pendingLocalSeek.value = st.time || 0
          }
        }
        break
      }
      case 'localLive': {
        const st = s.localLive
        if (!st) return
        if (st.channelIndex >= 0 && st.channelIndex < localChannelsData.value.lives.length) {
          activeLocalLiveChannelIndex.value = st.channelIndex
          const info = localChannelsData.value.lives[st.channelIndex]
          if (info && st.sourceIndex >= 0 && st.sourceIndex < info.urls.length) {
            localLiveChannelSourceIndex.value = st.sourceIndex
          }
        }
        break
      }
      case 'ysp': {
        const st = s.ysp
        if (!st) return
        if (st.channelIndex >= 0 && st.channelIndex < yspChannels.value.length) {
          yspCurrentChannelIndex.value = st.channelIndex
          const routes = yspChannels.value[st.channelIndex].routes || []
          yspCurrentRouteIndex.value = (st.routeIndex >= 0 && st.routeIndex < routes.length) ? st.routeIndex : 0
        }
        break
      }
      case 'radio': {
        const st = s.radio
        if (!st) return
        if (st.channelIndex >= 0 && st.channelIndex < radioChannels.value.length) {
          radioCurrentChannelIndex.value = st.channelIndex
          const routes = radioChannels.value[st.channelIndex].routes || []
          radioCurrentRouteIndex.value = (st.routeIndex >= 0 && st.routeIndex < routes.length) ? st.routeIndex : 0
        }
        break
      }
      case 'sourceManager': {
        const st = s.sourceManager
        if (!st) return
        if (st.sourceUrl && st.sourceUrl !== currentSource.value && sourceList.value.some(src => src.url === st.sourceUrl)) {
          setCurrentSource(st.sourceUrl)
        }
        break
      }
    }
  }

  // 模块互斥切换：离开旧模块时保存其状态，进入新模块时恢复其状态。
  // 同时按需懒加载各模块的本地频道数据：仅在首次切换到对应面板时读取，
  // 避免应用启动阶段无差别加载本地频道 / 官网直播源 / 广播源数据。
  const lazyLoadedModules = { localLive: false, ysp: false, radio: false }

  watch(activeModule, async (next, prev) => {
    if (prev) saveModuleSnapshot(prev)
    if (next === 'localLive' && !lazyLoadedModules.localLive) {
      lazyLoadedModules.localLive = true
      await loadLocalChannels()
    } else if (next === 'ysp' && !lazyLoadedModules.ysp) {
      lazyLoadedModules.ysp = true
      await loadYspChannels()
    } else if (next === 'radio' && !lazyLoadedModules.radio) {
      lazyLoadedModules.radio = true
      await loadRadioChannels()
    }
    if (next) restoreModuleSnapshot(next)
  })

  // 「最后播放」的防抖写盘计时器（播放进度每秒变化，避免每秒都写 localStorage）
  let _lastPlaySaveTimer: ReturnType<typeof setTimeout> | null = null

  function scheduleLastPlaySave(): void {
    if (_lastPlaySaveTimer !== null) return
    _lastPlaySaveTimer = setTimeout(() => {
      _lastPlaySaveTimer = null
      saveLastPlay(lastPlay.value)
    }, 2000)
  }

  // 立即落盘「最后播放」记忆（应用退出前调用，避免防抖窗口内的进度丢失）
  function flushLastPlay(): void {
    if (_lastPlaySaveTimer !== null) {
      clearTimeout(_lastPlaySaveTimer)
      _lastPlaySaveTimer = null
    }
    saveLastPlay(lastPlay.value)
  }

  // App.vue 每秒回写播放进度：仅对点播/本地（非直播）记录时间
  function updatePlaybackTime(seconds: number): void {
    playbackTime.value = seconds
    const mode = lastPlay.value.mode
    if (!mode || seconds <= 0) return
    if (currentIsLive.value) return
    lastPlay.value.time = seconds
    if (mode === 'local' && moduleStates.value.localVideo) {
      moduleStates.value.localVideo.time = seconds
      saveModuleStates(moduleStates.value)
    }
    scheduleLastPlaySave()
  }

  // 启动时恢复最后一次播放；本地断点续播位置通过 pendingLocalSeek 传递，不通过返回值
  async function restoreLastPlay(): Promise<void> {
    const mem = lastPlay.value
    if (!mem || !mem.mode) return

    // 记忆播放 = 启动后自动切回上次播放内容并续播。
    // 仅按需加载目标模式所需的频道数据，避免启动时全量加载本地/官网/广播三份列表。
    if (mem.mode === 'locallive' && !lazyLoadedModules.localLive) {
      lazyLoadedModules.localLive = true
      await loadLocalChannels()
    } else if (mem.mode === 'ysp' && !lazyLoadedModules.ysp) {
      lazyLoadedModules.ysp = true
      await loadYspChannels()
    } else if (mem.mode === 'radio' && !lazyLoadedModules.radio) {
      lazyLoadedModules.radio = true
      await loadRadioChannels()
    }

    switch (mem.mode) {
      case 'channel': {
        if (mem.sourceUrl && mem.sourceUrl !== currentSource.value && sourceList.value.some(s => s.url === mem.sourceUrl)) {
          setCurrentSource(mem.sourceUrl)
          // 直接主动加载：setCurrentSource 触发的 watch 是异步的，waitForChannelsLoaded
          // 在被调用时 channelsLoading 尚为 false 会立即返回，导致 channelGroups 未更新。
          // 主动 await loadChannels 会抢先占住 loadingSourceUrl，watch 触发的重复加载被防重拦截。
          await loadChannels(mem.livesIndex)
        } else if (channelGroups.value.length === 0) {
          await loadChannels(mem.livesIndex)
        }
        const groups = channelGroups.value
        let target: LiveChannelItem | null = null
        if (mem.groupIndex !== undefined && mem.groupIndex < groups.length) {
          const ch = groups[mem.groupIndex].liveChannels[mem.channelIndex ?? 0]
          if (ch && ch.channelName === mem.channelName) target = ch
        }
        if (!target) {
          for (let gi = 0; gi < groups.length; gi++) {
            const ch = groups[gi].liveChannels.find(c => c.channelName === mem.channelName)
            if (ch) { target = ch; break }
          }
        }
        if (target) {
          if (mem.sourceIndex !== undefined && mem.sourceIndex >= 0 && mem.sourceIndex < target.sourceNum) {
            target.sourceIndex = mem.sourceIndex
          }
          // 回填上次确认的媒体格式到对应线路（与 sourceIndex 精确对齐），供 currentFormat 与
          // 播放器插件路由优先使用，避免无后缀网关 URL 启动恢复时重新探测导致用错播放引擎。
          if (mem.format && Array.isArray(target.channelFormats) && mem.sourceIndex !== undefined && mem.sourceIndex >= 0 && mem.sourceIndex < target.sourceNum) {
            target.channelFormats[mem.sourceIndex] = mem.format
          }
          selectChannel(target)
        }
        return
      }
      case 'local': {
        if (mem.branchId && localVideoBranches.value.some(b => b.id === mem.branchId)) {
          activeLocalVideoBranchId.value = mem.branchId
          saveActiveLocalVideoBranchId(mem.branchId)
        }
        const v = localVideoList.value.find(v => v.filePath === mem.filePath)
        if (v) {
          // 先写断点续播位置再触发播放：selectLocalVideo 会同步改写 lastPlay.time，
          // watch 驱动的起播在下个 tick 消费 pendingLocalSeek，避免时序丢失
          pendingLocalSeek.value = mem.time > 0 ? mem.time : 0
          selectLocalVideo(v)
        }
        return
      }
      case 'locallive': {
        if (mem.liveChannelIndex !== undefined && mem.liveChannelIndex >= 0 && mem.liveChannelIndex < localChannelsData.value.lives.length) {
          selectLocalLiveChannel(mem.liveChannelIndex)
          const info = localChannelsData.value.lives[mem.liveChannelIndex]
          if (info && mem.liveSourceIndex !== undefined && mem.liveSourceIndex >= 0 && mem.liveSourceIndex < info.urls.length) {
            localLiveChannelSourceIndex.value = mem.liveSourceIndex
            // selectLocalLiveChannel 已按线路 0 commit，这里回正为实际恢复的线路
            patchLastPlay({ liveSourceIndex: mem.liveSourceIndex })
          }
          // 回填上次确认的媒体格式，供 currentFormat 与播放器插件路由优先使用，
          // 避免无后缀 URL 启动恢复时重新探测导致用错播放引擎。
          if (mem.format && externalPlayInfo.value) {
            externalPlayInfo.value = { ...externalPlayInfo.value, format: mem.format }
          }
        }
        return
      }
      case 'ysp': {
        const idx = mem.yspChannelIndex ?? -1
        if (idx >= 0 && idx < yspChannels.value.length) {
          selectYspChannel(idx)
          if (mem.yspRouteIndex !== undefined && mem.yspRouteIndex >= 0 && mem.yspRouteIndex !== yspCurrentRouteIndex.value) {
            const routes = yspChannels.value[idx].routes || []
            if (mem.yspRouteIndex < routes.length) {
              yspCurrentRouteIndex.value = mem.yspRouteIndex
              const route = routes[mem.yspRouteIndex]
              externalPlayInfo.value = null
              yspWebviewUrl.value = ''
              yspWebviewTitle.value = ''
              await applyYspRoute(route, yspChannels.value[idx].name)
              // selectYspChannel 已按默认线路 commit，这里回正为实际恢复的线路
              patchLastPlay({ yspRouteIndex: mem.yspRouteIndex })
            }
          }
        }
        return
      }
      case 'radio': {
        const idx = mem.radioChannelIndex ?? -1
        if (idx >= 0 && idx < radioChannels.value.length) {
          selectRadioChannel(idx)
          if (mem.radioRouteIndex !== undefined && mem.radioRouteIndex >= 0 && mem.radioRouteIndex !== radioCurrentRouteIndex.value) {
            const routes = radioChannels.value[idx].routes || []
            if (mem.radioRouteIndex < routes.length) {
              radioCurrentRouteIndex.value = mem.radioRouteIndex
              const route = routes[mem.radioRouteIndex]
              externalPlayInfo.value = null
              radioWebviewUrl.value = ''
              radioWebviewTitle.value = ''
              await applyRadioRoute(route, radioChannels.value[idx].name)
              // selectRadioChannel 已按默认线路 commit，这里回正为实际恢复的线路
              patchLastPlay({ radioRouteIndex: mem.radioRouteIndex })
            }
          }
        }
        return
      }
      case 'sniffer':
        // 视频流解析/嗅探的一次性 token 跨会话失效，无法可靠恢复播放，仅保留记录。
        return
      default:
        return
    }
  }

  watch(currentSource, () => {
    loadChannels()
  })

  async function refreshCurrentSource(): Promise<void> {
    await loadChannels(undefined, true)
  }

  function _activeBranch(): LocalVideoBranch | undefined {
    return localVideoBranches.value.find(b => b.id === activeLocalVideoBranchId.value)
  }

  function _saveBranches(): void {
    saveLocalVideoBranches(localVideoBranches.value)
  }

  // 确保至少有一个默认分支
  function ensureDefaultBranch(): void {
    if (localVideoBranches.value.length === 0) {
      const defaultBranch: LocalVideoBranch = {
        id: generateBranchId(),
        name: '默认列表',
        videos: [],
      }
      localVideoBranches.value = [defaultBranch]
      activeLocalVideoBranchId.value = defaultBranch.id
      saveActiveLocalVideoBranchId(defaultBranch.id)
      _saveBranches()
    }
  }

  function sortBranchVideos(branch: LocalVideoBranch): void {
    branch.videos.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
  }

  function addLocalVideos(videos: LocalVideoItem[]): number {
    ensureDefaultBranch()
    const branch = _activeBranch()
    if (!branch) return 0
    const existingPaths = new Set(branch.videos.map(v => v.filePath))
    const newVideos = videos.filter(v => {
      if (existingPaths.has(v.filePath)) return false
      const ext = v.filePath.substring(v.filePath.lastIndexOf('.')).toLowerCase()
      return (SUPPORTED_VIDEO_EXTENSIONS as readonly string[]).includes(ext)
    })
    if (newVideos.length > 0) {
      branch.videos.push(...newVideos)
      sortBranchVideos(branch)
      _saveBranches()
    }
    return newVideos.length
  }

  function removeLocalVideo(filePath: string): void {
    const branch = _activeBranch()
    if (!branch) return
    branch.videos = branch.videos.filter(v => v.filePath !== filePath)
    _saveBranches()
    if (currentLocalVideo.value?.filePath === filePath) {
      currentLocalVideo.value = null
      if (activePlayMode.value === 'local') {
        externalPlayInfo.value = null
        activePlayMode.value = null
      }
    }
  }

  // 删除整个文件夹分组：移除当前分支中所有 group 等于指定文件夹路径的视频（仅移除列表，不删磁盘文件）。
  // 返回实际移除的数量。
  function removeLocalVideoGroup(group: string): number {
    const branch = _activeBranch()
    if (!branch || !group) return 0
    const before = branch.videos.length
    branch.videos = branch.videos.filter(v => v.group !== group)
    const removed = before - branch.videos.length
    if (removed > 0) {
      _saveBranches()
      const cur = currentLocalVideo.value
      if (cur && !branch.videos.some(v => v.filePath === cur.filePath)) {
        currentLocalVideo.value = null
        if (activePlayMode.value === 'local') {
          externalPlayInfo.value = null
          activePlayMode.value = null
        }
      }
    }
    return removed
  }

  // 一键清空未分组：移除当前分支中所有未携带 group（单文件导入）的视频。返回实际移除的数量。
  function removeUngroupedLocalVideos(): number {
    const branch = _activeBranch()
    if (!branch) return 0
    const before = branch.videos.length
    branch.videos = branch.videos.filter(v => !!v.group)
    const removed = before - branch.videos.length
    if (removed > 0) {
      _saveBranches()
      const cur = currentLocalVideo.value
      if (cur && !branch.videos.some(v => v.filePath === cur.filePath)) {
        currentLocalVideo.value = null
        if (activePlayMode.value === 'local') {
          externalPlayInfo.value = null
          activePlayMode.value = null
        }
      }
    }
    return removed
  }

  function clearLocalVideos(): void {
    const branch = _activeBranch()
    if (!branch) return
    branch.videos = []
    _saveBranches()
    currentLocalVideo.value = null
    if (activePlayMode.value === 'local') {
      externalPlayInfo.value = null
      activePlayMode.value = null
    }
  }

  // ========== 分支管理 ==========
  function addLocalVideoBranch(name: string): LocalVideoBranch | null {
    const trimmed = name.trim()
    if (!trimmed) return null
    // 检查重名
    if (localVideoBranches.value.some(b => b.name === trimmed)) return null
    const branch: LocalVideoBranch = {
      id: generateBranchId(),
      name: trimmed,
      videos: [],
    }
    localVideoBranches.value.push(branch)
    activeLocalVideoBranchId.value = branch.id
    saveActiveLocalVideoBranchId(branch.id)
    _saveBranches()
    return branch
  }

  function removeLocalVideoBranch(branchId: string): boolean {
    if (localVideoBranches.value.length <= 1) return false
    const idx = localVideoBranches.value.findIndex(b => b.id === branchId)
    if (idx < 0) return false
    // 清除该分支的当前播放状态
    if (activeLocalVideoBranchId.value === branchId) {
      currentLocalVideo.value = null
      if (activePlayMode.value === 'local') {
        externalPlayInfo.value = null
        activePlayMode.value = null
      }
    }
    localVideoBranches.value.splice(idx, 1)
    // 如果删除的是当前活跃分支，切换到第一个
    if (activeLocalVideoBranchId.value === branchId) {
      const newActive = localVideoBranches.value[0]
      activeLocalVideoBranchId.value = newActive?.id || ''
      saveActiveLocalVideoBranchId(activeLocalVideoBranchId.value)
    }
    _saveBranches()
    return true
  }

  function renameLocalVideoBranch(branchId: string, newName: string): boolean {
    const branch = localVideoBranches.value.find(b => b.id === branchId)
    if (!branch) return false
    const trimmed = newName.trim()
    if (!trimmed) return false
    // 检查重名（排除自己）
    if (localVideoBranches.value.some(b => b.id !== branchId && b.name === trimmed)) return false
    branch.name = trimmed
    _saveBranches()
    return true
  }

  function setActiveLocalVideoBranch(branchId: string): void {
    if (localVideoBranches.value.some(b => b.id === branchId)) {
      activeLocalVideoBranchId.value = branchId
      saveActiveLocalVideoBranchId(branchId)
    }
  }

  const EMPTY_HEADERS: Record<string, string> = {}

  function selectLocalVideo(video: LocalVideoItem): void {
    // 手动切换到与当前回填视频不同的文件时，清除待续播位置，避免模块快照预埋的
    // 断点 seek 被误用于随后播放的其它文件（启动恢复时 currentLocalVideo 为空，不受影响）。
    if (currentLocalVideo.value && currentLocalVideo.value.filePath !== video.filePath) {
      pendingLocalSeek.value = 0
    }
    currentLocalVideo.value = video
    currentChannel.value = null
    activeLocalLiveChannelIndex.value = -1
    const url = filePathToUrl(video.filePath)
    externalPlayInfo.value = { url, headers: EMPTY_HEADERS, format: '', title: video.name, isLive: false }
    activePlayMode.value = 'local'
    clearYspPlayState()
    clearRadioPlayState()
    // 本地视频/音频：记录分组+文件+线路，时间由 updatePlaybackTime 回写（启动时 seek 续播）
    commitLastPlay({
      mode: 'local',
      time: 0,
      branchId: activeLocalVideoBranchId.value,
      filePath: video.filePath,
    })
  }

  function setLocalPlayMode(mode: PlayMode): void {
    localPlayMode.value = mode
    saveLocalPlayMode(mode)
  }

  // Prev/Next 按钮 — 始终按列表顺序导航，不受播放模式影响
  function playNextLocalVideo(): void {
    if (localVideoList.value.length === 0) return
    const current = currentLocalVideo.value
    if (!current || !localVideoList.value.find(v => v.filePath === current.filePath)) {
      selectLocalVideo(localVideoList.value[0])
      return
    }
    const currentIdx = localVideoList.value.findIndex(v => v.filePath === current.filePath)
    const nextIdx = (currentIdx + 1) % localVideoList.value.length
    selectLocalVideo(localVideoList.value[nextIdx])
  }

  function playPreviousLocalVideo(): void {
    if (localVideoList.value.length === 0) return
    const current = currentLocalVideo.value
    if (!current || !localVideoList.value.find(v => v.filePath === current.filePath)) {
      selectLocalVideo(localVideoList.value[0])
      return
    }
    const currentIdx = localVideoList.value.findIndex(v => v.filePath === current.filePath)
    const prevIdx = (currentIdx - 1 + localVideoList.value.length) % localVideoList.value.length
    selectLocalVideo(localVideoList.value[prevIdx])
  }

  // 播放结束自动推进 — 受播放模式控制（顺序/随机/单曲循环）
  function autoPlayNextLocalVideo(): void {
    if (localVideoList.value.length === 0) return

    const mode = localPlayMode.value
    const current = currentLocalVideo.value

    if (mode === PLAY_MODES.SINGLE_LOOP) {
      if (current) {
        selectLocalVideo(current)
      } else {
        selectLocalVideo(localVideoList.value[0])
      }
      return
    }

    if (!current || !localVideoList.value.find(v => v.filePath === current.filePath)) {
      selectLocalVideo(localVideoList.value[0])
      return
    }

    if (mode === PLAY_MODES.RANDOM) {
      const others = localVideoList.value.filter(v => v.filePath !== current.filePath)
      if (others.length === 0) {
        selectLocalVideo(localVideoList.value[0])
      } else {
        const randomIdx = Math.floor(Math.random() * others.length)
        selectLocalVideo(others[randomIdx])
      }
      return
    }

    // SEQUENTIAL (default)
    const currentIdx = localVideoList.value.findIndex(v => v.filePath === current.filePath)
    const nextIdx = (currentIdx + 1) % localVideoList.value.length
    selectLocalVideo(localVideoList.value[nextIdx])
  }

  // ========== 本地直播源列表 ==========
  function sortLocalChannelLives(lives: LocalChannel[]): LocalChannel[] {
    const cctv = lives.filter(c => c.name.startsWith('CCTV'))
    const weis = lives.filter(c => !c.name.startsWith('CCTV'))

    cctv.sort((a, b) => {
      const na = parseInt(a.name.replace(/^CCTV/, '').replace(/\+$/, ''))
      const nb = parseInt(b.name.replace(/^CCTV/, '').replace(/\+$/, ''))
      if (na !== nb) return na - nb
      if (a.name.endsWith('+') && !b.name.endsWith('+')) return 1
      if (!a.name.endsWith('+') && b.name.endsWith('+')) return -1
      return 0
    })

    weis.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
    return [...cctv, ...weis]
  }

  async function loadLocalChannels(): Promise<void> {
    logger.debug('loadLocalChannels: loading verified_channels.json')
    try {
      if (typeof window !== 'undefined' && window.electronAPI?.readLocalChannels) {
        const data = await window.electronAPI.readLocalChannels()
        if (data && Array.isArray(data.lives)) {
          logger.log(`loadLocalChannels: loaded ${data.lives.length} channels`)
          data.lives = sortLocalChannelLives(data.lives)
          localChannelsData.value = data as LocalChannelsData
        } else {
          logger.warn('loadLocalChannels: received invalid data structure', data)
        }
      } else {
        logger.warn('loadLocalChannels: electronAPI not available')
      }
    } catch (e) {
      logger.error('loadLocalChannels failed:', e)
    }
  }

  async function saveLocalChannels(): Promise<boolean> {
    logger.debug('saveLocalChannels: writing verified_channels.json')
    try {
      if (typeof window !== 'undefined' && window.electronAPI?.writeLocalChannels) {
        localChannelsData.value.lives = sortLocalChannelLives(localChannelsData.value.lives)
        const plainData = JSON.parse(JSON.stringify(localChannelsData.value))
        const ok = await window.electronAPI.writeLocalChannels(plainData)
        if (ok) {
          logger.log(`saveLocalChannels: saved ${localChannelsData.value.lives.length} channels`)
        } else {
          logger.warn('saveLocalChannels: write operation returned false')
        }
        return ok
      }
      logger.warn('saveLocalChannels: electronAPI not available')
      return false
    } catch (e) {
      logger.error('saveLocalChannels failed:', e)
      return false
    }
  }

  async function loadYspChannels(): Promise<void> {
    logger.debug('[YSP] loadYspChannels: starting...')
    try {
      if (typeof window !== 'undefined' && window.electronAPI?.readYspChannels) {
        const data = await window.electronAPI.readYspChannels()
        if (data && Array.isArray(data.channels)) {
          yspChannels.value = data.channels.map((c: any) => ({
            name: String(c.name || ''),
            routes: (Array.isArray(c.routes) ? c.routes : (c.url ? [{ name: '默认', url: c.url }] : [])).map((r: any) => ({
              name: String(r.name || ''),
              url: String(r.url || ''),
              type: r.type === 'ijk' ? 'stream' : (r.type || undefined),
            })),
          }))
          logger.info(`[YSP] loaded ${yspChannels.value.length} channels from ysp_channels.json`)
        } else {
          logger.warn('[YSP] loadYspChannels: invalid data structure', data)
        }
      } else {
        logger.warn('[YSP] loadYspChannels: electronAPI not available')
      }
    } catch (e) {
      logger.error('[YSP] loadYspChannels failed:', e)
    }
  }

  async function saveYspChannels(): Promise<boolean> {
    const count = yspChannels.value.length
    logger.debug(`[YSP] saveYspChannels: writing ${count} channels to file...`)
    try {
      if (typeof window !== 'undefined' && window.electronAPI?.writeYspChannels) {
        const plainChannels = yspChannels.value.map((c: YspChannelItem) => ({
          name: String(c.name || ''),
          routes: (c.routes || []).map((r: YspRoute) => {
            const route: any = { name: String(r.name || ''), url: String(r.url || '') }
            if (r.type) route.type = r.type
            return route
          }),
        }))
        const payload = { channels: plainChannels }
        const ok = await window.electronAPI.writeYspChannels(payload)
        if (ok) {
          logger.info(`[YSP] saveYspChannels: wrote ${count} channels successfully`)
        } else {
          logger.error(`[YSP] saveYspChannels: write returned false for ${count} channels`)
        }
        return ok
      }
      logger.warn('[YSP] saveYspChannels: electronAPI not available')
      return false
    } catch (e) {
      logger.error('[YSP] saveYspChannels failed:', e)
      return false
    }
  }

  // ========== YSP 频道/线路切换 ==========

  const yspCurrentChannel = computed<YspChannelItem | null>(() => {
    if (yspCurrentChannelIndex.value >= 0 && yspCurrentChannelIndex.value < yspChannels.value.length) {
      return yspChannels.value[yspCurrentChannelIndex.value]
    }
    return null
  })

  const yspCurrentRoute = computed<YspRoute | null>(() => {
    const ch = yspCurrentChannel.value
    if (!ch || !ch.routes || ch.routes.length === 0) return null
    const idx = Math.min(yspCurrentRouteIndex.value, ch.routes.length - 1)
    return ch.routes[idx] || null
  })

  const yspCurrentRouteType = computed(() => {
    return yspCurrentRoute.value?.type || ''
  })

  function selectYspChannel(index: number): void {
    if (index < 0 || index >= yspChannels.value.length) return
    const ch = yspChannels.value[index]
    const routes = ch.routes || []
    if (routes.length === 0) {
      logger.warn(`[YSP] selectYspChannel: no routes for "${ch.name}"`)
      return
    }
    // 官网直播流默认线路：始终优先选择「视频流解析线路」（type === 'stream'），
    // 该线路支持下载/录屏/投屏/悬浮窗/画中画等完整功能，便于切频道时无缝镜像。
    // 当央视频与央视网两条 stream 线路同时存在时，优先选择「视频流解析-央视网」
    // （官方网页同源解析）；否则回退到第一条 stream 线路，再回退到第一条线路。
    let routeIndex = 0
    let streamIdx = routes.findIndex((r) => r.type === 'stream' && /央视网/.test(r.name))
    if (streamIdx < 0) streamIdx = routes.findIndex((r) => r.type === 'stream')
    if (streamIdx >= 0) routeIndex = streamIdx
    yspCurrentChannelIndex.value = index
    yspCurrentRouteIndex.value = routeIndex
    const route = routes[routeIndex]
    // 清除其他播放模式
    currentChannel.value = null
    currentLocalVideo.value = null
    externalPlayInfo.value = null
    activeLocalLiveChannelIndex.value = -1
    activePlayMode.value = null
    // 清除官网广播源状态，避免切换到直播模块后广播黑屏/控制条状态残留污染
    clearRadioPlayState()
    radioCurrentChannelIndex.value = -1
    radioCurrentRouteIndex.value = 0
    applyYspRoute(route, ch.name)
    // 官网直播源：仅记录频道+线路，不记录时间
    commitLastPlay({ mode: 'ysp', time: 0, yspChannelIndex: index, yspRouteIndex: routeIndex })
  }

  function detectYspSite(url: string): string {
    try {
      const host = new URL(url).hostname.toLowerCase()
      if (host.includes('yangshipin.cn')) return 'yangshipin'
      if (host.includes('tv.cctv.com')) return 'cctv'
      if (host.includes('lotustv.mo')) return 'lotustv'
      if (host.includes('quklive.com')) return 'quklive'
      if (host.includes('iqilu.com')) return 'iqilu'
      if (host.includes('mgtv.com')) return 'mgtv'
      if (host.includes('jstv.com')) return 'jstv'
      if (host.includes('hkstv.tv')) return 'hkstv'
      if (host.includes('sxrtv.com')) return 'sxrtv'
      if (host.includes('gdtv.cn')) return 'gdtv'
      if (host.includes('jxntv.cn')) return 'jxntv'
      if (host.includes('hnntv.cn')) return 'hnntv'
      if (host.includes('gxtv.cn')) return 'gxtv'
      if (host.includes('snrtv.com')) return 'snrtv'
      if (host.includes('fjtv.net')) return 'fjtv'
      if (host.includes('qtv.com.cn')) return 'qtv'
      if (host.includes('cztv.com')) return 'cztv'
      if (host.includes('kankanews.com')) return 'kankanews'
      if (host.includes('gzstv.com')) return 'gzstv'
      if (host.includes('nmtv.cn')) return 'nmtv'
      if (host.includes('dbw.cn')) return 'dbw'
      if (host.includes('hebrts.cn')) return 'hebrtv'
      if (host.includes('news.hbtv.com.cn')) return 'hbtv'
      if (host.includes('cbg.cn')) return 'chongqing'
      if (host.includes('gstv.com.cn')) return 'gansu'
      if (host.includes('yntv.cn')) return 'yunnan'
      if (host.includes('vtibet.cn')) return 'xizang'
      if (host.includes('zhufengyunxz.cn')) return 'xizang'
      // 未识别站点统一返回 'generic'，交给 sniffer 的通用 HTTP 抓取兜底解析。
      // 严禁回落到 'yangshipin'，否则会用错误的 pid 走央视频解析导致必然失败，
      // 表现为“切到视频流解析线路后仍是网页版”。
      return 'generic'
    } catch (_) {
      return 'generic'
    }
  }

  // 路由/频道切换请求序号：用于丢弃“过期”的异步解析结果，
  // 避免快速切换网页版/视频流解析版时旧线程回写覆盖新状态。
  let yspRouteRequestSeq = 0

  // 播放地址刷新序号：视频流解析模式下播放地址（央视频 CDN m3u8）是一次性 token，
  // 每次切换解码模式都必须重新解析拿全新 token。该序号变化会强制播放器重新加载，
  // 即使新旧地址字符串完全一致也能触发重载。
  const streamRefreshSeq = ref(0)

  // 由线路地址构造站点解析元数据（站点 + pid + 页面地址）
  function buildYspSiteMeta(route: YspRoute) {
    const pidMatch = route.url.match(/[?&]pid=(\d+)/)
    return {
      site: detectYspSite(route.url),
      pid: pidMatch ? pidMatch[1] : undefined,
      pageUrl: route.url,
    }
  }

  // 视频流解析模式：强制清空主进程解析缓存并重新解析，拿到全新一次性 token。
  // 返回新的播放地址（失败返回空字符串，调用方按原逻辑回退）。
  async function refreshSnifferStream(): Promise<string> {
    const route = yspCurrentRoute.value
    const current = externalPlayInfo.value
    if (!route || route.type !== 'stream' || !current || !externalPlayFromRoute.value) return ''
    const meta = buildYspSiteMeta(route)
    // 未识别站点（generic）无法按站点接口重新签发地址，保持原有重载逻辑。
    if (!meta.site || meta.site === 'generic') return ''
    if (typeof window === 'undefined' || !window.electronAPI?.resolvePlayUrl) return ''
    try {
      const result = await window.electronAPI.resolvePlayUrl({
        ...meta,
        forceRefresh: true,
      })
      if (!result || !result.success || !result.urls || result.urls.length === 0) {
        logger.warn('[YSP] refreshSnifferStream: 重新解析未取得新播放地址')
        return ''
      }
      const fresh = result.urls[0]
      if (!fresh || !fresh.url) return ''
      const isM3u8 = fresh.url.toLowerCase().includes('.m3u8')
      externalPlayInfo.value = {
        url: fresh.url,
        headers: fresh.headers || {},
        format: isM3u8 ? 'm3u8' : '',
        title: current.title,
        isLive: typeof fresh.isLive === 'boolean' ? fresh.isLive : true,
      }
      streamRefreshSeq.value++
      logger.info(`[YSP] refreshSnifferStream: 已换用全新一次性 token url="${fresh.url.substring(0, 80)}"`)
      return fresh.url
    } catch (e: any) {
      logger.warn(`[YSP] refreshSnifferStream error: ${e?.message || e}`)
      return ''
    }
  }

  async function applyYspRoute(route: YspRoute, channelName: string): Promise<void> {
    const requestSeq = ++yspRouteRequestSeq
    if (route.type === 'stream') {
      yspIsStreamMode.value = true
      yspWebviewUrl.value = ''
      yspWebviewTitle.value = ''
      yspStreamError.value = ''
      // 立即清理上一轮外部播放资源，避免旧视频线程在新地址解析期间继续占用
      externalPlayInfo.value = null
      externalPlayFromRoute.value = false
      // 保持视频流解析模式不变，避免切线路时 activePlayMode 短暂置空导致悬浮窗被关闭
      activePlayMode.value = 'sniffer'

      let videoUrl = ''
      let videoHeaders: Record<string, string> = {}
      let videoIsLive = true
      if (typeof window !== 'undefined' && window.electronAPI?.resolvePlayUrl) {
        try {
          const siteMeta = buildYspSiteMeta(route)
          const result = await window.electronAPI.resolvePlayUrl(siteMeta)
          if (result && result.success && result.urls.length > 0) {
            videoUrl = result.urls[0].url
            videoHeaders = result.urls[0].headers || {}
            videoIsLive = typeof result.urls[0].isLive === 'boolean' ? result.urls[0].isLive : true
            logger.info(`[YSP] applyYspRoute: stream resolved (site=${siteMeta.site}) url="${videoUrl.substring(0, 80)}"`)
          } else {
            logger.warn(`[YSP] applyYspRoute: stream resolve returned no URLs for ${route.url.substring(0, 60)}`)
          }
        } catch (e: any) {
          logger.warn(`[YSP] applyYspRoute: stream resolve error: ${e?.message || e}`)
        }
      }

      // 解析期间若发生了新的路由/频道切换，则丢弃本次结果（含异常路径），
      // 避免旧线程在失败回退时把 webview/stream 状态覆盖回旧频道。
      if (requestSeq !== yspRouteRequestSeq) {
        logger.info(`[YSP] applyYspRoute: discard stale resolve result (seq=${requestSeq})`)
        return
      }

      if (videoUrl) {
        const isM3u8 = videoUrl.toLowerCase().includes('.m3u8')
        const format = isM3u8 ? 'm3u8' : ''
        yspStreamError.value = ''
        externalPlayInfo.value = { url: videoUrl, headers: videoHeaders, format, title: `${channelName} (${route.name})`, isLive: videoIsLive }
        externalPlayFromRoute.value = true
        activePlayMode.value = 'sniffer'
      } else {
        // 视频流解析模式严禁回退网页：解析失败时保持流模式、清空播放地址并给出提示，
        // 绝不加载 webview，也绝不把网页地址当成流地址交给播放器/FFmpeg。
        // 关键：保持 activePlayMode = 'sniffer'，这样播放控制栏的线路切换按钮仍然显示，
        // 用户可以直接切到其他线路重试；若置为 null，按钮会被 updateControlLabels 隐藏。
        logger.warn(`[YSP] applyYspRoute: stream resolve failed, webview fallback is disabled in stream mode url="${route.url.substring(0, 60)}"`)
        yspIsStreamMode.value = true
        yspWebviewUrl.value = ''
        yspWebviewTitle.value = ''
        yspStreamError.value = `${channelName}（${route.name}）未能解析出可播放的直播流地址`
        externalPlayInfo.value = null
        externalPlayFromRoute.value = false
        activePlayMode.value = 'sniffer'
      }
    } else {
      yspIsStreamMode.value = false
      yspStreamError.value = ''
      yspWebviewUrl.value = route.url
      yspWebviewTitle.value = `${channelName} (${route.name})`
      externalPlayInfo.value = null
      externalPlayFromRoute.value = false
      activePlayMode.value = null
      logger.info(`[YSP] applyYspRoute: webview mode url="${route.url.substring(0, 60)}"`)
    }
  }

  function nextYspChannel(): void {
    if (yspChannels.value.length === 0) return
    let idx = yspCurrentChannelIndex.value + 1
    if (idx >= yspChannels.value.length) idx = 0
    selectYspChannel(idx)
  }

  function prevYspChannel(): void {
    if (yspChannels.value.length === 0) return
    let idx = yspCurrentChannelIndex.value - 1
    if (idx < 0) idx = yspChannels.value.length - 1
    selectYspChannel(idx)
  }

  function nextYspRoute(): void {
    const ch = yspCurrentChannel.value
    if (!ch || !ch.routes || ch.routes.length <= 1) return
    let idx = yspCurrentRouteIndex.value + 1
    if (idx >= ch.routes.length) idx = 0
    yspCurrentRouteIndex.value = idx
    const route = ch.routes[idx]
    // 切换线路前先清零旧播放状态，确保两种模式互斥
    externalPlayInfo.value = null
    yspWebviewUrl.value = ''
    yspWebviewTitle.value = ''
    applyYspRoute(route, ch.name)
    patchLastPlay({ yspRouteIndex: idx })
  }

  function prevYspRoute(): void {
    const ch = yspCurrentChannel.value
    if (!ch || !ch.routes || ch.routes.length <= 1) return
    let idx = yspCurrentRouteIndex.value - 1
    if (idx < 0) idx = ch.routes.length - 1
    yspCurrentRouteIndex.value = idx
    const route = ch.routes[idx]
    // 切换线路前先清零旧播放状态，确保两种模式互斥
    externalPlayInfo.value = null
    yspWebviewUrl.value = ''
    yspWebviewTitle.value = ''
    applyYspRoute(route, ch.name)
    patchLastPlay({ yspRouteIndex: idx })
  }

  function toggleYspPlay(): void {
    // 模拟点击 webview 中的视频元素
    if (yspIsStreamMode.value) {
      // 视频流解析模式：使用 VideoPlayer 控制播放
      if (videoPaused.value) {
        playing.value = true
        videoPaused.value = false
      } else {
        playing.value = false
        videoPaused.value = true
      }
    }
  }

  function toggleYspMute(): void {
    muted.value = !muted.value
  }

  // ========== 官网广播源（央广云听广播）频道/线路切换 ==========

  const radioCurrentChannel = computed<RadioChannelItem | null>(() => {
    if (radioCurrentChannelIndex.value >= 0 && radioCurrentChannelIndex.value < radioChannels.value.length) {
      return radioChannels.value[radioCurrentChannelIndex.value]
    }
    return null
  })

  const radioCurrentRoute = computed<RadioRoute | null>(() => {
    const ch = radioCurrentChannel.value
    if (!ch || !ch.routes || ch.routes.length === 0) return null
    const idx = Math.min(radioCurrentRouteIndex.value, ch.routes.length - 1)
    return ch.routes[idx] || null
  })

  // 广播线路仅央广云听一个专属站点；web 版线路 URL 也落在 radio.cn 域名下，
  // 但 type 非 stream，不会进入音频流解析分支。
  function detectRadioSite(url: string): string {
    try {
      const host = new URL(url).hostname.toLowerCase()
      if (host.includes('radio.cn') || host.includes('cnr.cn')) return 'cnr-radio'
      return 'generic'
    } catch (_) {
      return 'generic'
    }
  }

  function buildRadioSiteMeta(route: RadioRoute) {
    return {
      site: detectRadioSite(route.url),
      pageUrl: route.url,
    }
  }

  async function applyRadioRoute(route: RadioRoute, channelName: string): Promise<void> {
    if (route.type === 'stream') {
      radioIsStreamMode.value = true
      radioWebviewUrl.value = ''
      radioWebviewTitle.value = ''
      radioStreamError.value = ''
      // 立即清理上一轮外部播放资源，避免旧音频线程在新地址解析期间继续占用
      externalPlayInfo.value = null
      externalPlayFromRoute.value = false
      // 保持音频流解析模式不变，避免切线路时 activePlayMode 短暂置空导致播放控制被隐藏
      activePlayMode.value = 'sniffer'

      let audioUrl = ''
      let audioHeaders: Record<string, string> = {}
      if (typeof window !== 'undefined' && window.electronAPI?.resolvePlayUrl) {
        try {
          const siteMeta = buildRadioSiteMeta(route)
          const result = await window.electronAPI.resolvePlayUrl(siteMeta)
          if (result && result.success && result.urls.length > 0) {
            audioUrl = result.urls[0].url
            audioHeaders = result.urls[0].headers || {}
            logger.info(`[RADIO] applyRadioRoute: stream resolved url="${audioUrl.substring(0, 80)}"`)
          } else {
            logger.warn(`[RADIO] applyRadioRoute: stream resolve returned no URLs for ${route.url.substring(0, 60)}`)
          }
        } catch (e: any) {
          logger.warn(`[RADIO] applyRadioRoute: stream resolve error: ${e?.message || e}`)
        }
      }

      if (audioUrl) {
        const isM3u8 = audioUrl.toLowerCase().includes('.m3u8')
        const format = isM3u8 ? 'm3u8' : ''
        radioStreamError.value = ''
        externalPlayInfo.value = { url: audioUrl, headers: audioHeaders, format, title: `${channelName} (${route.name})`, isLive: true }
        externalPlayFromRoute.value = false
        activePlayMode.value = 'sniffer'
      } else {
        // 音频流解析模式严禁回退网页：解析失败时保持流模式、清空播放地址并给出提示。
        radioIsStreamMode.value = true
        radioWebviewUrl.value = ''
        radioWebviewTitle.value = ''
        radioStreamError.value = `${channelName}（${route.name}）未能解析出可播放的音频流地址`
        externalPlayInfo.value = null
        externalPlayFromRoute.value = false
        activePlayMode.value = 'sniffer'
      }
    } else {
      radioIsStreamMode.value = false
      radioStreamError.value = ''
      radioWebviewUrl.value = route.url
      radioWebviewTitle.value = `${channelName} (${route.name})`
      externalPlayInfo.value = null
      externalPlayFromRoute.value = false
      activePlayMode.value = null
      logger.info(`[RADIO] applyRadioRoute: webview mode url="${route.url.substring(0, 60)}"`)
    }
  }

  function selectRadioChannel(index: number): void {
    if (index < 0 || index >= radioChannels.value.length) return
    const ch = radioChannels.value[index]
    const routes = ch.routes || []
    if (routes.length === 0) {
      logger.warn(`[RADIO] selectRadioChannel: no routes for "${ch.name}"`)
      return
    }
    // 广播默认线路：优先「音频流解析线路」（type === 'stream'），支持下载/录屏等完整功能。
    let routeIndex = 0
    const streamIdx = routes.findIndex((r) => r.type === 'stream')
    if (streamIdx >= 0) routeIndex = streamIdx
    radioCurrentChannelIndex.value = index
    radioCurrentRouteIndex.value = routeIndex
    const route = routes[routeIndex]
    // 清除其他播放模式（含官网直播源 webview / 本地视频 / 本地直播源）
    currentChannel.value = null
    currentLocalVideo.value = null
    externalPlayInfo.value = null
    activeLocalLiveChannelIndex.value = -1
    activePlayMode.value = null
    clearYspPlayState()
    applyRadioRoute(route, ch.name)
    // 官网广播源：仅记录频道+线路，不记录时间
    commitLastPlay({ mode: 'radio', time: 0, radioChannelIndex: index, radioRouteIndex: routeIndex })
  }

  function nextRadioChannel(): void {
    if (radioChannels.value.length === 0) return
    let idx = radioCurrentChannelIndex.value + 1
    if (idx >= radioChannels.value.length) idx = 0
    selectRadioChannel(idx)
  }

  function prevRadioChannel(): void {
    if (radioChannels.value.length === 0) return
    let idx = radioCurrentChannelIndex.value - 1
    if (idx < 0) idx = radioChannels.value.length - 1
    selectRadioChannel(idx)
  }

  function nextRadioRoute(): void {
    const ch = radioCurrentChannel.value
    if (!ch || !ch.routes || ch.routes.length <= 1) return
    let idx = radioCurrentRouteIndex.value + 1
    if (idx >= ch.routes.length) idx = 0
    radioCurrentRouteIndex.value = idx
    const route = ch.routes[idx]
    externalPlayInfo.value = null
    radioWebviewUrl.value = ''
    radioWebviewTitle.value = ''
    applyRadioRoute(route, ch.name)
    patchLastPlay({ radioRouteIndex: idx })
  }

  function prevRadioRoute(): void {
    const ch = radioCurrentChannel.value
    if (!ch || !ch.routes || ch.routes.length <= 1) return
    let idx = radioCurrentRouteIndex.value - 1
    if (idx < 0) idx = ch.routes.length - 1
    radioCurrentRouteIndex.value = idx
    const route = ch.routes[idx]
    externalPlayInfo.value = null
    radioWebviewUrl.value = ''
    radioWebviewTitle.value = ''
    applyRadioRoute(route, ch.name)
    patchLastPlay({ radioRouteIndex: idx })
  }

  async function loadRadioChannels(): Promise<void> {
    logger.debug('[RADIO] loadRadioChannels: starting...')
    try {
      if (typeof window !== 'undefined' && window.electronAPI?.readRadioChannels) {
        const data = await window.electronAPI.readRadioChannels()
        if (data && Array.isArray(data.channels)) {
          radioChannels.value = data.channels.map((c: any) => ({
            name: String(c.name || ''),
            routes: (Array.isArray(c.routes) ? c.routes : (c.url ? [{ name: '默认', url: c.url }] : [])).map((r: any) => ({
              name: String(r.name || ''),
              url: String(r.url || ''),
              type: r.type === 'stream' ? 'stream' : undefined,
            })),
          }))
          logger.info(`[RADIO] loaded ${radioChannels.value.length} channels from radio_channels.json`)
        } else {
          logger.warn('[RADIO] loadRadioChannels: invalid data structure', data)
        }
      } else {
        logger.warn('[RADIO] loadRadioChannels: electronAPI not available')
      }
    } catch (e) {
      logger.error('[RADIO] loadRadioChannels failed:', e)
    }
  }

  async function saveRadioChannels(): Promise<boolean> {
    const count = radioChannels.value.length
    try {
      if (typeof window !== 'undefined' && window.electronAPI?.writeRadioChannels) {
        const plainChannels = radioChannels.value.map((c: RadioChannelItem) => ({
          name: String(c.name || ''),
          routes: (c.routes || []).map((r: RadioRoute) => {
            const route: any = { name: String(r.name || ''), url: String(r.url || '') }
            if (r.type) route.type = r.type
            return route
          }),
        }))
        const ok = await window.electronAPI.writeRadioChannels({ channels: plainChannels })
        logger.info(`[RADIO] saveRadioChannels: wrote ${count} channels, ok=${ok}`)
        return ok
      }
      logger.warn('[RADIO] saveRadioChannels: electronAPI not available')
      return false
    } catch (e) {
      logger.error('[RADIO] saveRadioChannels failed:', e)
      return false
    }
  }

  // 从央广云听官方接口拉取广播频道，映射为「官方网页 + 音频流」双线路。
  // 返回导入数量；失败返回 -1。
  async function fetchRadioChannelsFromApi(): Promise<number> {
    if (typeof window === 'undefined' || !window.electronAPI?.radioFetchChannels) return -1
    try {
      const result = await window.electronAPI.radioFetchChannels()
      if (!result || !result.success) {
        logger.warn(`[RADIO] fetchRadioChannelsFromApi failed: ${result?.message || 'unknown'}`)
        return -1
      }
      const list = result.channels || []
      const mapped: RadioChannelItem[] = list.map((item: { id: string; name: string; streamUrl: string; cnrId?: string; cnrPlayUrl?: string }) => {
        const name = String(item.name || '').trim()
        const id = String(item.id || '').trim()
        const cnrId = String(item.cnrId || '').trim()
        const cnrPlayUrl = String(item.cnrPlayUrl || '').trim()
        const enc = encodeURIComponent(name)
        const routes: RadioRoute[] = []
        // 线路1：云听网页（radio.cn 官方电台聚合页，仅当云听存在该频道时提供）
        if (item.streamUrl) {
          routes.push({
            name: '云听',
            url: `https://www.radio.cn/pc-portal/erji/radioStation.html?channelName=${enc}`,
            type: undefined,
          })
        }
        // 线路2：央广网网页（cnr.cn 官方广播直播页，仅当央广网存在该频道时提供）
        if (cnrPlayUrl) {
          routes.push({ name: '央广网', url: cnrPlayUrl, type: undefined })
        }
        // 线路3：音频流解析（去浏览器化：云听主路径 + 央广网备选，同一线路双方案）
        routes.push({
          name: '音频流解析',
          url: `https://ytmsout.radio.cn/web/appBroadcast/list?categoryId=0&provinceCode=0&channelId=${encodeURIComponent(id)}&channelName=${enc}&cnrId=${encodeURIComponent(cnrId)}`,
          type: 'stream',
        })
        return { name, routes }
      })
      if (mapped.length === 0) {
        logger.warn('[RADIO] fetchRadioChannelsFromApi: empty channel list')
        return -1
      }
      radioChannels.value = mapped
      await saveRadioChannels()
      logger.info(`[RADIO] fetchRadioChannelsFromApi: imported ${mapped.length} channels`)
      return mapped.length
    } catch (e: any) {
      logger.error(`[RADIO] fetchRadioChannelsFromApi error: ${e?.message || e}`)
      return -1
    }
  }

  function selectLocalLiveChannel(index: number): void {
    const list = localChannelsData.value.lives
    const item = list[index]
    if (!item) {
      logger.warn(`selectLocalLiveChannel: index ${index} out of range (total: ${list.length})`)
      return
    }
    const url = item.urls?.[0] || ''
    if (!url) {
      logger.warn(`selectLocalLiveChannel: index=${index} name="${item.name}" has no URL`)
      return
    }
    logger.log(`selectLocalLiveChannel: index=${index} name="${item.name}" urls=${item.urls.length} url=${url.substring(0, 60)}`)
    const format = url.toLowerCase().includes('.m3u8') ? 'm3u8' : ''
    externalPlayInfo.value = { url, headers: {}, format, title: item.name, isLive: true }
    currentChannel.value = null
    currentLocalVideo.value = null
    localLiveChannelSourceIndex.value = 0
    activeLocalLiveChannelIndex.value = index
    activePlayMode.value = 'locallive'
    clearYspPlayState()
    clearRadioPlayState()
    // 本地直播源：仅记录频道+线路，不记录时间
    commitLastPlay({
      mode: 'locallive',
      time: 0,
      liveChannelIndex: index,
      liveSourceIndex: 0,
    })
  }

  function playNextLocalLiveChannel(): void {
    const list = localChannelsData.value.lives
    if (list.length === 0) return
    let idx = activeLocalLiveChannelIndex.value + 1
    if (idx >= list.length) idx = 0
    logger.debug(`playNextLocalLiveChannel: ${activeLocalLiveChannelIndex.value} → ${idx} (total: ${list.length})`)
    selectLocalLiveChannel(idx)
  }

  function playPrevLocalLiveChannel(): void {
    const list = localChannelsData.value.lives
    if (list.length === 0) return
    let idx = activeLocalLiveChannelIndex.value - 1
    if (idx < 0) idx = list.length - 1
    logger.debug(`playPrevLocalLiveChannel: ${activeLocalLiveChannelIndex.value} → ${idx} (total: ${list.length})`)
    selectLocalLiveChannel(idx)
  }

  function clearLocalLiveChannel(): void {
    logger.debug(`clearLocalLiveChannel: was index=${activeLocalLiveChannelIndex.value}`)
    activeLocalLiveChannelIndex.value = -1
    localLiveChannelSourceIndex.value = 0
  }

  function switchLocalLiveNextSource(): void {
    const info = localChannelCurrentInfo.value
    if (!info || info.urls.length <= 1) return
    let idx = localLiveChannelSourceIndex.value + 1
    if (idx >= info.urls.length) idx = 0
    localLiveChannelSourceIndex.value = idx
    patchLastPlay({ liveSourceIndex: idx })
    logger.log(`switchLocalLiveNextSource: sourceIndex ${idx}/${info.urls.length}`)
  }

  function switchLocalLivePrevSource(): void {
    const info = localChannelCurrentInfo.value
    if (!info || info.urls.length <= 1) return
    let idx = localLiveChannelSourceIndex.value - 1
    if (idx < 0) idx = info.urls.length - 1
    localLiveChannelSourceIndex.value = idx
    patchLastPlay({ liveSourceIndex: idx })
    logger.log(`switchLocalLivePrevSource: sourceIndex ${idx}/${info.urls.length}`)
  }

  // ==================== 快捷键 ====================
  interface ShortcutDef {
    key: string
    ctrl: boolean
    shift: boolean
    alt: boolean
    meta: boolean
  }

  interface ShortcutItem {
    id: string
    name: string
    def: ShortcutDef
  }

  const DEFAULT_SHORTCUTS: Record<string, ShortcutDef> = {
    channelList:     { key: 'c',        ctrl: false, shift: false, alt: false, meta: false },
    localVideo:      { key: 'v',        ctrl: false, shift: false, alt: false, meta: false },
    localChannels:   { key: 'k',        ctrl: false, shift: false, alt: false, meta: false },
    yspPanel:        { key: 'o',        ctrl: false, shift: false, alt: false, meta: false },
    livesPanel:      { key: 'l',        ctrl: false, shift: false, alt: false, meta: false },
    sourceManager:   { key: 's',        ctrl: true,  shift: true,  alt: false, meta: false },
    toolsDialog:     { key: 'x',        ctrl: true,  shift: true,  alt: false, meta: false },
    dlna:            { key: 'd',        ctrl: true,  shift: true,  alt: false, meta: false },
    settings:        { key: ',',        ctrl: true,  shift: false, alt: false, meta: false },
    refreshSource:   { key: 'F5',       ctrl: false, shift: false, alt: false, meta: false },
    fullscreen:      { key: 'F11',      ctrl: false, shift: false, alt: false, meta: false },
    prevChannel:     { key: 'ArrowUp',   ctrl: false, shift: false, alt: false, meta: false },
    nextChannel:     { key: 'ArrowDown', ctrl: false, shift: false, alt: false, meta: false },
    prevSource:      { key: 'ArrowLeft', ctrl: false, shift: false, alt: false, meta: false },
    nextSource:      { key: 'ArrowRight',ctrl: false, shift: false, alt: false, meta: false },
    escape:          { key: 'Escape',    ctrl: false, shift: false, alt: false, meta: false },
  }

  const SHORTCUT_NAMES: Record<string, string> = {
    channelList:     '频道列表',
    localVideo:      '本地视频列表',
    localChannels:   '本地直播源',
    yspPanel:        '官网直播源',
    livesPanel:      '直播节目',
    sourceManager:   '直播源管理',
    toolsDialog:     '工具箱',
    dlna:            'DLNA投屏',
    settings:        '设置',
    refreshSource:   '刷新当前源',
    fullscreen:      '全屏',
    prevSource:      '上一线路',
    nextSource:      '下一线路',
    prevChannel:     '上一个频道',
    nextChannel:     '下一个频道',
    escape:          '关闭所有面板',
  }

  function loadShortcuts(): Record<string, ShortcutDef> {
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.SHORTCUTS)
      if (raw) {
        const parsed = JSON.parse(raw) as Record<string, ShortcutDef>
        const result: Record<string, ShortcutDef> = {}
        for (const id of Object.keys(DEFAULT_SHORTCUTS)) {
          if (parsed[id] && typeof parsed[id].key === 'string') {
            result[id] = parsed[id]
          } else {
            result[id] = { ...DEFAULT_SHORTCUTS[id] }
          }
        }
        return result
      }
    } catch {}
    const result: Record<string, ShortcutDef> = {}
    for (const id of Object.keys(DEFAULT_SHORTCUTS)) {
      result[id] = { ...DEFAULT_SHORTCUTS[id] }
    }
    return result
  }

  const shortcuts = ref<Record<string, ShortcutDef>>(loadShortcuts())

  function saveShortcuts(): void {
    localStorage.setItem(STORAGE_KEYS.SHORTCUTS, JSON.stringify(shortcuts.value))
  }

  function matchShortcut(e: KeyboardEvent, id: string): boolean {
    const s = shortcuts.value[id]
    if (!s || !s.key) return false
    const eventKey = e.key
    const shortcutKey = s.key
    let keysMatch: boolean
    if (eventKey.length === 1 && shortcutKey.length === 1) {
      keysMatch = eventKey.toLowerCase() === shortcutKey.toLowerCase()
    } else {
      keysMatch = eventKey === shortcutKey
    }
    return keysMatch
      && e.ctrlKey === s.ctrl
      && e.shiftKey === s.shift
      && e.altKey === s.alt
      && e.metaKey === s.meta
  }

  function matchAnyShortcut(e: KeyboardEvent): string | null {
    for (const id of Object.keys(shortcuts.value)) {
      if (matchShortcut(e, id)) return id
    }
    return null
  }

  function setShortcut(id: string, def: ShortcutDef): void {
    shortcuts.value[id] = def
    saveShortcuts()
  }

  function clearShortcut(id: string): void {
    shortcuts.value[id] = { key: '', ctrl: false, shift: false, alt: false, meta: false }
    saveShortcuts()
  }

  function resetShortcut(id: string): void {
    if (DEFAULT_SHORTCUTS[id]) {
      shortcuts.value[id] = { ...DEFAULT_SHORTCUTS[id] }
      saveShortcuts()
    }
  }

  function shortcutEventToDef(e: KeyboardEvent): ShortcutDef {
    // 排除纯修饰键
    const modKeys = ['Control', 'Shift', 'Alt', 'Meta']
    const key = modKeys.includes(e.key) ? '' : e.key
    return { key, ctrl: e.ctrlKey, shift: e.shiftKey, alt: e.altKey, meta: e.metaKey }
  }

  function formatShortcutDisplay(def: ShortcutDef): string {
    if (!def.key) return '未设置'
    const parts: string[] = []
    if (def.ctrl) parts.push('Ctrl')
    if (def.shift) parts.push('Shift')
    if (def.alt) parts.push('Alt')
    if (def.meta) parts.push('Meta')
    let keyDisplay = def.key
    if (keyDisplay === ' ') keyDisplay = 'Space'
    else if (keyDisplay === 'ArrowUp') keyDisplay = '↑'
    else if (keyDisplay === 'ArrowDown') keyDisplay = '↓'
    else if (keyDisplay.length === 1) keyDisplay = keyDisplay.toUpperCase()
    parts.push(keyDisplay)
    return parts.join('+')
  }

  function getShortcutList(): ShortcutItem[] {
    const list: ShortcutItem[] = []
    for (const id of Object.keys(DEFAULT_SHORTCUTS)) {
      list.push({
        id,
        name: SHORTCUT_NAMES[id] || id,
        def: shortcuts.value[id] || DEFAULT_SHORTCUTS[id],
      })
    }
    return list
  }

  return {
    sourceList,
    sortedSourceList,
    sourceStats,
    sourceError,
    connectivityTesting,
    connectivityMode,
    connectivityProgress,
    showToolsDialog,
    currentSource,
    channelGroups,
    currentGroupIndex,
    currentChannel,
    channelsLoading,
    livesGroups,
    currentLivesIndex,
    currentGroup,
    currentUrl,
    currentHeaders,
    currentFormat,
    currentIsLive,
    playbackTime,
    pendingLocalSeek,
    floatSource,
    volume,
    muted,
    playing,
    videoPaused,
    playbackReadySeq,
    markPlaybackReady,
    showChannelList,
    showSourceManager,
    showLivesPanel,
    showYspPanel,
    externalPlayInfo,
    pendingSniffUrl,
    showDlna,
    castQuality,
    castFormat,
    castMode,
    castAdbPath,
    saveCastSettings,
    initCastSettings,
    toolQuickStart,
    showSyncTVPanel,
    showSettings,
    decodeMode,
    ffmpegPath,
    builtinFfmpegPath,
    mpvPath,
    vlcPath,
    localVideoList,
    localVideoBranches,
    activeLocalVideoBranchId,
    localPlayMode,
    currentLocalVideo,
    showLocalVideoList,
    activePlayMode,
    initSources,
    initBuiltinFfmpeg,
    setCurrentSource,
    addSource,
    removeSource,
    updateSource,
    loadChannels,
    selectChannel,
    selectLives,
    switchNextSource,
    switchPrevSource,
    runConnectivityTest,
    cancelConnectivityTest,
    refreshCurrentSource,
    persistSourceStats,
    flushSourceStats,
    flushLastPlay,
    playExternalUrl,
    clearExternalPlay,
    setDecodeMode,
    setFfmpegPath,
    setMpvPath,
    setVlcPath,
    subtitleStyleVersion,
    bumpSubtitleStyleVersion,
    addLocalVideos,
    removeLocalVideo,
    removeLocalVideoGroup,
    removeUngroupedLocalVideos,
    clearLocalVideos,
    addLocalVideoBranch,
    removeLocalVideoBranch,
    renameLocalVideoBranch,
    setActiveLocalVideoBranch,
    selectLocalVideo,
    setLocalPlayMode,
    playNextLocalVideo,
    playPreviousLocalVideo,
    autoPlayNextLocalVideo,
    loadLocalChannels,
    saveLocalChannels,
    localChannelsData,
    localChannelCurrentInfo,
    showLocalChannelsList,
    activeLocalLiveChannelIndex,
    localLiveChannelSourceIndex,
    selectLocalLiveChannel,
    playNextLocalLiveChannel,
    playPrevLocalLiveChannel,
    clearLocalLiveChannel,
    switchLocalLiveNextSource,
    switchLocalLivePrevSource,
    yspChannels,
    loadYspChannels,
    saveYspChannels,
    yspWebviewUrl,
    yspWebviewTitle,
    yspCurrentChannelIndex,
    yspCurrentRouteIndex,
    yspIsStreamMode,
    yspStreamError,
    yspCurrentChannel,
    yspCurrentRoute,
    yspCurrentRouteType,
    selectYspChannel,
    nextYspChannel,
    prevYspChannel,
    nextYspRoute,
    prevYspRoute,
    streamRefreshSeq,
    refreshSnifferStream,
    toggleYspPlay,
    toggleYspMute,
    showRadioPanel,
    radioChannels,
    loadRadioChannels,
    saveRadioChannels,
    fetchRadioChannelsFromApi,
    radioWebviewUrl,
    radioWebviewTitle,
    radioCurrentChannelIndex,
    radioCurrentRouteIndex,
    radioIsStreamMode,
    radioStreamError,
    radioCurrentChannel,
    radioCurrentRoute,
    selectRadioChannel,
    nextRadioChannel,
    prevRadioChannel,
    nextRadioRoute,
    prevRadioRoute,
    mpvActive,
    openMpv,
    closeMpv,
    // 快捷键
    shortcuts,
    matchShortcut,
    matchAnyShortcut,
    setShortcut,
    clearShortcut,
    resetShortcut,
    shortcutEventToDef,
    formatShortcutDisplay,
    getShortcutList,
    // 记忆播放
    updatePlaybackTime,
    restoreLastPlay,
    recordPlaybackFormat,
  }
})

function yieldTick(): Promise<void> {
  return new Promise(r => setTimeout(r, 0))
}