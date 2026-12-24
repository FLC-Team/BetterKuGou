import { logger } from './logger.js'

const DEFAULT_DEVICE = Object.freeze({ id: '', label: '跟随系统' })
const NATIVE_DEVICE_PREFIX = 'native:'

/** A single route spans both physical decks and the shared Web Audio graph. */
export function createAudioOutput({ media = globalThis.navigator?.mediaDevices,
  native = globalThis.window?.electronAPI?.audioOutput } = {}) {
  const listeners = new Set()
  let state = { devices: [DEFAULT_DEVICE], nativeDevices: [DEFAULT_DEVICE], exclusiveSupported: false,
    canDiscover: typeof media?.selectAudioOutput === 'function', devicesReady: false,
    bound: false, outputId: '', mode: 'shared', busy: false, error: '' }
  let preference = { deviceId: '', exclusiveDeviceId: '', exclusive: false }
  let binding = null
  let revision = 0
  let enumeration = 0
  const observedDevices = new Set()
  let applied = Promise.resolve()
  let refreshTimer

  const publish = patch => {
    state = { ...state, ...patch }
    for (const listener of listeners) listener(state)
  }

  /** Serialize sink writes. A stale selection may finish, but only the latest can commit. */
  function apply() {
    const request = ++revision
    const target = binding
    const desired = preference
    applied = applied.then(async () => {
      if (!target || request !== revision) return
      const engine = target.getEngine()
      const hasGraph = engine?.graphReady && target.decks.some(audio => engine.hasDeck?.(audio))
      const direct = hasGraph ? target.decks.filter(audio => !engine.hasDeck(audio)) : target.decks
      const sink = async id => {
        const writes = direct.map(audio => typeof audio.setSinkId === 'function'
          ? Promise.resolve().then(() => audio.setSinkId(id)) : id ? Promise.reject(new Error('输出设备切换不可用')) : Promise.resolve())
        if (hasGraph) writes.push(Promise.resolve().then(() => engine.setSharedOutput(id)))
        const failed = (await Promise.allSettled(writes)).find(result => result.status === 'rejected')
        if (failed) throw failed.reason
      }

      publish({ busy: true })
      const nativeShared = desired.deviceId.startsWith(NATIVE_DEVICE_PREFIX)
      let outputId = nativeShared ? '' : desired.deviceId
      let error = ''
      try {
        await engine?.stopExclusiveOutput?.()
        try {
          if (outputId && observedDevices.has(outputId) && !state.devices.some(device => device.id === outputId)) {
            throw new Error('所选设备已断开')
          }
          await sink(outputId)
        } catch (cause) {
          logger.warn('AudioOutput', '应用指定的共享输出失败', { name: cause?.name, code: cause?.code })
          if (!outputId) throw cause
          await sink('')
          outputId = ''
          error = '所选输出设备不可用，已切换到系统默认设备。'
        }
        if (request !== revision) return
        publish({ outputId, mode: 'shared', error, busy: false })
        if ((desired.exclusive || nativeShared) && state.exclusiveSupported) {
          if (!hasGraph) {
            if (target.isPlaying()) publish({ error: '当前音源无法使用所选输出，正在使用共享输出。' })
            return
          }
          engine.configureExclusiveOutput({ exclusive: desired.exclusive,
            deviceId: desired.exclusive ? desired.exclusiveDeviceId : desired.deviceId.slice(NATIVE_DEVICE_PREFIX.length), sharedDeviceId: outputId,
            onStatus: result => {
              if (request !== revision) return
              const { mode, error: failure, busy, active } = result
              const activeId = !active ? outputId : desired.exclusive ? desired.exclusiveDeviceId : desired.deviceId
              publish({ outputId: activeId, mode, error: failure || error, busy: busy === true })
            } })
        } else if (state.devicesReady && (nativeShared || desired.exclusive)) {
          publish({ error: '本机的原生音频输出不可用，正在使用共享输出。' })
        }
      } catch (cause) {
        logger.warn('AudioOutput', '恢复共享输出失败', { name: cause?.name, code: cause?.code })
        if (request === revision) publish({ mode: 'unavailable', error: '无法切换音频输出，请检查设备连接后重试。', busy: false })
      }
    })
    return applied
  }

  async function refresh({ route = true } = {}) {
    const generation = ++enumeration
    const [shared, exclusive] = await Promise.allSettled([
      Promise.resolve().then(() => media?.enumerateDevices?.() || []),
      Promise.resolve().then(() => native?.listDevices?.() || null)
    ])
    if (generation !== enumeration) return
    const devices = [DEFAULT_DEVICE]
    for (const device of shared.status === 'fulfilled' ? shared.value : []) {
      if (device.kind !== 'audiooutput' || !device.deviceId || ['default', 'communications'].includes(device.deviceId) ||
        devices.some(item => item.id === device.deviceId)) continue
      devices.push({ id: device.deviceId, label: device.label || `音频输出 ${devices.length}` })
    }
    for (const device of devices) observedDevices.add(device.id)
    const capability = exclusive.status === 'fulfilled' && exclusive.value
    const exclusiveSupported = capability?.supported === true
    const changed = !state.devicesReady || state.exclusiveSupported !== exclusiveSupported
    const nativeDevices = exclusiveSupported && Array.isArray(capability.devices) ? capability.devices.filter(item => item.id) : []
    // Chromium can redact device identities. Use Windows endpoint IDs in that case, in a separate namespace.
    if (devices.length === 1 || preference.deviceId.startsWith(NATIVE_DEVICE_PREFIX)) {
      devices.push(...nativeDevices.map(device => ({ ...device, id: NATIVE_DEVICE_PREFIX + device.id })))
    }
    const selectedChanged = Boolean(preference.deviceId) && (
      devices.some(item => item.id === preference.deviceId) !== state.devices.some(item => item.id === preference.deviceId))
    const exclusiveChanged = preference.exclusive && preference.exclusiveDeviceId && (
      nativeDevices.some(item => item.id === preference.exclusiveDeviceId) !== state.nativeDevices.some(item => item.id === preference.exclusiveDeviceId))
    publish({ devices, exclusiveSupported, devicesReady: true, nativeDevices: [DEFAULT_DEVICE, ...nativeDevices] })
    if (route && (changed && (preference.exclusive || preference.deviceId.startsWith(NATIVE_DEVICE_PREFIX)) ||
        selectedChanged || exclusiveChanged)) await apply()
  }

  function deviceChanged() {
    clearTimeout(refreshTimer)
    refreshTimer = setTimeout(() => { void refresh() }, 150)
  }

  function observe() {
    media?.addEventListener?.('devicechange', deviceChanged)
    void refresh({ route: true })
  }

  function cleanup() {
    if (binding || listeners.size) return
    media?.removeEventListener?.('devicechange', deviceChanged)
    clearTimeout(refreshTimer)
    enumeration++
  }

  return {
    subscribe(listener) {
      const start = !listeners.size && !binding
      listeners.add(listener)
      listener(state)
      if (start) observe()
      return () => { listeners.delete(listener); cleanup() }
    },
    bind(target) {
      const start = !listeners.size && !binding
      binding = target
      publish({ bound: true })
      if (start) observe()
      return () => {
        if (binding !== target) return
        binding = null
        revision++
        publish({ bound: false, outputId: '', mode: 'shared', busy: false, error: '' })
        cleanup()
      }
    },
    configure(value) {
      const previous = preference
      preference = { deviceId: value?.deviceId || '', exclusiveDeviceId: value?.exclusiveDeviceId || '', exclusive: value?.exclusive === true }
      if (previous.deviceId !== preference.deviceId || previous.exclusiveDeviceId !== preference.exclusiveDeviceId || previous.exclusive !== preference.exclusive) return apply()
      return applied
    },
    apply,
    refresh,
    async discover() {
      const selected = await media.selectAudioOutput()
      await refresh({ route: false })
      return selected.deviceId === 'default' ? '' : selected.deviceId
    }
  }
}

export const audioOutput = createAudioOutput()
