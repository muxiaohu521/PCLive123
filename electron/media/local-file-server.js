const http = require('http')
const path = require('path')
const fs = require('fs')
const { safeCorsOrigin } = require('../core/cors')
const { logInfo } = require('../core/logger')

// ============ 本地文件（local-file）流服务 ============
const localFileSessions = new Map()
let localFileServer = null
let localFileServerPort = 0

function ensureLocalFileServer() {
  if (localFileServer) return Promise.resolve()
  return new Promise((resolve, reject) => {
    localFileServer = http.createServer((req, res) => {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'Access-Control-Allow-Origin': safeCorsOrigin(req),
          'Access-Control-Allow-Methods': 'GET, OPTIONS',
          'Access-Control-Allow-Headers': '*',
        })
        res.end()
        return
      }

      const urlPath = req.url || ''
      const match = urlPath.match(/^\/local-file\/([^/]+)/)
      if (!match) {
        res.writeHead(404, { 'Access-Control-Allow-Origin': safeCorsOrigin(req) })
        res.end('not found')
        return
      }

      const token = match[1]
      const session = localFileSessions.get(token)
      if (!session) {
        res.writeHead(404, { 'Access-Control-Allow-Origin': safeCorsOrigin(req) })
        res.end('session not found')
        return
      }

      const filePath = session.filePath
      const ext = path.extname(filePath).toLowerCase().replace('.', '')
      const contentTypes = {
        flv: 'video/x-flv', f4v: 'video/x-flv', f4a: 'video/x-flv', f4p: 'video/x-flv',
        ts: 'video/mp2t', m2ts: 'video/mp2t', mts: 'video/mp2t',
        m3u8: 'application/vnd.apple.mpegurl', m3u: 'application/vnd.apple.mpegurl',
        mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime',
        webm: 'video/webm', ogv: 'video/ogg',
      }
      const contentType = contentTypes[ext] || 'application/octet-stream'

      fs.stat(filePath, (statErr, stats) => {
        if (statErr || !stats.isFile()) {
          res.writeHead(404, { 'Access-Control-Allow-Origin': safeCorsOrigin(req) })
          res.end('file not found')
          return
        }

        const fileSize = stats.size
        const rangeHeader = req.headers.range

        if (rangeHeader) {
          const parts = rangeHeader.replace(/bytes=/, '').split('-')
          const start = parseInt(parts[0], 10)
          const end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1
          const chunkSize = end - start + 1

          res.writeHead(206, {
            'Content-Range': `bytes ${start}-${end}/${fileSize}`,
            'Accept-Ranges': 'bytes',
            'Content-Length': chunkSize,
            'Content-Type': contentType,
            'Access-Control-Allow-Origin': safeCorsOrigin(req),
            'Cache-Control': 'no-store',
          })

          const stream = fs.createReadStream(filePath, { start, end })
          stream.on('error', () => { try { res.end() } catch (_) {} })
          stream.pipe(res)
        } else {
          res.writeHead(200, {
            'Content-Length': fileSize,
            'Content-Type': contentType,
            'Accept-Ranges': 'bytes',
            'Access-Control-Allow-Origin': safeCorsOrigin(req),
            'Cache-Control': 'no-store',
          })

          const stream = fs.createReadStream(filePath)
          stream.on('error', () => { try { res.end() } catch (_) {} })
          stream.pipe(res)
        }
      })
    })

    localFileServer.listen(0, '0.0.0.0', () => {
      localFileServerPort = localFileServer.address().port
      logInfo(`LOCAL-FILE-SVR: server on port ${localFileServerPort}`)
      resolve()
    })
    localFileServer.on('error', reject)
  })
}


function registerLocalFile(token, filePath) {
  localFileSessions.set(token, { filePath, active: true })
}

function unregisterLocalFile(token) {
  localFileSessions.delete(token)
}

function getLocalFileUrl(token) {
  return `http://127.0.0.1:${localFileServerPort}/local-file/${token}`
}

function closeLocalFileServer() {
  localFileSessions.clear()
  if (localFileServer) {
    try { localFileServer.close() } catch (_) {}
    localFileServer = null
  }
  localFileServerPort = 0
}

module.exports = { ensureLocalFileServer, registerLocalFile, unregisterLocalFile, getLocalFileUrl, closeLocalFileServer }