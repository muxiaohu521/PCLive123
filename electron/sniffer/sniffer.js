// ============================================================
// sniffer.js —— 核心调度层
// 保留：播放时取流（resolvePlayUrl / resolvePlayUrlCore）、站点元数据推断、
//       Java 解析服务桥接与缓存清理。
// 通用工具（正则/网络出口/格式探测）→ sniffer-utils.js
// 站点生成器（房间号提取）→ sniffer-sites.js
// 专属站点主解析（莲花卫视/香港卫视/央视频/浙江新蓝网等）→ shared 模块 Java 解析器
// 本地流代理（通用会话代理，见 stream-proxy.js）→ stream-proxy.js
// ============================================================
const { BROWSER_UA } = require('../core/ua')
const http = require('http')
const https = require('https')

const {
  directMediaPatterns,
  extractVideoUrlsFromHtml,
  isGatewayFlvUrl,
  guessFormatFromUrl,
  isUnplayableStreamUrl,
  classifyLiveOrVod,
  probeContentTypeFast,
  session,
} = require('./sniffer-utils')
const { createSnifferSites } = require('./sniffer-sites')

// ====== Java 解析服务桥接层（专属站点主解析，见 shared/java-resolver.js）======
const { createJavaResolver } = require('../shared/java-resolver')
let _javaResolver = null
function getJavaResolver() {
  if (!_javaResolver) _javaResolver = createJavaResolver({ ua: BROWSER_UA })
  return _javaResolver
}

// 清空播放地址缓存：央视频主解析已切到共享 Java 模块 yangshipin 解析器，
// 委托清理 Java 服务侧 JCE 死域名缓存，强制刷新（forceRefresh）时重试 JCE 主路径。
async function clearPlayUrlCache() {
  try {
    await getJavaResolver().clearCache()
  } catch (_) { /* ignore */ }
}

// 央广云听广播官方频道列表提取（纯 HTTP，不加载浏览器内核）。
// 返回 [{ id, name, streamUrl }]；失败返回 []（由调用方兜底提示）。
async function fetchRadioChannels() {
  try {
    const channels = await getJavaResolver().fetchChannelList('cnr-radio')
    return Array.isArray(channels) ? channels : []
  } catch (err) {
    console.warn(`[sniffer] 央广广播频道拉取失败: ${err && err.message}`)
    return []
  }
}

// 解析出的「媒体流地址 → 原始站点元数据」映射。
// 广东台等站点的 CDN 流地址（tcdn.itouchtv.cn / lbplay.grtn.cn）不携带频道 id，
// 且短效 token 约 2 分钟失效。本地流代理在这些地址 403 后需要据此找回原始 pageUrl，
// 才能重新走站点解析接口续签全新签名地址，否则会「播完两个缓冲就断连且不刷新」。
const RESOLVED_URL_SITE_META = new Map()
const RESOLVED_URL_SITE_META_MAX = 500

function recordResolvedSiteMeta(url, meta) {
  if (!url || !meta || !meta.site || meta.site === 'generic') return
  RESOLVED_URL_SITE_META.set(url, meta)
  // 防止短效流地址持续累积导致内存泄漏，只保留最近 N 条
  while (RESOLVED_URL_SITE_META.size > RESOLVED_URL_SITE_META_MAX) {
    const firstKey = RESOLVED_URL_SITE_META.keys().next().value
    RESOLVED_URL_SITE_META.delete(firstKey)
  }
}

// ====== 站点嗅探生成器层（房间号提取）======
const {
  huyaExtractRoomId,
  douyinExtractRoomId,
  douyuExtractRoomId,
  yyExtractRoomId,
} = createSnifferSites()

// ============================================================
// 视频流解析模式对外唯一入口：严禁回退网页。
// 所有站点分支的返回值都必须过一遍合法性校验，确保交给播放器/FFmpeg 的永远是真实媒体流地址，
// 而不是网页、播放器嵌入页、静态资源或 JSON 业务接口。
// 按页面 URL 推断站点标识（纯字符串匹配，不请求网络、不加载网页）。
// 视频流解析模式下用它决定走哪个站点的纯 HTTP 解析分支；
// 未识别的站点返回 site='generic'，由 resolvePlayUrl 的通用 HTTP 兜底处理。
const SITE_HOST_MAP = [
  { re: /bilibili\.com\/video\//i, site: 'bilibili' },
  { re: /live\.bilibili\.com/i, site: 'bilibili-live' },
  { re: /huya\.com/i, site: 'huya' },
  { re: /live\.douyin\.com/i, site: 'douyin' },
  { re: /douyu\.com/i, site: 'douyu' },
  { re: /yy\.com/i, site: 'yy' },
  { re: /yangshipin\.cn/i, site: 'yangshipin' },
  // 央视频 CDN（*.ysp.cctv.cn）也是央视频站点：CDN 播放地址本身携带 pid 查询参数，
  // 本地流代理在地址签名过期（403）后，需要据此重新走央视频解析拿新地址。
  { re: /ysp\.cctv\.cn/i, site: 'yangshipin' },
  // 央视网直播页（tv.cctv.com/live/xxx）：走 CctvParser 的稀疏 TEA 解密 + 本地代理。
  // 注意与上面的 ysp.cctv.cn（央视频 CDN）区分：tv.cctv.com 是央视网官网直播页域名。
  { re: /tv\.cctv\.com/i, site: 'cctv' },
  // 央广云听广播：radio.cn / ytmsout.radio.cn / cnr.cn 均归入 cnr-radio 纯音频解析站点。
  { re: /radio\.cn|cnr\.cn/i, site: 'cnr-radio' },
  { re: /iqilu\.com/i, site: 'iqilu' },
  { re: /lotustv\.mo|quklive\.com/i, site: 'lotustv' },
  { re: /hkstv\.tv/i, site: 'hkstv' },
  { re: /sxrtv\.com/i, site: 'sxrtv' },
  { re: /hnntv\.cn/i, site: 'hnntv' },
  { re: /gxtv\.c(?:n|om)/i, site: 'gxtv' },
  { re: /gdtv\.cn/i, site: 'gdtv' },
  { re: /snrtv\.com/i, site: 'snrtv' },
  { re: /jstv\.com/i, site: 'jstv' },
  { re: /qtv\.com\.cn/i, site: 'qtv' },
  { re: /mgtv\.com/i, site: 'mgtv' },
  { re: /kankanews\.com/i, site: 'kankanews' },
  { re: /fjtv\.net/i, site: 'fjtv' },
  { re: /jxntv\.cn/i, site: 'jxntv' },
  { re: /hebrts\.cn/i, site: 'hebrtv' },
  { re: /nmtv\.cn/i, site: 'nmtv' },
  { re: /gzstv\.com/i, site: 'gzstv' },
  { re: /dbw\.cn/i, site: 'dbw' },
  { re: /cztv\.(com|cn)/i, site: 'cztv' },
  { re: /news\.hbtv\.com\.cn/i, site: 'hbtv' },
  // 重庆广电（cbg.cn）→ 重庆手机台 HLS 签名流
  { re: /cbg\.cn/i, site: 'chongqing' },
  // 甘肃广电（gstv.com.cn）→ app-api/live 签名 HLS
  { re: /gstv\.com\.cn/i, site: 'gansu' },
  // 云南广电·七彩云端（yntv.cn）→ hwapi 地方台 HLS
  { re: /yntv\.cn/i, site: 'yunnan' },
  // 西藏广电·珠峰云（zhufengyunxz.cn / vtibet.cn）→ tv.vtibet.cn 签名 HLS
  { re: /vtibet\.cn|zhufengyunxz\.cn/i, site: 'xizang' },
]

function inferSiteMetaFromUrl(pageUrl) {
  const meta = { pageUrl }
  if (!pageUrl || !/^https?:\/\//i.test(pageUrl)) return null
  try { new URL(pageUrl) } catch (_) { return null }

  // 优先查解析结果映射：CDN 流地址本身不含站点信息（也不在 SITE_HOST_MAP 中），
  // 但它在解析时被记录过，能精确找回原始站点与 pageUrl（含广东台频道 id）。
  const cached = RESOLVED_URL_SITE_META.get(pageUrl)
  if (cached && cached.site) {
    return { ...cached, pageUrl: cached.pageUrl || pageUrl }
  }

  for (const entry of SITE_HOST_MAP) {
    if (entry.re.test(pageUrl)) {
      meta.site = entry.site
      break
    }
  }
  if (!meta.site) meta.site = 'generic'

  if (meta.site === 'bilibili') {
    const bv = pageUrl.match(/BV[a-zA-Z0-9]{10}/)
    if (bv) meta.bvid = bv[0]
  }
  if (meta.site === 'bilibili-live') {
    const rid = pageUrl.match(/live\.bilibili\.com\/(\d+)/) || pageUrl.match(/[?&]room_id=(\d+)/)
    if (rid) meta.roomId = rid[1]
  }
  if (meta.site === 'huya') {
    const rid = huyaExtractRoomId(pageUrl)
    if (rid) meta.roomId = rid
  }
  if (meta.site === 'douyin') {
    const rid = douyinExtractRoomId(pageUrl)
    if (rid) meta.roomId = rid
  }
  if (meta.site === 'douyu') {
    const rid = douyuExtractRoomId(pageUrl)
    if (rid) meta.roomId = rid
  }
  if (meta.site === 'yy') {
    const rid = yyExtractRoomId(pageUrl)
    if (rid) meta.roomId = rid
  }
  if (meta.site === 'yangshipin') {
    const pid = pageUrl.match(/[?&]pid=(\d+)/)
    if (pid) meta.pid = pid[1]
  }
  return meta
}

async function resolvePlayUrl(siteMeta) {
  const site = siteMeta && siteMeta.site
  // 专属站点（已迁移到共享 Java 模块）走主路径；
  // generic 站点仍走 resolvePlayUrlCore 内的通用抓取兜底。
  const useBrowserless = !!(site && site !== 'generic')

  let list = []
  if (useBrowserless && siteMeta.pageUrl) {
    try {
      const extra = await getJavaResolver().resolvePageUrl(siteMeta.pageUrl, {
        ua: BROWSER_UA,
        bvid: siteMeta.bvid,
        cid: siteMeta.cid,
        pid: siteMeta.pid,
        roomId: siteMeta.roomId,
        forceRefresh: !!siteMeta.forceRefresh
      })
      // 直播/点播判定优先级：
      //   1) 硬编码站点 id / 域名（含域名中的 live 子域）直接定直播或点播；
      //   2) 未命中硬编码才走现有探测：m3u8 播放列表恒为直播；
      //      定长(Content-Length)的 flv/ts/mp4 视为点播（允许时间跳转），不定长 flv 视为直播。
      // m3u8 与换票网关跳过 HEAD 探测（HEAD 会跟随 302 提前消耗一次性 token / 消耗清单 token）。
      list = await Promise.all((Array.isArray(extra) ? extra : []).map(async (item) => {
        const url = item && item.url
        if (!url) return null
        const guessed = guessFormatFromUrl(url)
        let format = guessed
        const classified = classifyLiveOrVod(url, siteMeta && siteMeta.site)
        let isLive = classified ? classified === 'live' : true
        const needProbe = guessed !== 'm3u8' && !isGatewayFlvUrl(url)
        if (needProbe) {
          try {
            const probe = await probeContentTypeFast(url, { http, https })
            if (probe && probe.format) format = probe.format
            if (!classified && probe) {
              isLive = !!probe.isPlaylist || ((probe.isFlv || probe.format === 'ts') && !probe.hasContentLength)
            }
          } catch (_) { /* 探测失败保持默认直播 */ }
        }
        return { url, headers: (item && item.headers) || {}, format, isLive }
      }))
      list = list.filter(Boolean)
    } catch (_) { list = [] }
  } else {
    try {
      list = await resolvePlayUrlCore(siteMeta)
    } catch (_) {
      list = []
    }
  }
  if (!Array.isArray(list)) list = []

  const valid = list.filter(item => item && item.url && !isUnplayableStreamUrl(item.url))
  const dropped = list.length - valid.length
  if (dropped > 0) {
    console.warn(`[sniffer] resolvePlayUrl: 丢弃 ${dropped} 个非媒体流地址（网页/静态资源/接口），site=${siteMeta && siteMeta.site}`)
  }

  // 记录「流地址 → 原始站点元数据」，供本地流代理在短效 token 失效（403）后
  // 找回原始 pageUrl 并自动重解析续签。只拷贝解析实际消费的字段，
  // 顺带剥离 forceRefresh 等一次性标记，避免污染后续重解析。
  if (site && site !== 'generic') {
    const cleanMeta = { site, pageUrl: siteMeta.pageUrl }
    if (siteMeta.bvid) cleanMeta.bvid = siteMeta.bvid
    if (siteMeta.cid) cleanMeta.cid = siteMeta.cid
    if (siteMeta.pid) cleanMeta.pid = siteMeta.pid
    if (siteMeta.roomId) cleanMeta.roomId = siteMeta.roomId
    for (const item of valid) {
      if (item && item.url) recordResolvedSiteMeta(item.url, cleanMeta)
    }
  }
  return valid
}

async function resolvePlayUrlCore(siteMeta) {
  if (!siteMeta || !siteMeta.site) return []
  
  const { pageUrl } = siteMeta
  const ua = BROWSER_UA

  // === 通用兜底：未配置专属解析分支的站点，纯逻辑（HTTP 抓取）解析直播流 ===
  // 视频流解析模块严禁加载网页（不新建 BrowserWindow / webview），
  // 只通过 HTTP 请求抓取页面 HTML / 接口 JSON，再用正则提取 m3u8/flv 直播流，
  // 直接把流地址交给播放器。解析不到真实媒体流时返回空数组，
  // 前端只提示失败，不会回退网页版播放。
  if (pageUrl && /^https?:\/\//i.test(pageUrl)) {
    try {
      const sess = session.defaultSession
      const resp = await sess.fetch(pageUrl, {
        headers: { 'User-Agent': ua, 'Referer': pageUrl },
      })
      if (resp && resp.ok) {
        const html = await resp.text()
        const found = extractVideoUrlsFromHtml(html, pageUrl)
        const results = []
        const seen = new Set()
        // 优先 m3u8，其次 flv/mp4/ts
        const pageClassify = classifyLiveOrVod(pageUrl, siteMeta && siteMeta.site)
        for (const u of found) {
          if (!u || seen.has(u)) continue
          seen.add(u)
          const classified = classifyLiveOrVod(u, siteMeta && siteMeta.site) || pageClassify
          const fmt = guessFormatFromUrl(u)
          // 硬编码命中则按其分类，否则回退到 m3u8/格式推断
          const isLive = classified ? classified === 'live' : (fmt === 'm3u8' || fmt === 'flv' || fmt === 'ts')
          results.push({ url: u, format: fmt, isLive })
        }
        if (results.length > 0) return results
      }
    } catch (_) { /* 抓取/解析失败则返回空数组，由前端回退网页版 */ }
  }

  return []
}

module.exports = {
  directMediaPatterns,
  extractVideoUrlsFromHtml,
  resolvePlayUrl,
  inferSiteMetaFromUrl,
  fetchRadioChannels,
  isUnplayableStreamUrl,
  isGatewayFlvUrl,
  guessFormatFromUrl,
  classifyLiveOrVod,
  probeContentTypeFast,
  clearPlayUrlCache,
}