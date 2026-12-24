import { logger } from './logger.js'

let connectionSequence = 0
const CONNECTION_TIMEOUT = 5000

/** A connection needs both native format negotiation and its one-use worklet port. */
export function connectNativeAudioOutput(api, page, request, signal) {
  return new Promise((resolve, reject) => {
    let metadata
    let port
    let finished = false
    const finish = error => {
      if (finished) return
      if (!error && (!metadata || !port)) return
      finished = true
      clearTimeout(timer)
      page.removeEventListener('message', receive)
      signal.removeEventListener('abort', cancel)
      if (error) { port?.close?.(); reject(error) }
      else resolve({ ...metadata, port })
    }
    const receive = event => {
      if (event.source !== page || event.data?.type !== 'bk-audio-output-port' || event.data.connectionId !== request.connectionId) return
      const ports = event.ports || []
      if (ports.length !== 1 || port) {
        ports.forEach(item => item.close?.())
        finish(new Error('音频设备连接返回了无效通道'))
        return
      }
      port = ports[0]
      finish()
    }
    const cancel = () => finish(new Error('音频设备连接已取消'))
    const timer = setTimeout(() => finish(new Error('音频设备连接超时')), CONNECTION_TIMEOUT)
    page.addEventListener('message', receive)
    signal.addEventListener('abort', cancel, { once: true })
    if (signal.aborted) { cancel(); return }
    Promise.resolve().then(() => api.connectExclusive(request)).then(result => {
      if (result?.connectionId !== request.connectionId || !Number.isFinite(result.latencyFrames) ||
          !Number.isSafeInteger(result.credits) || result.credits <= 0 || result.credits > 32 || result.sampleRate !== request.sampleRate) {
        finish(new Error(result?.error?.message || result?.error || '无法打开音频设备'))
        return
      }
      metadata = result
      finish()
    }, finish)
  })
}

/** Keep Chromium's graph running on a silent sink while native output owns the physical device. */
export function createNativeAudioOutput({ api, page, AudioWorkletNodeClass, workletUrl, getContext, getMaster, setSharedOutput }) {
  let configuration = null
  let wantsAudio = false
  let connection = null
  let pending = Promise.resolve()
  let revision = 0
  let failed = false
  let failureMessage = ''
  let latency = 0
  let readyContext = null
  let seekEpoch = 0
  let closing = false
  let drainTimer

  async function release(active) {
    if (!active) return
    try {
      active.abort.abort()
      active.unsubscribe?.()
      active.untransferredPort?.close?.()
      if (active.node) {
        try { getMaster()?.disconnect(active.node) } catch (error) {
          logger.trace('AudioOutput', '原生输出采样节点已断开', { name: error?.name })
        }
        try { active.node.port.postMessage({ type: 'dispose' }) } finally {
          try { active.node.disconnect() } finally { active.node.port.close?.() }
        }
      }
    } catch (error) {
      logger.trace('AudioOutput', '清理原生输出 Worklet 时通道已断开', { name: error?.name })
    }
    try { await api.releaseExclusive(active.id) } catch (error) {
      logger.warn('AudioOutput', '关闭原生播放设备失败', { name: error?.name, code: error?.code })
    }
  }

  /** Serial transitions make a late connection safe even after pause, a new selection or disposal. */
  function transition() {
    const request = ++revision
    connection?.abort.abort()
    pending = pending.then(async () => {
      if (request !== revision) return
      const previous = connection
      connection = null
      latency = 0
      const settings = configuration
      const context = getContext()
      await release(previous)
      if (request !== revision) return
      if (!settings || !wantsAudio || failed || closing) {
        if (previous) await setSharedOutput(settings?.sharedDeviceId ?? previous.sharedDeviceId)
        settings?.onStatus({ mode: 'shared', active: false, busy: false, error: failed ? failureMessage : '' })
        return
      }

      const id = `output-${Date.now()}-${++connectionSequence}`
      const active = { id, abort: new AbortController(), sharedDeviceId: settings.sharedDeviceId, node: null }
      connection = active
      try {
        if (!api || !context?.setSinkId || !AudioWorkletNodeClass) throw new Error('当前环境无法连接原生输出')
        settings.onStatus({ mode: 'shared', active: false, busy: true })
        if (readyContext !== context) {
          await context.audioWorklet.addModule(workletUrl)
          readyContext = context
        }
        if (request !== revision) return
        await context.setSinkId({ type: 'none' })
        if (request !== revision) return
        const result = await connectNativeAudioOutput(api, page, { connectionId: id,
          deviceId: settings.deviceId, sampleRate: context.sampleRate, exclusive: settings.exclusive }, active.abort.signal)
        if (request !== revision) { result.port.close(); return }
        active.untransferredPort = result.port

        const node = new AudioWorkletNodeClass(context, 'bk-audio-output', { numberOfInputs: 1, numberOfOutputs: 1,
          outputChannelCount: [2], channelCount: 2, channelCountMode: 'explicit', channelInterpretation: 'speakers' })
        active.node = node
        const handleError = error => {
          if (request !== revision || failed) return
          failed = true
          failureMessage = '所选设备不可用，已恢复共享输出。'
          logger.warn('AudioOutput', '原生音频输出中断，恢复共享输出', { code: error?.code, name: error?.name })
          void transition()
        }
        active.unsubscribe = api.onFailure?.(error => { if (error?.connectionId === id) handleError(error) })
        node.onprocessorerror = handleError
        node.port.onmessage = ({ data }) => {
          if (request !== revision) return
          if (data?.type === 'error') handleError(data)
          if (data?.type === 'latency' && Number.isFinite(data.frames)) {
            latency = Math.max(0, Math.min(0.5, data.frames / context.sampleRate))
          }
        }
        latency = Math.max(0, Math.min(0.5, result.latencyFrames / context.sampleRate))
        seekEpoch = 0
        node.port.postMessage({ type: 'connect', port: result.port, credits: result.credits, epoch: seekEpoch }, [result.port])
        active.untransferredPort = null
        getMaster().connect(node)
        node.connect(context.destination)
        settings.onStatus({ mode: result.exclusive ? 'exclusive' : 'shared', active: true, busy: false })
      } catch (error) {
        if (request !== revision) return
        connection = null
        failed = true
        latency = 0
        await release(active)
        await setSharedOutput(settings.sharedDeviceId)
        logger.warn('AudioOutput', '无法打开原生播放设备，恢复共享输出', { name: error?.name, code: error?.code })
        if (request === revision) settings.onStatus({ mode: 'shared', active: false, busy: false,
          error: settings.exclusive ? '无法独占所选设备，已恢复共享输出。' : '所选设备不可用，已恢复系统默认输出。' })
      }
    }).catch(error => {
      logger.warn('AudioOutput', '无法恢复系统音频输出', { name: error?.name, code: error?.code })
      if (request === revision) configuration?.onStatus({ mode: 'unavailable', active: false, busy: false,
        error: '音频输出不可用，请检查设备连接。' })
    })
    return pending
  }

  return {
    configure(value) { configuration = value; failed = false; return transition() },
    transport(value) {
      clearTimeout(drainTimer)
      if (wantsAudio === value) return
      wantsAudio = value
      if (!value) failed = false
      if (configuration) void transition()
    },
    finish() {
      if (!wantsAudio || !configuration) return
      clearTimeout(drainTimer)
      drainTimer = setTimeout(() => this.transport(false), (latency + 0.025) * 1000)
    },
    flush() { connection?.node?.port.postMessage({ type: 'flush', epoch: ++seekEpoch }) },
    stop() {
      clearTimeout(drainTimer)
      if (!configuration && !connection) return pending
      configuration = null
      return transition()
    },
    close() { closing = true; return this.stop() },
    get latency() { return latency }
  }
}
