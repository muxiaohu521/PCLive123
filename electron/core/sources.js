const fs = require('fs')
const path = require('path')
const { logInfo, logWarn, logError } = require('./logger')

let _sourcesFilePath = null
function initSources(sourcesFilePath) {
  _sourcesFilePath = sourcesFilePath
}

// sources.json 体量上限：防止被攻破的渲染进程经 save-sources 写入超大内容，
// 或读取被替换成超大文件的 sources.json 导致主进程 OOM。
const MAX_SOURCES_BYTES = 20 * 1024 * 1024
const MAX_SOURCES_ITEMS = 100000

// 返回 null 表示文件缺失或损坏（与“合法的空列表 []”相区分）。
// 这样上层才能判断：null => 需要从旧 localStorage 迁移；[] => 用户确实删光了源。
function ensureSourcesFile() {
  try {
    const stat = fs.statSync(_sourcesFilePath)
    if (stat.size > MAX_SOURCES_BYTES) {
      logError(`SOURCES: sources.json too large (${stat.size} bytes), refusing to load`)
      return null
    }
    const raw = fs.readFileSync(_sourcesFilePath, 'utf8')
    const arr = JSON.parse(raw)
    if (Array.isArray(arr)) {
      logInfo('SOURCES: Loaded ' + arr.length + ' sources from file')
      return arr
    }
  } catch (e) {
    logError('SOURCES: Read error: ' + e.message)
  }
  logWarn('SOURCES: sources.json missing or invalid, returning null')
  return null
}

function loadSourcesFile() {
  return ensureSourcesFile()
}

function saveSourcesFile(list) {
  if (!Array.isArray(list)) {
    logWarn('SOURCES: saveSourcesFile received non-array, ignoring')
    return false
  }
  if (list.length > MAX_SOURCES_ITEMS) {
    logWarn(`SOURCES: saveSourcesFile rejected, too many items (${list.length})`)
    return false
  }
  try {
    fs.mkdirSync(path.dirname(_sourcesFilePath), { recursive: true })
    const json = JSON.stringify(list, null, 2)
    if (json.length > MAX_SOURCES_BYTES) {
      logWarn(`SOURCES: saveSourcesFile rejected, payload too large (${json.length} chars)`)
      return false
    }
    const tmpPath = _sourcesFilePath + '.tmp'
    fs.writeFileSync(tmpPath, json, 'utf8')
    fs.renameSync(tmpPath, _sourcesFilePath)
    logInfo('SOURCES: Saved ' + list.length + ' sources to file')
    return true
  } catch (e) {
    logError('SOURCES: Failed to save sources file: ' + e.message)
    try { fs.unlinkSync(_sourcesFilePath + '.tmp') } catch (_) {}
    throw e
  }
}

module.exports = { initSources, loadSourcesFile, saveSourcesFile }