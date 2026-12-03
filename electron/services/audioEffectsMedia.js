const crypto = require('node:crypto')
const { Readable, PassThrough } = require('node:stream')
const { requestStream } = require('./musicTransfer.cjs')

/** Only opaque, short-lived playback leases can reach the CORS-safe streaming protocol. */
function createAudioEffectsMedia({ request = requestStream, canCapturePlayback = () => false } = {}) {
  const leases = new Map()
  // Only retain a bounded beginning before the first actual play claims the response.
  const prefixLimit = 4 * 1024 ** 2
  const totalLimit = 12 * 1024 ** 2
  let retained = 0

  function discardCapture(lease) {
    const capture = lease.capture
    if (!capture) return
    lease.capture = null
    retained -= capture.buffered
    capture.prefix = []
    capture.buffered = 0
    if (capture.output && !capture.ended) capture.output.destroy(new Error('播放流未完整传输'))
  }

  /** Tap only a complete representation. A browser seek or slow cache reader never stalls playback. */
  function captureResponse(lease, response) {
    for (const source of leases.values()) {
      if (source.capture && !canCapturePlayback(source.identity)) discardCapture(source)
    }
    if (lease.capture || !canCapturePlayback(lease.identity)) return
    const size = Number(response.headers['content-length'])
    if (!Number.isSafeInteger(size) || size < 128 || (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity')) return
    if (response.statusCode === 200 && response.headers['content-range']) return
    if (response.statusCode === 206 && response.headers['content-range'] !== `bytes 0-${size - 1}/${size}`) return
    const capture = { size, received: 0, buffered: 0, prefix: [], ended: false, output: null }
    lease.capture = capture
    response.on('data', chunk => {
      if (lease.capture !== capture) return
      capture.received += chunk.length
      if (capture.received > size || !canCapturePlayback(lease.identity)) return discardCapture(lease)
      if (capture.output) {
        if (capture.output.destroyed || capture.output.writableLength + capture.output.readableLength + chunk.length > prefixLimit * 2) return discardCapture(lease)
        capture.output.write(chunk)
      } else if (capture.buffered + chunk.length <= prefixLimit && retained + chunk.length <= totalLimit) {
        capture.prefix.push(chunk)
        capture.buffered += chunk.length
        retained += chunk.length
      } else discardCapture(lease)
    })
    response.once('end', () => {
      if (lease.capture !== capture) return
      if (capture.received !== size) return discardCapture(lease)
      capture.ended = true
      capture.output?.end()
    })
    response.once('close', () => { if (lease.capture === capture && !capture.ended) discardCapture(lease) })
  }

  /** The offline worker grants the full source independently. Only its matching URL may claim these bytes. */
  function openCacheStream(leaseId, authorizedUrl, expectedBytes, identity) {
    const lease = leases.get(leaseId)
    const capture = lease?.capture
    if (!capture || capture.output || lease.identity !== identity || !canCapturePlayback(lease.identity) || typeof authorizedUrl !== 'string') return null
    if (lease.url !== authorizedUrl && lease.url !== authorizedUrl.replace(/^http:\/\//, 'https://')) return null
    if (Number(expectedBytes) > 0 && Number(expectedBytes) !== capture.size) return null
    const output = new PassThrough()
    output.on('error', () => { /* Readable.toWeb forwards the error to the cache consumer. */ })
    capture.output = output
    for (const chunk of capture.prefix) output.write(chunk)
    retained -= capture.buffered
    capture.buffered = 0
    capture.prefix = []
    if (capture.ended) output.end()
    return { size: capture.size, stream: Readable.toWeb(output, {
      strategy: { highWaterMark: 256 * 1024, size: chunk => chunk.byteLength }
    }) }
  }
  function acquire({ url, identity } = {}) {
    if (typeof url !== 'string' || url.length > 16384 || typeof identity !== 'string' || identity.length > 1024) throw new Error('播放来源无效')
    const source = new URL(url)
    if (!['http:', 'https:'].includes(source.protocol) || source.username || source.password) throw new Error('播放来源无效')
    if (leases.size >= 16) throw new Error('活动音源过多，请重试')
    const leaseId = crypto.randomUUID()
    leases.set(leaseId, { url, identity, requests: new Set() })
    return { leaseId, url: `bk-audio://media/${leaseId}` }
  }
  function release(leaseId) {
    const lease = leases.get(leaseId)
    if (!lease) return false
    leases.delete(leaseId)
    discardCapture(lease)
    for (const controller of lease.requests) controller.abort()
    lease.requests.clear()
    return true
  }
  async function handleRequest(incoming) {
    const parsed = new URL(incoming.url)
    const id = parsed.pathname.slice(1)
    const lease = parsed.hostname === 'media' && !parsed.search && !parsed.hash && leases.get(id)
    const cors = { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' }
    if (!lease) return new Response(null, { status: 404, headers: cors })
    const method = incoming.method || 'GET'
    if (!['GET', 'HEAD'].includes(method)) return new Response(null, { status: 405, headers: { ...cors, Allow: 'GET, HEAD' } })
    const headers = {}
    const range = incoming.headers?.get?.('range'), ifRange = incoming.headers?.get?.('if-range')
    if (range) {
      if (!/^bytes=(?:\d+-\d*|-\d+)$/.test(range) || range.length > 100) return new Response(null, { status: 416, headers: cors })
      headers.Range = range
      if (ifRange && ifRange.length <= 256 && !/[\r\n]/.test(ifRange)) headers['If-Range'] = ifRange
    }
    const controller = new AbortController()
    lease.requests.add(controller)
    const abort = () => controller.abort()
    incoming.signal?.addEventListener('abort', abort, { once: true })
    const finish = () => { lease.requests.delete(controller); incoming.signal?.removeEventListener('abort', abort) }
    try {
      const response = await request(lease.url, { method, headers, signal: controller.signal })
      if (!leases.has(id) || controller.signal.aborted) { response.destroy(); finish(); return new Response(null, { status: 410, headers: cors }) }
      if (![200, 206, 416].includes(response.statusCode)) { const status = response.statusCode; response.destroy(); finish(); return new Response(null, { status: status >= 400 && status <= 599 ? status : 502, headers: cors }) }
      const outgoing = { ...cors }
      for (const key of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']) {
        const value = response.headers[key]
        if (typeof value === 'string' && !/[\r\n]/.test(value)) outgoing[key] = value
      }
      if (method === 'HEAD' || response.statusCode === 416) { response.destroy(); finish(); return new Response(null, { status: response.statusCode, headers: outgoing }) }
      response.once('close', finish)
      response.once('error', finish)
      captureResponse(lease, response)
      return new Response(Readable.toWeb(response), { status: response.statusCode, headers: outgoing })
    } catch {
      finish()
      return new Response(null, { status: controller.signal.aborted ? 410 : 502, headers: cors })
    }
  }
  return { acquire, release, openCacheStream, handleRequest, dispose() { for (const id of leases.keys()) release(id) } }
}
module.exports = { createAudioEffectsMedia }
