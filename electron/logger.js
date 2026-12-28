/**
 * 主进程统一日志：默认只输出关键事件；BK_LOG_LEVEL 或 DEBUG 显式开启诊断。
 */
const path = require('node:path')
const { fileURLToPath } = require('node:url')
const { createLogJournal } = require('./logJournal')

const LOG_LEVELS = { trace: 0, debug: 1, info: 2, warn: 3, error: 4 }
const configuredLevel = process.env.BK_LOG_LEVEL || (process.env.DEBUG ? 'trace' : 'info')
const logLevel = Object.hasOwn(LOG_LEVELS, configuredLevel) ? configuredLevel : 'info'
const rendererModules = new Set([
  'main', 'App', 'AppDialog', 'AppNotice', 'AppUpdates', 'AlbumDetailView', 'ArtistView', 'ArtworkCover',
  'AudioEffectsSettings', 'AudioOutput', 'AudioOutputSettings', 'BackgroundImageSetting', 'BuiltinEffectEditor',
  'DailyRecommendView', 'DesktopLyricSettings', 'DiscoverView', 'FavoriteView', 'HomeView', 'IslandLyricSettings',
  'LoginView', 'LyricLibrary', 'LyricSettings', 'LyricView', 'MusicPlayer', 'MyMusicView', 'PersonalFMView',
  'PlaylistCacheSettings', 'PlaylistDrawer', 'RankDetailView', 'SearchView', 'SettingsView', 'Sidebar',
  'SongDetailsPanel', 'TaskbarLyricSettings', 'ThemeRecovery', 'TitleBar', 'UserMenu', 'auth-api', 'library-api', 'music-api',
  'settingsStore'
])
const events = {
  main: { main: ['app.start', 'app.ready', 'app.stop', 'app.startup-failed', 'renderer.exited', 'gpu.exited', 'logs.export-failed'] },
  renderer: { main: ['vue.error', 'window.error', 'promise.rejected'], MusicPlayer: ['playback.start', 'playback.source-fallback', 'playback.failed'] },
  backend: { 'kugou-api': ['backend.started', 'backend.exited', 'backend.port-conflict', 'backend.startup-failed', 'request.failed', 'auth.check'] }
}
let journal
const applicationRoot = path.resolve(__dirname, '..')

function isEnabled(level) {
  return typeof level === 'string' && Object.hasOwn(LOG_LEVELS, level) && LOG_LEVELS[level] >= LOG_LEVELS[logLevel]
}

function safeCode(code) {
  if (Number.isSafeInteger(code) && Math.abs(code) <= 1e9) return code
  if (typeof code !== 'string' || code.length > 64) return undefined
  if (/^(?:E[A-Z]{2,20}|EAI_AGAIN|ERR_[A-Z0-9_]+|UPSTREAM_[A-Z0-9_]+|HTTP_\d{3}|MEDIA_ERR_[A-Z_]+|REQUEST_[A-Z_]+|API_[A-Z_]+|INVALID_[A-Z_]+|INTERNAL_[A-Z_]+|BACKEND_[A-Z_]+|[A-Z]+_TIMEOUT)$/.test(code)) return code
}

function safeName(name) {
  return typeof name === 'string' && name.length <= 48 && /^(?:[A-Z][A-Za-z]*)?(?:Error|Exception)$/.test(name) ? name : undefined
}

function safeStatus(status) {
  return Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined
}

/** Export source locations under the application, without paths, URLs, or exception text. */
function safeStack(stack, source) {
  if (typeof stack !== 'string') return undefined
  const locations = stack.slice(0, 8000).split('\n').slice(1, 17).flatMap(line => {
    const location = line.trim().match(/^at (?:[^()]+ \()?(.+?):(\d{1,8}):(\d{1,8})\)?$/)
    if (!location) return []
    const [, filename, lineNumber, column] = location
    let relative
    if (source === 'renderer') {
      if (!/^\/(?:src|assets)\//.test(filename)) return []
      relative = filename.slice(1)
    } else {
      let absolute = filename.replace(/^async /, '')
      if (absolute.startsWith('file://')) {
        try { absolute = fileURLToPath(absolute) } catch { return [] }
      }
      if (!path.isAbsolute(absolute)) return []
      relative = path.relative(applicationRoot, absolute).replace(/\\/g, '/')
    }
    if (!/^(?:src|electron|dist-electron|(?:dist\/)?assets)\/(?:[\w-]+\/)*[\w.-]+\.(?:cjs|mjs|js|vue|html)$/.test(relative)) return []
    return [`${relative}:${lineNumber}:${column}`]
  })
  return locations.length ? locations : undefined
}

function safeError(value, source, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 2) return undefined
  const details = Object.fromEntries(Object.entries({
    name: safeName(value.name), code: safeCode(value.code), status: safeStatus(value.status ?? value.response?.status),
    stack: safeStack(value.stack, source), cause: safeError(value.cause, source, depth + 1)
  }).filter(([, detail]) => detail !== undefined))
  return Object.keys(details).length ? details : undefined
}

function trustedFields(fields, event, source) {
  // 会话复核只记录固定分类。诊断快照不保存账号、设备值、错误正文或请求参数。
  if (event === 'auth.check') {
    const { route, code, source: origin, deviceChanged, result } = fields
    if (typeof route !== 'string' || route.length > 96 || !/^\/[a-z][a-z0-9_-]*(?:\/[a-z][a-z0-9_-]*)*$/.test(route) ||
        !Number.isSafeInteger(code) || code < 0 || code > 99_999_999 || typeof deviceChanged !== 'boolean' ||
        !['renderer', 'preload', 'cache', 'download'].includes(origin) ||
        !['pending', 'valid', 'expired', 'unknown', 'challenge'].includes(result)) return null
    return { route, code, source: origin, deviceChanged, result }
  }
  return Object.fromEntries(Object.entries({
    name: safeName(fields.name), code: safeCode(fields.code), status: safeStatus(fields.status),
    source: ['online', 'cache', 'local', 'native', 'html5'].includes(fields.source) ? fields.source : undefined,
    reason: ['lookup', 'load', 'decode', 'unavailable', 'settings', 'backend', 'clean-exit', 'abnormal-exit',
      'killed', 'crashed', 'oom', 'launch-failed', 'integrity-failure', 'memory-eviction'].includes(fields.reason) ? fields.reason : undefined,
    exitCode: Number.isSafeInteger(fields.exitCode) && Math.abs(fields.exitCode) <= 0xffffffff ? fields.exitCode : undefined,
    elapsedMs: event === 'request.failed' && Number.isSafeInteger(fields.elapsedMs) && fields.elapsedMs >= 0 && fields.elapsedMs <= 3600000 ? fields.elapsedMs : undefined,
    route: event === 'request.failed' && typeof fields.route === 'string' && fields.route.length <= 128 && /^\/[a-z0-9_-]+(?:\/[a-z0-9_-]+)*$/.test(fields.route) ? fields.route : undefined,
    error: safeError(fields.error, source)
  }).filter(([, value]) => value !== undefined))
}

function append(source, level, module, event, fields) {
  journal?.append({ timestamp: new Date().toISOString(), source, level, module, event,
    ...(fields && Object.keys(fields).length ? { fields } : {}) })
}

/** Only reviewed event IDs and an allowlist of diagnostic fields can enter the journal. */
function diagnostic(source, level, module, event, fields = {}) {
  const sourceEvents = Object.hasOwn(events, source) ? events[source] : null
  if (!isEnabled(level) || !sourceEvents || !Object.hasOwn(sourceEvents, module) || !sourceEvents[module].includes(event)) return
  const safe = trustedFields(fields && typeof fields === 'object' ? fields : {}, event, source)
  if (safe) append(source, level, module, event, safe)
}

function writeRenderer(payload) {
  if (!payload || typeof payload !== 'object' || !rendererModules.has(payload.module)) return false
  const level = payload.type ?? payload.level
  if (!isEnabled(level)) return false
  if (typeof payload.event === 'string') {
    diagnostic('renderer', level, payload.module, payload.event, payload.fields)
  } else if (level === 'warn' || level === 'error') {
    const data = Array.isArray(payload.data) ? payload.data.slice(0, 4) : [payload.data]
    const reported = data.map(item => safeError(item, 'renderer')).find(Boolean)
    const stack = reported?.stack ?? safeStack(payload.location?.stack, 'renderer')
    const error = stack ? { ...reported, stack } : reported
    append('renderer', level, payload.module, `log.${level}`, error && { error })
  }
  return true
}

/** Initialize before settings and backend startup so the failure screen can export independently. */
function startSession(directory, { version, platform, arch }) {
  journal = createLogJournal({ directory,
    metadata: { version, platform, arch, startedAt: new Date().toISOString() },
    onError: error => console.warn('[logger] 本机诊断日志写入失败', safeCode(error.code) ?? safeName(error.name))
  })
  return journal.ready
}

function write(type, module, message, ...details) {
  if (!isEnabled(type)) return
  if (journal && (type === 'warn' || type === 'error')) {
    const reported = details.slice(0, 4).map(item => safeError(item, 'main')).find(Boolean)
    const stack = reported?.stack ?? safeStack(new Error().stack, 'main')?.slice(2)
    const error = stack?.length ? { ...reported, stack } : reported
    const moduleName = typeof module === 'string' && /^[a-z][a-z0-9-]{0,40}$/i.test(module) ? module : 'main'
    append('main', type, moduleName, `log.${type}`, error && { error })
  }
  const prefix = `[${new Date().toISOString()}] [${module}/${type.toUpperCase()}]: ${message}`
  const method = type === 'error' ? 'error' : type === 'warn' ? 'warn' : type === 'trace' || type === 'debug' ? 'debug' : 'info'
  console[method](prefix, ...details)
}

module.exports = {
  logLevel,
  diagnostic,
  writeRenderer,
  startSession,
  stopSession: () => journal?.close(),
  previousAvailable: async () => { await journal?.ready; return Boolean(journal?.hasPrevious()) },
  snapshot: scope => journal?.snapshot(scope),
  exportSnapshot: (destination, snapshot, canPublish) => journal.exportTo(destination, snapshot, canPublish),
  trace: (module, message, ...details) => write('trace', module, message, ...details),
  debug: (module, message, ...details) => write('debug', module, message, ...details),
  info: (module, message, ...details) => write('info', module, message, ...details),
  warn: (module, message, ...details) => write('warn', module, message, ...details),
  error: (module, message, ...details) => write('error', module, message, ...details)
}
