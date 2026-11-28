// crypto/index.js —— 纯 JS 密码原语库统一出口（零依赖可移植）
//
// 目前仅保留 UTF-8 / hex / base64 编解码原语（encoding.js），供流代理与嗅探层使用；
// 分组/摘要原语（TEA/AES/MD5/SHA）已随对应解析逻辑迁至共享 Java 模块，此处不再保留。

module.exports = require('./encoding')