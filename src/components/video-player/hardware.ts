/**
 * video-player — 硬件解码状态诊断
 *
 * Chromium 内核自行决定硬解/软解，渲染进程无法强制指定：
 * - 容器解封装由 hls.js / mpegts.js / dash.js 完成；
 * - 真正的解码统一交给 <video> 元素，由 Chromium GPU 进程按 codec 自动调度。
 * 因此本模块仅做一次性诊断日志，不参与播放路由决策。
 */

import { logger } from '@/utils/logger'

let logged = false

export async function logHardwareStatus(): Promise<void> {
  if (logged) return
  const api = window.electronAPI
  if (!api?.getHardwareDecodeStatus) return
  try {
    const s = await api.getHardwareDecodeStatus()
    if (!s) return
    logged = true
    if (s.hardwareAccelerated) {
      logger.info(
        `[VideoPlayer] 硬件解码已启用 (引擎=${s.actualEngine || s.preferredEngine || '未知'}, 适配器=${s.actualAdapter || s.gpuVendor || '?'})`,
      )
    } else {
      logger.warn(`[VideoPlayer] 硬件解码未启用 (video_decode=${s.videoDecode}), 由 Chromium 自动软解`)
    }
  } catch (_) { /* 诊断失败不影响播放 */ }
}