// ============================================================
// sniffer-sites.js —— 站点嗅探生成器层
// 仅保留：4 个房间号提取器（虎牙/抖音/斗鱼/YY）。
// 澳门莲花卫视/澳亚卫视（含 cloud.quklive.com embed 链路）解析已迁移到
// 共享 Java 模块 LotustvParser.java，由 Java 解析服务主路径统一处理。
// ============================================================
const { URL } = require('url')

function createSnifferSites() {
  // ---- 房间号提取器（供核心调度层 inferSiteMetaFromUrl 使用）----

  function huyaExtractRoomId(pageUrl) {
    if (!pageUrl) return null
    const m = pageUrl.match(/huya\.com\/([a-zA-Z0-9_-]{1,64})(?:[/?#]|$)/i)
    return m ? m[1] : null
  }

  function douyinExtractRoomId(pageUrl) {
    if (!pageUrl) return null
    const m = pageUrl.match(/live\.douyin\.com\/([a-zA-Z0-9_-]{1,64})(?:[/?#]|$)/i)
    return m ? m[1] : null
  }

  function douyuExtractRoomId(pageUrl) {
    if (!pageUrl) return null
    try {
      const u = new URL(pageUrl)
      const qr = u.searchParams.get('rid')
      if (qr && /^\d{1,12}$/.test(qr)) return qr
    } catch (_) {}
    const m = pageUrl.match(/douyu\.com\/(\d{1,12})(?:[/?#]|$)/i)
    return m ? m[1] : null
  }

  function yyExtractRoomId(pageUrl) {
    if (!pageUrl) return null
    try {
      const u = new URL(pageUrl)
      const qr = u.searchParams.get('sid') || u.searchParams.get('uid') || u.searchParams.get('room_id')
      if (qr && /^\d{4,12}$/.test(qr)) return qr
    } catch (_) {}
    const m = pageUrl.match(/yy\.com\/(\d{4,12})(?:[/?#]|$)/i)
    return m ? m[1] : null
  }

  return {
    huyaExtractRoomId,
    douyinExtractRoomId,
    douyuExtractRoomId,
    yyExtractRoomId,
  }
}

module.exports = { createSnifferSites }