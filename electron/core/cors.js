function safeCorsOrigin(req) {
  const origin = (req.headers && (req.headers.origin || req.headers.Origin))
  return origin || '*'
}

module.exports = { safeCorsOrigin }
