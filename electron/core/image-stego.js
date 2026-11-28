// 编码检测 + 图片隐写检测（从 main.js 抽出）：
// 许多国内 IPTV 源（如饭太硬）把 M3U/TXT 数据嵌在图片之后，
// APK 通过解析原始二进制处理；我们需要在文本解码前先从图片二进制中剥离出文本。
const { debugLog } = require('./logger')

const textDecoderUtf8 = new TextDecoder('utf-8', { fatal: false })
const textDecoderGbk = new TextDecoder('gbk', { fatal: false })

function smartDecode(buf, contentType) {
  const REPLACEMENT_THRESHOLD = 0.01 // 1% 替换字符即判定为乱码

  // 检查 Content-Type 声明的 charset
  const charsetMatch = (contentType || '').match(/charset=([^\s;]+)/i)
  if (charsetMatch) {
    const charset = charsetMatch[1].toLowerCase().replace(/['"]/g, '')
    if (charset === 'gbk' || charset === 'gb2312' || charset === 'gb18030') {
      return textDecoderGbk.decode(buf)
    }
    if (charset === 'big5' || charset === 'big5-hkscs') {
      try { return new TextDecoder('big5', { fatal: false }).decode(buf) } catch (_) {}
    }
    if (charset === 'utf-8' || charset === 'utf8') {
      return textDecoderUtf8.decode(buf)
    }
  }

  // 先尝试 UTF-8
  const utf8Str = textDecoderUtf8.decode(buf)

  // 统计替换字符 U+FFFD 数量，判断是否乱码
  const replacementCount = (utf8Str.match(/\uFFFD/g) || []).length
  if (replacementCount > 0 && replacementCount > utf8Str.length * REPLACEMENT_THRESHOLD) {
    // GBK / GB2312 / GB18030 回退
    try {
      const gbkStr = textDecoderGbk.decode(buf)
      const gbkBroken = (gbkStr.match(/\uFFFD/g) || []).length
      if (gbkBroken < replacementCount) {
        return gbkStr
      }
    } catch (_) {}

    // Big5 繁体中文回退
    try {
      const big5Decoder = new TextDecoder('big5', { fatal: false })
      const big5Str = big5Decoder.decode(buf)
      const big5Broken = (big5Str.match(/\uFFFD/g) || []).length
      if (big5Broken < replacementCount) {
        return big5Str
      }
    } catch (_) {}
  }

  return utf8Str
}

// ============ Image steganography detection ============
// Many Chinese IPTV sources (e.g. 饭太硬) embed M3U/TXT data within or after images.
// APKs handle this by parsing raw binary; we need to extract before text decoding.

const JPEG_MAGIC = Buffer.from([0xFF, 0xD8, 0xFF])
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4E, 0x47])
const GIF87_MAGIC = Buffer.from([0x47, 0x49, 0x46, 0x38, 0x37, 0x61])
const GIF89_MAGIC = Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])
const BMP_MAGIC = Buffer.from([0x42, 0x4D])

function bufStartsWith(buf, magic) {
  if (buf.length < magic.length) return false
  for (let i = 0; i < magic.length; i++) {
    if (buf[i] !== magic[i]) return false
  }
  return true
}

function extractTextFromImage(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 32) return null

  // JPEG: find last FF D9 (EOI marker), extract text after it
  if (bufStartsWith(buf, JPEG_MAGIC)) {
    let eoiIdx = -1
    for (let i = buf.length - 2; i >= 0; i--) {
      if (buf[i] === 0xFF && buf[i + 1] === 0xD9) {
        eoiIdx = i + 2
        break
      }
    }
    if (eoiIdx > 0 && eoiIdx < buf.length - 4) {
      const textBuf = buf.subarray(eoiIdx)
      if (textBuf.length >= 10) {
        debugLog(`IMAGE STEGO: JPEG detected, extracted ${textBuf.length} bytes after EOI`)
        return textBuf
      }
    }
    return null
  }

  // PNG: find IEND chunk, extract text after it
  if (bufStartsWith(buf, PNG_MAGIC)) {
    const iendMarker = Buffer.from('IEND', 'ascii')
    const iendPos = buf.indexOf(iendMarker)
    if (iendPos > 0 && iendPos < buf.length - 8) {
      const iendEndIdx = iendPos + 8  // skip IEND type (4 bytes) + CRC (4 bytes); data is 0 bytes for IEND
      const textBuf = buf.subarray(iendEndIdx)
      if (textBuf.length >= 10) {
        debugLog(`IMAGE STEGO: PNG detected, extracted ${textBuf.length} bytes after IEND`)
        return textBuf
      }
    }
    return null
  }

  // GIF: find trailer 0x3B, extract text after it
  if (bufStartsWith(buf, GIF87_MAGIC) || bufStartsWith(buf, GIF89_MAGIC)) {
    let trailerIdx = -1
    for (let i = buf.length - 1; i >= 0; i--) {
      if (buf[i] === 0x3B) {
        trailerIdx = i + 1
        break
      }
    }
    if (trailerIdx > 0 && trailerIdx < buf.length - 4) {
      const textBuf = buf.subarray(trailerIdx)
      if (textBuf.length >= 10) {
        debugLog(`IMAGE STEGO: GIF detected, extracted ${textBuf.length} bytes after trailer`)
        return textBuf
      }
    }
    return null
  }

  // BMP: check DIB header for actual file size, extract text after it
  if (bufStartsWith(buf, BMP_MAGIC)) {
    const fileSize = buf.readUInt32LE(2)
    if (fileSize > 54 && fileSize < buf.length - 4) {
      const textBuf = buf.subarray(fileSize)
      if (textBuf.length >= 10) {
        debugLog(`IMAGE STEGO: BMP detected, extracted ${textBuf.length} bytes after declared size`)
        return textBuf
      }
    }
    return null
  }

  return null
}

function decodeImageStego(buf, contentType) {
  const textBuf = extractTextFromImage(buf)
  if (textBuf) {
    return smartDecode(textBuf, contentType)
  }
  return null
}

module.exports = { smartDecode, decodeImageStego }