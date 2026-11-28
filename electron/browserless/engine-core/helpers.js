// helpers.js —— 通用解析辅助函数（可移植，不依赖 Node 专属 API）
const { base64Decode, bytesToUtf8 } = require('../crypto')

// 通用 base64 解码成 UTF-8（兼容标准 / URL-safe）
function b64decodeUtf8(s) {
  let t = String(s).replace(/[^A-Za-z0-9+/=_-]/g, '').replace(/-/g, '+').replace(/_/g, '/')
  while (t.length % 4 !== 0) t += '='
  return bytesToUtf8(base64Decode(t))
}

module.exports = { b64decodeUtf8 }