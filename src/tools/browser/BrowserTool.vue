<template>
  <div class="browser-tool">
    <div class="browser-topbar">
      <div class="browser-nav">
        <button
          class="browser-nav-btn"
          title="后退"
          :disabled="!canGoBack"
          @click="goBack"
        >←</button>
        <button
          class="browser-nav-btn"
          title="前进"
          :disabled="!canGoForward"
          @click="goForward"
        >→</button>
        <button
          class="browser-nav-btn"
          :title="loading ? '停止' : '刷新'"
          @click="loading ? stopLoading() : reload()"
        >{{ loading ? '✕' : '⟳' }}</button>
      </div>

      <input
        v-model="urlInput"
        class="browser-url-input"
        type="text"
        placeholder="输入网址，回车访问"
        spellcheck="false"
        autocomplete="off"
        @keyup.enter="goToUrl"
        @focus="urlFocused = true"
        @blur="urlFocused = false"
      />

      <input
        v-model="searchText"
        class="browser-search-input"
        type="text"
        placeholder="搜索"
        spellcheck="false"
        autocomplete="off"
        @keyup.enter="goSearch"
      />
    </div>

    <div class="browser-content">
      <webview
        ref="webviewRef"
        :key="webviewKey"
        :src="currentSrc"
        class="browser-webview"
        partition="persist:browser"
        :allowpopups="true"
        @dom-ready="onDomReady"
        @did-start-loading="onStartLoading"
        @did-stop-loading="onStopLoading"
        @did-navigate="onNavigate"
        @did-navigate-in-page="onNavigate"
        @did-fail-load="onFailLoad"
      />
      <div v-if="isBlank" class="browser-hint">
        <div class="browser-hint-title">内置浏览器</div>
        <div class="browser-hint-desc">在上方输入网址或搜索关键词，开始浏览网页</div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, onBeforeUnmount } from 'vue'
import { registerBrowserResetHook } from '../shared/useToolShell'

const webviewRef = ref<HTMLElement | null>(null)
const currentSrc = ref('about:blank')
const urlInput = ref('')
const searchText = ref('')
const urlFocused = ref(false)
const loading = ref(false)
const canGoBack = ref(false)
const canGoForward = ref(false)
// 关闭工具箱时通过改变 key 强制重建 webview，清空页面与历史记录（最小化不触发）
const webviewKey = ref(0)

const isBlank = computed(() => currentSrc.value === 'about:blank')

function getWebview(): any {
  return webviewRef.value as any
}

// 归一化用户输入：补全协议；本地地址默认走 http，其余默认 https
function normalizeUrl(input: string): string {
  const raw = (input || '').trim()
  if (!raw) return ''
  // 已携带协议（http / https / file / about 等）
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) return raw
  // localhost / IP 地址（可带端口）
  if (/^(localhost|127\.0\.0\.1|\d{1,3}(\.\d{1,3}){3})(:\d+)?([/?#].*)?$/i.test(raw)) {
    return 'http://' + raw
  }
  return 'https://' + raw
}

function navigate(url: string) {
  const target = normalizeUrl(url)
  if (!target) return
  currentSrc.value = target
  urlInput.value = target
}

function goToUrl() {
  navigate(urlInput.value)
}

function goSearch() {
  const q = searchText.value.trim()
  if (!q) return
  navigate('https://www.bing.com/search?q=' + encodeURIComponent(q))
}

function goBack() {
  try { getWebview()?.goBack() } catch { /* webview 未就绪，忽略 */ }
}

function goForward() {
  try { getWebview()?.goForward() } catch { /* webview 未就绪，忽略 */ }
}

function reload() {
  try { getWebview()?.reload() } catch { /* webview 未就绪，忽略 */ }
}

function stopLoading() {
  try { getWebview()?.stop() } catch { /* webview 未就绪，忽略 */ }
}

function refreshNavState() {
  const wv = getWebview()
  if (!wv || typeof wv.canGoBack !== 'function') return
  try {
    canGoBack.value = !!wv.canGoBack()
    canGoForward.value = !!wv.canGoForward()
  } catch { /* webview 未就绪，忽略 */ }
}

function onDomReady() {
  // webview 就绪后上报 webContentsId，让主进程精确挂载 setWindowOpenHandler，
  // 从而拦截页面内 target=_blank / window.open 并在当前 webview 内跳转。
  const wv = getWebview()
  if (!wv || typeof wv.getWebContentsId !== 'function') return
  try {
    const id = wv.getWebContentsId()
    if (id && window.electronAPI?.registerBrowserWebview) {
      window.electronAPI.registerBrowserWebview(id)
    }
  } catch { /* webview 尚未附加，忽略 */ }
}

function onStartLoading() {
  loading.value = true
}

function onStopLoading() {
  loading.value = false
  refreshNavState()
}

function onNavigate(e: any) {
  const url = e?.url
  // 仅同步显示地址栏，不反向写回 :src，避免导航回环
  if (url && url !== 'about:blank' && !urlFocused.value) {
    urlInput.value = url
  }
  refreshNavState()
}

function onFailLoad(e: any) {
  // -3 = ERR_ABORTED：用户主动停止或连续跳转，属正常情况
  if (e?.errorCode === -3) return
  const url = e?.validatedURL
  if (url && url !== 'about:blank' && !urlFocused.value) {
    urlInput.value = url
  }
}

// 关闭工具箱时清空浏览器状态：回到空白页、清空地址栏与搜索框、重建 webview 以清空历史
function resetBrowser() {
  currentSrc.value = 'about:blank'
  urlInput.value = ''
  searchText.value = ''
  urlFocused.value = false
  loading.value = false
  canGoBack.value = false
  canGoForward.value = false
  webviewKey.value++
}

let offBrowserReset: (() => void) | null = null

onMounted(() => {
  offBrowserReset = registerBrowserResetHook(resetBrowser)
})

onBeforeUnmount(() => {
  offBrowserReset?.()
  offBrowserReset = null
})
</script>

<style scoped>
.browser-tool {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  gap: 8px;
}

.browser-topbar {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 0 0 auto;
}

.browser-nav {
  display: flex;
  gap: 4px;
  flex: 0 0 auto;
}

.browser-nav-btn {
  width: 30px;
  height: 30px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: #35355a;
  color: #ccc;
  border: 1px solid #2a2a3e;
  border-radius: 6px;
  font-size: 14px;
  cursor: pointer;
  line-height: 1;
}

.browser-nav-btn:hover:not(:disabled) { background: #4a4a7a; color: #fff; }

.browser-nav-btn:disabled { opacity: 0.4; cursor: default; }

.browser-url-input,
.browser-search-input {
  height: 30px;
  padding: 0 10px;
  background: #1e1e2e;
  border: 1px solid #2a2a3e;
  border-radius: 6px;
  color: #e0e0e0;
  font-size: 12px;
  outline: none;
}

.browser-url-input { flex: 1 1 auto; min-width: 0; }
.browser-search-input { flex: 0 0 150px; }

.browser-url-input:focus,
.browser-search-input:focus { border-color: #4fc3f7; }

.browser-content {
  position: relative;
  flex: 1 1 auto;
  min-height: 0;
  background: #fff;
  border: 1px solid #2a2a3e;
}

.browser-webview {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  border: none;
}

.browser-hint {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  background: #1a1a2e;
  pointer-events: none;
}

.browser-hint-title {
  font-size: 18px;
  color: #e0e0e0;
  font-weight: 600;
}

.browser-hint-desc {
  font-size: 12px;
  color: #888;
}
</style>