<template>
  <div class="tool-setup">
    <div class="recording-param-group">
      <div class="param-label">画质</div>
      <el-select v-model="store.castQuality" size="small" class="param-select">
        <el-option value="original" label="原画（不转码）" />
        <el-option value="1080p" label="1080p" />
        <el-option value="720p" label="720p" />
        <el-option value="480p" label="480p" />
        <el-option value="360p" label="360p" />
      </el-select>
    </div>

    <div class="recording-param-group">
      <div class="param-label">视频格式</div>
      <el-select v-model="store.castFormat" size="small" class="param-select">
        <el-option value="auto" label="自动 (推荐)" />
        <el-option value="hls" label="HLS (兼容性好)" />
        <el-option value="mpegts" label="MPEG-TS (低延迟)" />
      </el-select>
    </div>

    <div class="recording-param-group">
      <div class="param-label">投屏模式</div>
      <el-radio-group v-model="store.castMode" class="mode-radio-group">
        <el-radio value="mirror" class="mode-radio">
          <span class="mode-title">主程序镜像</span>
          <span class="mode-desc">画面与主程序同步</span>
        </el-radio>
        <el-radio value="direct" class="mode-radio">
          <span class="mode-title">独立拉流</span>
          <span class="mode-desc">旧逻辑：独立拉流转码</span>
        </el-radio>
      </el-radio-group>
    </div>

    <div class="recording-param-group">
      <div class="param-label">ADB 路径</div>
      <div class="output-path-row">
        <input
          type="text"
          class="output-path-input"
          :value="store.castAdbPath || '未设置，点击选择（默认自动探测）'"
          readonly
        />
        <button class="browse-btn" @click="selectAdb">选择</button>
        <button v-if="store.castAdbPath" class="browse-btn" @click="clearAdb">清除</button>
      </div>
    </div>

    <div class="recording-info-hint">
      <p>TVLive 投屏将主界面原画质转码为所选画质（原画 = 直接复制不转码），标准 DLNA 由设备自行拉取原画直链。</p>
      <p>投屏音量由投屏设备自身控制，与主界面音量隔离。</p>
      <p>点击「保存配置」后，此处参数写入本地并永久生效；投屏面板内的修改仅本次会话临时生效。</p>
    </div>

    <div class="recording-controls">
      <el-button type="primary" class="start-record-btn" @click="saveConfig">
        &#x1F4BE; 保存配置
      </el-button>
      <el-button class="start-record-btn" @click="openCastPanel">
        &#x1F4E1; 打开投屏面板
      </el-button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ElMessage } from 'element-plus'
import { useAppStore } from '@/store'

const store = useAppStore()

async function selectAdb() {
  if (!window.electronAPI?.tlv1SelectAdb) return
  try {
    const result = await window.electronAPI.tlv1SelectAdb()
    if (result.success && result.path) {
      store.castAdbPath = result.path
    } else if (result.error) {
      ElMessage.warning(result.error)
    }
  } catch (e: any) {
    ElMessage.error(e?.message || '选择失败')
  }
}

async function clearAdb() {
  store.castAdbPath = ''
  if (window.electronAPI?.tlv1SetAdbPath) {
    try { await window.electronAPI.tlv1SetAdbPath(null) } catch (_) { /* 静默处理 */ }
  }
}

function saveConfig() {
  store.saveCastSettings()
  ElMessage.success('投屏配置已保存，永久生效')
}

function openCastPanel() {
  store.showDlna = true
}
</script>

<style scoped>
.recording-controls {
  display: flex;
  justify-content: center;
  gap: 12px;
  margin-top: 8px;
}
</style>