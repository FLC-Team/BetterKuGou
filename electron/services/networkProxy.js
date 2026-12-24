const { Readable } = require('node:stream')
const { setTimeout: delay } = require('node:timers/promises')

const MODES = new Set(['auto', 'system', 'direct', 'custom'])
const COUNTRY_URL = 'https://www.cloudflare.com/cdn-cgi/trace'
const MUSIC_URL = 'https://gateway.kugou.com/'
const UPDATE_URL = 'https://api.github.com/'
const REFRESH_MS = 5 * 60 * 1000
const PROBE_TIMEOUT_MS = 3500

/** Proxy addresses are server endpoints. Credentials are not stored in settings. */
function normalizeProxyServer(value) {
  if (typeof value !== 'string' || value.length > 512 || /[\s\\?#]/u.test(value.trim())) return ''
  try {
    const url = new URL(value.trim())
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && url.pathname === '/' ? url.origin : ''
  } catch { return '' }
}

function normalizeProxySettings(value) {
  const server = normalizeProxyServer(value?.server)
  const mode = MODES.has(value?.mode) ? value.mode : 'auto'
  return { mode: mode === 'custom' && !server ? 'auto' : mode, server }
}

function httpProxyFromResolution(value) {
  const match = /^\s*(PROXY|HTTP|HTTPS)\s+([^\s;]+)/i.exec(value || '')
  return match ? normalizeProxyServer(`${match[1].toUpperCase() === 'HTTPS' ? 'https' : 'http'}://${match[2]}`) : ''
}

function isProxied(value) {
  return typeof value === 'string' && Boolean(value.trim()) && !/^\s*DIRECT\s*(;|$)/i.test(value)
}

function proxyConfig(mode, server) {
  return mode === 'custom' ? { mode: 'fixed_servers', proxyRules: server } : { mode }
}

/** Prefer the mainland route for KuGou and an available non-mainland route for updates. */
function autoRoute(purpose, directCountry, viaCountry, hasProxy, fallback = 'system') {
  if (!hasProxy) return 'direct'
  if (purpose === 'music') {
    if (directCountry === 'CN') return 'direct'
    if (viaCountry === 'CN') return 'system'
    return directCountry && viaCountry ? 'direct' : fallback
  }
  if (directCountry && directCountry !== 'CN') return 'direct'
  if (viaCountry && viaCountry !== 'CN') return 'system'
  if (directCountry && viaCountry === 'CN') return 'direct'
  return fallback
}

/** Bound the geolocation request and retain just the two-letter country from the trace. */
async function readCountry(probeSession, signal) {
  const response = await probeSession.fetch(COUNTRY_URL, { signal, credentials: 'omit', cache: 'no-store', redirect: 'error' })
  if (!response.ok || !response.body) return null
  const stream = Readable.fromWeb(response.body)
  let bytes = 0
  const chunks = []
  for await (const chunk of stream) {
    bytes += chunk.length
    if (bytes > 8192) return null
    chunks.push(chunk)
  }
  return /^loc=([A-Z]{2})\r?$/m.exec(Buffer.concat(chunks).toString('utf8'))?.[1] || null
}

/** Apply routes only after committed settings, superseding probes from prior network configurations. */
function createNetworkProxyService({ app, session, onRoutes = () => {}, logger, country = readCountry, setTimer = setInterval }) {
  const system = session.fromPartition('bk-proxy-system', { cache: false })
  const direct = session.fromPartition('bk-proxy-direct', { cache: false })
  const musicProbe = session.fromPartition('bk-proxy-music-check', { cache: false })
  const updateProbe = session.fromPartition('bk-proxy-update-check', { cache: false })
  let ready = null
  let settings = null
  let controller = null
  let generation = 0
  let queue = Promise.resolve()
  let routes = { music: 'system', updates: 'system', musicServer: '', directCountry: null, proxyCountry: null }
  let lastApplied = ''
  let stopped = false
  let pending = null
  let routeError = null

  async function measure(probeSession, signal, server) {
    try {
      if (server) await probeSession.setProxy(proxyConfig('custom', server))
      if (signal.aborted) return null
      return await country(probeSession, signal)
    } catch (error) {
      if (!signal.aborted) logger?.trace('network-proxy', '出口地区探测未返回结果', { code: error.code || error.name })
      return null
    }
  }

  function apply(next, revision) {
    queue = queue.catch(() => {}).then(async () => {
      if (revision !== generation || stopped) return
      if (next.music === 'system' && !next.musicServer) {
        routeError = Object.assign(new Error('当前系统代理线路不支持酷狗服务与媒体，请启用 HTTP/HTTPS 代理，或选择直连、自定义代理。'),
          { code: 'UNSUPPORTED_MUSIC_PROXY' })
        throw routeError
      }
      const musicMode = next.musicMode || next.music
      const updateMode = next.updateMode || next.updates
      const key = JSON.stringify([musicMode, updateMode, next.musicServer, next.customServer])
      if (key !== lastApplied) {
        lastApplied = ''
        app.setProxy(proxyConfig(updateMode, next.customServer))
        await session.defaultSession.setProxy(proxyConfig(musicMode, next.customServer))
        // Electron's utility context applies app.setProxy asynchronously and has no setter acknowledgement.
        if (typeof app.resolveProxy === 'function' && updateMode !== 'system') {
          for (let attempt = 0; attempt < 8 && revision === generation && !stopped; attempt++) {
            const resolved = await app.resolveProxy(UPDATE_URL)
            if (updateMode === 'direct' ? /^\s*DIRECT\s*(;|$)/i.test(resolved) : httpProxyFromResolution(resolved) === next.customServer) break
            if (attempt === 7) throw new Error('更新进程未应用代理设置，请重试。')
            await delay(25)
          }
        }
        if (revision !== generation || stopped) return
        onRoutes(next.music === 'direct' ? '' : next.musicServer)
        lastApplied = key
      }
      routes = next
      routeError = null
    })
    return queue
  }

  async function resolveRoutes() {
    if (!settings || stopped) return getState()
    const revision = ++generation
    const current = settings
    controller?.abort()
    controller = new AbortController()
    const { signal } = controller
    const timeout = setTimeout(() => controller?.signal === signal && controller.abort(), PROBE_TIMEOUT_MS)
    timeout.unref?.()
    try {
      if (current.mode === 'custom' || current.mode === 'direct') {
        return await apply({ music: current.mode, updates: current.mode, customServer: current.server,
          musicServer: current.mode === 'custom' ? current.server : '', directCountry: null, proxyCountry: null }, revision)
      }
      ready ??= Promise.all([system.setProxy({ mode: 'system' }), direct.setProxy({ mode: 'direct' })]).catch(error => {
        ready = null
        throw error
      })
      await ready
      if (signal.aborted) return
      const timeoutResolution = new Promise(resolve => signal.addEventListener('abort', () => resolve(['', '']), { once: true }))
      const [musicResolution, updateResolution] = await Promise.race([
        Promise.all([system.resolveProxy(MUSIC_URL), system.resolveProxy(UPDATE_URL)]), timeoutResolution
      ])
      if (revision !== generation || stopped) return
      const musicServer = httpProxyFromResolution(musicResolution)
      const updateServer = httpProxyFromResolution(updateResolution)
      const hasProxy = isProxied(musicResolution) || isProxied(updateResolution)
      if (current.mode === 'system' || !hasProxy) {
        return await apply({ music: isProxied(musicResolution) ? 'system' : 'direct', updates: isProxied(updateResolution) ? 'system' : 'direct',
          musicMode: 'system', updateMode: 'system', musicServer, directCountry: null, proxyCountry: null }, revision)
      }
      const musicCountryPending = musicServer ? measure(musicProbe, signal, musicServer) : null
      const updateCountryPending = updateServer === musicServer ? musicCountryPending : updateServer ? measure(updateProbe, signal, updateServer) : null
      const [directCountry, musicCountry, updateCountry] = await Promise.all([measure(direct, signal), musicCountryPending, updateCountryPending])
      await apply({
        music: autoRoute('music', directCountry, musicCountry, isProxied(musicResolution), routes.music === 'custom' ? 'system' : routes.music),
        updates: autoRoute('updates', directCountry, updateCountry, isProxied(updateResolution), routes.updates === 'custom' ? 'system' : routes.updates),
        musicServer, directCountry, proxyCountry: musicCountry || updateCountry,
        musicProxyCountry: musicCountry, updatesProxyCountry: updateCountry
      }, revision)
    } catch (error) {
      logger?.warn('network-proxy', '应用代理设置失败', { code: error.code || error.name })
      throw error
    } finally { clearTimeout(timeout) }
  }

  function refresh() {
    if (pending?.settings === settings) return pending.promise
    const request = { settings, promise: resolveRoutes().finally(() => { if (pending === request) pending = null }) }
    pending = request
    return request.promise
  }

  const timer = setTimer(() => { if (['auto', 'system'].includes(settings?.mode)) void refresh().catch(() => {}) }, REFRESH_MS)
  timer.unref?.()

  function getState() {
    // The existing settings view displays this fixed error for both initial reads and manual refreshes.
    if (routeError) throw routeError
    return { music: routes.music, updates: routes.updates, directCountry: routes.directCountry, proxyCountry: routes.proxyCountry,
      musicProxyCountry: routes.musicProxyCountry ?? null, updatesProxyCountry: routes.updatesProxyCountry ?? null }
  }

  return {
    configure(value) {
      const next = normalizeProxySettings(value)
      if (next.mode === settings?.mode && next.server === settings.server) {
        return pending?.promise.then(getState) ?? (routeError ? Promise.reject(routeError) : Promise.resolve(getState()))
      }
      settings = next
      return refresh().then(getState)
    },
    getState,
    async refresh(testServer = false) {
      await refresh()
      if (!testServer || settings?.mode !== 'custom') return getState()
      const current = settings
      const signal = AbortSignal.timeout(PROBE_TIMEOUT_MS)
      const proxyCountry = await measure(musicProbe, signal, current.server)
      if (settings !== current || stopped) return getState()
      return { ...getState(), proxyCountry, proxyConnection: proxyCountry ? 'reachable' : 'unknown' }
    },
    stop() { stopped = true; controller?.abort(); clearInterval(timer) }
  }
}

module.exports = { createNetworkProxyService, normalizeProxySettings, normalizeProxyServer, autoRoute, httpProxyFromResolution }
