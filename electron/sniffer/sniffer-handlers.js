const { logDebug, logInfo, logWarn, logError } = require('../core/logger')

function registerSnifferHandlers(deps) {
  const { ipcMain, sniffer, yspHandler, fetchUrlWithDns, MOBILE_UA, http, https } = deps
// --- Resolve playable URL at play-time from site metadata ---
// When user clicks "play" on a sniff result with siteMeta (Bilibili, CCTV, etc.),
// this generates a FRESH URL from the site's API right now.
// forceRefresh=true（切换解码模式时使用）：先清空解析缓存，强制重新签发一次性 token，
// 否则会命中 5 分钟播放地址缓存，拿回已被播放器消耗掉的旧签名地址（必然 403）。
ipcMain.handle('resolve-external-play-url', async (_event, siteMeta) => {
  logDebug(`IPC resolve-external-play-url: site=${(siteMeta?.site || '?')} page=${(siteMeta?.pageUrl || '').substring(0, 50)} force=${!!siteMeta?.forceRefresh}`)
  if (!siteMeta || !siteMeta.site) return { success: false, urls: [] }
  try {
    if (siteMeta.forceRefresh) {
      try { await sniffer.clearPlayUrlCache() } catch (_) {}
    }
    const urls = await sniffer.resolvePlayUrl(siteMeta)
    return { success: true, urls }
  } catch (e) {
    // 与安卓版 IJK 一致：解析失败即清空解析缓存，下次重新取新地址。
    try { sniffer.clearPlayUrlCache() } catch (_) {}
    logError('RESOLVE-PLAY-URL: error for site=' + (siteMeta?.site || '?') + ': ' + e.message)
    return { success: false, urls: [], error: e.message }
  }
})

// --- URL Sniffer: extract video/stream URLs from a webpage ---
// 视频流解析模式：全程纯 HTTP，不创建任何浏览器窗口、不加载网页。
// Phase 1: HTTP 抓取 HTML → 正则提取；Phase 2: 站点专用纯 HTTP 接口解析。
ipcMain.handle('sniff-url', async (_event, pageUrl) => {
  logDebug(`IPC sniff-url: page=${(pageUrl||'').substring(0, 80)}`)
  if (!/^https?:\/\//i.test(pageUrl)) {
    return { success: false, error: 'URL must start with http:// or https://', urls: [] }
  }

  // Detect if the input URL is itself a direct media link
  const isDirectMedia = sniffer.directMediaPatterns.some(p => p.test(pageUrl))
  if (isDirectMedia) {
    const format = sniffer.guessFormatFromUrl(pageUrl)
    const classified = sniffer.classifyLiveOrVod(pageUrl, null)
    // 硬编码站点/域名命中则按其分类，否则 m3u8 视为直播，其余直链默认点播
    const isLive = classified ? classified === 'live' : format === 'm3u8'
    return {
      success: true,
      urls: [{ url: pageUrl, sourceUrl: pageUrl, format, contentType: '', isLive }],
      totalFound: 1,
      phase: 'direct',
      hint: '已识别为直链媒体地址，可直接播放',
    }
  }

  // 第三方换票网关直链：/douyu|huya|yy|douyin|bilibili/{房间号} 等换票入口，
  // 直接按 FLV 直链返回，避免再去加载网页/探测 content-type 消耗一次性换票 token
  if (sniffer.isGatewayFlvUrl(pageUrl)) {
    return {
      success: true,
      urls: [{ url: pageUrl, sourceUrl: pageUrl, format: 'flv', contentType: '', isLive: true }],
      totalFound: 1,
      phase: 'direct',
      hint: '已识别为第三方换票网关 FLV 直链，可直接播放',
    }
  }

  const allUrls = []
  const seenUrls = new Set()
  let phase = ''

  // Phase 1: Quick HTML extraction
  try {
    const html = await fetchUrlWithDns(pageUrl, {
      'User-Agent': MOBILE_UA,
      'Referer': pageUrl,
    }, 5, 10000)

    if (html && html.length >= 10) {
      const quickUrls = sniffer.extractVideoUrlsFromHtml(html, pageUrl)
      quickUrls.forEach(u => seenUrls.add(u))
      phase = 'quick'
    }
  } catch (_) {
    logWarn('SNIFF: quick extraction failed for ' + pageUrl.substring(0, 60))
  }

  // Phase 2: 站点专用纯 HTTP 解析（不创建浏览器窗口、不加载网页）
  let deepMetadata = sniffer.inferSiteMetaFromUrl(pageUrl)
  let freshUrlSet = []
  if (deepMetadata && deepMetadata.site) {
    try {
      const resolved = await sniffer.resolvePlayUrl(deepMetadata)
      for (const item of resolved) {
        if (item && item.url && !seenUrls.has(item.url)) {
          seenUrls.add(item.url)
          freshUrlSet.push(item.url)
        }
      }
      if (freshUrlSet.length > 0) phase = phase ? 'quick+site' : 'site'
    } catch (_) {
      logWarn('SNIFF: site resolve failed for site=' + deepMetadata.site + ' page=' + pageUrl.substring(0, 60))
    }
  }

  if (seenUrls.size === 0) {
    // 与安卓版 IJK 一致：解析失败即清空解析缓存，下次重新取新地址。
    try { sniffer.clearPlayUrlCache() } catch (_) {}
    return {
      success: true,
      urls: [],
      totalFound: 0,
      phase,
      hint: '未检测到视频流地址。该页面可能使用DRM保护或需要登录，请尝试直接粘贴视频链接',
    }
  }

  // Format results with metadata attached
  // Filter out the input page URL itself (leaked by /video/ regex pattern)
  const pageUrlNoSlash = pageUrl.replace(/\/$/, '')
  const results = []
  const probeLimit = Math.min(seenUrls.size, 30)
  const urlArray = [...seenUrls]
    .filter(u => {
      // Skip the input page URL itself and its no-slash variant
      const cleanU = u.replace(/\/$/, '')
      return cleanU !== pageUrlNoSlash && cleanU !== pageUrlNoSlash + '/'
    })
    .slice(0, probeLimit)
  // 页面级硬编码分类（含域名 live 子域），作为流地址自身无法判定时的兜底
  const pageClassify = sniffer.classifyLiveOrVod(pageUrl, deepMetadata && deepMetadata.site)
  for (const u of urlArray) {
    try {
      const probe = await sniffer.probeContentTypeFast(u, { http, https })
      const classified = sniffer.classifyLiveOrVod(u, deepMetadata && deepMetadata.site) || pageClassify
      const result = {
        url: u,
        sourceUrl: probe.finalUrl || u,
        format: probe.format,
        contentType: probe.contentType,
        // 直播判定优先级：硬编码站点/域名 → 现有探测（m3u8 恒直播；flv/ts 仅在无 Content-Length 时直播，
        // 定长 flv/ts 如 bilibili/斗鱼等点播视频视为点播，允许正常时间跳转）。
        isLive: classified ? classified === 'live' : (probe.isPlaylist || ((probe.isFlv || probe.format === 'ts') && !probe.hasContentLength)),
      }
      // Attach site metadata for "resolve at play-time" support
      if (deepMetadata && deepMetadata.site) {
        result.siteMeta = deepMetadata
        result.fromApi = freshUrlSet.includes(u)
      }
      results.push(result)
    } catch (_) {
      const classified = sniffer.classifyLiveOrVod(u, deepMetadata && deepMetadata.site) || pageClassify
      const result = {
        url: u,
        sourceUrl: u,
        format: sniffer.guessFormatFromUrl(u),
        contentType: '',
        isLive: classified ? classified === 'live' : false,
      }
      if (deepMetadata && deepMetadata.site) {
        result.siteMeta = deepMetadata
        result.fromApi = freshUrlSet.includes(u)
      }
      results.push(result)
    }
  }
  return { success: true, urls: results, totalFound: seenUrls.size, phase }
})

// ============ 央视频 (yangshipin.cn) 频道列表提取 ============
ipcMain.handle('ysp-extract-channels', async () => {
  logDebug('IPC ysp-extract-channels: 正在提取央视频频道链接')
  try {
    const result = await yspHandler.extractYangshipinChannels()
    logInfo(`YSP: 提取到 ${result.count || 0} 个频道`)
    return result
  } catch (e) {
    logError('YSP: extract error: ' + e.message)
    return { success: false, channels: [], message: e.message }
  }
})

// ============ 央广云听广播 (radio.cn) 官方频道列表提取 ============
ipcMain.handle('radio-fetch-channels', async () => {
  logDebug('IPC radio-fetch-channels: 正在提取央广云听广播频道')
  try {
    const channels = await sniffer.fetchRadioChannels()
    logInfo(`RADIO: 提取到 ${channels.length} 个广播频道`)
    return { success: true, channels, count: channels.length, message: '' }
  } catch (e) {
    logError('RADIO: extract error: ' + e.message)
    return { success: false, channels: [], count: 0, message: e.message }
  }
})
}

module.exports = { registerSnifferHandlers }