const { logInfo, logError, logVerbose } = require('../core/logger')

// 悬浮窗（PiP）与 WebRTC 镜像信号中继：原 main.js 顶层 floatWindow/floatSourceInfo
// 状态移入本模块闭包；外部仅注入 mainWindow 引用（getMainWindow）、appDir 与 isDev。
function registerFloatWindowHandlers(deps) {
  const { ipcMain, BrowserWindow, path, fs, isDev, getMainWindow, appDir, screen } = deps

  // 悬浮窗图标：与主窗口同源（build/icon.png，打包时随 build/ 复制进 resources/app/）。
  // 旧代码指向不存在的 '../public/icon.png'，Electron 会静默忽略，导致窗口用默认图标。
  const floatIconPath = (() => {
    try {
      const p = path.join(appDir, '../build/icon.png')
      return fs && fs.existsSync(p) ? p : undefined
    } catch (_) {
      return undefined
    }
  })()

  let floatWindow = null
  let floatSourceInfo = null
  // ── 悬浮窗「最大化」状态 ──
  // 为什么不用 setFullScreen：Windows 下 frame:false + resizable:false 的窗口调用
  // setFullScreen(true) 只是把 isFullScreen() 置为 true 并把窗口挪到 (0,0)，尺寸几乎不变
  // （实测 480x270 → 496x280，屏幕 1536x864 完全没铺满）；更糟的是此后 isFullScreen()
  // 恒为 true，所有 setSize/setBounds 都会被下面的守卫拦掉，窗口永久卡死在错误尺寸，
  // 表现为「点最大化 → 窗口跳到左上角、画面缩成一小块、再也调不动」。
  // 因此最大化改为手动实现：记录正常边界 → setBounds 到显示器完整边界
  // （实测该写法 content 尺寸恰好等于屏幕分辨率，画面真正铺满）→ 还原时回填记录的边界。
  let floatMaximized = false
  let floatRestoreBounds = null
  // 最近一次「非最大化」状态下的窗口边界。保存的是渲染端「请求值」而非 getBounds() 回读值：
  // Windows 对无边框窗口的 setBounds 会重算边框（请求 480x270 → 实际 482x271），
  // 若把回读值当作下次还原的目标，每轮最大化/还原就会 +2/+1 累积膨胀。
  let floatNormalBounds = null

  // 最大化目标显示器：取窗口当前所在显示器，支持多屏/副屏最大化
  function getFloatTargetDisplay(win) {
    if (!screen) return null
    try {
      return screen.getDisplayMatching(win.getBounds())
    } catch (_) {
      try {
        return screen.getPrimaryDisplay()
      } catch (_) {
        return null
      }
    }
  }

  function applyFloatMaximized(win) {
    const disp = getFloatTargetDisplay(win)
    if (!disp) return false
    const cur = win.getBounds()
    // 优先用记录的请求值作为还原目标，避免 Windows 边框重算带来的尺寸漂移被逐轮累积
    floatRestoreBounds = floatNormalBounds
      ? { ...floatNormalBounds }
      : { x: cur.x, y: cur.y, width: cur.width, height: cur.height }
    floatMaximized = true
    win.setBounds(
      { x: disp.bounds.x, y: disp.bounds.y, width: disp.bounds.width, height: disp.bounds.height },
      false,
    )
    // 提到 screen-saver 层级，保证最大化后盖住任务栏
    win.setAlwaysOnTop(true, 'screen-saver')
    logInfo(
      `[FLOAT][maximize] → ${disp.bounds.width}x${disp.bounds.height}@${disp.bounds.x},${disp.bounds.y} ` +
      `restore=${floatRestoreBounds.width}x${floatRestoreBounds.height}@${floatRestoreBounds.x},${floatRestoreBounds.y}`,
    )
    return true
  }

  function applyFloatRestore(win) {
    const target = floatRestoreBounds
    floatMaximized = false
    floatRestoreBounds = null
    if (target) {
      win.setBounds(target, false)
      floatNormalBounds = { ...target }
      logInfo(`[FLOAT][restore] → ${target.width}x${target.height}@${target.x},${target.y}`)
    }
    // 置顶层级降级：Windows 下 setAlwaysOnTop(true, 'floating') 无法把 screen-saver 降回普通置顶
    //（实测调用后 isAlwaysOnTop() 直接变 false，悬浮窗彻底失去置顶）；而 setAlwaysOnTop(false)
    // 紧跟 setAlwaysOnTop(true) 同步连调时，后一次会被吞掉（实测仍为 false），必须等一次状态
    // 落地后再重新置顶。因此这里先取消置顶，延迟一拍再恢复普通置顶。
    win.setAlwaysOnTop(false)
    setTimeout(() => {
      // 若延迟期间用户又点了最大化，此时必须保持 screen-saver 层级，不能降级
      if (win.isDestroyed() || floatMaximized) return
      win.setAlwaysOnTop(true)
    }, 150)
    return false
  }

// --- Float Window (PiP) ---
// position：切频道「关闭重建」时传入上次窗口坐标，保证新窗口在原位置附近重建，
// 而不是跳回屏幕中央。首次打开或未传坐标时走系统默认居中逻辑。
ipcMain.handle('create-float-window', async (_event, position) => {
  try {
    if (floatWindow && !floatWindow.isDestroyed()) {
      floatWindow.focus()
      return true
    }

    const winOptions = {
      width: 480,
      height: 270,
      frame: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      // 禁用系统边缘缩放手柄（resizable: false）与最大化，彻底杜绝：
      // 1) 长按/拖动窗口内部时被 Windows Aero Snap 错误放大；
      // 2) 鼠标滑到隐形手柄触发系统缩放。
      // 边缘按比例缩放改由渲染端自定义实现（检测边线 → setBounds），窗口移动由渲染端 setPosition 完成。
      resizable: false,
      maximizable: false,
      transparent: false,
      backgroundColor: '#000000',
      icon: floatIconPath,
      webPreferences: {
        preload: path.join(appDir, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: false,
        webviewTag: true,
        autoplayPolicy: 'no-user-gesture-required',
      }
    }

    // 原位置重建：传入有效坐标则作为初始位置，避免窗口跳回屏幕中央
    const px = Math.round(Number(position?.x))
    const py = Math.round(Number(position?.y))
    if (Number.isFinite(px) && Number.isFinite(py)) {
      winOptions.x = px
      winOptions.y = py
    }

    const win = new BrowserWindow(winOptions)

    const loadUrl = isDev
      ? `http://localhost:5173/#/float`
      : `file://${path.join(appDir, '../dist/index.html')}#/float`

    floatWindow = win
    // 新窗口一律从「非最大化」开始：清掉上一个窗口残留的最大化标志与还原边界，
    // 否则重建后的窗口会继承旧边界，或误判为已最大化导致尺寸贴合被忽略。
    floatMaximized = false
    floatRestoreBounds = null
    const initBounds = win.getBounds()
    floatNormalBounds = { x: initBounds.x, y: initBounds.y, width: winOptions.width, height: winOptions.height }

    // 关键修复：resizable:false 会让 Windows 把最小尺寸锁死为初始 480x270，
    // 导致渲染端按视频宽高比缩小窗口（如 295x640）时宽度被钳制回 480。
    // 显式覆盖最小尺寸，使 setSize / setBounds 可以自由缩小。
    win.setMinimumSize(160, 120)

    // ── 诊断日志：追踪一切可能改变悬浮窗尺寸的源头 ──
    win.on('will-resize', (_e, newBounds) => {
      logVerbose(`[FLOAT][will-resize] → ${newBounds?.width}x${newBounds?.height}`)
    })
    win.on('resize', () => {
      if (win.isDestroyed()) return
      const [w, h] = win.getSize()
      logVerbose(`[FLOAT][resize] size=${w}x${h} fullscreen=${win.isFullScreen()} maximized=${win.isMaximized()}`)
    })
    win.on('maximize', () => logVerbose('[FLOAT][maximize] 窗口被最大化'))
    win.on('unmaximize', () => logVerbose('[FLOAT][unmaximize] 窗口取消最大化'))
    win.on('enter-full-screen', () => logVerbose('[FLOAT][enter-full-screen]'))
    win.on('leave-full-screen', () => logVerbose('[FLOAT][leave-full-screen]'))

    win.loadURL(loadUrl)

    win.webContents.once('did-finish-load', () => {
      if (floatSourceInfo) {
        win.webContents.send('float-source-update', floatSourceInfo)
      }
    })

    win.on('closed', () => {
      // 仅当关闭的是「当前」悬浮窗时才清空引用；关闭旧窗口触发的 closed 若
      // 盲目把 floatWindow 置 null，会把刚创建的新悬浮窗引用一并清掉，导致
      // 新窗口收不到后续的 float-source-update / mirror:signal，重新打开时
      // 悬浮窗永远收不到 offer，卡死在「正在连接镜像」。
      if (floatWindow === win) {
        floatWindow = null
        floatSourceInfo = null
        floatMaximized = false
        floatRestoreBounds = null
        floatNormalBounds = null
      }
    })

    if (isDev) {
      win.webContents.openDevTools({ mode: 'detach' })
    }

    logInfo('FLOAT-WINDOW: created')
    return true
  } catch (e) {
    logError('FLOAT-WINDOW: create error: ' + e.message)
    return false
  }
})

// 悬浮窗「副本播放」源描述同步：主窗口把当前播放源（仅 Artplayer 直链 stream 源）
// 同步给悬浮窗，悬浮窗据此独立播放与主窗口一致的副本内容。
ipcMain.handle('float-source-update', async (_event, source) => {
  floatSourceInfo = source
  if (floatWindow && !floatWindow.isDestroyed()) {
    floatWindow.webContents.send('float-source-update', source)
  }
  return true
})

ipcMain.handle('close-float-window', async () => {
  // 先同步清空引用再关闭窗口，避免「旧窗口 closed 事件延迟触发」把随后新建的
  // 悬浮窗引用误清掉（见下方 closed 的 === win 守卫）；同步清空 floatSourceInfo，
  // 防止重新打开时把陈旧源描述推给新窗口。
  const win = floatWindow
  floatWindow = null
  floatSourceInfo = null
  floatMaximized = false
  floatRestoreBounds = null
  floatNormalBounds = null
  if (win && !win.isDestroyed()) {
    win.close()
  }
})

// 查询悬浮窗真实存活状态：供渲染端单例互斥守卫使用，避免本地标志与主进程
// 实际窗口状态脱节（悬浮窗被系统快捷键/外部方式关闭时本地标志可能残留为 true）。
ipcMain.handle('is-float-window-open', async () => {
  return !!(floatWindow && !floatWindow.isDestroyed())
})

// 查询悬浮窗当前坐标/尺寸：切频道「关闭重建」前读取，作为新窗口初始位置，
// 实现「原位置附近重建」。全屏时取正常状态边界，避免把全屏坐标当成重建位置。
ipcMain.handle('get-float-window-bounds', async () => {
  if (!floatWindow || floatWindow.isDestroyed()) return null
  // 最大化时返回最大化前的正常边界，避免把铺满屏幕的坐标当成「原位置重建」的位置
  if (floatMaximized && floatRestoreBounds) {
    const r = floatRestoreBounds
    return { x: r.x, y: r.y, width: r.width, height: r.height }
  }
  const b = floatWindow.getBounds()
  return { x: b.x, y: b.y, width: b.width, height: b.height }
})

// 悬浮窗最大化/还原：主进程返回切换后的真实状态，渲染端据此精确同步本地标志。
ipcMain.handle('toggle-float-fullscreen', async () => {
  if (!floatWindow || floatWindow.isDestroyed()) return false
  const win = floatWindow
  // 兜底：若窗口残留系统全屏态（历史调用/外部触发），先清掉，否则后续 setBounds 会被忽略
  if (win.isFullScreen()) win.setFullScreen(false)
  return floatMaximized ? applyFloatRestore(win) : applyFloatMaximized(win)
})

// 悬浮窗按视频原生宽高比自适应尺寸：渲染端在视频轨道 metadata 就绪后，
// 计算匹配视频宽高比的窗口尺寸（控制栏为悬浮覆盖层，窗口尺寸即视频区尺寸），主进程据此 resize。
ipcMain.handle('resize-float-window', async (_event, size) => {
  if (!floatWindow || floatWindow.isDestroyed()) return false
  // 最大化时忽略尺寸贴合请求，避免与铺满屏幕的布局冲突
  if (floatMaximized) return false
  const w = Math.max(160, Math.round(Number(size?.width) || 640))
  const h = Math.max(120, Math.round(Number(size?.height) || 360))
  logVerbose(`[FLOAT][setSize] 程序化 resize → ${w}x${h}`)
  floatWindow.setSize(w, h)
  const pos = floatWindow.getBounds()
  floatNormalBounds = { x: pos.x, y: pos.y, width: w, height: h }
  return true
})

// 悬浮窗自定义边缘缩放：渲染端检测到鼠标在窗口边线拖拽时，
// 按视频原生宽高比计算新的窗口边界，主进程一次性 setBounds 落位（位置+尺寸）。
// 使用 send 高频调用，避免 invoke 往返堆积。
ipcMain.on('set-float-bounds', (_event, bounds) => {
  if (!floatWindow || floatWindow.isDestroyed()) return
  if (floatMaximized) return
  const x = Math.round(Number(bounds?.x))
  const y = Math.round(Number(bounds?.y))
  const w = Math.max(160, Math.round(Number(bounds?.width) || 640))
  const h = Math.max(120, Math.round(Number(bounds?.height) || 360))
  if (!Number.isFinite(x) || !Number.isFinite(y)) return
  logVerbose(`[FLOAT][setBounds] → ${x},${y} ${w}x${h}`)
  floatWindow.setBounds({ x, y, width: w, height: h }, false)
  floatNormalBounds = { x, y, width: w, height: h }
})

// 悬浮窗全局拖动：渲染端监听 mousedown/mousemove 计算目标位置，主进程仅负责落位。
// 使用 send 而非 invoke，拖动期间高频调用，避免每次往返等待应答。
ipcMain.on('move-float-window', (_event, pos) => {
  if (!floatWindow || floatWindow.isDestroyed()) return
  // 最大化时禁止拖动：渲染端虽已拦截，这里再做一层兜底，避免把铺满屏幕的窗口拖成错位小窗
  if (floatMaximized) return
  const x = Math.round(Number(pos?.x))
  const y = Math.round(Number(pos?.y))
  if (!Number.isFinite(x) || !Number.isFinite(y)) return
  const [cw, ch] = floatWindow.getSize()
  // 渲染端传入拖动开始时的固定尺寸（width/height），用 setBounds 锁定位置+尺寸，
  // 避免单独 setPosition 在无边框窗口上触发 Windows 边框重算导致尺寸 +2/+1 膨胀。
  const w = Math.round(Number(pos?.width))
  const h = Math.round(Number(pos?.height))
  const bw = Number.isFinite(w) && w > 0 ? w : cw
  const bh = Number.isFinite(h) && h > 0 ? h : ch
  logVerbose(`[FLOAT][setBounds-move] → ${x},${y} ${bw}x${bh}`)
  floatWindow.setBounds({ x, y, width: bw, height: bh }, false)
  floatNormalBounds = { x, y, width: bw, height: bh }
})

// --- Mirror Signal Relay (WebRTC signaling between main window and float window) ---
ipcMain.handle('mirror:signal', (event, data) => {
  const isFromMain = event.sender === (getMainWindow() && !getMainWindow().isDestroyed() ? getMainWindow().webContents : null)
  const target = isFromMain ? floatWindow : getMainWindow()
  const dir = isFromMain ? 'main→float' : 'float→main'
  const sdpOk = !!(data && data.sdp)
  logVerbose(`MIRROR-SIGNAL ${dir} type=${data?.type} sdp=${sdpOk} floatAlive=${!!(floatWindow && !floatWindow.isDestroyed())} mainAlive=${!!(getMainWindow() && !getMainWindow().isDestroyed())} target=${target && !target.isDestroyed() ? 'OK' : 'NULL'}`)
  if (target && !target.isDestroyed()) {
    target.webContents.send('mirror:signal', data)
  }
})
}

module.exports = { registerFloatWindowHandlers }