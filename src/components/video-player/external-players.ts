/**
 * video-player — MPV / VLC 弹窗播放
 *
 * 主进程直接 spawn MPV / VLC 进程，以独立弹窗播放；返回是否启动成功。
 */

import { state, sessionManager } from './state'
import { ctx } from './context'
import { logger } from '@/utils/logger'
import { disposeActiveEngine } from './engine'
import { closeCurrentSession } from './session'

type ExternalPlayerKind = 'mpv' | 'vlc'

// MPV / VLC 弹窗播放流程完全一致，仅「主进程桥接方法 / 会话 ID 记录方法 / 日志标签」
// 三处随播放器种类变化，故收敛为单一入口，消除两份几乎相同的实现。
async function startExternalPlayer(
  kind: ExternalPlayerKind,
  url: string,
  headers: Record<string, string>,
  playerPath: string,
  genId: number,
  loadGenId: number,
  isAutoFallback = false
): Promise<boolean> {
  const label = kind === 'mpv' ? 'Mpv' : 'Vlc'
  const upper = kind.toUpperCase()
  const createSession = kind === 'mpv' ? window.electronAPI?.mpvCreateSession : window.electronAPI?.vlcCreateSession
  logger.info(`[VideoPlayer] start${label}: url=${url.substring(0, 120)}, path=${playerPath}, autoFallback=${isAutoFallback}`)
  if (!createSession) {
    logger.warn(`[VideoPlayer] start${label}: electronAPI.${kind}CreateSession not available`)
    return false
  }
  try {
    const result = await createSession(url, headers, playerPath)
    if (genId !== loadGenId) {
      logger.warn(`[VideoPlayer] start${label}: genId mismatch, discarding`)
      return false
    }
    if (!result?.success || !result.sessionId) {
      logger.warn(`[VideoPlayer] start${label}: FAILED, error=${result?.error || 'unknown'}`)
      return false
    }
    logger.info(`[VideoPlayer] start${label}: SUCCESS, sessionId=${result.sessionId}, ${upper} popup window spawned`)
    if (kind === 'mpv') sessionManager.setMpvSessionId(result.sessionId)
    else sessionManager.setVlcSessionId(result.sessionId)
    ctx.store.openMpv()
    state.hasEverPlayed = true
    ctx.store.playing = true
    ctx.store.videoPaused = false
    ctx.emit('playing')
    return true
  } catch (e) {
    logger.warn(`[VideoPlayer] start${label}: EXCEPTION: ${e}`)
    return false
  }
}

/** 启动 MPV 弹窗播放——主进程直接 spawn MPV 进程。 */
async function startMpv(
  url: string,
  headers: Record<string, string>,
  mpvPath: string,
  genId: number,
  loadGenId: number,
  isAutoFallback = false
): Promise<boolean> {
  return startExternalPlayer('mpv', url, headers, mpvPath, genId, loadGenId, isAutoFallback)
}

/** 启动 VLC 弹窗播放（独立窗口）。 */
async function startVlc(
  url: string,
  headers: Record<string, string>,
  vlcPath: string,
  genId: number,
  loadGenId: number,
  isAutoFallback = false
): Promise<boolean> {
  return startExternalPlayer('vlc', url, headers, vlcPath, genId, loadGenId, isAutoFallback)
}

// 本地文件外部解码：MPV / VLC 流程一致（清理视频元素 → 关闭会话 → 检查路径 → 启动），
// 仅「播放器路径 / 启动函数」随种类变化，收敛为单一入口。
async function playLocalExternal(kind: ExternalPlayerKind, url: string, genId: number): Promise<void> {
  const label = kind === 'mpv' ? 'Mpv' : 'Vlc'
  const upper = kind.toUpperCase()
  const playerPath = kind === 'mpv' ? ctx.store.mpvPath : ctx.store.vlcPath
  if (!state.art) {
    logger.warn(`[VideoPlayer] playLocal${label}: art is null, aborting`)
    return
  }
  logger.info(`[VideoPlayer] playLocal${label}: entering, url=${url.substring(0, 120)}, genId=${genId}`)

  const video = state.art.video as HTMLVideoElement
  disposeActiveEngine(video)
  video.pause()
  video.removeAttribute('src')
  video.load()
  await closeCurrentSession()

  if (!playerPath) {
    logger.warn(`[VideoPlayer] playLocal${label}: ${kind}Path is EMPTY, cannot start ${upper}`)
    return
  }

  logger.info(`[VideoPlayer] playLocal${label}: launching ${upper}, path=${playerPath}, url=${url.substring(0, 120)}`)

  try {
    await startExternalPlayer(kind, url, {}, playerPath, genId, genId)
  } catch (e) {
    logger.warn(`[VideoPlayer] playLocal${label}: EXCEPTION: ${e}`)
  }
}

async function playLocalMpv(url: string, genId: number): Promise<void> {
  await playLocalExternal('mpv', url, genId)
}

async function playLocalVlc(url: string, genId: number): Promise<void> {
  await playLocalExternal('vlc', url, genId)
}

export { startMpv, startVlc, playLocalMpv, playLocalVlc }