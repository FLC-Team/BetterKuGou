const { spawn } = require('node:child_process')
const { encodeFrame, createFrameDecoder } = require('./audioEffectsProtocol.cjs')

const BLOCK_BYTES = 512 * 2 * Float32Array.BYTES_PER_ELEMENT
const MAX_CREDITS = 24
const OPEN_TIMEOUT_MS = 4500
const STOP_TIMEOUT_MS = 1000
const NATIVE_ERRORS = {
  DEVICE_IN_USE: '输出设备正被其他应用占用。',
  DEVICE_UNAVAILABLE: '所选输出设备已断开或不可用。',
  EXCLUSIVE_DISABLED: '此设备的 Windows 设置禁止独占访问。',
  UNSUPPORTED_FORMAT: '所选设备在当前采样率下无法以独占模式播放。',
  OUTPUT_TIMEOUT: '音频输出未及时响应。'
}

function windowsOutputError(header) {
  const code = Object.hasOwn(NATIVE_ERRORS, header.code) ? header.code : 'OUTPUT_FAILED'
  return { code, message: NATIVE_ERRORS[code] || 'Windows 音频输出出现故障。',
    detail: typeof header.message === 'string' ? header.message.slice(0, 200) : undefined,
    hresult: Number.isInteger(header.hresult) ? header.hresult : undefined }
}

function epochNumber(value) {
  return Number.isInteger(value) && value >= 0 && value <= 0xffffffff
}

/** Validate PCM and bound each direction independently of the worklet's own credit counter. */
function createAudioOutputWorker({ send, nativePath, spawnNative = spawn }) {
  let active = null
  let closing = Promise.resolve()
  const lists = new Set()

  function launch(command, onFrame, onError) {
    const child = spawnNative(nativePath, [command], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
    const decode = createFrameDecoder(onFrame)
    const exited = new Promise(resolve => child.once('close', resolve))
    child.stdout.on('data', chunk => {
      try { decode(chunk) } catch (error) { onError(windowsOutputError(error)) }
    })
    for (const target of [child, child.stdout, child.stdin]) {
      target.on('error', error => onError(windowsOutputError(error)))
    }
    return { child, exited }
  }

  function disconnect(session) {
    if (session.closed) return session.stopping || Promise.resolve()
    session.closed = true
    clearTimeout(session.timer)
    if (active === session) active = null
    session.port?.close()
    const child = session.native?.child
    if (!child) return Promise.resolve()
    if (!child.stdin.destroyed) child.stdin.end()
    const forceStop = setTimeout(() => { child.kill() }, STOP_TIMEOUT_MS)
    session.stopping = session.native.exited.finally(() => clearTimeout(forceStop))
    closing = session.stopping
    return session.stopping
  }

  function failed(session, error) {
    if (session.closed) return
    if (session.ready) {
      session.port.postMessage({ type: 'error', ...error })
      send({ type: 'failure', connectionId: session.connectionId, error })
    } else {
      send({ requestId: session.requestId, error })
    }
    void disconnect(session)
  }

  function write(session, header, pcm) {
    const input = session.native.child.stdin
    if (input.destroyed || input.writableLength >= (BLOCK_BYTES + 256) * MAX_CREDITS) {
      failed(session, windowsOutputError({ message: 'Native audio output pipe is unavailable or full' }))
      return
    }
    input.write(encodeFrame(header, pcm))
  }

  function handlePort(session, data) {
    if (session.closed || !session.ready || !data || !epochNumber(data.epoch)) return
    if (data.type === 'flush' && data.epoch > session.epoch) {
      session.epoch = data.epoch
      session.sequences.clear()
      session.waitingForFlush = true
      write(session, { type: 'flush', epoch: data.epoch })
      return
    }
    if (data.type !== 'pcm' || session.waitingForFlush || data.epoch !== session.epoch ||
        !epochNumber(data.sequence) || session.sequences.has(data.sequence)) return
    if (!(data.pcm instanceof Float32Array) || data.pcm.byteLength !== BLOCK_BYTES ||
        session.sequences.size >= session.credits) {
      failed(session, windowsOutputError({ message: 'Invalid audio frame or exhausted output credits' }))
      return
    }
    session.sequences.add(data.sequence)
    write(session, { type: 'pcm', epoch: data.epoch, sequence: data.sequence }, data.pcm)
  }

  function handleNative(session, header) {
    if (session.closed) return
    if (header.type === 'error') {
      failed(session, windowsOutputError(header))
      return
    }
    if (header.type === 'ready' && !session.ready) {
      if (header.sampleRate !== session.sampleRate || header.exclusive !== session.exclusive ||
          !Number.isInteger(header.latencyFrames) || header.latencyFrames <= 0 ||
          !Number.isInteger(header.credits) || header.credits < 1 || header.credits > MAX_CREDITS) {
        failed(session, windowsOutputError({ message: 'Invalid native output handshake' }))
        return
      }
      clearTimeout(session.timer)
      session.ready = true
      session.credits = header.credits
      send({ requestId: session.requestId, result: { connectionId: session.connectionId, deviceId: session.deviceId,
        sampleRate: session.sampleRate, exclusive: session.exclusive, latencyFrames: header.latencyFrames, credits: session.credits } })
      return
    }
    if (!session.ready || header.epoch !== session.epoch) return
    if (header.type === 'flushed' && session.waitingForFlush) {
      session.waitingForFlush = false
      session.port.postMessage({ type: 'flushed', epoch: session.epoch, credits: session.credits })
      return
    }
    if (session.waitingForFlush || !Number.isSafeInteger(header.renderedFrames) || header.renderedFrames < 0 ||
        !Number.isSafeInteger(header.queuedFrames) || header.queuedFrames < 0) return
    if (header.type === 'clock' || (header.type === 'credit' && session.sequences.delete(header.sequence))) {
      session.port.postMessage({ type: header.type, epoch: session.epoch, sequence: header.sequence,
        renderedFrames: header.renderedFrames, queuedFrames: header.queuedFrames })
    }
  }

  function listDevices(requestId) {
    let complete = false
    let timer
    let native
    const finish = (result, error) => {
      if (complete) return
      complete = true
      clearTimeout(timer)
      if (native) {
        lists.delete(native.child)
        if (error) native.child.kill()
      }
      send({ requestId, result, error })
    }
    try {
      native = launch('--list', header => {
        if (header.type === 'devices' && Array.isArray(header.devices)) {
          const devices = header.devices.filter(entry => typeof entry?.id === 'string' && entry.id.length > 0 &&
            entry.id.length <= 1024 && typeof entry.label === 'string').slice(0, 128)
            .map(entry => ({ id: entry.id, label: entry.label.slice(0, 1024) }))
          finish({ supported: true, devices })
        } else if (header.type === 'error') finish(null, windowsOutputError(header))
      }, error => finish(null, error))
      lists.add(native.child)
      native.child.stdin.end()
      timer = setTimeout(() => finish(null, windowsOutputError({ code: 'OUTPUT_TIMEOUT' })), OPEN_TIMEOUT_MS)
      void native.exited.then(() => finish(null, windowsOutputError({ message: 'Device enumeration ended without a result' })))
    } catch (error) { finish(null, windowsOutputError(error)) }
  }

  function open(message, port) {
    if (!port || active) {
      port?.close()
      send({ requestId: message.requestId, error: windowsOutputError({ code: 'DEVICE_IN_USE' }) })
      return
    }
    const session = { ...message.options, requestId: message.requestId, port, epoch: 0, sequences: new Set(), closed: false, ready: false }
    active = session
    try {
      session.native = launch('--stream', header => handleNative(session, header), error => failed(session, error))
      session.timer = setTimeout(() => failed(session, windowsOutputError({ code: 'OUTPUT_TIMEOUT' })), OPEN_TIMEOUT_MS)
      void session.native.exited.then(() => failed(session, windowsOutputError({ message: 'Native audio output exited' })))
      port.on('message', event => handlePort(session, event.data))
      port.on('close', () => {
        if (session.ready) void disconnect(session)
        else failed(session, windowsOutputError({ message: 'Output connection closed before initialization' }))
      })
      port.start()
      write(session, { type: 'open', deviceId: session.deviceId, sampleRate: session.sampleRate, exclusive: session.exclusive })
    } catch (error) { failed(session, windowsOutputError(error)) }
  }

  return {
    async handle(message, ports) {
      if (message?.type === 'list') return listDevices(message.requestId)
      if (message?.type === 'open') {
        await closing
        return open(message, ports?.[0])
      }
      if (message?.type === 'release') {
        // Close the device before confirming so a replacement can open the same endpoint.
        const session = active
        if (session?.connectionId === message.connectionId) {
          if (!session.ready) send({ requestId: session.requestId, error: windowsOutputError({ message: 'Output selection was superseded' }) })
          await disconnect(session)
        } else await closing
        send({ requestId: message.requestId, result: { ok: true } })
      }
    },
    async stop() {
      for (const child of lists) child.kill()
      await (active ? disconnect(active) : closing)
    }
  }
}

if (process.parentPort) {
  const worker = createAudioOutputWorker({ nativePath: process.argv.at(-1), send: message => process.parentPort.postMessage(message) })
  process.parentPort.on('message', event => {
    void worker.handle(event.data, event.ports).catch(error => {
      process.parentPort.postMessage({ requestId: event.data?.requestId, error: windowsOutputError(error) })
    })
  })
  process.parentPort.on('close', () => { void worker.stop().finally(() => process.exit(0)) })
}

module.exports = { createAudioOutputWorker }
