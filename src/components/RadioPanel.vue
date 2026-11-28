<template>
  <div class="radio-panel">
    <div class="panel-header">
      <h3 class="panel-title">官网广播源</h3>
      <span class="channel-count">{{ store.radioChannels.length }} 个频道</span>
      <el-button link class="close-btn" @click="$emit('close')">
        <el-icon><Close /></el-icon>
      </el-button>
    </div>

    <div class="toolbar">
      <el-button size="small" type="primary" :icon="Download" :loading="fetching" @click="fetchOfficial">从官网拉取</el-button>
      <el-button size="small" :icon="Plus" @click="openAddDialog">添加</el-button>
      <el-button size="small" :icon="FolderOpened" @click="openFileLocation" :disabled="!isElectron">文件</el-button>
    </div>

    <div class="channel-list" ref="bodyRef">
      <div
        v-for="(ch, idx) in store.radioChannels"
        :key="idx"
        class="channel-row"
        :class="{ active: idx === store.radioCurrentChannelIndex }"
        :ref="(el) => setChannelRef(el as HTMLElement | null, idx === store.radioCurrentChannelIndex)"
        @click="playChannel(ch, idx)"
      >
        <div class="channel-info">
          <div class="channel-name">{{ ch.name }}</div>
          <div class="channel-routes">
            <span
              v-for="(route, ri) in ch.routes"
              :key="ri"
              class="route-tag"
              :class="{ stream: route.type === 'stream' }"
            >{{ route.name }}</span>
          </div>
        </div>
        <div class="channel-actions">
          <el-button link :icon="Edit" size="small" @click.stop="openEditDialog(idx)" />
          <el-button link :icon="Delete" size="small" @click.stop="removeChannel(idx)" />
        </div>
      </div>
      <div v-if="store.radioChannels.length === 0" class="empty-state">
        暂无频道，点击「从官网拉取」导入央广云听/央广网广播频道
      </div>
    </div>

    <el-dialog
      v-model="dialogVisible"
      :title="editingIndex >= 0 ? '编辑频道' : '新增频道'"
      width="560px"
      :close-on-click-modal="false"
      destroy-on-close
    >
      <el-form label-width="60px">
        <el-form-item label="名称">
          <el-input v-model="form.name" placeholder="频道显示名称" maxlength="50" />
        </el-form-item>
        <el-form-item label="线路">
          <div class="routes-editor">
            <div
              v-for="(route, ri) in form.routes"
              :key="ri"
              class="route-row"
            >
              <el-input
                v-model="route.name"
                placeholder="线路名称"
                size="small"
                style="width: 120px"
              />
              <el-input
                v-model="route.url"
                placeholder="网页/接口URL"
                size="small"
                style="flex: 1"
              />
              <el-select v-model="route.type" size="small" style="width: 110px" clearable placeholder="普通">
                <el-option label="官方网页" value="" />
                <el-option label="音频流解析" value="stream" />
              </el-select>
              <el-button link size="small" @click="removeRoute(ri)" :disabled="form.routes.length <= 1">
                <el-icon><Delete /></el-icon>
              </el-button>
            </div>
            <el-button size="small" :icon="Plus" @click="addRoute" style="margin-top: 6px">添加线路</el-button>
          </div>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="dialogVisible = false">取消</el-button>
        <el-button type="primary" @click="saveChannel">保存</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { ref, reactive, computed, watch, nextTick } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { Plus, Close, FolderOpened, Edit, Delete, Download } from '@element-plus/icons-vue'
import { useAppStore } from '@/store'
import { logger } from '@/utils/logger'
import { isElectron as checkIsElectron } from '@/constants'
import type { RadioRoute } from '@/constants'

defineEmits<{ close: [] }>()

const store = useAppStore()

// 选中项自动滚动同步：自动切换频道后，让选中项始终可见
const bodyRef = ref<HTMLElement | null>(null)
const currentChannelEl = ref<HTMLElement | null>(null)

function setChannelRef(el: HTMLElement | null, isActive: boolean) {
  if (isActive && el) {
    currentChannelEl.value = el
  }
}

function scrollChannelIntoView(el: HTMLElement) {
  const container = bodyRef.value
  if (!container) return
  const ctRect = container.getBoundingClientRect()
  const elRect = el.getBoundingClientRect()
  const targetTop = container.scrollTop + elRect.top - ctRect.top - ctRect.height / 2 + elRect.height / 2
  container.scrollTo({ top: Math.max(0, targetTop), behavior: 'smooth' })
}

watch(() => store.radioCurrentChannelIndex, () => {
  nextTick(() => {
    if (currentChannelEl.value) scrollChannelIntoView(currentChannelEl.value)
  })
})

watch(() => store.showRadioPanel, (show) => {
  if (show) {
    nextTick(() => {
      if (currentChannelEl.value) scrollChannelIntoView(currentChannelEl.value)
    })
  }
})

const dialogVisible = ref(false)
const editingIndex = ref(-1)
const fetching = ref(false)
const form = reactive<{ name: string; routes: RadioRoute[] }>({ name: '', routes: [{ name: '', url: '' }] })

const isElectron = computed(() => checkIsElectron())

function resetForm() {
  form.name = ''
  form.routes = [{ name: '', url: '' }]
}

async function fetchOfficial() {
  if (fetching.value) return
  fetching.value = true
  try {
    const count = await store.fetchRadioChannelsFromApi()
    if (count >= 0) {
      ElMessage.success(`已从央广云听/央广网官网拉取 ${count} 个广播频道`)
    } else {
      ElMessage.error('拉取失败，请检查网络后重试')
    }
  } finally {
    fetching.value = false
  }
}

function openAddDialog() {
  editingIndex.value = -1
  resetForm()
  dialogVisible.value = true
  logger.debug('[RadioPanel] open add dialog')
}

function openEditDialog(idx: number) {
  const ch = store.radioChannels[idx]
  if (!ch) {
    logger.warn(`[RadioPanel] edit: invalid index ${idx}`)
    return
  }
  editingIndex.value = idx
  form.name = ch.name
  form.routes = (ch.routes && ch.routes.length > 0)
    ? ch.routes.map((r: RadioRoute) => ({ name: r.name, url: r.url, type: r.type || '' }))
    : [{ name: '', url: '' }]
  dialogVisible.value = true
  logger.debug(`[RadioPanel] open edit dialog idx=${idx} name="${ch.name}" routes=${form.routes.length}`)
}

function addRoute() {
  form.routes.push({ name: '', url: '' })
}

function removeRoute(ri: number) {
  if (form.routes.length <= 1) return
  form.routes.splice(ri, 1)
}

async function saveChannel() {
  const name = form.name.trim()
  if (!name) return ElMessage.warning('请输入频道名称')

  const validRoutes = form.routes
    .map((r: RadioRoute) => ({ name: r.name.trim() || '未命名', url: r.url.trim(), type: r.type || undefined }))
    .filter((r: RadioRoute) => r.url)

  if (validRoutes.length === 0) return ElMessage.warning('请至少添加一个有效线路')

  const isEdit = editingIndex.value >= 0
  logger.info(`[RadioPanel] saving channel: ${isEdit ? 'edit' : 'add'} name="${name}" routes=${validRoutes.length}`)

  const channelData = { name, routes: validRoutes }

  if (isEdit) {
    store.radioChannels[editingIndex.value] = channelData
  } else {
    store.radioChannels.push(channelData)
  }

  const success = await store.saveRadioChannels()
  if (!success) {
    logger.error(`[RadioPanel] save failed: could not write to radio_channels.json`)
    ElMessage.error('写入文件失败，请检查磁盘空间或权限')
    return
  }
  dialogVisible.value = false
  ElMessage.success(isEdit ? '已更新' : '已添加')
  logger.info(`[RadioPanel] save success: ${isEdit ? 'updated' : 'added'} name="${name}" total=${store.radioChannels.length}`)
}

async function removeChannel(idx: number) {
  const ch = store.radioChannels[idx]
  if (!ch) {
    logger.warn(`[RadioPanel] remove: invalid index ${idx}`)
    return
  }
  try {
    await ElMessageBox.confirm(`确定删除「${ch.name}」？`, '确认删除', {
      type: 'warning',
      confirmButtonText: '删除',
      cancelButtonText: '取消',
    })
  } catch {
    logger.debug(`[RadioPanel] remove cancelled for "${ch.name}"`)
    return
  }
  store.radioChannels.splice(idx, 1)
  const success = await store.saveRadioChannels()
  if (!success) {
    logger.error(`[RadioPanel] remove: write failed for "${ch.name}"`)
    ElMessage.error('写入文件失败')
    return
  }
  ElMessage.success('已删除')
  logger.info(`[RadioPanel] removed channel idx=${idx} name="${ch.name}" remaining=${store.radioChannels.length}`)
}

function playChannel(_ch: any, idx: number) {
  store.selectRadioChannel(idx)
}

async function openFileLocation() {
  const api = window.electronAPI
  if (!api?.openRadioChannelsFile) {
    logger.warn('[RadioPanel] openFileLocation: electronAPI not available')
    ElMessage.warning('仅 Electron 环境支持')
    return
  }
  try {
    const ok = await api.openRadioChannelsFile()
    logger.info(`[RadioPanel] openFileLocation: result=${ok}`)
  } catch (e: any) {
    logger.error(`[RadioPanel] openFileLocation error: ${e?.message || e}`)
    ElMessage.error('打开失败')
  }
}
</script>

<style scoped>
.radio-panel {
  display: flex;
  flex-direction: column;
  height: 100%;
  background: #1a1a2e;
  border-left: 1px solid #2a2a3e;
}

.panel-header {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 14px;
}

.panel-title {
  font-size: 15px;
  font-weight: 600;
  color: #e0e0e0;
  margin: 0;
}

.channel-count {
  font-size: 12px;
  color: #888;
}

.close-btn {
  margin-left: auto;
  color: #999;
}

.toolbar {
  display: flex;
  gap: 8px;
  padding: 0 14px 10px;
}

.channel-list {
  flex: 1;
  overflow-y: auto;
  padding: 0 10px;
}

.channel-list::-webkit-scrollbar {
  width: 4px;
}
.channel-list::-webkit-scrollbar-thumb {
  background: #444;
  border-radius: 2px;
}

.channel-row {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 6px;
  border-radius: 4px;
  cursor: pointer;
  transition: background 0.15s;
}
.channel-row:hover {
  background: rgba(255, 255, 255, 0.04);
}
.channel-row.active {
  background: rgba(255, 183, 77, 0.12);
}

.channel-info {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}

.channel-name {
  font-size: 13px;
  color: #ccc;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.channel-routes {
  display: flex;
  flex-wrap: wrap;
  gap: 3px;
  margin-top: 3px;
}

.route-tag {
  font-size: 10px;
  padding: 1px 5px;
  border-radius: 3px;
  background: rgba(255, 255, 255, 0.08);
  color: #888;
  white-space: nowrap;
}
.route-tag.stream {
  background: rgba(255, 183, 77, 0.15);
  color: #ffb74d;
}

.channel-actions {
  display: flex;
  gap: 2px;
  flex-shrink: 0;
}

.empty-state {
  text-align: center;
  color: #666;
  font-size: 13px;
  padding: 40px 16px;
}

.routes-editor {
  width: 100%;
}

.route-row {
  display: flex;
  gap: 6px;
  align-items: center;
  margin-bottom: 6px;
}
</style>