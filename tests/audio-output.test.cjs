const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { PassThrough } = require('node:stream')
const { createFrameDecoder, encodeFrame } = require('../electron/services/audioEffectsProtocol.cjs')
const { createAudioOutputWorker } = require('../electron/services/audioOutputWorker.cjs')

function harness() {
  const requests = []
  const outputs = []
  const port = new EventEmitter()
  port.start = () => {}
  port.close = () => port.emit('close')
  port.postMessage = message => outputs.push(message)
  port.send = data => port.emit('message', { data })
  const worker = createAudioOutputWorker({
    nativePath: 'fake.exe',
    send: message => requests.push(message),
    spawnNative: (_file, args) => {
      assert.deepEqual(args, ['--stream'])
      const child = new EventEmitter()
      child.stdin = new PassThrough()
      child.stdout = new PassThrough()
      child.stdin.on('data', createFrameDecoder((header, pcm) => {
        child.writes.push({ header, pcm })
      }))
      child.kill = () => child.emit('close')
      child.stdin.on('finish', () => setImmediate(() => child.emit('close')))
      child.writes = []
      children.push(child)
      return child
    }
  })
  const children = []
  async function open(requestId, connectionId = 'audio-a') {
    await worker.handle({ type: 'open', requestId, options: {
      connectionId, deviceId: '', sampleRate: 48000, exclusive: true
    } }, [port])
    const child = children.at(-1)
    child.stdout.write(encodeFrame({ type: 'ready', sampleRate: 48000, exclusive: true, latencyFrames: 1024, credits: 2 }))
    return child
  }
  return { requests, outputs, port, worker, open }
}

test('Windows output forwards planar PCM while filtering stale credits after a seek', async () => {
  const { requests, outputs, port, worker, open } = harness()
  try {
    const child = await open(1)
    assert.equal(requests[0].result.credits, 2)
    assert.deepEqual(child.writes[0].header, { type: 'open', deviceId: '', sampleRate: 48000, exclusive: true })
    const pcm = new Float32Array(1024)
    pcm[0] = 0.25
    pcm[512] = -0.5
    port.send({ type: 'pcm', epoch: 0, sequence: 1, pcm })
    assert.deepEqual(child.writes[1].pcm, pcm)
    port.send({ type: 'flush', epoch: 1 })
    port.send({ type: 'pcm', epoch: 1, sequence: 2, pcm })
    child.stdout.write(encodeFrame({ type: 'credit', epoch: 0, sequence: 1, renderedFrames: 500, queuedFrames: 12 }))
    assert.deepEqual(outputs, [])
    assert.deepEqual(child.writes.map(frame => frame.header.type), ['open', 'pcm', 'flush'])
    child.stdout.write(encodeFrame({ type: 'flushed', epoch: 1, credits: 2 }))
    port.send({ type: 'pcm', epoch: 1, sequence: 3, pcm })
    const acknowledged = { type: 'credit', epoch: 1, sequence: 3, renderedFrames: 450, queuedFrames: 62 }
    child.stdout.write(encodeFrame(acknowledged))
    child.stdout.write(encodeFrame(acknowledged))
    assert.deepEqual(outputs, [{ type: 'flushed', epoch: 1, credits: 2 }, acknowledged])
    await worker.handle({ type: 'release', requestId: 2, connectionId: 'unknown' })
    assert.equal(child.stdin.writableEnded, false)
    await worker.handle({ type: 'release', requestId: 3, connectionId: 'audio-a' })
    assert.equal(child.stdin.writableFinished, true)
    assert.deepEqual(requests.at(-1), { requestId: 3, result: { ok: true } })
  } finally { await worker.stop() }
})

test('a renderer exceeding native playback credits loses the session before writing extra PCM', async () => {
  const { requests, outputs, port, worker, open } = harness()
  try {
    const child = await open(1)
    const pcm = new Float32Array(1024)
    for (const sequence of [1, 2, 3]) port.send({ type: 'pcm', epoch: 0, sequence, pcm })
    assert.deepEqual(child.writes.map(frame => frame.header.type), ['open', 'pcm', 'pcm'])
    assert.equal(outputs.at(-1).type, 'error')
    assert.equal(requests.at(-1).connectionId, 'audio-a')
    assert.equal(requests.at(-1).error.code, 'OUTPUT_FAILED')
  } finally { await worker.stop() }
})
