<template>
  <div class="dlna-panel">
    <div class="dlna-header">
      <h3 class="dlna-title">📡 投屏</h3>
      <div class="dlna-header-actions">
        <button class="dlna-minimize" @click="minimize" title="最小化到左上角状态栏">&#x2500;</button>
        <button class="dlna-close" @click="$emit('close')">✕</button>
      </div>
    </div>

    <div class="dlna-toolbar">
      <button class="dlna-scan-btn" :disabled="scanningTvlive || scanningDlna" @click="scanAll">
        {{ scanningTvlive || scanningDlna ? '扫描中...' : '🔍 扫描设备' }}
      </button>
      <el-checkbox
        v-model="scanExpanded"
        size="small"
        :disabled="scanningTvlive || scanningDlna"
        title="先探测光猫/路由器，再扫描其所在子网的全部设备"
      >
        全子网扫描
      </el-checkbox>
      <span v-if="tvliveDevices.length > 0" class="dlna-badge tvlive-badge">{{ tvliveDevices.length }}个TVLive</span>
      <span v-if="dlnaDevices.length > 0" class="dlna-badge dlna-std-badge">{{ dlnaDevices.length }}个DLNA</span>
    </div>

    <div v-if="emulatorStatus.available && (emulatorStatus.natEmulators?.length ?? 0) > 0" class="dlna-emulator-bar">
      <span class="dlna-emulator-icon">🖥️</span>
      <span>模拟器{{ emulatorStatus.natEmulators?.length ?? 0 }}个</span>
      <span v-if="emulatorStatus.portForwarded" class="dlna-emulator-ok">✅ 端口已转发</span>
      <span v-else class="dlna-emulator-warn">⚠️ 需转发端口</span>
      <button v-if="!emulatorStatus.portForwarded" class="dlna-emulator-fix-btn" @click="setupEmulatorForward">自动修复</button>
    </div>

    <div class="dlna-manual-section">
      <div class="dlna-manual-row">
        <span class="dlna-manual-label">本机IP：</span>
        <span class="dlna-manual-ips">{{ localIps.join(' / ') || '获取中...' }}</span>
      </div>
      <div class="dlna-manual-row">
        <span class="dlna-manual-label">手动连接：</span>
        <input
          v-model="manualIp"
          class="dlna-manual-input"
          placeholder="例: 192.168.1.100"
          :disabled="connectingManual"
          @keyup.enter="connectManual"
          title="输入设备IP地址；模拟器NAT地址会自动通过ADB转发连接"
        />
        <button
          class="dlna-manual-btn"
          :disabled="!manualIp.trim() || connectingManual"
          @click="connectManual"
        >
          {{ connectingManual ? '...' : '连接' }}
        </button>
      </div>
      <div class="dlna-manual-row">
        <span class="dlna-manual-label">ADB路径：</span>
        <span class="dlna-adb-path" :class="{ 'dlna-adb-override': adbIsOverride }" :title="adbPath || '未设置ADB路径'">
          {{ adbPathDisplay }}
        </span>
        <button class="dlna-adb-btn" @click="selectAdb" title="手动指定ADB路径">选择</button>
        <button v-if="adbIsOverride" class="dlna-adb-clear-btn" @click="clearAdb" title="清除手动指定路径">✕</button>
      </div>
      <div class="dlna-manual-row">
        <span class="dlna-manual-label">视频格式：</span>
        <select v-model="castFormat" class="dlna-manual-select">
          <option value="auto">自动 (推荐)</option>
          <option value="hls">HLS (兼容性好)</option>
          <option value="mpegts">MPEG-TS (低延迟)</option>
        </select>
        <span class="dlna-manual-label" style="margin-left:12px">清晰度：</span>
        <select v-model="castQuality" class="dlna-manual-select">
          <option value="original">原画</option>
          <option value="1080p">1080p</option>
          <option value="720p">720p</option>
          <option value="480p">480p</option>
          <option value="360p">360p</option>
        </select>
      </div>
      <div class="dlna-manual-row">
        <span class="dlna-manual-label">投屏模式：</span>
        <el-radio-group v-model="castMode" size="small" class="dlna-mode-group">
          <el-radio value="mirror">主程序镜像</el-radio>
          <el-radio value="direct">独立拉流</el-radio>
        </el-radio-group>
        <span class="dlna-manual-hint">{{ castMode === 'mirror' ? '画面与主程序同步' : '旧逻辑：独立拉流转码' }}</span>
      </div>
    </div>

    <div v-if="error" class="dlna-error">{{ error }}</div>

    <div class="dlna-device-scroll">
      <!-- TVLive 1.1 设备区域 —— 自动连接 -->
      <div v-if="tvliveDevices.length > 0" class="dlna-section">
        <div class="dlna-section-header">
          <span class="dlna-section-icon">⚡</span>
          <span class="dlna-section-label">TVLive 设备（自动连接）</span>
        </div>
        <div
          v-for="(device, idx) in tvliveDevices"
          :key="'tlv-' + idx"
          class="dlna-device-item tvlive-item"
          :class="{ 'dlna-device-active': activeTlvIndex === idx }"
        >
          <div class="dlna-device-icon">📺</div>
          <div class="dlna-device-info">
            <div class="dlna-device-name">{{ device.deviceName }}</div>
            <div class="dlna-device-detail">
              TVLive {{ device.version || '1.1' }}
              <span v-if="device.deviceModel">· {{ device.deviceModel }}</span>
              <span class="tlv-ip">{{ device.displayHost || device.host }}</span>
            </div>
          </div>
          <div class="dlna-device-actions">
            <button
              class="dlna-cast-btn tvlive-cast-btn"
              :disabled="!props.currentUrl"
              @click="castToTVLive(idx)"
              :title="activeTlvIndex === idx ? '点击停止' : '一键投屏'"
            >
              {{ activeTlvIndex === idx && castingTvlive ? '⏳' : activeTlvIndex === idx ? '⏹' : '▶' }}
            </button>
          </div>
        </div>
      </div>

      <!-- 标准 DLNA 设备区域 —— 配对连接 -->
      <div v-if="dlnaDevices.length > 0" class="dlna-section">
        <div class="dlna-section-header">
          <span class="dlna-section-icon">🔗</span>
          <span class="dlna-section-label">其它 DLNA 设备（标准配对）</span>
        </div>
        <div
          v-for="(device, idx) in dlnaDevices"
          :key="'dlna-' + idx"
          class="dlna-device-item"
          :class="{ 'dlna-device-active': activeDlnaIndex === idx }"
        >
          <div class="dlna-device-icon">📺</div>
          <div class="dlna-device-info">
            <div class="dlna-device-name">{{ device.friendlyName || '未知设备' }}</div>
            <div class="dlna-device-detail">
              {{ device.manufacturer || '未知厂商' }}
              <span v-if="device.modelName">· {{ device.modelName }}</span>
              <span class="tlv-ip">{{ device.host }}</span>
            </div>
          </div>
          <div class="dlna-device-actions">
            <button
              class="dlna-cast-btn"
              :disabled="!props.currentUrl"
              @click="castToDLNA(idx)"
              :title="activeDlnaIndex === idx ? '点击停止' : '标准投屏'"
            >
              {{ activeDlnaIndex === idx && castingDlna ? '⏳' : activeDlnaIndex === idx ? '⏹' : '▶' }}
            </button>
          </div>
        </div>
      </div>

      <!-- 空状态 -->
      <div v-if="!scanningTvlive && !scanningDlna && tvliveDevices.length === 0 && dlnaDevices.length === 0 && !error" class="dlna-empty">
        <p>未发现投屏设备</p>
        <p class="dlna-hint">确保设备在同一局域网下，点击"扫描设备"</p>
      </div>
    </div>

    <!-- 控制栏：仅在 TVLive 设备投屏中显示 -->
    <div v-if="activeTlvIndex !== null && !castingTvlive" class="dlna-controls">
      <div class="dlna-ctrl-label">
        控制 · {{ tvliveDevices[activeTlvIndex]?.deviceName || 'TVLive' }}
      </div>
      <div class="dlna-ctrl-buttons">
        <button class="dlna-ctrl-btn" @click="tlvStop" title="停止投屏">⏹</button>
      </div>
    </div>

    <!-- 控制栏：仅在 DLNA 设备投屏中显示 -->
    <div v-if="activeDlnaIndex !== null && !castingDlna" class="dlna-controls">
      <div class="dlna-ctrl-label">
        控制 · {{ dlnaDevices[activeDlnaIndex]?.friendlyName || 'DLNA设备' }}
      </div>
      <div class="dlna-ctrl-buttons">
        <button class="dlna-ctrl-btn" @click="dlnaStop" title="停止">⏹</button>
        <button class="dlna-ctrl-btn" @click="dlnaPauseToggle" title="暂停/播放">⏯</button>
        <div class="dlna-volume">
          <span class="dlna-vol-label">🔊</span>
          <input type="range" min="0" max="100" :value="dlnaVolume" @input="onVolumeChange" class="dlna-vol-slider" />
        </div>
      </div>
    </div>

    <!-- 日志面板 -->
    <div class="dlna-log-bar" @click="showLogs = !showLogs">
      <span class="dlna-log-toggle">{{ showLogs ? '🔽' : '🔼' }} 日志 ({{ logs.length }})</span>
      <span class="dlna-log-latest" v-if="!showLogs && logs.length > 0">{{ logs[logs.length - 1].msg }}</span>
    </div>
    <div v-if="showLogs" class="dlna-log-panel">
      <div class="dlna-log-toolbar">
        <button class="dlna-log-btn" @click="copyLogs">复制日志</button>
        <button class="dlna-log-btn" @click="clearLogs">清空</button>
        <button class="dlna-log-btn" @click="openLogFile">打开日志文件</button>
      </div>
      <div
        v-for="(entry, i) in logs"
        :key="i"
        class="dlna-log-entry"
        :class="'dlna-log-' + entry.level.toLowerCase()"
      >
        <span class="dlna-log-time">{{ entry.time }}</span>
        <span class="dlna-log-level">{{ entry.level }}</span>
        <span class="dlna-log-msg">{{ entry.msg }}</span>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, onBeforeUnmount, watch } from 'vue'
import { useAppStore } from '@/store'
import { useCastShell } from '@/tools/cast/useCastShell'
import { useToolShell } from '@/tools/shared/useToolShell'
import { useCastMirror } from '@/composables/useCastMirror'

const props = defineProps<{
  currentUrl: string
  currentTime: number
}>()

defineEmits<{
  close: []
}>()

const store = useAppStore()
const { castSession, castMinimizedAt, registerCastStopHook } = useCastShell()
const { showBar } = useToolShell()
const { startCastMirror, stopCastMirror, onCastMirrorFailure } = useCastMirror()

// --- 日志 ---
const logs = ref<{ level: string; msg: string; time: string; data?: any }[]>([])
const showLogs = ref(false)
let _unsubLog = (() => {})
let _unsubCastStop: (() => void) | null = null
let _unsubCastMirrorFail: (() => void) | null = null
// 镜像推流异常自动重连计数 + 存活窗口计时器：
// 连续失败达到上限即停止重连；重连成功后稳定一段时间才重置计数，避免持续故障下无限重连。
let mirrorRetryCount = 0
let mirrorRetryResetTimer: ReturnType<typeof setTimeout> | null = null
const MIRROR_RETRY_MAX = 3

function copyLogs() {
  const text = logs.value.map((e) => `[${e.time}] [${e.level}] ${e.msg}`).join('\n')
  const fallback = () => {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    try { document.execCommand('copy') } catch (_) {}
    document.body.removeChild(ta)
  }
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).catch(fallback)
  } else {
    fallback()
  }
}

function clearLogs() {
  logs.value = []
}

function openLogFile() {
  try { window.electronAPI?.tlv1OpenLogFile() } catch (_) {}
}

// --- TVLive 状态 ---
const tvliveDevices = ref<TlvDevice[]>([])
const activeTlvIndex = ref<number | null>(null)
let activeTlvSessionId: string | null = null
const castingTvlive = ref(false)
const scanningTvlive = ref(false)
const scanExpanded = ref(false)
const emulatorStatus = ref<{ available: boolean; portForwarded?: boolean; natEmulators?: any[] }>({ available: false, portForwarded: false, natEmulators: [] })

// --- DLNA 状态 ---
const dlnaDevices = ref<DlnaDevice[]>([])
const activeDlnaIndex = ref<number | null>(null)
const castingDlna = ref(false)
const scanningDlna = ref(false)
const dlnaVolume = ref(50)
const paused = ref(false)

// --- 通用 ---
const error = ref('')
const manualIp = ref('')
const connectingManual = ref(false)
const localIps = ref<string[]>([])
const autoAdbPath = ref('')
const manualAdbPath = ref('')
// 投屏画质/格式参数统一存储在 store，工具箱「投屏」页与投屏面板共享同一份配置
const castFormat = computed({
  get: () => store.castFormat,
  set: (v: 'auto' | 'hls' | 'mpegts') => { store.castFormat = v },
})
const castQuality = computed({
  get: () => store.castQuality,
  set: (v: 'original' | '1080p' | '720p' | '480p' | '360p') => { store.castQuality = v },
})
const castMode = computed({
  get: () => store.castMode,
  set: (v: 'mirror' | 'direct') => { store.castMode = v },
})

const adbPathDisplay = computed(() => {
  if (manualAdbPath.value) return manualAdbPath.value
  if (autoAdbPath.value) return autoAdbPath.value
  return '未设置，点击选择'
})

const adbPath = computed(() => manualAdbPath.value || autoAdbPath.value)
const adbIsOverride = computed(() => !!manualAdbPath.value)

// ==================== 最小化 / 状态栏协作 ====================

function minimize() {
  castMinimizedAt.value = Date.now()
  store.showDlna = false
  showBar.value = true
}

// 将当前投屏状态同步到共享外壳（供左上角最小化状态栏展示/停止）
function syncCastSession() {
  const prev = castSession.value
  const tlvIdx = activeTlvIndex.value
  const dlnaIdx = activeDlnaIndex.value
  const tlvDevice = tlvIdx !== null ? tvliveDevices.value[tlvIdx] : null
  const dlnaDevice = dlnaIdx !== null ? dlnaDevices.value[dlnaIdx] : null

  if (tlvDevice) {
    castSession.value = {
      kind: 'tvlive',
      deviceName: tlvDevice.deviceName || 'TVLive设备',
      host: tlvDevice.displayHost || tlvDevice.host || '',
      format: castFormat.value,
      quality: castQuality.value,
      startedAt: prev && prev.kind === 'tvlive' ? prev.startedAt : Date.now(),
    }
  } else if (dlnaDevice) {
    castSession.value = {
      kind: 'dlna',
      deviceName: dlnaDevice.friendlyName || 'DLNA设备',
      host: dlnaDevice.host || '',
      format: 'dlna',
      quality: '原画',
      startedAt: prev && prev.kind === 'dlna' ? prev.startedAt : Date.now(),
    }
  } else {
    castSession.value = null
    castMinimizedAt.value = 0
  }
}

// 投屏开始/停止 → 同步状态栏
watch([activeTlvIndex, activeDlnaIndex], () => {
  syncCastSession()
})

// 重新打开投屏面板即退出最小化状态；面板隐藏但仍在投屏时，在左上角状态栏显示入口。
// 仅在打开面板时才读取本机IP、下发永久 ADB 路径，避免应用启动阶段触发投屏模块。
watch(() => store.showDlna, (v) => {
  if (v) {
    castMinimizedAt.value = 0
    void getLocalIps()
    void store.initCastSettings()
  } else if (castSession.value) {
    showBar.value = true
  }
})

async function getLocalIps() {
  if (!window.electronAPI) return
  try {
    const result = await window.electronAPI.tlv1GetLocalIps()
    if (result.success && result.ips) {
      localIps.value = result.ips
    }
  } catch { /* 获取本机IP失败不影响主要功能 */ }
}

async function selectAdb() {
  if (!window.electronAPI) return
  error.value = ''
  try {
    const result = await window.electronAPI.tlv1SelectAdb()
    if (result.success) {
      manualAdbPath.value = result.path
      autoAdbPath.value = result.path
      error.value = ''
    } else if (result.error) {
      error.value = result.error
    } else {
      // 用户取消了选择对话框，什么都不做
    }
  } catch (e: any) {
    error.value = e.message || '选择失败'
  }
}

async function clearAdb() {
  if (!window.electronAPI) return
  manualAdbPath.value = ''
  autoAdbPath.value = ''
  try {
    await window.electronAPI.tlv1SetAdbPath(null)
  } catch { /* 静默处理 */ }
}

onMounted(() => {
  if (window.electronAPI?.tlv1OnLog) {
    _unsubLog = window.electronAPI.tlv1OnLog((entry) => {
      logs.value.push(entry)
      if (logs.value.length > 200) logs.value.shift()
    })
  }
  _unsubCastStop = registerCastStopHook(() => {
    if (activeTlvIndex.value !== null) void tlvStop()
    else if (activeDlnaIndex.value !== null) void dlnaStop()
  })
  _unsubCastMirrorFail = onCastMirrorFailure((reason) => {
    void handleMirrorFailure(reason)
  })
})

onBeforeUnmount(() => {
  if (_unsubLog) _unsubLog()
  if (_unsubCastStop) _unsubCastStop()
  if (_unsubCastMirrorFail) _unsubCastMirrorFail()
  if (mirrorRetryResetTimer) { clearTimeout(mirrorRetryResetTimer); mirrorRetryResetTimer = null }
})

// ==================== PC → TV 镜像同步 ====================

// 当前投屏会话实际使用的模式（mirror/direct）。
// 独立于 castMode（面板选择项），避免用户在投屏中切换模式但未重新投屏时误判。
// 仅用于镜像推流异常兜底：只有 mirror 会话需要自动重连。
let currentCastMode: 'mirror' | 'direct' | null = null

// 频道/线路切换同步：仅镜像模式（录屏）需要跟随主程序切换画面。
// 独立拉流模式（下载）锁定投屏瞬间的同一直链，不跟随主程序切频道/线路。
//
// 镜像模式采用「离屏画布视频轨 + castDest 音轨」的恒定 ID 推流：MediaRecorder 建一次、
// 全程不重建，切频道/线路时画布持续绘制主窗口最新画面、音轨持续跟随最新播放内容，
// 电视端流地址不变、轨道不断，因此无需任何 stop/start 重投，也从根本上避免「先销毁旧会话
// 导致电视端瞬间失去轨道而崩溃」的问题。
//
// 坏源/加载慢容错也由同一机制天然覆盖：切到坏源时主窗口 <video> 无有效帧，画布不再重绘、
// 保留上一正常帧（静止画最后一帧），音轨分支随 elementSrc 无数据而静音；待正常源就绪、
// 主窗口恢复播放后，画布与音轨自动续播，全程无需下发任何额外指令。

// 两种投屏模式的同步语义（与录屏/下载一一对应）：
// - mirror（主程序镜像）＝录屏：把主窗口 <video> 画面绘制到离屏画布、叠加 castDest 音轨分支
//   编码为 WebM 推流，主程序暂停/跳转/切频道时画面与声音天然跟随，无需任何暂停/seek/重投指令。
// - direct（独立拉流）＝下载：FFmpeg 独立拉取同一直链播放，只播放同一视频流，
//   不与主程序做暂停/跳转同步，也不跟随主程序切频道/线路。
// 因此这里不维护暂停/seek 同步逻辑，也不在独立拉流模式下跟随切频道/线路。

async function scanAll() {
  error.value = ''
  await Promise.all([discoverTVLiveDevices(), discoverDLNADevices(), checkEmulatorStatus()])
}

async function connectManual() {
  const ip = manualIp.value.trim()
  if (!ip || !window.electronAPI || !props.currentUrl) return
  connectingManual.value = true
  error.value = ''
  try {
    const result = await window.electronAPI.tlv1Connect(ip)
    if (result.success && result.device) {
      const device = result.device
      device.deviceName = (device.deviceName || '设备') + ' (手动)'
      const existing = tvliveDevices.value.findIndex(d =>
        (d.host === device.host) || (d.displayHost === device.host) || (d.host === device.displayHost)
      )
      if (existing >= 0) {
        activeTlvIndex.value = existing
      } else {
        tvliveDevices.value.unshift(device)
        activeTlvIndex.value = 0
      }
      await castToTVLive(activeTlvIndex.value!)
    } else {
      error.value = result.error || '连接失败：设备无响应'
    }
  } catch (e: any) {
    error.value = e.message || '连接失败'
  } finally {
    connectingManual.value = false
  }
}

// ==================== TVLive 1.1 专用协议 ====================

async function checkEmulatorStatus() {
  if (!window.electronAPI) return
  try {
    const result = await window.electronAPI.tlv1EmulatorStatus()
    if (result.success && result.available) {
      emulatorStatus.value = result
    }
  } catch {
  }
}

async function setupEmulatorForward() {
  if (!window.electronAPI) return
  try {
    const result = await window.electronAPI.tlv1EmulatorForward()
    if (result.success && result.setup) {
      emulatorStatus.value.portForwarded = true
    }
  } catch {
  }
}

async function discoverTVLiveDevices() {
  if (!window.electronAPI) return
  scanningTvlive.value = true
  try {
    const result = await window.electronAPI.tlv1Discover({ expanded: scanExpanded.value })
    if (result.success) {
      tvliveDevices.value = result.devices || []
    } else if (result.error) {
      error.value = 'TVLive扫描: ' + result.error
    }
  } catch (e: any) {
    // 静默处理 — TVLive 扫描失败不影响 DLNA
  } finally {
    scanningTvlive.value = false
  }
}

async function castToTVLive(idx: number) {
  if (!window.electronAPI || !props.currentUrl) return

  if (activeTlvIndex.value === idx) {
    await tlvStop()
    return
  }

  if (activeTlvIndex.value !== null) {
    await tlvStop()
  }

  castingTvlive.value = true
  error.value = ''
  try {
    await startCastTo(idx, props.currentUrl, castMode.value)
  } catch (e: any) {
    error.value = e.message || '投屏出错'
  } finally {
    castingTvlive.value = false
  }
}

// 建立一次 TVLive 投屏会话：
// - mirror（主程序镜像）：先下发投屏让主进程 FFmpeg stdin 就绪，再启动镜像推流喂入画面。
//   推流 WebM 内含画布视频轨 + castDest 音轨，主进程 FFmpeg 恒转码为 H.264 + AAC 随流携带，
//   音画同管道、天然同步；主程序暂停/跳转/切频道时画面与声音均自动跟随，无需任何重建。
// - direct（独立拉流）：旧逻辑，FFmpeg 从 URL 独立拉流转码，音轨随流携带。
async function startCastTo(idx: number, url: string, mode: 'mirror' | 'direct'): Promise<boolean> {
  if (!window.electronAPI) return false
  const result = await window.electronAPI.tlv1Cast(idx, url, {
    format: castFormat.value,
    quality: castQuality.value,
    position: props.currentTime,
    headers: { ...(store.currentHeaders || {}) },
    inputFormat: store.currentFormat,
    mode,
  })
  if (!result.success) {
    error.value = result.error || '投屏失败'
    return false
  }
  activeTlvIndex.value = idx
  activeDlnaIndex.value = null
  activeTlvSessionId = result.sessionId || null
  currentCastMode = mode

  if (mode === 'mirror') {
    const started = await startCastMirror()
    if (!started) {
      // 镜像推流启动失败（外部播放器/网页版无法取视频流）：清理会话并提示
      await tlvStop()
      error.value = '当前播放模式无法镜像投屏，请改用「独立拉流」模式'
      return false
    }
    // 推流建立成功：进入存活窗口，稳定期内无再次失败才清零重连计数
    armMirrorRetryReset()
  }
  return true
}

// 镜像推流成功后的「存活窗口」：稳定超过 30 秒才把重连计数清零，
// 避免持续故障时「成功瞬间又失败」导致无限重连循环。
function armMirrorRetryReset() {
  if (mirrorRetryResetTimer) clearTimeout(mirrorRetryResetTimer)
  mirrorRetryResetTimer = setTimeout(() => {
    mirrorRetryResetTimer = null
    mirrorRetryCount = 0
  }, 30000)
}

// 镜像推流异常中断兜底：清理当前会话，并按上限自动重连；超限则停止并提示用户手动重投。
async function handleMirrorFailure(reason: string) {
  if (activeTlvIndex.value === null || currentCastMode !== 'mirror') return
  const deviceIdx = activeTlvIndex.value
  const url = props.currentUrl

  // 本次推流已失败，清除存活窗口计时器（重连计数不得被清零）
  if (mirrorRetryResetTimer) { clearTimeout(mirrorRetryResetTimer); mirrorRetryResetTimer = null }

  // 清理当前会话（tlvStop 内含 stopCastMirror + tlv1Stop，幂等）
  await tlvStop()

  if (mirrorRetryCount >= MIRROR_RETRY_MAX) {
    mirrorRetryCount = 0
    error.value = `镜像推流中断（${reason}），自动重连已达上限，请手动重新投屏`
    return
  }

  mirrorRetryCount++
  error.value = `镜像推流中断（${reason}），正在自动重连 (${mirrorRetryCount}/${MIRROR_RETRY_MAX})...`

  // 稍作延迟再重连，避免立刻撞上同一故障
  setTimeout(async () => {
    if (!url || !window.electronAPI) return
    castingTvlive.value = true
    try {
      await startCastTo(deviceIdx, url, 'mirror')
    } catch (e: any) {
      error.value = '自动重连失败: ' + (e.message || '')
    } finally {
      castingTvlive.value = false
    }
  }, 1000)
}

async function tlvStop() {
  if (activeTlvIndex.value === null || !window.electronAPI) return
  // 先停镜像推流（renderer 侧 MediaRecorder + 主进程 stdin 结束），再杀 FFmpeg 会话
  await stopCastMirror()
  try {
    await window.electronAPI.tlv1Stop(activeTlvIndex.value, activeTlvSessionId)
    activeTlvIndex.value = null
    activeTlvSessionId = null
    currentCastMode = null
  } catch (e: any) {
    error.value = e.message || '停止失败'
  }
}

// ==================== 标准 DLNA 协议 ====================

async function discoverDLNADevices() {
  if (!window.electronAPI) return
  scanningDlna.value = true
  try {
    const result = await window.electronAPI.dlnaDiscover()
    if (result.success) {
      dlnaDevices.value = result.devices || []
    }
  } catch (e: any) {
    // 静默处理
  } finally {
    scanningDlna.value = false
  }
}

async function castToDLNA(idx: number) {
  if (!window.electronAPI || !props.currentUrl) return

  if (activeDlnaIndex.value === idx) {
    await dlnaStop()
    return
  }

  castingDlna.value = true
  error.value = ''
  try {
    const result = await window.electronAPI.dlnaCast(idx, props.currentUrl)
    if (result.success) {
      activeDlnaIndex.value = idx
      activeTlvIndex.value = null
      paused.value = false
    } else {
      error.value = result.error || '投屏失败'
    }
  } catch (e: any) {
    error.value = e.message || '投屏出错'
  } finally {
    castingDlna.value = false
  }
}

async function dlnaStop() {
  if (activeDlnaIndex.value === null || !window.electronAPI) return
  try {
    await window.electronAPI.dlnaStop(activeDlnaIndex.value)
    activeDlnaIndex.value = null
    paused.value = false
  } catch (e: any) {
    error.value = e.message || '停止失败'
  }
}

async function dlnaPauseToggle() {
  if (activeDlnaIndex.value === null || !window.electronAPI) return
  try {
    if (paused.value) {
      const result = await window.electronAPI.dlnaCast(activeDlnaIndex.value, props.currentUrl)
      if (result.success) paused.value = false
    } else {
      await window.electronAPI.dlnaPause(activeDlnaIndex.value)
      paused.value = true
    }
  } catch (e: any) {
    error.value = e.message || '操作失败'
  }
}

async function onVolumeChange(e: Event) {
  const vol = parseInt((e.target as HTMLInputElement).value)
  dlnaVolume.value = vol
  if (activeDlnaIndex.value === null || !window.electronAPI) return
  try {
    await window.electronAPI.dlnaSetVolume(activeDlnaIndex.value, vol)
  } catch {}
}
</script>

<style scoped>
.dlna-panel {
  position: absolute;
  top: 0;
  right: 0;
  width: 420px;
  height: 100%;
  background: #1a1a2e;
  border-left: 1px solid #333;
  display: flex;
  flex-direction: column;
  z-index: 1000;
  box-shadow: -4px 0 20px rgba(0, 0, 0, 0.5);
}

.dlna-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 16px 18px;
  border-bottom: 1px solid #333;
  flex-shrink: 0;
}

.dlna-title { font-size: 16px; font-weight: 600; color: #e0e0e0; margin: 0; }

.dlna-header-actions { display: flex; align-items: center; gap: 4px; flex-shrink: 0; }

.dlna-minimize {
  background: none; border: none; color: #888; font-size: 16px; cursor: pointer; padding: 4px 8px; border-radius: 4px;
  line-height: 1;
}
.dlna-minimize:hover { color: #fff; background: rgba(255,255,255,0.1); }

.dlna-close {
  background: none; border: none; color: #888; font-size: 18px; cursor: pointer; padding: 4px 8px; border-radius: 4px;
}
.dlna-close:hover { color: #fff; background: rgba(255,255,255,0.1); }

.dlna-toolbar {
  display: flex; align-items: center; gap: 10px; padding: 12px 18px; border-bottom: 1px solid #2a2a4a; flex-shrink: 0;
}

.dlna-scan-btn {
  padding: 8px 18px; background: #2563eb; border: none; border-radius: 6px; color: #fff; font-size: 13px; cursor: pointer;
}
.dlna-scan-btn:disabled { opacity: 0.5; cursor: not-allowed; }

.dlna-badge {
  font-size: 11px; padding: 3px 8px; border-radius: 10px; flex-shrink: 0;
}
.tvlive-badge { color: #4ade80; background: rgba(74,222,128,0.15); }
.dlna-std-badge { color: #60a5fa; background: rgba(96,165,250,0.15); }

.dlna-error {
  padding: 10px 18px; color: #f87171; font-size: 12px; background: rgba(248,113,113,0.1); margin: 10px 18px; border-radius: 6px;
}

.dlna-emulator-bar {
  display: flex; align-items: center; gap: 8px; padding: 8px 18px; margin: 4px 18px 8px;
  background: #1a1a35; border-radius: 6px; font-size: 12px; color: #a0a0c0;
}
.dlna-emulator-icon { font-size: 14px; }
.dlna-emulator-ok { color: #4ade80; font-weight: 500; }
.dlna-emulator-warn { color: #fbbf24; font-weight: 500; }
.dlna-emulator-fix-btn {
  margin-left: auto; padding: 3px 10px; border: 1px solid #4ade80; border-radius: 4px;
  background: transparent; color: #4ade80; font-size: 11px; cursor: pointer; transition: all .2s;
}
.dlna-emulator-fix-btn:hover { background: rgba(74,222,128,0.15); }

.dlna-manual-section {
  margin: 4px 18px 8px; padding: 8px 12px; background: #1a1a35; border-radius: 6px; font-size: 12px;
}
.dlna-manual-row {
  display: flex; align-items: center; gap: 6px; padding: 3px 0;
}
.dlna-manual-row + .dlna-manual-row { margin-top: 4px; padding-top: 7px; border-top: 1px solid #2a2a4a; }
.dlna-manual-label { color: #8888aa; white-space: nowrap; }
.dlna-manual-ips { color: #60a5fa; }
.dlna-manual-input {
  flex: 1; padding: 4px 8px; border: 1px solid #3a3a5a; border-radius: 4px;
  background: #0e0e22; color: #e0e0f0; font-size: 12px; outline: none;
}
.dlna-manual-input:focus { border-color: #4ade80; }
.dlna-manual-btn {
  padding: 4px 12px; border: 1px solid #4ade80; border-radius: 4px;
  background: transparent; color: #4ade80; font-size: 12px; cursor: pointer;
  white-space: nowrap; transition: all .2s;
}
.dlna-manual-btn:hover { background: rgba(74,222,128,0.15); }
.dlna-manual-btn:disabled { opacity: 0.4; cursor: not-allowed; }

.dlna-adb-path {
  flex: 1; padding: 4px 8px; border: 1px solid #3a3a5a; border-radius: 4px;
  background: #0e0e22; color: #8888aa; font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.dlna-adb-override { color: #fbbf24; border-color: #fbbf24; }
.dlna-adb-btn {
  padding: 4px 10px; border: 1px solid #60a5fa; border-radius: 4px;
  background: transparent; color: #60a5fa; font-size: 11px; cursor: pointer;
  white-space: nowrap; transition: all .2s;
}
.dlna-adb-btn:hover { background: rgba(96,165,250,0.15); }
.dlna-adb-clear-btn {
  padding: 4px 8px; border: 1px solid #ef4444; border-radius: 4px;
  background: transparent; color: #ef4444; font-size: 11px; cursor: pointer;
  white-space: nowrap; transition: all .2s; line-height: 1;
}
.dlna-adb-clear-btn:hover { background: rgba(239,68,68,0.15); }

.dlna-manual-select {
  padding: 4px 6px; border: 1px solid #3a3a5a; border-radius: 4px;
  background: #0e0e22; color: #e0e0f0; font-size: 11px; outline: none; cursor: pointer;
  min-width: 100px;
}
.dlna-manual-select:focus { border-color: #4ade80; }
.dlna-manual-select option { background: #1a1a2e; color: #e0e0f0; }

.dlna-device-scroll { flex: 1; overflow-y: auto; padding: 8px 18px; }

.dlna-section { margin-bottom: 12px; }

.dlna-section-header {
  display: flex; align-items: center; gap: 6px; padding: 6px 0 8px 0;
  border-bottom: 1px solid #2a2a4a; margin-bottom: 6px;
}

.dlna-section-icon { font-size: 14px; }
.dlna-section-label { font-size: 12px; color: #888; font-weight: 500; text-transform: uppercase; letter-spacing: 0.5px; }

.dlna-device-item {
  display: flex; align-items: center; gap: 12px; padding: 12px; margin-bottom: 6px;
  background: #12122a; border: 1px solid #2a2a4a; border-radius: 8px; transition: all 0.2s;
}
.dlna-device-item:hover { border-color: #4a4a7a; }
.dlna-device-active { border-color: #2563eb; background: #1a2a4a; }

.tvlive-item { border-color: rgba(74,222,128,0.2); }
.tvlive-item:hover { border-color: rgba(74,222,128,0.4); }

.dlna-device-icon { font-size: 28px; flex-shrink: 0; }

.dlna-device-info { flex: 1; min-width: 0; }

.dlna-device-name { font-size: 14px; color: #e0e0e0; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

.dlna-device-detail { font-size: 11px; color: #777; margin-top: 2px; }

.tlv-ip { font-size: 10px; color: #555; margin-left: 6px; font-family: monospace; }

.tvlive-cast-btn { background: #16a34a; }
.tvlive-cast-btn:hover:not(:disabled) { background: #22c55e; }

.dlna-cast-btn {
  border: none; color: #fff; font-size: 16px; width: 36px; height: 36px; border-radius: 50%; cursor: pointer;
  background: #2563eb;
}
.dlna-cast-btn:disabled { opacity: 0.4; cursor: not-allowed; }
.dlna-cast-btn:hover:not(:disabled) { background: #3b82f6; }

.dlna-empty { padding: 40px 18px; text-align: center; color: #666; font-size: 13px; }
.dlna-hint { font-size: 11px; color: #555; margin-top: 8px; }

.dlna-controls {
  padding: 12px 18px; border-top: 1px solid #333; flex-shrink: 0; background: #12122a;
}

.dlna-ctrl-label { font-size: 12px; color: #888; margin-bottom: 8px; }

.dlna-ctrl-buttons { display: flex; align-items: center; gap: 10px; }

.dlna-ctrl-btn {
  width: 38px; height: 38px; background: #2563eb; border: none; border-radius: 8px; color: #fff; font-size: 18px; cursor: pointer;
}
.dlna-ctrl-btn:hover { background: #3b82f6; }

.dlna-volume { display: flex; align-items: center; gap: 6px; flex: 1; }

.dlna-vol-label { font-size: 14px; flex-shrink: 0; }

.dlna-vol-slider {
  flex: 1; height: 4px; -webkit-appearance: none; appearance: none; background: #333; border-radius: 2px; outline: none;
}
.dlna-vol-slider::-webkit-slider-thumb {
  -webkit-appearance: none; width: 14px; height: 14px; border-radius: 50%; background: #60a5fa; cursor: pointer;
}

.dlna-log-bar {
  display: flex; align-items: center; gap: 10px; padding: 6px 18px;
  border-top: 1px solid #2a2a4a; background: #0e0e22; cursor: pointer; flex-shrink: 0;
  font-size: 11px; color: #666; user-select: none;
}
.dlna-log-bar:hover { color: #999; }
.dlna-log-toggle { white-space: nowrap; }
.dlna-log-latest { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; color: #555; }

.dlna-log-panel {
  height: 160px; overflow-y: auto; background: #080818; border-top: 1px solid #1a1a35;
  font-family: 'Consolas', 'Courier New', monospace; font-size: 11px; flex-shrink: 0;
}

.dlna-log-toolbar {
  display: flex; gap: 6px; padding: 4px 8px; border-bottom: 1px solid #1a1a35;
  position: sticky; top: 0; background: #080818; z-index: 1;
}
.dlna-log-btn {
  background: #16162e; color: #9aa; border: 1px solid #2a2a4a; border-radius: 4px;
  padding: 2px 10px; font-size: 11px; cursor: pointer;
}
.dlna-log-btn:hover { color: #fff; border-color: #60a5fa; }


.dlna-log-entry {
  padding: 2px 18px; white-space: nowrap; border-bottom: 1px solid #0d0d20;
}

.dlna-log-time { color: #555; margin-right: 6px; }
.dlna-log-level { margin-right: 6px; width: 32px; display: inline-block; text-align: center; font-weight: 600; }

.dlna-log-info  .dlna-log-level { color: #60a5fa; }
.dlna-log-debug .dlna-log-level { color: #666; }
.dlna-log-warn  .dlna-log-level { color: #fbbf24; }
.dlna-log-error .dlna-log-level { color: #f87171; }
.dlna-log-info  .dlna-log-msg   { color: #c0c0d0; }
.dlna-log-debug .dlna-log-msg   { color: #555; }
.dlna-log-warn  .dlna-log-msg   { color: #fbbf24; }
.dlna-log-error .dlna-log-msg   { color: #f87171; }

</style>