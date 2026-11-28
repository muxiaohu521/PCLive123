// encoding.js —— UTF-8 / hex / base64 编解码（零依赖，可移植到无 Node 环境）
// 本层禁止使用 Buffer / require('node:*') / process，保证可整体移植到 QuickJS / JavaScriptCore。

function utf8ToBytes(str) {
  if (typeof globalThis.TextEncoder === 'function') {
    return new Uint8Array(new globalThis.TextEncoder().encode(str))
  }
  const bytes = []
  for (let i = 0; i < str.length; i++) {
    let c = str.charCodeAt(i)
    if (c < 0x80) {
      bytes.push(c)
    } else if (c < 0x800) {
      bytes.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f))
    } else if (c >= 0xd800 && c <= 0xdbff) {
      const c2 = str.charCodeAt(++i)
      const cp = 0x10000 + ((c & 0x3ff) << 10) + (c2 & 0x3ff)
      bytes.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f))
    } else {
      bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f))
    }
  }
  return new Uint8Array(bytes)
}

function bytesToUtf8(bytes) {
  if (typeof globalThis.TextDecoder === 'function') {
    return new globalThis.TextDecoder('utf-8').decode(bytes)
  }
  let out = ''
  let i = 0
  while (i < bytes.length) {
    const b = bytes[i]
    if (b < 0x80) { out += String.fromCharCode(b); i++ }
    else if (b < 0xe0) { out += String.fromCharCode(((b & 0x1f) << 6) | (bytes[i + 1] & 0x3f)); i += 2 }
    else if (b < 0xf0) { out += String.fromCharCode(((b & 0x0f) << 12) | ((bytes[i + 1] & 0x3f) << 6) | (bytes[i + 2] & 0x3f)); i += 3 }
    else {
      const cp = ((b & 0x07) << 18) | ((bytes[i + 1] & 0x3f) << 12) | ((bytes[i + 2] & 0x3f) << 6) | (bytes[i + 3] & 0x3f)
      out += String.fromCharCode(0xd800 + ((cp - 0x10000) >> 10), 0xdc00 + ((cp - 0x10000) & 0x3ff))
      i += 4
    }
  }
  return out
}

const HEX_CHARS = '0123456789abcdef'

function hexEncode(bytes) {
  let s = ''
  for (let i = 0; i < bytes.length; i++) {
    s += HEX_CHARS[bytes[i] >>> 4] + HEX_CHARS[bytes[i] & 15]
  }
  return s
}

function hexDecode(str) {
  str = String(str).replace(/\s+/g, '')
  if (str.length % 2 !== 0) throw new Error('hexDecode: odd length')
  const bytes = new Uint8Array(str.length >> 1)
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(str.substr(i * 2, 2), 16)
  }
  return bytes
}

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

function base64Encode(bytes) {
  let out = ''
  let i = 0
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2]
    out += B64_ALPHABET[(n >> 18) & 63] + B64_ALPHABET[(n >> 12) & 63] + B64_ALPHABET[(n >> 6) & 63] + B64_ALPHABET[n & 63]
  }
  const rem = bytes.length - i
  if (rem === 1) {
    const n = bytes[i] << 16
    out += B64_ALPHABET[(n >> 18) & 63] + B64_ALPHABET[(n >> 12) & 63] + '=='
  } else if (rem === 2) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8)
    out += B64_ALPHABET[(n >> 18) & 63] + B64_ALPHABET[(n >> 12) & 63] + B64_ALPHABET[(n >> 6) & 63] + '='
  }
  return out
}

function base64Decode(str) {
  str = String(str).replace(/[^A-Za-z0-9+/=]/g, '')
  const out = []
  let buffer = 0
  let bits = 0
  for (let i = 0; i < str.length; i++) {
    const c = str[i]
    if (c === '=') break
    const v = B64_ALPHABET.indexOf(c)
    if (v < 0) continue
    buffer = (buffer << 6) | v
    bits += 6
    if (bits >= 8) {
      bits -= 8
      out.push((buffer >>> bits) & 0xff)
    }
  }
  return new Uint8Array(out)
}

// 纯 JS TextEncoder / TextDecoder（可移植，供沙箱注入使用，可作为构造器调用）
function TextEncoderShim() {}
TextEncoderShim.prototype.encode = function (str) { return utf8ToBytes(str) }
function TextDecoderShim() {}
TextDecoderShim.prototype.decode = function (bytes) { return bytesToUtf8(bytes) }

module.exports = { utf8ToBytes, bytesToUtf8, hexEncode, hexDecode, base64Encode, base64Decode, TextEncoder: TextEncoderShim, TextDecoder: TextDecoderShim }