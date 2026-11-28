// 流下载模块：多任务并发 HLS/直链下载。
// Electron/Node/共享状态依赖由 main.js 通过 initDownloadHandlers(deps) 注入；
// 静态依赖 ./download-helpers（同一缓存实例，由 main.js 的 initDownloadHelpers 初始化）。
const { resolveDefaultDownloadDir, downloadTimestamp, forceKillProcessTree } = require('./download-helpers')
const { redactUrl } = require('../core/logger')
const { ALLOW_INSECURE_TLS } = require('../network/net-fetch')
const { tlsOptions } = require('../browserless/net/fingerprint')

function initDownloadHandlers(deps) {
  const {
    ipcMain, net, dialog, shell,
    fs, path, http, https, zlib, spawn,
    logInfo, logError, logWarn, logVerbose,
    doProxyFetch, buildReqHeaders, resolveUrl, getIpFamily,
    resolveBuiltinFfmpegPath, buildFfmpegHeaderArgs, buildFfmpegNetworkArgs,
    downloadDirectToFile, getCookiesForUrl, sniffer,
    getMainWindow, httpKeepAliveAgent, httpsKeepAliveAgent, proxyFetchHeaderInjections,
  } = deps

// ============ 流下载模块（多任务并发） ============
  // 复用现有播放接口抓取视频流：HLS(m3u8) 走「分片下载 + ffmpeg concat 无损合并」，
  // 其他直链格式(flv/ts/mp4 等) 走单文件流式下载。未点击停止时默认 6 小时自动停止。
  // 支持多个不同频道的链接并列下载：每个任务独立状态，重复链接跳过，
  // 并发数上限默认 3（最大 10），超出并发数的新任务进入队列等待。
  const downloadTasks = new Map()   // id -> task
  let downloadNextId = 1
  const MAX_RETAINED_DONE_TASKS = 50   // 仅保留最近 50 条已结束任务供 UI 查询，防止 Map 无界增长
  let downloadMaxConcurrent = 3

  function makeDownloadTask(id, params) {
    return {
      id,
      status: 'queued',          // queued | downloading | merging | done
      active: false,
      merging: false,
      done: false,
      success: false,
      url: params.url || '',
      headers: params.headers || {},
      outputDir: params.outputDir || '',
      segmentsDir: '',
      outputFile: '',
      cleanupMode: params.cleanupMode === 'auto' ? 'auto' : 'manual',
      title: params.title || '',
      startTime: 0,
      segmentCount: 0,
      totalBytes: 0,
      downloadedSeq: new Set(),
      processedSeq: new Set(),
      segmentFiles: [],
      stopRequested: false,
      reason: '',
      maxDurationMs: 6 * 3600 * 1000,
      timer: null,
      ffmpegProc: null,
      currentRequest: null,
      segmentChain: null,   // 串行下载链：分片域名学习为串行后，分片经此链逐个下载
      error: '',
      lastNewSegmentTime: 0,
      // 直播流状态：isLive 表示需要持续追流（不因当前缓冲窗口下完而自动结束），
      // siteMeta 用于在短效 token 过期前重解析获取新的一次性播放地址。
      isLive: false,
      siteMeta: null,
      lastResolveTime: 0,
    }
  }

  function countActiveDownloads() {
    let n = 0
    for (const st of downloadTasks.values()) {
      if ((st.active || st.merging) && !st.done) n++
    }
    return n
  }

  // 有并发空位时，按入队顺序启动下一个排队任务
  function scheduleNextDownload() {
    if (countActiveDownloads() >= downloadMaxConcurrent) return
    for (const st of downloadTasks.values()) {
      if (st.status === 'queued' && !st.done) {
        startDownloadTask(st)
        if (countActiveDownloads() >= downloadMaxConcurrent) break
      }
    }
  }

  // 仅输出请求头「键名」用于日志，Cookie 值脱敏（只显示长度），避免泄露敏感凭据
  function summarizeHeadersForLog(headers) {
    if (!headers || typeof headers !== 'object') return '{}'
    const keys = Object.keys(headers).map((k) => {
      const lk = k.toLowerCase()
      if (lk === 'cookie') return `Cookie=<${String(headers[k] || '').length} chars>`
      return k
    })
    return `{${keys.join(', ')}}`
  }

  // 真正启动一个任务（初始化目录 / 定时器并进入下载循环）
  function startDownloadTask(st) {
    st.status = 'downloading'
    st.active = true
    st.startTime = Date.now()
    st.lastNewSegmentTime = Date.now()
    try { fs.mkdirSync(st.outputDir, { recursive: true }) } catch (_) {}
    st.segmentsDir = path.join(st.outputDir, 'segments_' + downloadTimestamp())
    try { fs.mkdirSync(st.segmentsDir, { recursive: true }) } catch (_) {}
    st.timer = setTimeout(() => {
      if (st.active && !st.done) {
        st.stopRequested = true
        st.reason = 'timeout'
        if (st.currentRequest) { destroyDownloadRequest(st.currentRequest) }
        if (st.ffmpegProc) { try { forceKillProcessTree(st.ffmpegProc.pid) } catch (_) {} }
        logInfo(`DOWNLOAD: 6h max duration reached, auto-stopping task ${st.id}`)
      }
    }, st.maxDurationMs)
    logInfo(`DOWNLOAD: started task ${st.id} url=${redactUrl(st.url).substring(0, 160)} dir=${st.outputDir} cleanup=${st.cleanupMode} headers=${summarizeHeadersForLog(st.headers)}`)
    runDownloadLoop(st)
  }

  function sanitizeFileName(name) {
    return String(name || '').replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, '_').slice(0, 80).trim() || 'download'
  }



  // 从直链地址推导原始容器扩展名（用于「原视频直接落盘」不改变封装格式）
  function resolveStreamExt(url, fallback = '.ts') {
    const m = /\.(m3u8|m3u|flv|mp4|m4s|ts|m2ts|mkv|avi|mov|webm|aac|mp3)(\?|#|$)/i.exec(url || '')
    if (m) {
      const ext = m[1].toLowerCase()
      if (ext === 'm3u' || ext === 'm3u8') return '.ts'
      return '.' + ext
    }
    return fallback
  }

  // 从 HLS 分片 URI 推导原始扩展名（fMP4 为 .m4s/.mp4，其余默认 .ts）
  function resolveSegmentExt(segUri) {
    return resolveStreamExt(segUri, '.ts')
  }

  function downloadSendProgress(st, extra = {}) {
    if (!getMainWindow() || getMainWindow().isDestroyed()) return
    getMainWindow().webContents.send('download:progress', {
      id: st.id,
      status: st.status,
      active: st.active,
      merging: st.merging,
      elapsed: st.startTime ? Math.round((Date.now() - st.startTime) / 1000) : 0,
      segmentCount: st.segmentCount,
      totalBytes: st.totalBytes,
      phase: extra.phase || (st.merging ? 'merging' : 'downloading'),
      currentSegment: extra.currentSegment || '',
      title: st.title,
      url: st.url,
      outputDir: st.outputDir,
      segmentsDir: st.segmentsDir,
    })
  }

  function downloadSendDone(st, payload) {
    if (!getMainWindow() || getMainWindow().isDestroyed()) return
    getMainWindow().webContents.send('download:done', {
      id: st.id,
      success: !!st.success,
      error: st.error || '',
      reason: st.reason,
      outputFile: st.outputFile,
      outputDir: st.outputDir,
      segmentsDir: st.segmentsDir,
      segmentCount: st.segmentCount,
      totalBytes: st.totalBytes,
      cleanupMode: st.cleanupMode,
      title: st.title,
      url: st.url,
    })
  }


  // 已结束任务超过保留上限时，按 id 递增（越旧越小）删除最旧的，避免 downloadTasks 无界增长。
  function pruneDoneTasks() {
    const done = [...downloadTasks.values()].filter(t => t.done)
    if (done.length <= MAX_RETAINED_DONE_TASKS) return
    done.sort((a, b) => a.id - b.id)
    const excess = done.length - MAX_RETAINED_DONE_TASKS
    for (let i = 0; i < excess; i++) downloadTasks.delete(done[i].id)
  }

  function finishDownload(st, payload) {
    if (st.done) return
    st.active = false
    st.merging = false
    st.done = true
    st.status = 'done'
    st.success = !!payload.success
    if (st.timer) { clearTimeout(st.timer); st.timer = null }
    if (st.stopWatchdog) { clearTimeout(st.stopWatchdog); st.stopWatchdog = null }
    if (st.currentRequest) { destroyDownloadRequest(st.currentRequest); st.currentRequest = null }
    if (st.ffmpegProc) { try { forceKillProcessTree(st.ffmpegProc.pid) } catch (_) {} st.ffmpegProc = null }
    st.error = payload.error || ''
    st.reason = payload.reason || st.reason || 'stopped'
    if (payload.outputFile) st.outputFile = payload.outputFile
    if (st.success) {
      logInfo(`DOWNLOAD: task ${st.id} 结束成功 reason=${st.reason} outputFile=${st.outputFile} totalBytes=${st.totalBytes} segments=${st.segmentCount}`)
    } else {
      logError(`DOWNLOAD: task ${st.id} 结束失败 reason=${st.reason} error=${st.error || '(无)'} url=${redactUrl(st.url || '').substring(0, 160)}`)
    }
    downloadSendDone(st, {})
    // 任务结束后释放分片级状态，防止长直播/大文件下载后内存被已结束任务占满。
    st.downloadedSeq = new Set()
    st.processedSeq = new Set()
    st.segmentFiles = []
    pruneDoneTasks()
    // 释放并发名额，调度队列中的下一个任务
    scheduleNextDownload()
  }

  function abortDownload(st) {
    st.active = false
    st.stopRequested = true
    st.merging = false
    st.done = true
    st.status = 'done'
    st.success = false
    if (st.timer) { clearTimeout(st.timer); st.timer = null }
    if (st.currentRequest) { destroyDownloadRequest(st.currentRequest); st.currentRequest = null }
    if (st.ffmpegProc) { try { forceKillProcessTree(st.ffmpegProc.pid) } catch (_) {} st.ffmpegProc = null }
  }

  // 下载分片拉取：优先 net.request（Chromium 网络栈，模拟浏览器 TLS 指纹，
  // 兼容只认浏览器指纹的 CDN 如央视频），主路径失败（传输错误 / 超时 / 5xx /
  // 403 重试耗尽）时回退 Node 原生栈（doProxyFetchNode）兜底。
  // isolateCookies=true：下载走独立隔离环境，不读写全局 CookieJar，避免切换频道污染下载任务。
  // 返回 { status, body(Buffer), contentType, finalUrl }
  function downloadFetchBuffer(url, headers) {
    logVerbose(`DOWNLOAD: fetch buffer url=${url.substring(0, 140)} headers=${summarizeHeadersForLog(headers)}`)
    return new Promise((resolve, reject) => {
      doProxyFetch(url, headers || {}, 20, resolve, reject, 0, 2, true)
    })
  }

  // 下载模块流格式探测：仅读取响应头部即可判定 HLS 播放列表还是原始媒体流。
  // 与 downloadFetchBuffer 的关键区别：遇到非 HLS 的无限直播流（FLV/TS/MP4 等）时
  // 在首个数据块内立即断开连接，避免对永不结束的响应做整段缓冲导致卡死。
  // 返回 { status, contentType, body(Buffer), isHls }；isHls=true 时 body 为完整播放列表文本。
  const DOWNLOAD_PROBE_MAX_BYTES = 256 * 1024

  // 流式探测响应体：识别 HLS 播放列表(#EXTM3U)还是二进制媒体流(FLV/MP4/TS/ID3 魔法字节)。
  // 与 Chromium net.request 栈 / Node 原生栈共用；res 为任意 IncomingMessage 流。
  // 识别为二进制时立即断流返回（避免对无限直播流整段缓冲卡死），HLS 读到 end 返回完整清单。
  // resolve { body: Buffer, isHls: boolean }；流中断时 reject。onBinaryDetected 用于断流时释放底层请求。
  function probeStreamBody(res, encoding, ct, onBinaryDetected) {
    return new Promise((resolve, reject) => {
      const chunks = []
      let settled = false
      let isHls = ct.includes('mpegurl') || ct.includes('m3u8')
      const tryDecode = (buf) => {
        if (encoding.includes('gzip')) { try { return zlib.gunzipSync(buf) } catch (_) {} }
        if (encoding.includes('deflate')) { try { return zlib.inflateSync(buf) } catch (_) {} }
        return buf
      }
      const finishBinary = () => {
        if (settled) return
        settled = true
        try { res.destroy() } catch (_) {}
        if (onBinaryDetected) { try { onBinaryDetected() } catch (_) {} }
        resolve({ body: Buffer.concat(chunks), isHls: false })
      }
      res.on('data', (c) => {
        if (settled) return
        chunks.push(c)
        if (isHls) return
        const head = tryDecode(Buffer.concat(chunks))
        const headStr = head.slice(0, 512).toString('utf8')
        if (headStr.startsWith('#EXTM3U')) {
          isHls = true
          return
        }
        // 二进制魔法字节：FLV("FLV") / MP4(ftyp) / MPEG-TS(0x47 同步字节) / ID3
        if (head.length >= 3 && head[0] === 0x46 && head[1] === 0x4c && head[2] === 0x56) return finishBinary()
        if (head.length >= 8 && head.slice(4, 8).toString('ascii') === 'ftyp') return finishBinary()
        if (head.length >= 1 && head[0] === 0x47) return finishBinary()
        if (head.length >= 3 && head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33) return finishBinary()
        // 累计超过上限仍未识别为 HLS，视为二进制直链流
        let total = 0
        for (const b of chunks) total += b.length
        if (total >= DOWNLOAD_PROBE_MAX_BYTES) return finishBinary()
      })
      res.on('end', () => {
        if (settled) return
        settled = true
        resolve({ body: tryDecode(Buffer.concat(chunks)), isHls })
      })
      res.on('error', (e) => { if (!settled) { settled = true; reject(e) } })
    })
  }

  function downloadProbe(st, url, headers) {
    logVerbose(`DOWNLOAD: probe stream url=${url.substring(0, 140)} headers=${summarizeHeadersForLog(headers)}`)
    return new Promise((resolve, reject) => {
      let settled = false
      const done = (r) => { if (!settled) { settled = true; resolve(r) } }
      const fail = (e) => { if (!settled) { settled = true; reject(e) } }

      // Node 原生栈兜底探测（复用 probeStreamBody 做流式判定，与 Chromium 栈共用魔法字节识别）
      const attemptNode = (u, redirectsLeft) => {
        if (settled) return
        if (redirectsLeft <= 0) return fail(new Error('Too many redirects'))
        let parsed
        try { parsed = new URL(u) } catch (_) { return fail(new Error('Malformed URL: ' + u)) }
        const sendHeaders = buildReqHeaders(parsed, headers || {})
        const protocol = parsed.protocol === 'https:' ? https : http
        const options = {
          hostname: parsed.hostname,
          port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
          path: parsed.pathname + parsed.search,
          method: 'GET',
          headers: sendHeaders,
          timeout: 15000,
          rejectUnauthorized: !ALLOW_INSECURE_TLS,
          family: getIpFamily(parsed),
          // 浏览器 TLS 指纹近似（JA3），避免裸 Node 兜底探测被上游 CDN 在握手阶段拦截。
          ...(parsed.protocol === 'https:' ? tlsOptions() : {}),
          agent: parsed.protocol === 'https:' ? httpsKeepAliveAgent : httpKeepAliveAgent,
        }
        const req = protocol.request(options, (res) => {
          st.currentRequest = req
          const status = res.statusCode || 200
          const ct = (res.headers['content-type'] || res.headers['Content-Type'] || '').toLowerCase()
          const loc = (res.headers['location'] || res.headers['Location'] || '')
          const encoding = (res.headers['content-encoding'] || '').toLowerCase()
          if (status >= 300 && status < 400 && loc) {
            res.resume()
            return attemptNode(resolveUrl(parsed.href, loc), redirectsLeft - 1)
          }
          if (status !== 200) {
            res.resume()
            return done({ status, contentType: ct, body: null, isHls: false })
          }
          probeStreamBody(res, encoding, ct, () => { try { req.destroy() } catch (_) {} }).then(
            (probe) => done({ status, contentType: probe.isHls ? 'application/vnd.apple.mpegurl' : ct, body: probe.body, isHls: probe.isHls }),
            fail
          )
        })
        req.on('error', fail)
        req.on('timeout', () => { req.destroy(); fail(new Error('timeout')) })
        req.end()
      }

      // Chromium 栈优先探测（net.request 模拟浏览器 TLS 指纹，兼容央视频等敏感 CDN；
      // 传输失败 / 超时 / 403 / 5xx 时回退 Node 原生栈兜底，与取流模块统一策略一致）
      const attemptChromium = (u, redirectsLeft) => {
        if (settled) return
        if (redirectsLeft <= 0) return fail(new Error('Too many redirects'))
        let parsed
        try { parsed = new URL(u) } catch (_) { return fail(new Error('Malformed URL: ' + u)) }
        const sendHeaders = buildReqHeaders(parsed, headers || {})
        const req = net.request({ method: 'GET', url: parsed.href })
        st.currentRequest = req

        const injectHeaders = {}
        for (const [key, val] of Object.entries(sendHeaders)) {
          const lk = key.toLowerCase()
          if (lk === 'host' || lk === 'content-length') continue
          if (lk === 'referer') { if (val) injectHeaders[key] = val; continue }
          try { req.setHeader(key, val) } catch (_) {}
        }
        if (Object.keys(injectHeaders).length) proxyFetchHeaderInjections.set(parsed.href, injectHeaders)

        let resolved = false
        let timer = null
        const fallback = (reason) => {
          if (resolved || settled) return
          resolved = true
          if (timer) clearTimeout(timer)
          proxyFetchHeaderInjections.delete(parsed.href)
          try { req.abort() } catch (_) {}
          logVerbose(`DOWNLOAD-PROBE: net.request 失败(${reason})，回退 Node 栈 url=${u.substring(0, 80)}`)
          attemptNode(u, redirectsLeft)
        }
        timer = setTimeout(() => fallback('timeout'), 15000)

        req.on('response', (res) => {
          proxyFetchHeaderInjections.delete(parsed.href)
          const status = res.statusCode || 200
          const ct = (res.headers['content-type'] || res.headers['Content-Type'] || '').toLowerCase()
          const loc = (res.headers['location'] || res.headers['Location'] || '')
          const encoding = (res.headers['content-encoding'] || '').toLowerCase()

          if ([301, 302, 303, 307, 308].includes(status) && loc) {
            resolved = true
            if (timer) clearTimeout(timer)
            res.destroy()
            return attemptChromium(resolveUrl(parsed.href, loc), redirectsLeft - 1)
          }
          if (status === 403 || status >= 500) {
            res.destroy()
            return fallback(`HTTP ${status}`)
          }
          if (status !== 200) {
            resolved = true
            if (timer) clearTimeout(timer)
            res.destroy()
            return done({ status, contentType: ct, body: null, isHls: false })
          }
          // 成功建立连接：进入流式探测，清除连接超时（数据在流动），但保留流中断时的回退能力
          if (timer) { clearTimeout(timer); timer = null }
          probeStreamBody(res, encoding, ct, () => { try { req.abort() } catch (_) {} }).then(
            (probe) => { resolved = true; done({ status, contentType: probe.isHls ? 'application/vnd.apple.mpegurl' : ct, body: probe.body, isHls: probe.isHls }) },
            (e) => fallback(`stream ${e.message || e}`)
          )
        })
        req.on('error', (e) => {
          proxyFetchHeaderInjections.delete(parsed.href)
          fallback(e.message || e.code)
        })
        req.end()
      }

      attemptChromium(url, 20)
    })
  }

  // 从分片 URI 中提取尾部递增序号（如央视频时移分片 0-22-1786647537.ts 中的 1786647537）。
  // 用于无 #EXT-X-MEDIA-SEQUENCE 的直播时移清单：续签得到新清单后，分片序号跨清单单调递增，
  // 确保去重与文件命名稳定，避免新清单分片序号从 0 重新计数导致已下载分片被误判或覆盖。
  function extractStableSeqFromUri(uri) {
    const m = /(\d+)\.(?:ts|m4s|mp4|m2ts|flv|aac|mp3)(?:\?|#|$)/i.exec(String(uri || ''))
    return m ? parseInt(m[1], 10) : null
  }

  function parseM3u8(text) {
    const lines = String(text || '').split(/\r?\n/)
    const res = { isMaster: false, variants: [], mediaSequence: 0, targetDuration: 4, endList: false, segments: [], encrypted: false }
    let hasStreamInf = false
    let pendingVariant = null
    let seq = 0
    let dur = 0
    for (const raw of lines) {
      const line = raw.trim()
      if (!line) continue
      if (line.startsWith('#EXT-X-STREAM-INF')) {
        hasStreamInf = true
        pendingVariant = {}
        const bw = line.match(/BANDWIDTH=(\d+)/i)
        const rs = line.match(/RESOLUTION=(\d+x\d+)/i)
        if (bw) pendingVariant.bandwidth = parseInt(bw[1], 10)
        if (rs) pendingVariant.resolution = rs[1]
      } else if (hasStreamInf && !line.startsWith('#') && pendingVariant) {
        pendingVariant.url = line
        res.variants.push(pendingVariant)
        pendingVariant = null
      } else if (line.startsWith('#EXT-X-MEDIA-SEQUENCE')) {
        seq = parseInt(line.split(':')[1], 10) || 0
      } else if (line.startsWith('#EXT-X-TARGETDURATION')) {
        res.targetDuration = parseFloat(line.split(':')[1]) || 4
      } else if (line.startsWith('#EXT-X-ENDLIST')) {
        res.endList = true
      } else if (line.startsWith('#EXT-X-KEY')) {
        // 检测 AES-128 / SAMPLE-AES 加密：加密分片无法直接以原始字节合并播放，
        // 需回退 FFmpeg -c copy 解密（仅解封装解密，不重编码）
        if (/METHOD=(AES-128|SAMPLE-AES)/i.test(line)) res.encrypted = true
      } else if (line.startsWith('#EXTINF')) {
        dur = parseFloat((line.split(':')[1] || '').split(',')[0]) || 0
      } else if (!line.startsWith('#')) {
        let segSeq = seq
        // 优先采用分片 URI 尾部的递增序号（如央视频时移分片 0-18-1786633612.ts 中的 1786633612）。
        // 央视频/央视时移清单的 #EXT-X-MEDIA-SEQUENCE 是相对当前缓冲窗口从 0 重新计数的，
        // 续签换到新 token 后序号会回退，导致新窗口分片与已下载分片序号冲突而被误判去重、缺失分片。
        // 分片 URI 尾部的 CDN 全局序号跨清单单调递增，更适合去重与文件命名；
        // 提取不到、或尾部数字小于相对序号（经典直播 MEDIA-SEQUENCE 更权威）时回退 MEDIA-SEQUENCE。
        const extracted = extractStableSeqFromUri(line)
        if (extracted != null && extracted >= seq) segSeq = extracted
        res.segments.push({ uri: line, duration: dur, seq: segSeq })
        seq++
        dur = 0
      }
    }
    res.isMaster = hasStreamInf
    return res
  }

  function selectBestVariant(variants, baseUrl) {
    if (!variants || !variants.length) return ''
    const sorted = [...variants].sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0))
    return resolveUrl(baseUrl, sorted[0].url)
  }

  function downloadSleep(ms, st) {
    return new Promise((resolve) => {
      const start = Date.now()
      const tick = () => {
        if (st.stopRequested) return resolve()
        if (Date.now() - start >= ms) return resolve()
        setTimeout(tick, 500)
      }
      tick()
    })
  }

  // 递归展开「嵌套 m3u8 播放列表」：部分 IPTV 转发源会用 .ts 扩展名返回子播放列表
  // （内容仍以 #EXTM3U 开头，且可能多层嵌套，如 cctv1.m3u8 → cctv1md/segment_x.ts →
  //  102/segment_y.ts → …）。此时直接把该「分片」落盘只会得到几 KB 的清单文本。
  // 需逐层解析并抓取最内层的真实媒体分片，按顺序追加写入同一个输出文件。
  // chain：当前递归链上已访问的 URL，用于防止异常嵌套成环导致死循环。
  const NESTED_PLAYLIST_MAX_DEPTH = 10

  async function downloadNestedPlaylist(listUrl, headers, outFilePath, st, depth, chain) {
    if (depth > NESTED_PLAYLIST_MAX_DEPTH || st.stopRequested) return { ok: false, bytes: 0 }
    const resp = await downloadFetchBuffer(listUrl, headers).catch(() => null)
    if (!resp || resp.status !== 200 || !resp.body || !resp.body.length) return { ok: false, bytes: 0 }
    const baseUrl = resp.finalUrl || listUrl
    const parsed = parseM3u8(resp.body.toString('utf8'))

    // 嵌套主播放列表：选最高带宽子流继续递归
    if (parsed.isMaster) {
      const variantUrl = selectBestVariant(parsed.variants, baseUrl)
      if (!variantUrl) return { ok: false, bytes: 0 }
      return downloadNestedPlaylist(variantUrl, headers, outFilePath, st, depth + 1, chain)
    }

    // 加密嵌套分片无法以原始字节合并播放，交由上层回退处理
    if (parsed.encrypted || !parsed.segments.length) return { ok: false, bytes: 0 }

    let total = 0
    let first = true
    for (const seg of parsed.segments) {
      if (st.stopRequested) break
      const segUrl = resolveUrl(baseUrl, seg.uri)
      if (chain.has(segUrl)) continue
      chain.add(segUrl)
      const r = await downloadFetchBuffer(segUrl, headers).catch(() => null)
      chain.delete(segUrl)
      if (!r || r.status !== 200 || !r.body || !r.body.length) continue
      if (r.isPlaylist) {
        // 更深一层嵌套：先落到临时文件再按顺序追加，保证最终字节顺序正确
        const tmpFile = outFilePath + '.nested_tmp'
        const inner = await downloadNestedPlaylist(segUrl, headers, tmpFile, st, depth + 1, chain)
        if (inner.ok && inner.bytes > 0) {
          const buf = fs.readFileSync(tmpFile)
          if (first) { fs.writeFileSync(outFilePath, buf); first = false }
          else fs.appendFileSync(outFilePath, buf)
          total += inner.bytes
        }
        try { fs.unlinkSync(tmpFile) } catch (_) {}
      } else {
        if (first) { fs.writeFileSync(outFilePath, r.body); first = false }
        else fs.appendFileSync(outFilePath, r.body)
        total += r.body.length
      }
    }
    return { ok: total > 0, bytes: total }
  }

  // 下载模块分片取流方式记忆表：与播放代理 segmentFetchMode 对齐。默认并行直连（模拟网页
  // HTTP/2 并发预取），并发被拒（403/429/5xx）时学习该分片域名为串行并记住，后续分片串行；
  // 换到其它域名的频道、线路时无记录自然回到并行，重新判断取流方式。
  const downloadSegmentMode = new Map() // hostname -> 'serial'

  // 下载模块分片并发预取上限：与网页 hls.js 的并发预取对齐，默认并行直连。
  const DOWNLOAD_SEG_CONCURRENCY = 4

  function downloadSegmentHost(url) {
    try { return new URL(url).hostname.toLowerCase() } catch (_) { return null }
  }

  function isDownloadBlocked(status) {
    return status === 403 || status === 429 || status >= 500
  }

  // 任务级串行下载链：域名学习为串行后，分片经此链逐个下载（与播放侧 enqueueUpstream 对齐）。
  function enqueueDownloadSerial(st, task) {
    const prev = st.segmentChain || Promise.resolve()
    const run = prev.then(() => task())
    st.segmentChain = run.then(() => undefined, () => undefined)
    return run
  }

  // 单分片抓取（含重试），返回 { ok, skipped, blocked, status }。blocked 表示并发被拒，
  // 交由上层学习串行并立即串行重试，避免在空转重试中浪费并发配额。
  async function downloadSegmentAttempts(segUrl, headers, filePath, seq, st) {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (st.stopRequested) return { ok: false, skipped: true, blocked: false }
      let resp
      try {
        resp = await downloadFetchBuffer(segUrl, headers)
      } catch (e) {
        logWarn(`DOWNLOAD: task ${st.id} segment ${seq} attempt ${attempt + 1} failed: ${e.message}`)
        continue
      }
      if (resp.status === 404 || resp.status === 410) {
        return { ok: false, skipped: true, blocked: false }
      }
      if (isDownloadBlocked(resp.status)) {
        return { ok: false, skipped: false, blocked: true, status: resp.status }
      }
      if (resp.status === 200 && resp.body && resp.body.length > 0) {
        // 分片实际是嵌套 m3u8 子播放列表：逐层展开抓取真实媒体分片
        if (resp.isPlaylist) {
          const inner = await downloadNestedPlaylist(segUrl, headers, filePath, st, 0, new Set([segUrl]))
          if (inner.ok) {
            st.totalBytes += inner.bytes
            logInfo(`DOWNLOAD: task ${st.id} segment ${seq} 嵌套播放列表展开成功 bytes=${inner.bytes}`)
            return { ok: true, skipped: false, blocked: false }
          }
          logWarn(`DOWNLOAD: task ${st.id} segment ${seq} 嵌套播放列表展开失败（可能为加密或异常嵌套）`)
          return { ok: false, skipped: false, blocked: false }
        }
        fs.writeFileSync(filePath, resp.body)
        st.totalBytes += resp.body.length
        return { ok: true, skipped: false, blocked: false }
      }
    }
    return { ok: false, skipped: false, blocked: false }
  }

  // 自适应分片下载：默认并行直连；并发被拒（403/429/5xx）学习该域名串行并立即串行重试；
  // 已学习串行的域名直接经任务级串行链逐个下载。
  async function downloadSegment(segUrl, headers, filePath, seq, st) {
    const host = downloadSegmentHost(segUrl)
    const mode = host ? downloadSegmentMode.get(host) : null
    const run = () => downloadSegmentAttempts(segUrl, headers, filePath, seq, st)
    if (mode === 'serial') return enqueueDownloadSerial(st, run)
    const r = await run()
    if (r.blocked && host) {
      downloadSegmentMode.set(host, 'serial')
      logWarn(`DOWNLOAD: task ${st.id} segment ${seq} parallel blocked status=${r.status}, learn ${host} -> serial`)
      return enqueueDownloadSerial(st, run)
    }
    return r
  }

  // 有界并发池：并行拉取清单内尚未下载的分片。并行直连被拒时，分片经自适应逻辑降级串行。
  async function downloadSegmentsParallel(st, segments, playlistUrl) {
    const pending = segments.filter((s) => !st.processedSeq.has(s.seq))
    let idx = 0
    const worker = async () => {
      while (!st.stopRequested) {
        const seg = pending[idx++]
        if (!seg) return
        const segUrl = resolveUrl(playlistUrl, seg.uri)
        const fileName = `seg_${String(seg.seq).padStart(10, '0')}${resolveSegmentExt(seg.uri)}`
        const filePath = path.join(st.segmentsDir, fileName)

        const r = await downloadSegment(segUrl, st.headers, filePath, seg.seq, st)
        st.processedSeq.add(seg.seq)
        if (r.ok) {
          st.downloadedSeq.add(seg.seq)
          st.segmentFiles.push({ file: filePath, seq: seg.seq })
          st.segmentCount++
          st.lastNewSegmentTime = Date.now()
          downloadSendProgress(st, { phase: 'downloading', currentSegment: seg.uri })
        }
      }
    }
    const workers = []
    const n = Math.min(DOWNLOAD_SEG_CONCURRENCY, pending.length)
    for (let i = 0; i < n; i++) workers.push(worker())
    await Promise.all(workers)
  }

  async function mergeSegments(st) {
    if (st.done) return
    if (st.merging) return
    st.merging = true
    st.active = false
    st.status = 'merging'
    downloadSendProgress(st, { phase: 'merging' })

    const segments = [...st.segmentFiles].sort((a, b) => a.seq - b.seq)
    if (segments.length === 0) {
      finishDownload(st, { success: false, reason: st.reason || 'stopped', error: '没有下载到任何分片' })
      return
    }

    const safeTitle = sanitizeFileName(st.title) || 'download'
    // 以原始分片扩展名合并输出，不改变原视频封装格式
    const mergedExt = path.extname(segments[0].file) || '.ts'
    st.outputFile = path.join(st.outputDir, `${safeTitle}_${downloadTimestamp()}${mergedExt}`)
    logInfo(`DOWNLOAD: merging ${segments.length} segments → ${st.outputFile}`)

    try {
      const out = fs.createWriteStream(st.outputFile, { flags: 'w' })
      let streamErr = null
      out.on('error', (e) => { streamErr = e })
      for (const seg of segments) {
        if (streamErr) break
        await new Promise((resolve, reject) => {
          const rs = fs.createReadStream(seg.file)
          rs.on('error', reject)
          rs.on('end', resolve)
          rs.pipe(out, { end: false })
        })
      }
      await new Promise((resolve) => out.end(() => resolve()))
      if (streamErr) throw streamErr
    } catch (e) {
      finishDownload(st, { success: false, reason: 'error', error: '合并失败: ' + e.message })
      return
    }

    if (st.cleanupMode === 'auto') {
      try { fs.rmSync(st.segmentsDir, { recursive: true, force: true }) } catch (e) {
        logWarn(`DOWNLOAD: cleanup segments failed: ${e.message}`)
      }
    }
    finishDownload(st, { success: true, reason: st.reason || 'stopped', outputFile: st.outputFile })
  }

  // 仅用于「HLS 加密流」的解密回退通道：
  // AES-128 / SAMPLE-AES 加密分片无法以原始字节直接合并播放，必须经 FFmpeg 解复用器解密。
  // 此处始终使用 -c copy（流拷贝，不重编码），仅解密并封装为 TS 容器，编码内容与原视频完全一致。
  async function runFfmpegDownload(st, isHls, firstBody) {
    // 用户在探测阶段就点了停止：不再启动 FFmpeg，直接收尾
    if (st.stopRequested) {
      finishDownload(st, { success: true, reason: st.reason || 'stopped' })
      return
    }
    const ffmpegPath = resolveBuiltinFfmpegPath()
    if (!ffmpegPath) {
      logWarn(`DOWNLOAD: task ${st.id} 未找到内置 FFmpeg，回退到 ${isHls ? 'HLS 分片抓取' : 'Node 直连'} 方案`)
      // 内置 FFmpeg 缺失时回退到旧的原始方案（HLS 分片 / Node 直连，仅能处理未加密流）
      if (isHls) return runHlsDownload(st, firstBody || '')
      return runDirectDownload(st)
    }

    const safeTitle = sanitizeFileName(st.title) || 'download'
    st.outputFile = path.join(st.outputDir, `${safeTitle}_${downloadTimestamp()}.ts`)

    // FFmpeg 直接写单个 TS 文件，不再需要分片文件夹
    if (st.segmentsDir) {
      try { fs.rmdirSync(st.segmentsDir) } catch (_) {}
      st.segmentsDir = ''
    }

    const headerArgs = buildFfmpegHeaderArgs(st.headers, false)
    const networkArgs = buildFfmpegNetworkArgs(false, isHls)

    // 复用项目现有的主播放列表解析逻辑：HLS 主列表选最高带宽子流，
    // 与播放器 hls.js 的初始变体选择保持一致，确保下载的是「最终播放出的最优视频流」。
    let ffmpegInputUrl = st.url
    if (isHls && firstBody) {
      const parsed = parseM3u8(firstBody)
      if (parsed.isMaster) {
        const variantUrl = selectBestVariant(parsed.variants, st.url)
        if (variantUrl) ffmpegInputUrl = variantUrl
      }
    }

    const args = [
      '-hide_banner', '-loglevel', 'error',
      '-y',
      '-fflags', '+genpts+discardcorrupt',
      '-avoid_negative_ts', 'make_zero',
      ...headerArgs,
      ...networkArgs,
      '-i', ffmpegInputUrl,
      '-map', '0:v:0', '-map', '0:a:0?',
      '-c', 'copy',
      '-f', 'mpegts',
      st.outputFile,
    ]

    logInfo(`DOWNLOAD: ffmpeg parse mode task=${st.id} hls=${isHls} → ${st.outputFile}`)
    logInfo(`DOWNLOAD: task ${st.id} ffmpeg=${ffmpegPath} input=${redactUrl(ffmpegInputUrl).substring(0, 160)} headers=${summarizeHeadersForLog(st.headers)} headerArgs=${headerArgs.length}个`)
    downloadSendProgress(st, { phase: 'downloading', currentSegment: st.url })

    // FFmpeg 直接写文件，通过定时读取文件大小统计真实已下载字节数，并主动推送进度
    const bytesTimer = setInterval(() => {
      if (st.done) return
      try {
        const s = fs.statSync(st.outputFile)
        st.totalBytes = s.size
      } catch (_) {}
      downloadSendProgress(st, { phase: 'downloading' })
    }, 1000)

    await new Promise((resolve) => {
      // 输出写文件（-f mpegts st.outputFile），stdout 无数据；显式 ignore 避免默认 pipe
      // 未消费导致管道缓冲写满后阻塞 FFmpeg 进程。
      const child = spawn(ffmpegPath, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
      st.ffmpegProc = child
      logInfo(`DOWNLOAD: task ${st.id} ffmpeg 进程已启动 pid=${child.pid}`)
      let stderrTail = ''
      child.stderr.on('data', d => { stderrTail = (stderrTail + d.toString()).slice(-1000) })
      child.on('error', (e) => { logError(`DOWNLOAD: task ${st.id} ffmpeg 启动失败: ${e.message}`); st.ffmpegProc = null; resolve({ ok: false, err: e.message }) })
      child.on('close', (code) => {
        st.ffmpegProc = null
        logInfo(`DOWNLOAD: task ${st.id} ffmpeg 退出 code=${code} stopRequested=${st.stopRequested} stderr=${stderrTail.slice(-300)}`)
        // 点播：FFmpeg 读到 ENDLIST 后自动退出 code=0；
        // 直播：由 stop/6h 超时 kill 结束（code=null 表示被信号终止）。
        if (code === 0 || st.stopRequested || code === null) resolve({ ok: true })
        else resolve({ ok: false, err: `ffmpeg 退出码 ${code}: ${stderrTail.slice(-500)}` })
      })
    }).then((r) => {
      clearInterval(bytesTimer)
      if (st.done) return
      if (r.ok) {
        const reason = st.reason || (st.stopRequested ? 'stopped' : 'complete')
        finishDownload(st, { success: true, reason, outputFile: st.outputFile })
      } else {
        finishDownload(st, { success: false, reason: 'error', error: r.err })
      }
    })
  }

  // 直播流缓冲窗口耗尽后，最多等这么久就尝试重解析一次性 token 地址拿新窗口
  const LIVE_STALL_RESOLVE_MS = 8000
  // 两次 token 重解析之间的最小间隔，避免对站点解析接口造成过频请求
  const LIVE_RESOLVE_INTERVAL_MS = 60000

  // 识别「需要持续追流」的 HLS 直播流：
  // 1. 无 #EXT-X-ENDLIST 的经典直播滑动窗口；
  // 2. 央视频/央视 CDN 的时移直播（ysp.cctv.cn / timeshift），
  //    这类清单可能带 ENDLIST 但只返回当前固定缓冲窗口，分片序列不随时间推进，
  //    必须周期性重解析一次性 token 地址才能拿到后续分片。
  function detectLiveHlsStream(url, parsed) {
    if (!parsed.endList) return true
    const lower = String(url || '').toLowerCase()
    if (/ysp\.cctv\.cn/i.test(lower) || /tlivecloud/i.test(lower) || /[?&]timeshift=/i.test(lower)) return true
    return false
  }

  // 直播续签：重新解析一次性 token 地址并拉取最新播放清单。
  // 返回 { url, text } 或 null（无法续签/地址未变化时保持原清单继续轮询）。
  // 每次尝试都会刷新 lastResolveTime，避免失败时高频重试。
  async function refreshLivePlaylist(st, currentUrl) {
    let meta = st.siteMeta
    if (!meta || !meta.site || meta.site === 'generic') {
      try { meta = sniffer.inferSiteMetaFromUrl(currentUrl) || null } catch (_) { meta = null }
    }
    if (!meta || !meta.site || meta.site === 'generic') {
      logInfo(`DOWNLOAD: task ${st.id} 直播续签跳过（无法从地址推断站点元数据，继续轮询原清单）`)
      st.lastResolveTime = Date.now()
      return null
    }
    try {
      await sniffer.clearPlayUrlCache()
      const list = await sniffer.resolvePlayUrl(meta)
      const fresh = list && list[0]
      if (!fresh || !fresh.url) {
        logWarn(`DOWNLOAD: task ${st.id} 直播续签失败（未取得新地址）`)
        st.lastResolveTime = Date.now()
        return null
      }
      if (fresh.url === currentUrl) {
        // 地址未变化说明窗口尚未推进，继续轮询原清单
        st.lastResolveTime = Date.now()
        return null
      }
      if (fresh.headers && typeof fresh.headers === 'object') {
        st.headers = { ...(st.headers || {}), ...fresh.headers }
      }
      const resp = await downloadFetchBuffer(fresh.url, st.headers).catch(() => null)
      st.lastResolveTime = Date.now()
      if (!resp || resp.status !== 200 || !resp.body) {
        logWarn(`DOWNLOAD: task ${st.id} 直播续签后拉取新清单失败 status=${resp && resp.status}`)
        return null
      }
      logInfo(`DOWNLOAD: task ${st.id} 直播续签成功 新清单=${redactUrl(fresh.url).substring(0, 160)}`)
      return { url: fresh.url, text: resp.body.toString('utf8') }
    } catch (e) {
      logWarn(`DOWNLOAD: task ${st.id} 直播续签异常: ${(e && e.message) || e}`)
      st.lastResolveTime = Date.now()
      return null
    }
  }

  async function runHlsDownload(st, firstBody) {
    let playlistUrl = st.url
    let playlistText = firstBody || ''

    logInfo(`DOWNLOAD: task ${st.id} HLS 分片抓取模式 playlist=${redactUrl(playlistUrl).substring(0, 160)} headers=${summarizeHeadersForLog(st.headers)}`)
    let parsed = parseM3u8(playlistText)
    if (parsed.isMaster) {
      logInfo(`DOWNLOAD: task ${st.id} 检测到 HLS 主播放列表，候选变体数=${parsed.variants.length}`)
      const variantUrl = selectBestVariant(parsed.variants, playlistUrl)
      if (!variantUrl) {
        logError(`DOWNLOAD: task ${st.id} 无法从主播放列表解析分片地址`)
        finishDownload(st, { success: false, reason: 'error', error: '无法从主播放列表解析分片地址' })
        return
      }
      logInfo(`DOWNLOAD: task ${st.id} 选择变体子流=${redactUrl(variantUrl).substring(0, 160)}`)
      playlistUrl = variantUrl
      const resp = await downloadFetchBuffer(playlistUrl, st.headers).catch(() => null)
      if (st.stopRequested) {
        finishDownload(st, { success: false, reason: st.reason || 'stopped' })
        return
      }
      if (!resp || resp.status !== 200 || !resp.body) {
        finishDownload(st, { success: false, reason: 'error', error: '获取媒体播放列表失败' })
        return
      }
      playlistText = resp.body.toString('utf8')
      parsed = parseM3u8(playlistText)
    }

    // 加密分片无法以原始字节直接合并播放，回退 FFmpeg -c copy 解密
    // （仅解封装解密 + 流拷贝，不重编码，输出编码仍与原视频一致）
    if (parsed.encrypted) {
      logInfo(`DOWNLOAD: task ${st.id} 检测到 HLS 加密流，回退 FFmpeg -c copy 解密（不转码）`)
      return runFfmpegDownload(st, true, playlistText)
    }

    // 直播流识别：无 ENDLIST 的滑动窗口，或央视频/央视时移固定缓冲窗口。
    // 直播流不因「当前清单内分片全部下载完」而自动结束，而是持续追流直到用户手动停止。
    st.isLive = detectLiveHlsStream(playlistUrl, parsed)
    if (st.isLive) {
      try { st.siteMeta = sniffer.inferSiteMetaFromUrl(playlistUrl) || null } catch (_) { st.siteMeta = null }
      logInfo(`DOWNLOAD: task ${st.id} 识别为直播流（持续拉取后续缓冲直到手动停止），endList=${parsed.endList} segments=${parsed.segments.length} site=${st.siteMeta && st.siteMeta.site ? st.siteMeta.site : 'generic'}`)
    }

    if (parsed.segments.length) st.lastNewSegmentTime = Date.now()

    while (true) {
      if (st.stopRequested) break

      if (Date.now() - st.startTime >= st.maxDurationMs) {
        st.stopRequested = true
        st.reason = 'timeout'
        logInfo('DOWNLOAD: max duration (6h) reached, auto-stopping')
        break
      }

      const p = parseM3u8(playlistText)

      // 并行预取本清单内分片：有界并发池，默认并行直连（模拟网页 HTTP/2 并发预取）。
      // 单个分片内部仍按域名自适应：并发被拒（403/429/5xx）学习串行并经串行链逐个下载。
      await downloadSegmentsParallel(st, p.segments, playlistUrl)

      if (!st.isLive && p.endList) {
        const allDone = p.segments.every(s => st.processedSeq.has(s.seq))
        if (allDone) {
          st.stopRequested = true
          st.reason = 'complete'
          logInfo('DOWNLOAD: VOD complete (all segments downloaded)')
          break
        }
      } else if (st.isLive) {
        // 直播：不因「当前缓冲窗口下完」而结束。窗口耗尽且距上次续签足够久时，
        // 重新解析一次性 token 地址拿新窗口继续追流，直到用户手动停止或 6h 超时。
        const stalledMs = Date.now() - st.lastNewSegmentTime
        if (stalledMs > LIVE_STALL_RESOLVE_MS && Date.now() - st.lastResolveTime > LIVE_RESOLVE_INTERVAL_MS) {
          const refreshed = await refreshLivePlaylist(st, playlistUrl)
          if (st.stopRequested) break
          if (refreshed) {
            playlistUrl = refreshed.url
            playlistText = refreshed.text
            st.lastNewSegmentTime = Date.now()
            continue
          }
        }
      } else if (Date.now() - st.lastNewSegmentTime > 90000) {
        // 非直播且无 ENDLIST 的兜底：90s 无新分片视为结束
        st.stopRequested = true
        st.reason = 'complete'
        logInfo('DOWNLOAD: stream stalled 90s, assuming complete')
        break
      }

      const interval = Math.max(1000, Math.min((p.targetDuration || 4) * 1000 * 0.5, 6000))
      await downloadSleep(interval, st)
      if (st.stopRequested) break

      const resp = await downloadFetchBuffer(playlistUrl, st.headers).catch(() => null)
      if (st.stopRequested) break
      if (!resp || resp.status !== 200 || !resp.body) {
        await downloadSleep(2000, st)
        continue
      }
      playlistText = resp.body.toString('utf8')
    }

    await mergeSegments(st)
  }

  // 终止下载请求：兼容 Node 原生 http(s) 请求（destroy）与 Electron net.request（abort）
  function destroyDownloadRequest(req) {
    if (!req) return
    try { if (typeof req.destroy === 'function') req.destroy() } catch (_) {}
    try { if (typeof req.abort === 'function') req.abort() } catch (_) {}
  }

  async function runDirectDownload(st) {
    const safeTitle = sanitizeFileName(st.title) || 'download'
    // 直链下载不需要分片文件夹，清理掉 startDownloadTask 预先创建的空目录
    if (st.segmentsDir) {
      try { fs.rmdirSync(st.segmentsDir) } catch (_) {}
      st.segmentsDir = ''
    }
    // 直接落盘原始字节流，保留原视频容器格式（flv/mp4/ts/mkv...），不转码不重封装
    const streamExt = resolveStreamExt(st.url, '.flv')
    st.outputFile = path.join(st.outputDir, `${safeTitle}_${downloadTimestamp()}${streamExt}`)
    logInfo(`DOWNLOAD: task ${st.id} direct stream mode url=${redactUrl(st.url).substring(0, 160)} headers=${summarizeHeadersForLog(st.headers)} → ${st.outputFile}`)
    try {
      await downloadDirectToFile(st, st.url, st.headers, st.outputFile, 20, (chunkLen) => {
        if (st.stopRequested) throw new Error('aborted')
        st.totalBytes += chunkLen
      })
      if (st.done) return
      finishDownload(st, { success: true, reason: st.reason || 'stopped', outputFile: st.outputFile })
    } catch (e) {
      if (st.done) return
      if (st.stopRequested) {
        finishDownload(st, { success: true, reason: st.reason || 'stopped', outputFile: st.outputFile })
      } else {
        logError(`DOWNLOAD: task ${st.id} direct 下载失败: ${e.message}`)
        finishDownload(st, { success: false, reason: 'error', error: e.message })
      }
    }
  }

  async function runDownloadLoop(st) {
    try {
      const lower = st.url.split('?')[0].split('#')[0].toLowerCase()
      const videoExtRe = /\.(m3u8|m3u|flv|mp4|ts|mkv|avi|mov|webm)$/i
      const hasKnownExt = videoExtRe.test(lower)
      let isHls = lower.endsWith('.m3u8') || lower.endsWith('.m3u')
      let firstBody = ''

      logInfo(`DOWNLOAD: task ${st.id} 进入下载循环 url=${redactUrl(st.url).substring(0, 160)} hasKnownExt=${hasKnownExt} isHls=${isHls} headers=${summarizeHeadersForLog(st.headers)}`)

      // m3u8 播放列表是几 KB 的小文本，拉取用于主列表变体选择（复用 selectBestVariant）；
      // 未知扩展名则预取探测格式；其余已知扩展名的直链直接进入原始流下载，
      // 避免对无限直播流/大文件做整段预取造成卡死或内存膨胀。
      // 探测使用 downloadProbe：只读取响应头部即可判定 HLS/直链，非 HLS 无限流立即断开。
      if (isHls || !hasKnownExt) {
        logInfo(`DOWNLOAD: task ${st.id} 预取探测流格式 url=${redactUrl(st.url).substring(0, 160)}`)
        const resp = await downloadProbe(st, st.url, st.headers).catch((e) => {
          logError(`DOWNLOAD: task ${st.id} 预取探测异常: ${e.message}`)
          return null
        })
        if (st.done) return
        if (st.stopRequested) {
          finishDownload(st, { success: false, reason: st.reason || 'stopped' })
          return
        }
        if (!resp || resp.status !== 200 || (resp.isHls && !resp.body)) {
          const detail = resp ? `status=${resp.status} contentType=${resp.contentType || ''} bodyLen=${resp.body ? resp.body.length : 0}` : 'resp=null'
          logError(`DOWNLOAD: task ${st.id} 预取探测失败，无法获取视频流: ${detail}`)
          finishDownload(st, { success: false, reason: 'error', error: '无法获取视频流（HTTP ' + (resp ? resp.status : 'error') + '）' })
          return
        }
        if (resp.isHls) {
          isHls = true
          firstBody = resp.body.toString('utf8')
        }
        logInfo(`DOWNLOAD: task ${st.id} 预取探测成功 status=${resp.status} contentType=${resp.contentType || ''} bodyLen=${resp.body ? resp.body.length : 0} isPlaylist=${isHls} firstLine=${isHls ? firstBody.split('\n')[0].slice(0, 80) : '(二进制直链流)'}`)
      }

      // 下载原始视频流，不进行转码/重封装：
      // - HLS：抓取原始 .ts 分片后按原始字节顺序拼接合并（runHlsDownload，加密流内部回退 FFmpeg -c copy 解密）
      // - 直链：按原始字节直接落盘（runDirectDownload，保留原始扩展名）
      if (isHls) {
        await runHlsDownload(st, firstBody)
      } else {
        await runDirectDownload(st)
      }
    } catch (e) {
      if (st.done) return
      logError(`DOWNLOAD: task ${st.id} 下载循环异常: ${e.message}`)
      finishDownload(st, { success: false, reason: 'error', error: e.message })
    }
  }

  ipcMain.handle('download:selectFolder', async () => {
    const result = await dialog.showOpenDialog(getMainWindow(), {
      title: '选择下载文件保存文件夹',
      properties: ['openDirectory', 'createDirectory'],
    })
    if (result.canceled || !result.filePaths || result.filePaths.length === 0) return { success: false, directoryPath: '' }
    return { success: true, directoryPath: result.filePaths[0] }
  })

  // 序列化任务供渲染层展示（剔除不可序列化的内部字段）
  function serializeTask(st) {
    return {
      id: st.id,
      status: st.status,
      active: st.active,
      merging: st.merging,
      done: st.done,
      success: st.success,
      reason: st.reason,
      error: st.error,
      elapsed: st.startTime ? Math.round((Date.now() - st.startTime) / 1000) : 0,
      segmentCount: st.segmentCount,
      totalBytes: st.totalBytes,
      outputFile: st.outputFile,
      outputDir: st.outputDir,
      segmentsDir: st.segmentsDir,
      cleanupMode: st.cleanupMode,
      title: st.title,
      url: st.url,
    }
  }

  ipcMain.handle('download:start', async (_event, params) => {
    const { url, headers, cleanupMode, title } = params || {}
    let outputDir = (params && params.outputDir) || ''
    logInfo(`DOWNLOAD: start 请求 url=${redactUrl(url || '').substring(0, 160)} headers=${summarizeHeadersForLog(headers)} title=${title || ''} outputDir=${outputDir || '(未指定)'} cleanupMode=${cleanupMode}`)
    if (!url || !/^https?:\/\//i.test(url)) {
      logWarn(`DOWNLOAD: start 拒绝，无效地址: ${url || '(空)'}`)
      return { success: false, error: '未提供有效的视频流地址' }
    }

    // 去重：同链接若已在下载/排队中，或已成功下载完成，则跳过后续请求
    for (const t of downloadTasks.values()) {
      if (t.url === url) {
        if (!t.done) return { success: true, skipped: true, reason: '该频道已在下载或排队中', id: t.id }
        if (t.success) return { success: true, skipped: true, reason: '该频道已下载完成', id: t.id }
      }
    }

    if (!outputDir) {
      outputDir = resolveDefaultDownloadDir()
      logInfo(`DOWNLOAD: 未选择保存文件夹，使用默认目录: ${outputDir}`)
    }

    try {
      fs.mkdirSync(outputDir, { recursive: true })
    } catch (e) {
      return { success: false, error: '无法创建保存文件夹: ' + e.message }
    }

    // 隔离：把下载目标 URL 的全局 Cookie 快照固化到 headers。
    // 后续所有分片/播放列表请求都带显式 Cookie，不再从全局 CookieJar 动态读取，
    // 从而避免切换频道后全局 CookieJar 变化污染正在后台进行的下载任务。
    let snapHeaders = headers || {}
    try {
      const hasExplicitCookie = Object.keys(snapHeaders).some(k => k.toLowerCase() === 'cookie')
      if (!hasExplicitCookie) {
        const cookieSnapshot = getCookiesForUrl(url)
        if (cookieSnapshot) snapHeaders = { ...snapHeaders, 'Cookie': cookieSnapshot }
        logInfo(`DOWNLOAD: Cookie 快照 ${cookieSnapshot ? `成功(${cookieSnapshot.length} chars)` : '为空（全局 CookieJar 中无该域 Cookie）'} 原始 headers=${summarizeHeadersForLog(headers)}`)
      } else {
        logInfo(`DOWNLOAD: 使用调用方显式传入的 Cookie(${(snapHeaders.Cookie || snapHeaders.cookie || '').length} chars)`)
      }
    } catch (_) {}

    const id = downloadNextId++
    const st = makeDownloadTask(id, {
      url,
      headers: snapHeaders,
      outputDir,
      cleanupMode,
      title,
    })
    downloadTasks.set(id, st)
    logInfo(`DOWNLOAD: enqueue task ${id} url=${redactUrl(url).substring(0, 160)} dir=${outputDir} cleanup=${st.cleanupMode} headers=${summarizeHeadersForLog(snapHeaders)}`)

    // 并发未满立即启动，否则排队等待
    scheduleNextDownload()
    return { success: true, id, queued: st.status === 'queued', maxConcurrent: downloadMaxConcurrent }
  })

  ipcMain.handle('download:stop', async (_event, taskId) => {
    const st = taskId ? downloadTasks.get(taskId) : null
    if (!st) return { success: false, error: '任务不存在' }
    if (st.done) return { success: false, error: '任务已结束' }
    // 排队中尚未开始的任务：直接结束，无需启动再停止
    if (st.status === 'queued') {
      st.stopRequested = true
      st.reason = 'stopped'
      finishDownload(st, { success: false })
      return { success: true }
    }
    st.stopRequested = true
    st.reason = 'stopped'
    if (st.currentRequest) { destroyDownloadRequest(st.currentRequest) }
    if (st.ffmpegProc) { try { forceKillProcessTree(st.ffmpegProc.pid) } catch (_) {} }
    logInfo(`DOWNLOAD: stop requested for task ${st.id}`)
    // 兜底看门狗：正常情况下下载循环会在几百毫秒内检测到 stopRequested 并收尾；
    // 若循环卡在某个无超时的网络请求 / 续签解析上无法及时退出，则 5 秒后强制结束任务。
    if (st.stopWatchdog) clearTimeout(st.stopWatchdog)
    st.stopWatchdog = setTimeout(() => {
      if (!st.done) {
        logWarn(`DOWNLOAD: task ${st.id} 停止看门狗触发，强制结束`)
        finishDownload(st, { success: false, reason: 'stopped' })
      }
    }, 5000)
    return { success: true }
  })

  ipcMain.handle('download:setMaxConcurrent', async (_event, value) => {
    const n = parseInt(value, 10)
    if (!Number.isFinite(n)) return { success: false, error: '参数无效' }
    downloadMaxConcurrent = Math.max(1, Math.min(10, n))
    scheduleNextDownload()
    return { success: true, maxConcurrent: downloadMaxConcurrent }
  })

  ipcMain.handle('download:list', async () => {
    return {
      success: true,
      maxConcurrent: downloadMaxConcurrent,
      tasks: [...downloadTasks.values()].map(serializeTask),
    }
  })

  ipcMain.handle('download:status', async () => {
    const tasks = [...downloadTasks.values()].map(serializeTask)
    return {
      success: true,
      maxConcurrent: downloadMaxConcurrent,
      activeCount: countActiveDownloads(),
      tasks,
    }
  })

  ipcMain.handle('download:openFolder', async (_event, taskId, outputDir) => {
    const st = taskId ? downloadTasks.get(taskId) : null
    const dir = (st && (st.outputDir || (st.outputFile ? path.dirname(st.outputFile) : '')))
      || (outputDir && outputDir.trim())
      || resolveDefaultDownloadDir()
    if (!dir) return { success: false, error: '暂无保存目录' }
    try {
      const err = await shell.openPath(dir)
      if (err) return { success: false, error: err }
      return { success: true, directoryPath: dir }
    } catch (e) {
      return { success: false, error: e.message }
    }
  })

  function abortAllDownloads() {
    for (const st of downloadTasks.values()) abortDownload(st)
    downloadTasks.clear()
  }

  return { abortAllDownloads }
}

module.exports = { initDownloadHandlers }