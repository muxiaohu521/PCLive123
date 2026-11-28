const { logInfo, logError, logWarn } = require('../core/logger')

function createRecordingModule(deps) {
  const {
    ipcMain, getMainWindow, dialog, shell, fs, os, path, spawn,
    forceKillProcessTree, resolveBuiltinFfmpegPath, getCachedFFmpegPath,
    resolveDefaultDownloadDir, downloadTimestamp,
  } = deps

// ============ 录屏模块 ============
// 录屏已与悬浮窗 / 离屏副本窗口完全解耦：主窗口渲染进程（useRecorder）直接从
// 统一流接口（PlaybackStreamHub）获取主窗口 <video> 的 MediaStream（视频 + 音频），
// 用 MediaRecorder 编码后经 recording:writeChunk 流式写入磁盘；主进程仅负责建流、
// 写盘、状态管理与 6 小时兜底停止。外部播放器（MPV/VLC）与网页版 webview 无主
// 窗口 <video> 可捕获，不支持直录（由渲染层拦截提示）。
const recordingState = {
  active: false,
  outputPath: '',   // 最终输出 MP4 路径
  tempPath: '',     // MediaRecorder 的 WebM 临时文件路径（录制结束后由 FFmpeg 转封装为 MP4）
  startTime: 0,
  writeStream: null,
  totalBytes: 0,
  maxTimer: null,
  paused: false,
  finalizing: false,
}

// 解析录屏转码可用的 FFmpeg 路径：统一使用内置 FFmpeg（data/ffmpeg），
// 内置缺失时回退到已缓存的 FFmpeg（用户设置/会话）。
function resolveRecordFfmpegPath() {
  const builtin = resolveBuiltinFfmpegPath()
  if (builtin) return builtin
  if (getCachedFFmpegPath()) {
    try { if (fs.existsSync(getCachedFFmpegPath())) return getCachedFFmpegPath() } catch (_) {}
  }
  return ''
}

// 结束写入流并等待其完全落盘（end + flush 到 close）。
// 带 10s 兜底超时：磁盘 IO 异常卡死时也保证停止流程能继续，不阻塞收尾。
function endRecordWriteStream() {
  return new Promise((resolve) => {
    const ws = recordingState.writeStream
    recordingState.writeStream = null
    if (!ws) { resolve(); return }
    let done = false
    const finish = () => { if (!done) { done = true; resolve() } }
    ws.once('close', finish)
    ws.once('error', finish)
    try { ws.end() } catch (_) { finish() }
    setTimeout(finish, 10000)
  })
}

// 把 WebM 临时录制转码为通用 MP4（H.264 + AAC + faststart），保证兼容绝大多数播放器。
// 返回最终输出路径；转码失败或 FFmpeg 不可用时回退为 .webm，保证录制内容不丢失。
async function finalizeRecordToMp4() {
  if (recordingState.finalizing) return recordingState.outputPath
  recordingState.finalizing = true
  const tempPath = recordingState.tempPath
  const outputPath = recordingState.outputPath
  const fallbackPath = outputPath.replace(/\.mp4$/i, '') + '.webm'
  let finalPath = outputPath
  try {
    await endRecordWriteStream()
    if (tempPath && outputPath && fs.existsSync(tempPath)) {
      const ffmpegPath = resolveRecordFfmpegPath()
      if (ffmpegPath) {
        const code = await new Promise((resolve) => {
          const args = [
            '-y',
            '-i', tempPath,
            '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23',
            '-pix_fmt', 'yuv420p',
            '-c:a', 'aac', '-b:a', '128k',
            '-movflags', '+faststart',
            outputPath,
          ]
          let child
          try {
            child = spawn(ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true })
          } catch (e) {
            logError(`RECORDING: ffmpeg spawn error: ${e.message}`)
            resolve(-1)
            return
          }
          let stderrTail = ''
          if (child.stderr) {
            child.stderr.on('data', (d) => { stderrTail = (stderrTail + String(d)).slice(-500) })
          }
          let settled = false
          let killTimer = null
          const settle = (c) => {
            if (settled) return
            settled = true
            if (killTimer) { clearTimeout(killTimer); killTimer = null }
            resolve(c)
          }
          // 转码兜底超时：FFmpeg 卡死时强制结束进程树并回退 WebM，保证停止流程一定返回
          killTimer = setTimeout(() => {
            logWarn('RECORDING: ffmpeg 转码超时，强制结束并回退 WebM')
            try { forceKillProcessTree(child.pid) } catch (_) {}
            settle(-1)
          }, 60000)
          child.on('error', (err) => {
            logError(`RECORDING: ffmpeg error: ${err.message}`)
            settle(-1)
          })
          child.on('close', (c) => {
            if (c !== 0) logError(`RECORDING: ffmpeg exit code=${c}, stderr=${stderrTail}`)
            settle(c)
          })
        })
        if (code === 0) {
          finalPath = outputPath
          logInfo(`RECORDING: converted to MP4: ${outputPath}`)
        } else {
          finalPath = fallbackPath
          logWarn(`RECORDING: 转码失败，输出改为 WebM: ${finalPath}`)
        }
      } else {
        finalPath = fallbackPath
        logWarn('RECORDING: FFmpeg 不可用，无法转码 MP4，回退为 WebM')
      }

      // 转码成功：删除临时 WebM；
      // 转码失败 / 无 FFmpeg：把临时 WebM 直接作为最终文件落盘，保证录制内容不丢失。
      // （此前仅修改 finalPath 字符串却删除临时文件，会导致录制内容彻底丢失）
      if (finalPath === outputPath) {
        try { fs.unlinkSync(tempPath) } catch (_) {}
      } else {
        // 清理可能残留的半成品 MP4，再把临时 WebM 改名为最终 .webm
        try { if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath) } catch (_) {}
        try {
          fs.renameSync(tempPath, finalPath)
        } catch (_) {
          try { fs.copyFileSync(tempPath, finalPath) } catch (e) {
            logError(`RECORDING: 回退 WebM 落盘失败: ${e.message}`)
          }
          try { fs.unlinkSync(tempPath) } catch (_) {}
        }
      }
    }
    // 仅在仍指向本次录制时回写，避免与重叠录制冲突
    if (recordingState.outputPath === outputPath) recordingState.outputPath = finalPath
    if (recordingState.tempPath === tempPath) recordingState.tempPath = ''
  } catch (e) {
    logError(`RECORDING: finalize error: ${e.message}`)
  } finally {
    recordingState.finalizing = false
  }
  return finalPath
}

function stopRecordingInternal() {
  if (!recordingState.active) return
  recordingState.active = false
  recordingState.paused = false
  if (recordingState.maxTimer) {
    clearTimeout(recordingState.maxTimer)
    recordingState.maxTimer = null
  }
  // 不在此处 end writeStream：统一交由 finalizeRecordToMp4 结束写入流并等待落盘后再转码
  const elapsed = ((Date.now() - recordingState.startTime) / 1000).toFixed(1)
  logInfo(`RECORDING: stopped, elapsed=${elapsed}s, bytes=${recordingState.totalBytes}, output=${recordingState.outputPath}`)
  // 携带录制结果（时长/字节数/输出路径），供主窗口收尾展示
  const result = {
    elapsed,
    totalBytes: recordingState.totalBytes,
    outputPath: recordingState.outputPath,
  }
  // 主进程侧兜底收尾：通知主窗口收尾（useRecorder 监听 recording:stopped）
  if (getMainWindow() && !getMainWindow().isDestroyed()) {
    getMainWindow().webContents.send('recording:stopped', result)
  }
}

ipcMain.handle('recording:selectOutput', async () => {
  const result = await dialog.showSaveDialog(getMainWindow(), {
    title: '选择录屏保存位置',
    defaultPath: `PCLive_${new Date().toISOString().replace(/[:.]/g, '-').substring(0, 19)}.mp4`,
    filters: [
      { name: 'MP4 视频', extensions: ['mp4'] },
      { name: '所有文件', extensions: ['*'] },
    ],
  })
  if (result.canceled) return { success: false, path: '' }
  // 用户手动输入路径且未带扩展名时，统一补 .mp4
  let filePath = result.filePath
  if (!/\.mp4$/i.test(filePath)) filePath += '.mp4'
  return { success: true, path: filePath }
})

ipcMain.handle('recording:startStream', async (_event, { outputPath }) => {
  if (recordingState.active) {
    stopRecordingInternal()
    finalizeRecordToMp4().catch((e) => logError(`RECORDING: finalize error: ${e.message}`))
  }
  // 未选择保存位置时，与下载模块逻辑一致：默认保存到项目根目录 / EXE 所在目录的 out 文件夹
  let resolvedPath = outputPath
  if (!resolvedPath) {
    const dir = resolveDefaultDownloadDir()
    try {
      fs.mkdirSync(dir, { recursive: true })
    } catch (e) {
      return { success: false, error: '无法创建默认保存文件夹: ' + e.message }
    }
    resolvedPath = path.join(dir, `PCLive_rec_${downloadTimestamp()}.mp4`)
  }
  // 统一补 .mp4 扩展名
  if (!/\.mp4$/i.test(resolvedPath)) resolvedPath += '.mp4'

  recordingState.outputPath = resolvedPath
  // MediaRecorder 只能输出 WebM，先落盘为临时 WebM，录制结束后由 FFmpeg 转封装为 MP4
  recordingState.tempPath = path.join(os.tmpdir(), `pclive-rec-${downloadTimestamp()}.webm`)
  recordingState.startTime = Date.now()
  recordingState.totalBytes = 0
  recordingState.active = true
  recordingState.paused = false
  recordingState.finalizing = false

  // 兜底：无论是否手动停止，默认 6 小时自动停止（与下载模块一致）
  recordingState.maxTimer = setTimeout(() => {
    if (recordingState.active) {
      stopRecordingInternal()
      finalizeRecordToMp4().catch((e) => logError(`RECORDING: finalize error: ${e.message}`))
    }
  }, 6 * 3600 * 1000)

  recordingState.writeStream = fs.createWriteStream(recordingState.tempPath, { flags: 'w' })
  recordingState.writeStream.on('error', (err) => {
    logError(`RECORDING: writeStream error: ${err.message}`)
    if (recordingState.active) {
      stopRecordingInternal()
      finalizeRecordToMp4().catch((e) => logError(`RECORDING: finalize error: ${e.message}`))
    }
  })

  logInfo(`RECORDING: stream started, output=${resolvedPath}, temp=${recordingState.tempPath}`)
  return { success: true, outputPath: resolvedPath }
})

// 写流背压等待：write() 返回 false 表示写缓冲已满，此时等待 drain 再返回，
// 让渲染进程逐块 await 的调用自然限速，避免磁盘慢于编码输出时内存无界堆积。
// 同时监听 close/error，确保写流出错时不会永久挂住 IPC 调用。
function waitForDrain(stream) {
  return new Promise((resolve) => {
    const done = () => {
      try { stream.off('drain', done) } catch (_) {}
      try { stream.off('close', done) } catch (_) {}
      try { stream.off('error', done) } catch (_) {}
      resolve()
    }
    stream.once('drain', done)
    stream.once('close', done)
    stream.once('error', done)
  })
}

ipcMain.handle('recording:writeChunk', async (_event, chunk) => {
  if (!recordingState.active || !recordingState.writeStream) return { success: false }
  try {
    const buf = Buffer.from(chunk)
    const ws = recordingState.writeStream
    recordingState.totalBytes += buf.length
    if (!ws.write(buf)) await waitForDrain(ws)
    return { success: true }
  } catch (e) {
    logError(`RECORDING: writeChunk error: ${e.message}`)
    return { success: false }
  }
})

ipcMain.handle('recording:finishStream', async () => {
  if (!recordingState.active) {
    return { success: false, error: '未在录制' }
  }
  const elapsed = ((Date.now() - recordingState.startTime) / 1000).toFixed(1)
  const totalBytes = recordingState.totalBytes
  stopRecordingInternal()
  // 等待写入流落盘，再用 FFmpeg 转码为 MP4（失败则回退 WebM）
  const outputPath = await finalizeRecordToMp4()
  return { success: true, elapsed, totalBytes, outputPath }
})

ipcMain.handle('recording:pause', async () => {
  if (!recordingState.active) return { success: false, error: '未在录制' }
  recordingState.paused = true
  logInfo('RECORDING: paused')
  return { success: true }
})

ipcMain.handle('recording:resume', async () => {
  if (!recordingState.active) return { success: false, error: '未在录制' }
  recordingState.paused = false
  logInfo('RECORDING: resumed')
  return { success: true }
})

ipcMain.handle('recording:status', async () => {
  if (!recordingState.active) {
    return { recording: false }
  }
  const elapsed = Math.round((Date.now() - recordingState.startTime) / 1000)
  return {
    recording: true,
    paused: recordingState.paused,
    elapsed,
    totalBytes: recordingState.totalBytes,
    outputPath: recordingState.outputPath,
  }
})

ipcMain.handle('recording:openFolder', async (_event, outputPath) => {
  // 优先打开当前选择/最近一次录屏输出所在目录，否则回退到默认 out 保存目录
  const dir = outputPath
    ? path.dirname(outputPath)
    : recordingState.outputPath
      ? path.dirname(recordingState.outputPath)
      : resolveDefaultDownloadDir()
  if (!dir) return { success: false, error: '暂无保存目录' }
  try {
    const err = await shell.openPath(dir)
    if (err) return { success: false, error: err }
    return { success: true, directoryPath: dir }
  } catch (e) {
    return { success: false, error: e.message }
  }
})

  return { stopRecordingInternal }
}

module.exports = { createRecordingModule }