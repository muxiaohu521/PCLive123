const { spawn } = require('child_process')
const path = require('path')

// 下载/录制共用的三个无状态纯函数：默认输出目录、时间戳、进程树强杀。
// app / appDir(main.js 的 __dirname) 由 main.js 通过 initDownloadHelpers 注入。
let _app = null
let _appDir = ''

function initDownloadHelpers({ app, appDir }) {
  _app = app
  _appDir = appDir
}

// 未选择保存文件夹时的默认输出目录：开发态为项目根目录 out，打包态为 EXE 所在目录 out
function resolveDefaultDownloadDir() {
  if (_app.isPackaged) {
    return path.join(path.dirname(_app.getPath('exe')), 'out')
  }
  return path.join(_appDir, '..', 'out')
}

function downloadTimestamp() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

// 强制结束指定 PID 的进程及其子进程。Windows 下 FFmpeg 可能卡死在 IO/网络，
// SIGTERM 不生效，用 taskkill /T /F 杀整棵进程树兜底；非 Windows 走负 PID 组杀。
function forceKillProcessTree(pid) {
  if (!pid) return
  try {
    if (process.platform === 'win32') {
      const k = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true })
      k.on('error', () => {})
    } else {
      try { process.kill(-pid, 'SIGKILL') } catch (_) {}
      try { process.kill(pid, 'SIGKILL') } catch (_) {}
    }
  } catch (_) {}
}

module.exports = { initDownloadHelpers, resolveDefaultDownloadDir, downloadTimestamp, forceKillProcessTree }