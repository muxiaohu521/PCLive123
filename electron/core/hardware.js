const { logInfo, logWarn } = require('./logger')

let _app = null
function initHardware(app) {
  _app = app
}

// ── 本机硬件解码引擎检测（只读，零阻塞） ──
// 硬解调用链：应用 → Chromium GPU 进程 → 平台原生 API（Windows 为 DXVA 的现代形式
// D3D11VA / D3D12 Video API，以及 Media Foundation MFT）→ GPU 驱动 → 硬件解码引擎
// （NVIDIA NVDEC / AMD VCN / Intel QSV / Apple VideoToolbox）。
// 引擎优先级：CPU 引擎优先（Intel Quick Sync Video、AMD APU 内置 VCN），
// 其次 GPU 引擎（NVIDIA NVDEC、AMD 独立显卡 VCN）。
//
// 重要：本模块绝不阻塞主进程。主进程一旦被同步阻塞，webview 的
// GUEST_VIEW_MANAGER_CALL 与页面加载都会排队超时，表现为切台卡顿、网页打不开。
// 因此这里不使用 execFileSync / powershell 之类的同步外部进程调用，也不在
// gpu-info-update 事件里反复调用重型的 _app.getGPUInfo('complete')。

function classifyAdapterByName(name) {
  const lower = String(name || '').toLowerCase()
  if (!lower) return { vendor: '未知', engine: '未知硬件解码引擎', tier: 'gpu', api: 'D3D11VA/DXVA' }
  if (/basic render|basic display|remote display|virtual display|parsec|spacedesk|idd /.test(lower)) {
    return { vendor: 'Microsoft', engine: 'WARP 软件渲染（无硬件解码）', tier: 'software', api: 'WARP' }
  }
  if (/apple|videotoolbox|metal/.test(lower)) {
    return { vendor: 'Apple', engine: 'Apple VideoToolbox', tier: 'cpu', api: 'VideoToolbox' }
  }
  if (/nvidia|geforce|quadro|rtx|gtx|tesla/.test(lower)) {
    return { vendor: 'NVIDIA', engine: 'NVIDIA NVDEC', tier: 'gpu', api: 'D3D11VA/DXVA（NVDEC 固定功能解码单元）' }
  }
  if (/intel/.test(lower)) {
    return { vendor: 'Intel', engine: 'Intel Quick Sync Video (QSV/MFX)', tier: 'cpu', api: 'D3D11VA/DXVA + Media Foundation MFT' }
  }
  if (/amd|radeon|ati /.test(lower)) {
    // AMD APU 核显（CPU 引擎）命名形如 "Radeon(TM) Graphics" / "Radeon Graphics" /
    // "Vega 8 Graphics"；独立显卡带具体型号（RX / PRO / XT / W 系列），据此区分。
    const discrete = /(\brx\s*\d|\brx\b|\bpro\s*\d|\bxt\b|\bxtx\b|\bw\d{3,4}\b|firepro)/.test(lower)
    return discrete
      ? { vendor: 'AMD', engine: 'AMD VCN（独立显卡）', tier: 'gpu', api: 'D3D11VA/DXVA（VCN 统一编解码块）' }
      : { vendor: 'AMD', engine: 'AMD VCN（APU 核显，CPU 引擎）', tier: 'cpu', api: 'D3D11VA/DXVA（VCN 统一编解码块）' }
  }
  if (/qualcomm|adreno/.test(lower)) {
    return { vendor: 'Qualcomm', engine: 'Qualcomm Adreno 硬件解码', tier: 'gpu', api: 'D3D11VA/DXVA' }
  }
  return { vendor: '未知', engine: '未知硬件解码引擎', tier: 'gpu', api: 'D3D11VA/DXVA' }
}

// 通过 Chromium GPU 进程异步枚举本机显示适配器（非阻塞，结果缓存）
// 相比 WMI/PowerShell，这里拿到的是 Chromium 实际可见、实际会用于解码的适配器，
// 且完全异步，不会冻结主进程事件循环。
let _systemAdaptersCache = null
let _systemAdaptersPromise = null

// 带超时的 GPU 信息查询：GPU 进程异常时 getGPUInfo 可能永不 resolve，
// 这里强制在 2.5 秒内返回，确保 IPC 不会被永久挂住。
// 必须用 'complete' 模式：只有它返回 deviceString（完整型号名）与可靠的 active 标记。
// 'basic' 模式的 active 字段恒为 false，且 auxAttributes 里没有 glRenderer，
// 无法判定当前实际承载解码的适配器。该查询只在程序启动时执行一次，之后全部走缓存，
// 因此重量级开销只发生一次，绝不会反复冻结主进程。
function getGPUInfoSafe() {
  const p = Promise.resolve(_app.getGPUInfo('complete')).catch(() => null)
  return Promise.race([
    p,
    new Promise((resolve) => setTimeout(() => resolve(null), 2500)),
  ])
}

// 通过 Chromium GPU 进程异步枚举本机显示适配器（非阻塞，结果缓存）。
// 返回 { list, glRenderer }：list 为去重后的适配器清单，每项含 deviceString 完整型号名、
// 可靠的 active 标记与硬解引擎分类；glRenderer 用于解析实际承载解码的适配器。
async function getSystemAdapters() {
  if (_systemAdaptersCache) return _systemAdaptersCache
  if (_systemAdaptersPromise) return _systemAdaptersPromise
  _systemAdaptersPromise = (async () => {
    const list = []
    let glRenderer = ''
    try {
      const info = await getGPUInfoSafe()
      const aux = (info && info.auxAttributes) || {}
      glRenderer = aux.glRenderer || ''
      const devices = (info && info.gpuDevice) || []
      const seen = new Set()
      for (const d of devices) {
        // deviceString 才是完整型号名（如 "AMD Radeon(TM) Graphics"、
        // "NVIDIA GeForce RTX 4050 Laptop GPU"），vendorId/deviceId 只是编号，
        // 靠它们拼不出可供 classifyAdapterByName 精确分类的字符串。
        const name = String(d.deviceString || '').trim()
        const key = `${d.vendorId}:${d.deviceId}`
        if (!name || seen.has(key)) continue // 同一 vendor:device 会重复出现，去重并保留首个（通常是 active 的那条）
        seen.add(key)
        const devId = Number(d.deviceId)
        list.push({
          name,
          deviceId: Number.isFinite(devId) ? '0x' + devId.toString(16) : '',
          driverVersion: d.driverVersion || '',
          status: 'OK',
          active: !!d.active,
          ...classifyAdapterByName(name),
        })
      }
    } catch (e) {
      logWarn('GPU-DETECT: Chromium 适配器枚举失败: ' + e.message)
    }
    if (!list.length && process.platform === 'darwin') {
      list.push({ name: 'Apple VideoToolbox', driverVersion: '', status: 'OK', active: true, ...classifyAdapterByName('apple') })
    }
    const result = { list, glRenderer }
    _systemAdaptersCache = result
    _systemAdaptersPromise = null
    return result
  })()
  return _systemAdaptersPromise
}

// ── 硬解引擎检测：只读，绝不设置任何 Chromium GPU 命令行开关 ──
// app.commandLine.appendSwitch 是进程级全局配置，会同时作用于 webview 里由
// Chromium 内核加载的网页（网页自带播放模块必须保持原样），因此这里不追加
// force_low_power_gpu / ignore-gpu-blocklist / enable-zero-copy 等开关。
// 本地播放器（纯 NODE 视频流）依赖 Chromium 默认开启的硬件解码能力，
// 本模块仅提供引擎清单供本地播放器读取并在日志中做可观测性输出。

// 从 ANGLE 渲染器字符串里解析 Chromium GPU 进程实际使用的适配器
function activeAdapterFromRenderer(glRenderer) {
  const s = String(glRenderer || '')
  if (!s) return ''
  const m = s.match(/ANGLE \(([^,]+),\s*([^,]+)/)
  if (m) return `${m[1].trim()} / ${m[2].trim()}`
  return s
}

// 硬解状态结果缓存：本机 GPU 在进程生命周期内不会变化，只在程序启动时查询一次，
// 之后所有硬解调用（含本地播放器每次切台）都直接复用该结果，不再触发 GPU 往返。
let _hwStatusCache = null
let _hwStatusPromise = null

async function getHardwareDecodeStatus() {
  if (_hwStatusCache) return _hwStatusCache
  if (_hwStatusPromise) return _hwStatusPromise
  _hwStatusPromise = queryHardwareDecodeStatus()
    .then((s) => {
      _hwStatusCache = s
      return s
    })
    .catch((e) => {
      _hwStatusPromise = null
      throw e
    })
  return _hwStatusPromise
}

// 真正的查询实现：只由 getHardwareDecodeStatus 调用一次（启动预热或首个 IPC 请求）
async function queryHardwareDecodeStatus() {
  const rank = (t) => (t === 'cpu' ? 0 : t === 'gpu' ? 1 : 2)
  const { list: sysAdapters, glRenderer } = await getSystemAdapters()
  const preferred = sysAdapters.slice().sort((a, b) => rank(a.tier) - rank(b.tier))[0] || null

  const result = {
    videoDecode: 'unknown',
    hardwareAccelerated: false,
    decodeEngine: preferred ? preferred.engine : '',
    decodeApi: preferred ? preferred.api : '',
    engineTier: preferred ? preferred.tier : '',
    preferredEngine: preferred ? preferred.engine : '',
    preferredTier: preferred ? preferred.tier : '',
    actualEngine: '',
    actualAdapter: '',
    engineMatched: false,
    gpuVendor: '',
    gpuDeviceId: '',
    driverVersion: '',
    adapters: sysAdapters.map(a => ({
      name: a.name,
      driverVersion: a.driverVersion,
      vendor: a.vendor,
      deviceId: a.deviceId || '',
      active: !!a.active,
      engine: a.engine,
      tier: a.tier,
    })),
    systemAdapters: sysAdapters.map(a => ({
      name: a.name,
      driverVersion: a.driverVersion,
      vendor: a.vendor,
      engine: a.engine,
      tier: a.tier,
      active: !!a.active,
    })),
  }
  try {
    const features = _app.getGPUFeatureStatus() || {}
    result.videoDecode = features.video_decode || 'unknown'
    const v = String(result.videoDecode).toLowerCase()
    // Chromium 返回 'enabled' 或 'hardware accelerated' 表示视频解码走硬件；
    // 其余（disabled_software / unavailable_software 等）表示被禁用或退化为软件解码。
    result.hardwareAccelerated = v === 'enabled' || v.includes('hardware')
  } catch (e) {
    logWarn('GPU-STATUS: getGPUFeatureStatus failed: ' + e.message)
  }
  try {
    // 适配器清单与 glRenderer 已在 getSystemAdapters 里一次性拿到，这里不再重复查询 GPU 信息。
    result.actualAdapter = activeAdapterFromRenderer(glRenderer)

    // 实际承载解码的引擎：优先用 ANGLE 渲染器字符串识别，其次用 active 适配器
    const activeAdapter = sysAdapters.find(a => a.active) || sysAdapters[0] || null
    if (!result.actualAdapter && activeAdapter) {
      // complete 模式拿不到 glRenderer 时，用 Chromium 标记为 active 的适配器名称回填，
      // 保证日志里始终能显示实际适配器与引擎，不会出现「适配器=?」。
      result.actualAdapter = activeAdapter.name
    }
    const actualText = result.actualAdapter || (activeAdapter ? activeAdapter.vendor : '') || ''
    if (actualText) {
      result.actualEngine = classifyAdapterByName(actualText).engine
    }
    if (activeAdapter) {
      result.gpuVendor = activeAdapter.vendor
      result.gpuDeviceId = activeAdapter.deviceId || ''
      result.driverVersion = activeAdapter.driverVersion
    }
    result.engineMatched = !!result.actualEngine && result.actualEngine === result.preferredEngine
  } catch (e) {
    logWarn('GPU-STATUS: getGPUInfo failed: ' + e.message)
  }
  return result
}

// 启动期预热：程序启动时查询一次硬解能力并缓存，后续一律复用，不再查询。
// 异步发起、绝不 await，因此不会阻塞主进程事件循环、不影响 webview 页面加载。
// GPU 进程初始化完成后会触发一次 gpu-info-update，此时 video_decode 与 active 标记
// 才定型，因此监听该事件清空缓存刷新一次结果（只刷新一次，complete 模式 + 超时保护，
// 开销仅此一次，之后全程命中缓存）。
function prewarmHardwareDecodeStatus() {
  getHardwareDecodeStatus().catch(() => {})
  _app.once('gpu-info-update', () => {
    _hwStatusCache = null
    _hwStatusPromise = null
    _systemAdaptersCache = null
    _systemAdaptersPromise = null
    getHardwareDecodeStatus()
      .then((s) => {
        logInfo(`GPU-STATUS(启动查询): video_decode=${s.videoDecode} 硬件解码=${s.hardwareAccelerated ? '是' : '否'} 首选引擎=${s.preferredEngine || '?'}[${s.preferredTier === 'cpu' ? 'CPU 引擎优先' : s.preferredTier === 'gpu' ? 'GPU 引擎' : '未知层级'}] 实际引擎=${s.actualEngine || '?'} 引擎匹配=${s.engineMatched ? '是' : '否'} 实际适配器=${s.actualAdapter || s.gpuVendor || '?'} 驱动=${s.driverVersion || '?'}`)
        const list = (s.systemAdapters || []).map((a) => `${a.name}[${a.engine}/${a.tier}${a.active ? ',当前使用' : ''}]`).join(' | ')
        logInfo(`GPU-STATUS(启动查询): 本机适配器: ${list || '未探测到'}`)
      })
      .catch(() => {})
  })
}

module.exports = {
  initHardware,
  getHardwareDecodeStatus,
  prewarmHardwareDecodeStatus,
}