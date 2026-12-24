const fs = require('node:fs')
const path = require('node:path')

const REQUEST_TIMEOUT_MS = 6000

function connectionId(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(value)
}

/** Only the trusted main frame can enumerate Windows output devices or take ownership of a PCM stream. */
function createAudioOutputIntegration({ app, ipcMain, utilityProcess, MessageChannelMain, getMainWindow,
  isMainWindowSender, isQuitting, logger, platform = process.platform, arch = process.arch }) {
  const resourceDirectory = app.isPackaged ? path.join(process.resourcesPath, 'audio-effects') : null
  const nativeDirectory = resourceDirectory ? path.join(resourceDirectory, `${platform}-${arch}`)
    : path.join(app.getAppPath(), 'native', 'audio-effects', 'bin', `${platform}-${arch}`)
  const nativePath = path.join(nativeDirectory, 'bk-audio-output.exe')
  const workerPath = resourceDirectory ? path.join(resourceDirectory, 'audioOutputWorker.cjs')
    : path.join(app.getAppPath(), 'electron', 'services', 'audioOutputWorker.cjs')
  const supported = () => platform === 'win32' && utilityProcess?.fork && MessageChannelMain &&
    fs.existsSync(nativePath) && fs.existsSync(workerPath)
  const unavailable = '当前构建不支持 Windows 原生音频输出。'
  const superseded = '音频设备选择已取消，请重试。'
  let worker = null
  let stopped = false
  let generation = 0
  let nextRequestId = 0
  let requested = null
  let connected = null
  let queue = Promise.resolve()
  const pending = new Map()
  const channels = []

  function reportFailure(id, failure) {
    logger.warn('audio-output', 'Windows 原生输出已断开', {
      code: failure.code, operation: failure.detail, hresult: failure.hresult
    })
    const window = getMainWindow()
    if (!isQuitting() && window && !window.isDestroyed()) {
      window.webContents.send('audio-output:failure', { connectionId: id, code: failure.code, message: failure.message })
    }
  }

  function loseWorker(previous, failure) {
    if (worker !== previous) return
    worker = null
    for (const request of pending.values()) {
      clearTimeout(request.timer)
      request.reject(new Error(failure.message))
    }
    pending.clear()
    if (connected) reportFailure(connected, failure)
    connected = null
    previous.kill()
  }

  function startWorker() {
    if (worker) return worker
    const child = utilityProcess.fork(workerPath, [nativePath], { serviceName: 'BetterKuGou Windows Audio Output', stdio: 'pipe' })
    worker = child
    child.on('message', message => {
      if (worker !== child) return
      if (message?.type === 'failure' && message.connectionId === connected) {
        reportFailure(connected, message.error)
        connected = null
        return
      }
      const request = pending.get(message?.requestId)
      if (!request) return
      pending.delete(message.requestId)
      clearTimeout(request.timer)
      if (message.error) {
        logger.warn('audio-output', 'Windows 音频输出操作失败', { code: message.error.code,
          operation: message.error.detail, hresult: message.error.hresult })
        request.reject(new Error(message.error.message))
      } else request.resolve(message.result)
    })
    child.on('exit', () => loseWorker(child, { code: 'OUTPUT_FAILED', message: 'Windows 音频输出进程已退出。' }))
    child.on('error', error => loseWorker(child, { code: 'OUTPUT_FAILED', message: '无法启动 Windows 音频输出进程。',
      detail: error?.message }))
    // Utility diagnostics remain local, and pipes must be drained even when no output is expected.
    child.stdout?.resume()
    child.stderr?.resume()
    return child
  }

  function call(type, details = {}, ports = []) {
    return new Promise((resolve, reject) => {
      const child = startWorker()
      const requestId = ++nextRequestId
      const timer = setTimeout(() => loseWorker(child, { code: 'OUTPUT_TIMEOUT', message: 'Windows 音频输出未响应。' }),
        REQUEST_TIMEOUT_MS)
      pending.set(requestId, { resolve, reject, timer })
      try { child.postMessage({ type, requestId, ...details }, ports) }
      catch (error) {
        clearTimeout(timer)
        pending.delete(requestId)
        reject(error)
      }
    })
  }

  function serialize(task) {
    const result = queue.then(task)
    queue = result.catch(() => {})
    return result
  }

  async function release(id) {
    if (!id || connected !== id) return
    connected = null
    if (worker) await call('release', { connectionId: id })
  }

  function register(operation, action) {
    const channel = `audio-output:${operation}`
    ipcMain.handle(channel, (event, value) => {
      if (stopped || isQuitting() || !isMainWindowSender(event)) throw new Error('此窗口不能操作音频输出')
      return action(value, event)
    })
    channels.push(channel)
  }

  register('listDevices', async () => {
    if (!supported()) return { supported: false, devices: [] }
    try { return await call('list') }
    catch (error) { return { supported: true, devices: [], error: error.message } }
  })

  register('connectExclusive', (options, event) => {
    if (!supported()) throw new Error(unavailable)
    const id = options?.connectionId
    if (!connectionId(id) || id === connected || id === requested ||
        typeof options.deviceId !== 'string' || Buffer.byteLength(options.deviceId, 'utf8') > 1024 ||
        options.deviceId.includes('\0') || !Number.isInteger(options.sampleRate) ||
        options.sampleRate < 8000 || options.sampleRate > 384000 ||
        (options.exclusive !== undefined && typeof options.exclusive !== 'boolean')) throw new Error('音频输出参数无效')
    const epoch = ++generation
    requested = id
    const valid = () => !stopped && !isQuitting() && epoch === generation && isMainWindowSender(event)
    return serialize(async () => {
      if (!valid()) throw new Error(superseded)
      await release(connected)
      if (!valid()) throw new Error(superseded)
      const { port1, port2 } = new MessageChannelMain()
      connected = id
      try {
        const result = await call('open', { options: { connectionId: id, deviceId: options.deviceId,
          sampleRate: options.sampleRate, exclusive: options.exclusive !== false } }, [port1])
        if (!valid() || connected !== id) throw new Error(superseded)
        event.sender.postMessage('audio-output:port', { connectionId: id }, [port2])
        return result
      } catch (error) {
        port1.close()
        port2.close()
        try { await release(id) } catch (failure) { logger.warn('audio-output', '释放未完成的音频连接失败', failure) }
        throw error
      }
    }).finally(() => { if (requested === id) requested = null })
  })

  register('releaseExclusive', id => {
    if (!connectionId(id)) throw new Error('音频连接标识无效')
    if (requested === id) { ++generation; requested = null }
    return serialize(async () => { await release(id); return { ok: true } })
  })

  const reset = () => {
    ++generation
    requested = null
    return serialize(() => release(connected))
  }
  return {
    reset,
    async stop() {
      stopped = true
      try { await reset() }
      finally {
        for (const channel of channels) ipcMain.removeHandler(channel)
        if (worker) loseWorker(worker, { code: 'OUTPUT_STOPPED', message: 'Windows 音频输出已关闭。' })
      }
    }
  }
}

module.exports = { createAudioOutputIntegration }
