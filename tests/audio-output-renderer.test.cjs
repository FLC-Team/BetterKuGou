const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const vm = require('node:vm')

const root = path.join(__dirname, '..')
const logger = { trace() {}, warn() {} }

function loadOutput(filename, names) {
  const source = fs.readFileSync(path.join(root, 'src/utils', filename), 'utf8')
    .replace(/^import[^\n]*\n/gm, '').replace(/^export /gm, '')
  return vm.runInNewContext(`${source}\n;({ ${names.join(', ')} })`, { logger, AbortController, setTimeout, clearTimeout })
}

const { createAudioOutput } = loadOutput('audioOutput.js', ['createAudioOutput'])
const { connectNativeAudioOutput, createNativeAudioOutput } = loadOutput('nativeAudioOutput.js', ['connectNativeAudioOutput', 'createNativeAudioOutput'])

function deferred() {
  let resolve
  const promise = new Promise(accept => { resolve = accept })
  return { promise, resolve }
}

async function routing(t, { engine, write = () => {}, deviceIds = ['usb', 'monitor'] } = {}) {
  const writes = []
  const states = []
  const media = { enumerateDevices: async () => deviceIds.map(deviceId => ({ deviceId, kind: 'audiooutput', label: deviceId })) }
  const decks = ['active', 'standby'].map(name => ({
    name,
    setSinkId: id => { writes.push([name, id]); return write(name, id) }
  }))
  const output = createAudioOutput({ media })
  t.after(output.subscribe(state => states.push(state)))
  t.after(output.bind({ decks, getEngine: () => engine?.(decks, writes), isPlaying: () => true }))
  await output.refresh()
  return { output, writes, states }
}

test('shared output routes both direct decks until their common Web Audio graph owns them', async t => {
  let attachment = 0
  const { output, writes, states } = await routing(t, { engine: (decks, calls) => ({
    graphReady: true,
    hasDeck: deck => decks.indexOf(deck) < attachment,
    setSharedOutput: id => calls.push(['context', id])
  }) })
  await output.configure({ deviceId: 'usb' })
  assert.deepEqual(writes.splice(0), [['active', 'usb'], ['standby', 'usb']])

  attachment = 1
  await output.apply()
  assert.deepEqual(writes.splice(0), [['standby', 'usb'], ['context', 'usb']])

  attachment = 2
  await output.configure({ deviceId: 'monitor' })
  assert.deepEqual(writes, [['context', 'monitor']])
  assert.equal(states.at(-1).outputId, 'monitor')
  assert.equal(states.at(-1).mode, 'shared')
})

test('a failed shared sink restores both decks, then an observed unplug avoids retrying the missing sink', async t => {
  let rejectStandby = true
  const deviceIds = ['usb', 'monitor']
  const { output, writes, states } = await routing(t, { deviceIds, write(name, id) {
    if (rejectStandby && name === 'standby' && id === 'usb') throw new Error('lost sink')
  } })
  await output.configure({ deviceId: 'usb' })
  assert.deepEqual(writes.splice(0), [['active', 'usb'], ['standby', 'usb'], ['active', ''], ['standby', '']])
  assert.equal(states.at(-1).outputId, '')
  assert.match(states.at(-1).error, /系统默认/)

  rejectStandby = false
  await output.apply()
  assert.equal(states.at(-1).outputId, 'usb')
  assert.equal(states.at(-1).error, '')
  writes.length = 0
  deviceIds.shift()
  await output.refresh()
  assert.deepEqual(writes, [['active', ''], ['standby', '']])
  assert.equal(states.at(-1).outputId, '')
  assert.equal(states.at(-1).busy, false)
})

test('pending routing cannot commit an obsolete selection and does not race the newest sink write', async t => {
  const firstEntered = deferred()
  const finishFirst = deferred()
  const { output, writes, states } = await routing(t, { write(name, id) {
    if (name === 'active' && id === 'usb') { firstEntered.resolve(); return finishFirst.promise }
  } })
  const previous = output.configure({ deviceId: 'usb' })
  await firstEntered.promise
  const superseded = output.configure({ deviceId: '' })
  const latest = output.configure({ deviceId: 'monitor' })
  assert.deepEqual(writes, [['active', 'usb'], ['standby', 'usb']])
  finishFirst.resolve()
  await Promise.all([previous, superseded, latest])
  assert.deepEqual(writes, [['active', 'usb'], ['standby', 'usb'], ['active', 'monitor'], ['standby', 'monitor']])
  assert.equal(states.some(state => state.outputId === 'usb'), false)
  assert.equal(states.at(-1).outputId, 'monitor')
})

function worklet(credits = 1) {
  let Processor
  const sent = []
  const reports = []
  const port = {
    postMessage: (message, transfer) => {
      assert.equal(transfer, undefined, 'Electron utility PCM uses structured clone')
      sent.push(structuredClone(message))
    },
    close() { this.closed = true }
  }
  const realm = {
    currentFrame: 0, sampleRate: 48000, Float32Array,
    AudioWorkletProcessor: class { constructor() { this.port = { postMessage: data => reports.push(data) } } },
    registerProcessor(name, implementation) { assert.equal(name, 'bk-audio-output'); Processor = implementation }
  }
  vm.runInNewContext(fs.readFileSync(path.join(root, 'public/audio-output-worklet.js'), 'utf8'), realm)
  const processor = new Processor()
  const control = data => processor.port.onmessage({ data })
  const receive = data => port.onmessage({ data })
  control({ type: 'connect', epoch: 0, port, credits })
  const render = (length, left, right) => {
    const channels = [new Float32Array(length).fill(left)]
    if (right !== undefined) channels.push(new Float32Array(length).fill(right))
    const outputs = [new Float32Array(length), new Float32Array(length)]
    assert.equal(processor.process([channels], [outputs]), true)
    assert.equal(outputs.every(channel => channel.every(sample => sample === 0)), true)
    realm.currentFrame += length
  }
  return { sent, reports, port, control, receive, render, realm }
}

test('the output worklet clones 512-frame planar stereo blocks and spends one credit per block', () => {
  const fixture = worklet()
  fixture.render(300, 1, -1)
  assert.equal(fixture.sent.length, 0)
  fixture.render(212, 2, -2)
  const [first] = fixture.sent
  assert.equal(first.sequence, 0)
  assert.equal(first.epoch, 0)
  assert.equal(first.pcm.byteLength, 512 * 2 * Float32Array.BYTES_PER_ELEMENT)
  const pcm = new Float32Array(first.pcm)
  assert.deepEqual(Array.from(pcm), [...Array(300).fill(1), ...Array(212).fill(2), ...Array(300).fill(-1), ...Array(212).fill(-2)])

  fixture.render(512, 3)
  assert.equal(fixture.sent.length, 1)
  fixture.receive({ type: 'credit', epoch: 0, renderedFrames: 512 })
  fixture.render(512, .5)
  assert.equal(fixture.sent.length, 2)
  assert.equal(fixture.sent[1].sequence, 1)
  assert.equal(new Float32Array(fixture.sent[1].pcm).every(value => value === .5), true)
})

test('flushing drops incomplete audio, rejects old credits and waits for acknowledgement before restarting sequence', () => {
  const fixture = worklet(2)
  fixture.render(768, .75)
  assert.equal(fixture.sent.length, 1)
  fixture.control({ type: 'flush', epoch: 1 })
  assert.deepEqual(fixture.sent[1], { type: 'flush', epoch: 1 })
  fixture.receive({ type: 'credit', epoch: 0, renderedFrames: 512 })
  fixture.receive({ type: 'flushed', epoch: 0, credits: 2 })
  fixture.receive({ type: 'credit', epoch: 1, renderedFrames: 0 })
  fixture.render(512, .25)
  assert.equal(fixture.sent.length, 2)

  fixture.receive({ type: 'flushed', epoch: 1, credits: 1 })
  fixture.render(256, .5)
  assert.equal(fixture.sent.length, 2)
  fixture.render(256, -.5)
  const next = fixture.sent[2]
  assert.equal(next.epoch, 1)
  assert.equal(next.sequence, 0)
  const pcm = new Float32Array(next.pcm)
  assert.equal(pcm[0], .5)
  assert.equal(pcm[256], -.5)
  assert.equal(pcm[512], .5)
  fixture.render(512, 1)
  assert.equal(fixture.sent.length, 3)
  fixture.control({ type: 'dispose' })
  assert.equal(fixture.port.closed, true)
})

test('the worklet watchdog ignores idle time after all credits return and still detects a lost acknowledgement', () => {
  const fixture = worklet()
  fixture.render(512, .5)
  fixture.receive({ type: 'credit', epoch: 0, renderedFrames: 512 })
  fixture.realm.currentFrame += fixture.realm.sampleRate
  fixture.render(512, .5)
  assert.equal(fixture.sent.length, 2)
  assert.equal(fixture.port.closed, undefined)

  fixture.realm.currentFrame += fixture.realm.sampleRate
  fixture.render(512, .5)
  assert.equal(fixture.sent.length, 2)
  assert.equal(fixture.port.closed, true)
  assert.equal(fixture.reports.at(-1).code, 'AUDIO_OUTPUT_TIMEOUT')
})

function pageBoundary() {
  const listeners = new Set()
  const page = {
    addEventListener(type, listener) { assert.equal(type, 'message'); listeners.add(listener) },
    removeEventListener(type, listener) { assert.equal(type, 'message'); listeners.delete(listener) },
    send(connectionId, port, source = page) {
      for (const listener of listeners) listener({ source, data: { type: 'bk-audio-output-port', connectionId }, ports: [port] })
    }
  }
  return { page, listeners }
}

test('native connection waits for matching renderer port and closes an untransferred port on cancellation', async () => {
  const { page, listeners } = pageBoundary()
  const metadata = deferred()
  const request = { connectionId: 'output-1', sampleRate: 48000 }
  const abort = new AbortController()
  const port = { close() { this.closed = true } }
  const result = connectNativeAudioOutput({ connectExclusive: () => metadata.promise }, page, request, abort.signal)
  let resolved = false
  void result.then(() => { resolved = true })
  page.send(request.connectionId, { close() {} }, {})
  page.send('other', { close() {} })
  page.send(request.connectionId, port)
  await Promise.resolve()
  assert.equal(resolved, false)
  metadata.resolve({ ...request, latencyFrames: 512, credits: 2 })
  assert.equal((await result).port, port)
  assert.equal(port.closed, undefined)
  assert.equal(listeners.size, 0)

  const canceled = new AbortController()
  const early = { close() { this.closed = true } }
  const other = connectNativeAudioOutput({ connectExclusive: () => metadata.promise }, page, request, canceled.signal)
  page.send(request.connectionId, early)
  canceled.abort()
  await assert.rejects(other, /已取消/)
  assert.equal(early.closed, true)
  assert.equal(listeners.size, 0)
})

async function nativePlayback({ disconnectError = false } = {}) {
  const { page } = pageBoundary()
  const calls = []
  const statuses = []
  const context = { sampleRate: 48000, destination: {}, audioWorklet: { addModule: async url => calls.push(['module', url]) },
    async setSinkId(device) { calls.push(['sink', device.type]) } }
  const master = { connect: () => calls.push(['master-connect']), disconnect: () => calls.push(['master-disconnect']) }
  const transferredPort = { close: () => calls.push(['transfer-close']) }
  let openedId
  const api = {
    async connectExclusive(request) {
      openedId = request.connectionId
      page.send(openedId, transferredPort)
      calls.push(['open', request.deviceId, request.exclusive])
      return { ...request, latencyFrames: 480, credits: 2 }
    },
    async releaseExclusive(id) { calls.push(['release', id]) }
  }
  class WorkletNode {
    constructor() {
      this.port = { postMessage(message, transfer) {
        calls.push([message.type, message.epoch])
        if (message.type === 'connect') assert.equal(transfer[0], transferredPort)
      } }
    }
    connect(destination) { assert.equal(destination, context.destination); calls.push(['connected']) }
    disconnect() {
      calls.push(['disconnected'])
      if (disconnectError) throw new Error('graph already disconnected')
    }
  }
  const output = createNativeAudioOutput({ api, page, getContext: () => context, getMaster: () => master,
    AudioWorkletNodeClass: WorkletNode, workletUrl: 'output-worklet.js', setSharedOutput: id => calls.push(['shared', id]) })
  output.transport(true)
  await output.configure({ deviceId: 'native-usb', sharedDeviceId: 'system-usb', exclusive: true, onStatus: value => statuses.push(value) })
  return { output, calls, statuses, openedId }
}

test('native output hands its port to the graph, flushes and restores shared routing after release', async () => {
  const { output, calls, statuses, openedId } = await nativePlayback()
  assert.deepEqual(calls.slice(0, 6), [['module', 'output-worklet.js'], ['sink', 'none'], ['open', 'native-usb', true], ['connect', 0], ['master-connect'], ['connected']])
  assert.equal(output.latency, .01)
  assert.equal(statuses.at(-1).mode, 'exclusive')
  output.flush()
  await output.stop()
  assert.deepEqual(calls[6], ['flush', 1])
  assert.deepEqual(new Set(calls.slice(7, -2).map(([action]) => action)), new Set(['dispose', 'master-disconnect', 'disconnected']))
  assert.deepEqual(calls.slice(-2), [['release', openedId], ['shared', 'system-usb']])
  assert.equal(output.latency, 0)
})

test('native release and shared output restoration continue when the local graph cannot disconnect', async () => {
  const { output, calls, openedId } = await nativePlayback({ disconnectError: true })
  await output.stop()
  assert.deepEqual(calls.slice(-2), [['release', openedId], ['shared', 'system-usb']])
  assert.equal(output.latency, 0)
})
