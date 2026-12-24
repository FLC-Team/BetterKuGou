import { findQueueSongIndex } from './libraryMetadata.js'

/** Abortable media/API wait; cancelling a candidate never changes the confirmed deck. */
export function waitForPlaybackOperation(operation, { signal, audio, timeout = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (value, error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', cancel)
      audio?.removeEventListener?.('error', failed)
      if (error) reject(error)
      else resolve(value)
    }
    const cancel = () => finish(undefined, Object.assign(new Error('歌曲加载已取消'), { name: 'AbortError' }))
    const failed = () => finish(undefined, Object.assign(new Error('音频无法加载，请重试或选择其他歌曲'),
      audio?.error?.code === 2 ? { code: 'ERR_NETWORK' } : {}))
    const timer = setTimeout(() => finish(undefined, new Error('歌曲加载超时，请重试或选择其他歌曲')), timeout)
    signal?.addEventListener('abort', cancel, { once: true })
    audio?.addEventListener?.('error', failed)
    Promise.resolve(operation).then(value => finish(value), error => finish(undefined, error))
    if (signal?.aborted) cancel()
  })
}

/** Prepare one paused deck without calling play, including paused startup and quality changes. */
export function waitForPlaybackReady(audio, signal, load) {
  if (signal?.aborted) return Promise.reject(Object.assign(new Error('歌曲加载已取消'), { name: 'AbortError' }))
  if (!load && audio.readyState >= 3) return Promise.resolve(true)
  let ready, rejectLoad
  const promise = new Promise((resolve, reject) => {
    ready = () => resolve(true)
    rejectLoad = reject
    audio.addEventListener('canplay', ready)
  })
  const waiting = waitForPlaybackOperation(promise, { signal, audio }).finally(() => audio.removeEventListener('canplay', ready))
  try {
    load?.()
    if (audio.readyState >= 3) ready()
  } catch (error) { rejectLoad(error) }
  return waiting
}

/** Linear, bounded-gain crossfade. Wall-clock correction also finishes suspended/background ramps. */
export function createPlaybackTransition({ getVolume, getMuted, setGain, release, finished, now = () => performance.now(),
  schedule = callback => setTimeout(callback, 16), cancelSchedule = clearTimeout }) {
  let ramp = null
  let timer = null
  const gain = (audio, amount) => {
    if (!audio) return
    if (setGain) { setGain(audio, amount); return }
    audio.volume = Math.max(0, Math.min(1, getVolume() * amount))
    audio.muted = getMuted()
  }
  const settle = () => {
    if (timer !== null) cancelSchedule(timer)
    timer = null
    const previous = ramp
    ramp = null
    if (!previous) return
    gain(previous.incoming, 1)
    if (previous.outgoing && previous.outgoing !== previous.incoming) release(previous.outgoing)
  }
  const tick = () => {
    if (!ramp) return
    const amount = Math.max(0, Math.min(1, (now() - ramp.started) / ramp.duration))
    gain(ramp.incoming, amount)
    gain(ramp.outgoing, 1 - amount)
    if (amount >= 1 || ramp.incoming.paused) {
      settle()
      finished?.()
    } else timer = schedule(tick)
  }
  return {
    get active() { return !!ramp },
    settle,
    refresh() {
      if (!ramp) return
      if (timer !== null) cancelSchedule(timer)
      timer = null
      tick()
    },
    start(incoming, outgoing, duration) {
      settle()
      if (!outgoing || outgoing === incoming || outgoing.paused || outgoing.ended || incoming.paused || duration <= 0) {
        gain(incoming, 1)
        if (outgoing && outgoing !== incoming) release(outgoing)
        finished?.()
        return
      }
      ramp = { incoming, outgoing, duration, started: now() }
      tick()
    },
    volumeChanged(active, candidate) {
      if (ramp) this.refresh()
      else gain(active, 1)
      if (candidate && candidate !== active && candidate !== ramp?.outgoing) gain(candidate, 0)
    }
  }
}

/** Reversible play/pause gain, independent of the crossfade and the saved volume. */
export function createPlaybackFade(applyGain, { duration = 150, now = () => performance.now(),
  schedule = (callback, delay) => setTimeout(callback, delay), cancelSchedule = clearTimeout } = {}) {
  let gain = 1
  let timer = null
  let ramp = null
  const readGain = () => ramp ? ramp.from + (ramp.to - ramp.from) *
    Math.min(1, Math.max(0, (now() - ramp.started) / ramp.duration)) : gain
  function reset(value = 1) {
    if (timer !== null) cancelSchedule(timer)
    timer = null
    ramp = null
    gain = value
    applyGain(value)
  }
  return {
    get active() { return ramp !== null },
    reset,
    start(to, { complete, automate } = {}) {
      const from = readGain()
      const time = duration * Math.abs(to - from)
      reset(from)
      if (!time) { reset(to); complete?.(); return }
      const started = now()
      const automated = automate?.(from, to, time) === true
      const current = ramp = { from, to, started, duration: time }
      function tick() {
        if (ramp !== current) return
        const remaining = started + time - now()
        if (remaining <= 0) { reset(to); complete?.(); return }
        if (!automated) applyGain(readGain())
        timer = schedule(tick, automated ? remaining : Math.min(16, remaining))
      }
      timer = schedule(tick, automated ? time : Math.min(16, time))
    }
  }
}

/** Read-only navigation shared by preparation and navigation; priority entries are consumed by callers. */
export function selectPlaybackCandidate({ playlist, shuffle, priority = [], target, direction = 1,
  attempted = [], key, pending }) {
  const rejected = new Set(attempted)
  if (direction > 0) {
    const queued = priority.find(song => key(song) && !rejected.has(key(song)))
    if (queued) return { song: queued, priority: true }
  }
  if (shuffle) return shuffle.peek(direction, rejected, pending)
  const targetIndex = findQueueSongIndex(playlist, target, -1, key)
  for (let offset = 1; offset <= playlist.length; offset++) {
    const index = (Math.max(0, targetIndex) + direction * offset + playlist.length) % playlist.length
    const song = playlist[index]
    if (key(song) && !rejected.has(key(song))) {
      return { song, priority: false }
    }
  }
  return null
}
