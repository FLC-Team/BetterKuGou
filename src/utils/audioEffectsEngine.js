import { createNativeAudioOutput } from './nativeAudioOutput.js'
import { createAudioVisualizerTap } from './audioVisualizerAnalysis.js'

const BLOCK_FRAMES = 512
const PORT_TIMEOUT_MS = 10000
const BUFFER_OPTIONS_MS = [64, 128, 256, 512]
const OUTPUT_FADE_SECONDS = 0.005
let connectionSequence = 0

/** Transfer the one-use audio capability without exposing Electron IPC to the page. */
export function connectAudioEffectsPort(api, page = globalThis.window, timeout = PORT_TIMEOUT_MS, signal) {
  if (!api?.connectAudio || !page?.addEventListener) return Promise.reject(new Error('当前环境不支持音频插件连接'))
  const connectionId = `audio-${Date.now()}-${++connectionSequence}`
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (port, error) => {
      if (settled) { port?.close?.(); return }
      settled = true
      clearTimeout(timer)
      page.removeEventListener('message', receive)
      signal?.removeEventListener('abort', aborted)
      if (error) reject(error)
      else resolve(port)
    }
    const receive = event => {
      if (event.source !== page || event.data?.type !== 'bk-audio-effects-port' || event.data.connectionId !== connectionId) return
      const ports = event.ports || []
      if (ports.length !== 1) {
        ports.forEach(port => port.close?.())
        finish(null, new Error('音频插件连接返回了无效通道'))
        return
      }
      finish(ports[0])
    }
    const aborted = () => finish(null, new Error('音频插件连接已取消'))
    const timer = setTimeout(() => finish(null, new Error('音频插件连接超时，请重试')), timeout)
    page.addEventListener('message', receive)
    signal?.addEventListener('abort', aborted, { once: true })
    if (signal?.aborted) { aborted(); return }
    Promise.resolve().then(() => api.connectAudio(connectionId)).then(result => {
      if (result?.ok === false || result?.error) finish(null, new Error(result.error?.message || result.error || '音频插件连接失败'))
    }, error => finish(null, error))
  })
}

function bounded(value, fallback = 0) {
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : fallback
}

/**
 * Own one WebAudio graph. Call attach only for CORS-authorized media, before play.
 * The player continues owning source selection and media transactions; this module
 * owns deck gains, post-effect volume and the audible clock, never a second queue.
 */
export function createAudioEffectsEngine({ api = globalThis.window?.electronAPI?.audioEffects, onStatus = () => {}, onTempo = () => {},
  onPresentation = () => {}, bufferMs = 128, AudioContextClass = globalThis.AudioContext || globalThis.webkitAudioContext,
  AudioWorkletNodeClass = globalThis.AudioWorkletNode, page = globalThis.window, nativeEffects = true,
  workletUrl = new URL('audio-effects-worklet.js', globalThis.document?.baseURI || 'http://localhost/').href,
  outputWorkletUrl = new URL('audio-output-worklet.js', globalThis.document?.baseURI || 'http://localhost/').href } = {}) {
  const decks = new Map()
  const sources = new WeakMap()
  let context = null
  let worklet = null
  let mix = null
  let dryOutput = null
  let wetOutput = null
  let output = null
  let master = null
  let beatTap = null
  let beatSample = null
  let visualizerTap = null
  let visualizerMode = null
  let initialized = null
  let disposed = false
  let desiredEnabled = false
  let feedingEffects = false
  let desiredBufferMs = BUFFER_OPTIONS_MS.includes(bufferMs) ? bufferMs : 128
  let volume = 1
  let muted = false
  let activeAudio = null
  let activeTrackId = ''
  let activeTrackToken = 0
  let presentationEpoch = 0
  let playing = false
  let draining = false
  let presentation = null
  let unsubscribe = null
  let graphFailed = false
  let automaticTempo = true
  let connectedGeneration = null
  let reconnecting = null
  let attemptedGeneration = null
  let statusRevision = -1
  const initializationAbort = typeof globalThis.AbortController === 'function' ? new globalThis.AbortController() : null
  let status = { ready: false, enabled: false, latencySamples: 0, sampleRate: 0 }

  async function setSharedOutput(deviceId) {
    if (typeof context?.setSinkId !== 'function') {
      if (deviceId) throw new Error('当前音频图无法指定输出设备')
      return
    }
    if (context.sinkId !== deviceId) await context.setSinkId(deviceId)
  }

  const nativeOutput = page?.electronAPI?.audioOutput?.connectExclusive ? createNativeAudioOutput({
    api: page.electronAPI.audioOutput, page, AudioWorkletNodeClass, workletUrl: outputWorkletUrl,
    getContext: () => context, getMaster: () => master, setSharedOutput
  }) : null
  const actualPosition = position => Math.max(0, position - (nativeOutput?.latency || 0))

  const emitStatus = patch => { status = { ...status, ...patch }; onStatus({ ...status }) }
  const send = message => { if (!disposed && worklet) worklet.port.postMessage(message) }
  const gainValue = (node, value, instant = false) => {
    if (!node || !context) return
    node.gain.cancelScheduledValues(context.currentTime)
    if (instant || !node.gain.setTargetAtTime) node.gain.setValueAtTime(value, context.currentTime)
    else node.gain.setTargetAtTime(value, context.currentTime, 0.005)
  }

  /** Keep the original signal on native Web Audio nodes while no effect is applied. */
  const routeOutput = (wet, instant = false) => {
    if (!context || !dryOutput || !wetOutput) return
    const now = context.currentTime
    for (const [node, value] of [[dryOutput, wet ? 0 : 1], [wetOutput, wet ? 1 : 0]]) {
      if (instant || !node.gain.cancelAndHoldAtTime || !node.gain.linearRampToValueAtTime) gainValue(node, value, true)
      else {
        node.gain.cancelAndHoldAtTime(now)
        node.gain.linearRampToValueAtTime(value, now + OUTPUT_FADE_SECONDS)
      }
    }
  }

  /** The Worklet's second input continues to receive BPM samples during dry playback. */
  const feedEffectsInput = enabled => {
    if (!mix || !worklet || feedingEffects === enabled) return
    if (enabled) mix.connect(worklet, 0, 0)
    else mix.disconnect(worklet, 0, 0)
    feedingEffects = enabled
  }

  /** Release the silent analysis branch without disturbing any audible connection. */
  const stopBackgroundBeat = () => {
    if (beatTap) beatTap.input.disconnect(beatTap.analyser)
    beatTap = null
    beatSample = null
  }

  const stopVisualizer = () => {
    visualizerTap?.close()
    visualizerTap = null
    visualizerMode = null
  }

  /** A failed worklet is permanently silent; the original signal already has a native output path. */
  const failGraph = error => {
    if (disposed || graphFailed) return
    graphFailed = true
    stopBackgroundBeat()
    routeOutput(false, !desiredEnabled)
    feedEffectsInput(false)
    worklet?.disconnect()
    presentation = null
    emitStatus({ ready: false, enabled: false, error: error?.message || String(error) })
    onPresentation(engine.getPresentedPlayback())
  }

  const handleStatus = value => {
    if (disposed || !value || typeof value !== 'object') return
    // The initial read can finish after a newer pushed snapshot. Worklet reports
    // use emitStatus directly and never participate in this service revision.
    if (Number.isSafeInteger(value.revision)) {
      if (value.revision < statusRevision) return
      statusRevision = value.revision
    }
    if (Object.hasOwn(value, 'appliedBufferMs') || Object.hasOwn(value, 'bufferMs')) {
      const requested = value.appliedBufferMs ?? value.bufferMs
      engine.setBufferMs(BUFFER_OPTIONS_MS.includes(requested) ? requested : 128)
    }
    if (value.type === 'tempo' || (value.tempo && typeof value.tempo === 'object') || Number.isFinite(value.bpm)) {
      const tempo = value.tempo || value
      if (!tempo.trackId || tempo.trackId === activeTrackId) {
        onTempo(tempo)
        const manual = Number.isFinite(tempo.manualBpm) ? tempo.manualBpm : null
        if (Object.prototype.hasOwnProperty.call(tempo, 'manualBpm')) automaticTempo = manual === null
        const bpm = manual || (Number.isFinite(tempo.bpm) ? tempo.bpm : 120)
        if (automaticTempo || manual) send({ type: 'tempo', bpm, automatic: manual === null })
      }
    }
    if (Number.isFinite(value.latencySamples)) send({ type: 'latency', samples: value.latencySamples })
    if (Number.isSafeInteger(value.tailSamples)) send({ type: 'tail', samples: value.tailSamples })
    // A host failure uses the worklet's aligned dry audio; it does not tear down the clock.
    if (value.error || value.state === 'failed') send({ type: 'host-state', available: false })
    if ((value.state === 'ready' || value.available === true || value.running === true) && !value.reconnectRequired && !reconnecting) send({ type: 'host-state', available: true })
    emitStatus({ ...value, bufferMs: desiredBufferMs })
    if (Number.isSafeInteger(value.audioConnectionGeneration)) {
      if (!value.reconnectRequired && !reconnecting) connectedGeneration = value.audioConnectionGeneration
      else if (value.reconnectRequired && value.running && value.audioConnectionGeneration !== connectedGeneration &&
        value.audioConnectionGeneration !== attemptedGeneration && !reconnecting && worklet) {
        const generation = value.audioConnectionGeneration
        attemptedGeneration = generation
        reconnecting = connectAudioEffectsPort(api, page, PORT_TIMEOUT_MS, initializationAbort?.signal).then(port => {
          if (disposed) { port.close(); return }
          worklet.port.postMessage({ type: 'connect', port }, [port])
          connectedGeneration = generation
          emitStatus({ ready: true, error: '' })
        }).catch(error => { if (!disposed) emitStatus({ error: '音频效果重新连接失败：' + error.message }) })
          .finally(() => { reconnecting = null })
      }
    }
  }

  const engine = {
    setSharedOutput,
    configureExclusiveOutput(value) { return nativeOutput?.configure(value) },
    stopExclusiveOutput() { return nativeOutput?.stop() },
    async init() {
      if (disposed) throw new Error('音频效果引擎已关闭')
      if (initialized) return initialized
      initialized = (async () => {
        if (!AudioContextClass || nativeEffects && !AudioWorkletNodeClass) throw new Error('当前环境不支持音频效果处理')
        context = new AudioContextClass({ latencyHint: 'playback' })
        if (nativeEffects) await context.audioWorklet.addModule(workletUrl)
        if (disposed) throw new Error('音频效果初始化已取消')
        mix = context.createGain()
        mix.channelCount = 2
        mix.channelCountMode = 'explicit'
        mix.channelInterpretation = 'speakers'
        dryOutput = context.createGain()
        wetOutput = context.createGain()
        output = context.createGain()
        master = context.createGain()
        mix.connect(dryOutput)
        dryOutput.connect(output)
        wetOutput.connect(output)
        output.connect(master)
        master.connect(context.destination)
        gainValue(master, muted ? 0 : volume, true)
        if (!nativeEffects) {
          routeOutput(false, true)
          emitStatus({ sampleRate: context.sampleRate })
          return engine
        }
        worklet = new AudioWorkletNodeClass(context, 'bk-audio-effects', {
          numberOfInputs: 2, numberOfOutputs: 1, outputChannelCount: [2],
          channelCount: 2, channelCountMode: 'explicit', channelInterpretation: 'speakers',
          processorOptions: { blockFrames: BLOCK_FRAMES, bufferMs: desiredBufferMs }
        })
        worklet.port.onmessage = event => {
          if (disposed) return
          const message = event.data
          if (message?.type === 'presentation') {
            if ((message.sourceTrackId ?? message.trackId) !== activeTrackId ||
                (message.sourceToken != null && message.sourceToken !== activeTrackToken) ||
                (message.epoch != null && message.epoch !== presentationEpoch)) return
            presentation = message
            const wasDraining = draining
            draining = message.draining === true
            if (activeAudio?.ended && wasDraining && !draining) nativeOutput?.finish()
            onPresentation({ ...message })
          } else if (message?.type === 'tempo') onTempo(message)
          else if (message?.type === 'status') {
            if (message.enabled === false && !desiredEnabled) feedEffectsInput(false)
            emitStatus(message)
          }
        }
        worklet.onprocessorerror = () => failGraph(new Error('音频处理器异常，已恢复原声播放'))
        feedEffectsInput(desiredEnabled)
        worklet.connect(wetOutput)
        routeOutput(desiredEnabled, true)
        const port = await connectAudioEffectsPort(api, page, PORT_TIMEOUT_MS, initializationAbort?.signal)
        if (disposed) { port.close(); throw new Error('音频效果初始化已取消') }
        // MessagePort must be transferred, not cloned.
        worklet.port.postMessage({ type: 'connect', port }, [port])
        send({ type: 'enabled', value: desiredEnabled, epoch: presentationEpoch })
        unsubscribe = api?.onStatus?.(handleStatus) || null
        emitStatus({ ready: !graphFailed, enabled: desiredEnabled && !graphFailed, bufferMs: desiredBufferMs, sampleRate: context.sampleRate })
        Promise.resolve(api?.getStatus?.()).then(handleStatus, error => emitStatus({ error: error.message }))
        return engine
      })().catch(async error => {
        if (!decks.size) {
          worklet?.disconnect()
          master?.disconnect()
          await context?.close?.().catch(() => {})
          context = null; worklet = null; mix = null; master = null
          dryOutput = null; wetOutput = null; output = null
          feedingEffects = false
          initialized = null
        }
        emitStatus({ ready: false, error: error.message })
        throw error
      })
      return initialized
    },

    /** Each element gets exactly one source node throughout this graph's lifetime. */
    async attach(audio) {
      if (!audio) throw new Error('缺少待连接的音频元素')
      await engine.init()
      if (disposed) throw new Error('音频效果引擎已关闭')
      if (decks.has(audio)) return decks.get(audio)
      if (audio.crossOrigin !== 'anonymous') throw new Error('音频源尚未完成跨域授权，无法启用音效')
      const previous = sources.get(audio)
      const gain = previous?.gain || context.createGain()
      gain.connect(mix)
      let source
      try { source = previous?.source || context.createMediaElementSource(audio) } catch (error) {
        gain.disconnect()
        throw error
      }
      const deck = { source, gain }
      sources.set(audio, deck)
      decks.set(audio, deck)
      try { source.connect(gain) } catch (error) {
        gain.disconnect()
        source.connect(output)
        failGraph(error)
        throw error
      }
      audio.volume = 1
      audio.muted = false
      gainValue(gain, 0, true)
      return deck
    },

    detach(audio) {
      const deck = decks.get(audio)
      if (!deck) return
      if (activeAudio === audio) engine.clearActiveTrack()
      deck.source.disconnect()
      deck.gain.disconnect()
      decks.delete(audio)
    },

    setDeckGain(audio, amount) {
      const deck = decks.get(audio)
      if (!deck) return false
      audio.volume = 1
      audio.muted = false
      gainValue(deck.gain, bounded(amount), true)
      return true
    },

    setMaster(nextVolume, nextMuted = false) {
      volume = bounded(nextVolume, volume)
      muted = nextMuted === true
      gainValue(master, muted ? 0 : volume)
    },

    /** Apply transport gain to both dry and wet playback before shared or exclusive output. */
    setPlaybackGain(value, rampMs = 0) {
      if (!output || !context) return false
      const { gain } = output
      const target = bounded(value)
      if (rampMs > 0) {
        if (context.state !== 'running' || !gain.linearRampToValueAtTime) return false
        gain.linearRampToValueAtTime(target, context.currentTime + rampMs / 1000)
      } else gainValue(output, target, true)
      return true
    },

    /** Commit a new track to the output, optionally dropping audio frozen by the outgoing pause. */
    setActiveTrack({ audio, trackId, position = audio?.currentTime || 0, playing: nextPlaying = false,
      continuous = false, resetBufferedAudio = false } = {}) {
      if (!audio) { engine.clearActiveTrack(); return true }
      if (!decks.has(audio)) return false
      if (worklet && activeAudio && activeAudio !== audio) {
        try { decks.get(activeAudio)?.source.disconnect(worklet, 0, 1) } catch { /* The old analysis tap may already be detached. */ }
      }
      const changed = resetBufferedAudio || continuous || activeAudio !== audio || activeTrackId !== String(trackId || '')
      if (resetBufferedAudio) {
        presentation = null
        presentationEpoch++
        beatSample = null
        nativeOutput?.flush()
      } else if (changed && activeAudio && !presentation) presentation = { trackId: activeTrackId, token: activeTrackToken,
        position: Math.max(0, Number(activeAudio.currentTime) || 0), contextTime: context?.currentTime || 0, advancing: false }
      if (worklet && activeAudio !== audio && !graphFailed) decks.get(audio).source.connect(worklet, 0, 1)
      activeAudio = audio
      activeTrackId = String(trackId || '')
      playing = nextPlaying === true
      draining = false
      nativeOutput?.transport(playing)
      if (changed) { activeTrackToken++; automaticTempo = true; stopVisualizer() }
      send({ type: 'track', trackId: activeTrackId, token: activeTrackToken,
        position: Math.max(0, Number(position) || 0), playing, changed, resetBufferedAudio, epoch: presentationEpoch })
      if (playing) context?.resume?.().catch(error => emitStatus({ error: error.message }))
      return true
    },

    clearActiveTrack() {
      if (worklet && activeAudio) {
        try { decks.get(activeAudio)?.source.disconnect(worklet, 0, 1) } catch { /* The deck can already be detached during stop. */ }
      }
      activeAudio = null; activeTrackId = ''; playing = false; draining = false; presentation = null; automaticTempo = true
      beatSample = null
      stopVisualizer()
      activeTrackToken++
      nativeOutput?.transport(false)
      send({ type: 'clear' })
    },

    /** Pause freezes the effects queue and lets already faded hardware frames finish. */
    transport({ playing: nextPlaying = playing, paused = !nextPlaying, seeking = false, ended = false,
      drainOutput = false, position = activeAudio?.currentTime || 0 } = {}) {
      if (!nextPlaying && playing && presentation) {
        presentation = { ...presentation, position: engine.getPresentedPlayback().position + (nativeOutput?.latency || 0),
          contextTime: context?.currentTime || 0, advancing: false }
      }
      playing = nextPlaying === true
      if (!playing || seeking) beatSample = null
      draining = !playing && ended === true && desiredEnabled && !graphFailed
      if (seeking) { presentation = null; presentationEpoch++; stopVisualizer() }
      if (seeking) nativeOutput?.flush()
      if ((ended && !draining) || (paused && drainOutput && !seeking)) nativeOutput?.finish()
      else nativeOutput?.transport(!paused || draining)
      send({ type: 'transport', playing, seeking: seeking === true, ended: ended === true,
        epoch: presentationEpoch, position: Math.max(0, Number(position) || 0) })
      if (playing) context?.resume?.().catch(error => emitStatus({ error: error.message }))
    },

    setEnabled(value) {
      const enabled = nativeEffects && value === true
      if (desiredEnabled === enabled) return
      desiredEnabled = enabled
      presentation = null
      presentationEpoch++
      if (!graphFailed) {
        if (enabled) feedEffectsInput(true)
        routeOutput(enabled)
        send({ type: 'enabled', value: enabled, epoch: presentationEpoch, position: activeAudio?.currentTime || 0,
          effectiveAt: !enabled && context ? context.currentTime + OUTPUT_FADE_SECONDS : undefined })
      }
      emitStatus({ enabled: desiredEnabled && !graphFailed })
      onPresentation(engine.getPresentedPlayback())
    },

    /** Change only the bridge budget; retain media sources, plugin state and the last presented clock until its acknowledgement. */
    setBufferMs(value) {
      if (!BUFFER_OPTIONS_MS.includes(value) || disposed) return false
      if (value === desiredBufferMs) return true
      desiredBufferMs = value
      presentationEpoch++
      send({ type: 'buffer', bufferMs: value, epoch: presentationEpoch })
      emitStatus({ bufferMs: value })
      return true
    },

    setTempo(value) {
      automaticTempo = value?.automatic !== false
      send({ type: 'tempo', bpm: Number.isFinite(value?.bpm) ? value.bpm : null,
        automatic: automaticTempo })
    },

    getPresentationTime(audio, rawTime = audio?.currentTime || 0) {
      const raw = Math.max(0, Number(rawTime) || 0)
      if (audio !== activeAudio) return raw
      if (!desiredEnabled || graphFailed || !presentation ||
        presentation.token != null && presentation.token !== activeTrackToken) return actualPosition(raw)
      return Math.max(0, Math.min(raw, engine.getPresentedPlayback().position))
    },

    /** Follow bass attacks in the presented mix, before user volume or mute. Called only by the visible animation. */
    readBackgroundBeat() {
      if (disposed || !playing || !activeAudio || !context?.createAnalyser) return 0
      if (!beatTap) {
        const input = output
        if (!input) return 0
        const analyser = context.createAnalyser()
        // Keep about 20 Hz per bin even with high sample-rate devices.
        analyser.fftSize = Math.max(2048, 2 ** Math.ceil(Math.log2(context.sampleRate / 24)))
        analyser.smoothingTimeConstant = 0
        input.connect(analyser)
        const binWidth = context.sampleRate / analyser.fftSize
        beatTap = { input, analyser, spectrum: new Float32Array(analyser.frequencyBinCount),
          firstBin: Math.ceil(42 / binWidth), lastBin: Math.floor(150 / binWidth) }
      }

      const time = context.currentTime
      if (beatSample?.time === time) return beatSample.pulse
      const { analyser, spectrum, firstBin, lastBin } = beatTap
      analyser.getFloatFrequencyData(spectrum)
      let power = 0
      for (let bin = firstBin; bin <= lastBin; bin++) power += 10 ** (spectrum[bin] / 10)
      const energy = Math.sqrt(power / (lastBin - firstBin + 1))
      const previous = beatSample
      if (!previous || time - previous.time > 0.3) {
        beatSample = { time, energy, baseline: energy, lastBeat: -Infinity, pulse: 0 }
        return 0
      }

      const elapsed = time - previous.time
      const attack = Math.min(energy - previous.energy, energy - previous.baseline)
      const baseline = energy + (previous.baseline - energy) * Math.exp(-elapsed / 0.38)
      let pulse = previous.pulse * Math.exp(-elapsed / 0.15)
      let lastBeat = previous.lastBeat
      if (time - lastBeat >= 0.13 && attack > Math.max(0.0025, previous.baseline * 0.24)) {
        pulse = Math.max(pulse, Math.min(1, attack / Math.max(0.014, previous.baseline * 1.2)))
        lastBeat = time
      }
      beatSample = { time, energy, baseline, lastBeat, pulse }
      return pulse
    },

    stopBackgroundBeat,

    /** Sample actual post-master audio without adding a node to the audible path. */
    readVisualizer(mode, smoothing) {
      if (disposed || !(playing || draining) || !context || !master) {
        stopVisualizer()
        return null
      }
      if (visualizerMode !== mode) {
        stopVisualizer()
        visualizerTap = createAudioVisualizerTap(context, master, mode)
        visualizerMode = mode
      }
      return visualizerTap?.read(smoothing) || null
    },

    stopVisualizer,

    /** Output identity follows buffered samples, independently of the host's current input identity. */
    getPresentedPlayback() {
      if (!activeAudio) return null
      if (!desiredEnabled || graphFailed || !presentation) return { trackId: activeTrackId, token: activeTrackToken,
        position: actualPosition(Number(activeAudio.currentTime) || 0), advancing: playing }
      const elapsed = (playing || draining) && presentation.advancing
        ? Math.max(0, (context?.currentTime || 0) - presentation.contextTime) : 0
      const maximum = Number.isFinite(presentation.maxPosition) ? presentation.maxPosition : Infinity
      return { ...presentation, position: actualPosition(Math.min(maximum, presentation.position + elapsed)) }
    },

    get activePresentationToken() { return activeTrackToken },
    get bufferMs() { return desiredBufferMs },

    get ready() { return !!status.ready && !disposed },
    get graphReady() { return !!context && !!master && !!mix && !disposed },
    hasDeck(audio) { return decks.has(audio) },
    get sampleRate() { return context?.sampleRate || 0 },
    get latencySamples() { return status.latencySamples || 0 },

    async dispose() {
      if (disposed) return
      disposed = true
      stopBackgroundBeat()
      stopVisualizer()
      initializationAbort?.abort()
      unsubscribe?.()
      unsubscribe = null
      worklet?.port.postMessage({ type: 'dispose' })
      for (const deck of decks.values()) { deck.source.disconnect(); deck.gain.disconnect() }
      decks.clear()
      mix?.disconnect(); worklet?.disconnect(); master?.disconnect()
      dryOutput?.disconnect(); wetOutput?.disconnect(); output?.disconnect()
      worklet?.port.close?.()
      await nativeOutput?.close()
      await context?.close?.()
      activeAudio = null; presentation = null
    }
  }
  return engine
}
