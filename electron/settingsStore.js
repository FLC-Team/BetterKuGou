const fs = require('fs')
const fsp = fs.promises
const path = require('path')
const logger = require('./logger')
const { normalizeAudioEffects } = require('./audioEffectsConfig.cjs')
const { normalizeAudioVisualizer } = require('./audioVisualizerConfig.cjs')
const { normalizeMirrorUrl } = require('./services/updateWorker.cjs')
const { normalizeProxySettings } = require('./services/networkProxy')

const {
  isAutoLaunchSupported,
  getAutoLaunchEnabled,
  setAutoLaunchEnabled
} = require('./autoLaunch')

const CURRENT_SCHEMA_VERSION = 1

function normalizeAudioOutput(value) {
  const id = text => typeof text === 'string' && text.length <= 512 && !/[\u0000-\u001f]/.test(text) ? text : ''
  return { deviceId: id(value?.deviceId), exclusiveDeviceId: id(value?.exclusiveDeviceId), exclusive: value?.exclusive === true }
}

const desktopLyricDefaults = Object.freeze({
  fontSize: 'medium', theme: 'classic', locked: false, bounds: null,
  doubleLine: true, efficientMode: false, transitionEnabled: true, transitionBlur: true,
  hideTranslation: false, songInfoOnly: false, karaokeEnabled: true,
  autoHidePaused: false, hideOnFullscreen: false, hideOnLyricView: true,
  hoverFade: false, hoverOpacity: 20, opacity: 100, strokeWidth: 100,
  alignment: 'center', fontFamily: '', activeColor: '', textColor: '', translationColor: '',
  shadowEnabled: false, shadowColorMode: 'cover', shadowColor: '#000000',
  shadowDepth: 5, shadowDirection: 315, shadowOpacity: 50, shadowRadius: 10,
  alwaysOnTop: true, hideUnlockButton: false
})

/** Normalize persisted desktop preferences; only known visual fields can reach the independent window. */
function normalizeDesktopLyrics(raw) {
  const value = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const result = { ...desktopLyricDefaults }
  for (const [key, fallback] of Object.entries(desktopLyricDefaults)) {
    if (typeof fallback === 'boolean') result[key] = typeof value[key] === 'boolean' ? value[key] : fallback
  }
  const choices = { fontSize: ['small', 'medium', 'large'], theme: ['classic', 'gradient', 'minimal'],
    alignment: ['left', 'center', 'right'], shadowColorMode: ['cover', 'custom'] }
  for (const [key, options] of Object.entries(choices)) {
    if (options.includes(value[key])) result[key] = value[key]
  }
  const ranges = { hoverOpacity: 100, opacity: 100, strokeWidth: 200,
    shadowDepth: 30, shadowDirection: 360, shadowOpacity: 100, shadowRadius: 40 }
  for (const [key, max] of Object.entries(ranges)) {
    if (Number.isFinite(value[key])) result[key] = Math.round(Math.max(0, Math.min(max, value[key])))
  }
  for (const key of ['activeColor', 'textColor', 'translationColor', 'shadowColor']) {
    if (typeof value[key] === 'string' && /^#[0-9a-f]{6}$/i.test(value[key])) result[key] = value[key].toLowerCase()
  }
  if (typeof value.fontFamily === 'string' && value.fontFamily.length <= 128 && !/[\u0000-\u001f\u007f<>]/.test(value.fontFamily)) {
    result.fontFamily = value.fontFamily.trim()
  }
  const bounds = value.bounds
  if (bounds && ['x', 'y', 'width', 'height'].every(key => Number.isFinite(bounds[key]))) {
    result.bounds = {
      x: Math.round(Math.max(-100000, Math.min(100000, bounds.x))), y: Math.round(Math.max(-100000, Math.min(100000, bounds.y))),
      width: Math.round(Math.max(420, Math.min(8192, bounds.width))), height: Math.round(Math.max(180, Math.min(4096, bounds.height)))
    }
  }
  return result
}

const listeners = new Set()

let settingsFilePath = null
let defaultsCache = null
let settingsCache = null
let appRef = null
let initPromise = null
let commitQueue = Promise.resolve()

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/** 拒绝能改变对象原型的字段，先完整检查再执行合并，避免部分更新。 */
function assertSafeKeys(value, seen = new WeakSet()) {
  if (!value || typeof value !== 'object' || seen.has(value)) return
  seen.add(value)
  Object.keys(value).forEach((key) => {
    if (UNSAFE_KEYS.has(key)) {
      throw new TypeError(`Unsafe settings key: ${key}`)
    }
    assertSafeKeys(value[key], seen)
  })
}

function isPlainObject(value) {
  return Object.prototype.toString.call(value) === '[object Object]'
}

function cloneDeep(value) {
  if (value === undefined) return undefined
  if (typeof structuredClone === 'function') {
    try {
      return structuredClone(value)
    } catch (err) {
      // fall through
    }
  }
  return JSON.parse(JSON.stringify(value))
}

/** 创建合并副本；输入的原型字段由事务入口和 Schema 验证统一拒绝。 */
function mergeDeep(target, source) {
  if (!isPlainObject(target) && !Array.isArray(target)) {
    return cloneDeep(source)
  }
  const output = Array.isArray(target) ? target.slice() : { ...target }
  Object.keys(source || {}).forEach((key) => {
    const sourceValue = source[key]
    if (Array.isArray(sourceValue)) {
      output[key] = sourceValue.slice()
      return
    }
    if (isPlainObject(sourceValue)) {
      output[key] = mergeDeep(output[key], sourceValue)
      return
    }
    output[key] = sourceValue
  })
  return output
}

/** 旧设置补全全屏外观，限制数值与本机图片引用的格式。 */
function normalizeFullscreenLyrics(raw) {
  const value = isPlainObject(raw) ? raw : {}
  const bool = key => typeof value[key] === 'boolean' ? value[key] : true
  const number = (key, fallback, min, max, step = 1) => Number.isFinite(value[key])
    ? Math.round(Math.max(min, Math.min(max, value[key])) / step) * step : fallback
  const font = value.fontFamily
  return {
    karaokeEnabled: bool('karaokeEnabled'), blurEnabled: bool('blurEnabled'),
    blurPercent: number('blurPercent', 25, 0, 100), showControls: bool('showControls'),
    controlsLayout: value.controlsLayout === 'compact' ? 'compact' : 'full',
    autoHideControls: value.autoHideControls === true,
    lineAnimation: value.lineAnimation === 'wheel' ? 'wheel' : 'scroll',
    wheelOpening: value.wheelOpening === 'left' || value.wheelOpening === 'right' ? value.wheelOpening : null,
    wheelArcDegrees: number('wheelArcDegrees', 54, 36, 144, 6),
    wheelSpacingPercent: number('wheelSpacingPercent', 120, 100, 150, 5),
    wheelPace: ['old', 'soft', 'brisk'].includes(value.wheelPace) ? value.wheelPace : 'brisk',
    position: value.position === 'left' ? 'left' : 'right',
    alignment: ['left', 'center', 'right'].includes(value.alignment) ? value.alignment : 'center',
    fontSize: number('fontSize', 32, 16, 64), lineSpacing: number('lineSpacing', 12, 0, 40),
    fontFamily: typeof font === 'string' && font.length <= 128 && !/[\u0000-\u001f\u007f]/.test(font) ? font.trim() : '',
    backgroundMode: ['frosted', 'acrylic', 'cover', 'custom', 'main'].includes(value.backgroundMode) ? value.backgroundMode : 'frosted',
    backgroundMotion: ['static', 'beat', 'quicksand'].includes(value.backgroundMotion) ? value.backgroundMotion : 'static',
    backgroundImage: normalizeBackgroundImageId(value.backgroundImage)
  }
}

function normalizeBackgroundImageId(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value) ? value : ''
}

/** Null lets each visual effect use its automatic or theme default. */
function normalizeBackgroundEffects(raw) {
  const effects = Object.prototype.toString.call(raw) === '[object Object]' ? raw : {}
  const integer = (value, max) => Number.isInteger(value) && value >= 0 && value <= max ? value : null
  return {
    imageOpacity: integer(effects.imageOpacity, 100),
    componentOpacity: integer(effects.componentOpacity, 100),
    componentBlur: integer(effects.componentBlur, 40)
  }
}

/** 补全灵动岛偏好并过滤非法导入值；窗口位置使用 DIP，视觉参数不接收字符串数值。 */
function normalizeIslandLyrics(value) {
  const island = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  const bool = (key, fallback) => typeof island[key] === 'boolean' ? island[key] : fallback
  const number = (key, fallback, minimum, maximum) => Number.isFinite(island[key])
    ? Math.max(minimum, Math.min(maximum, island[key])) : fallback
  const colors = island.colors && typeof island.colors === 'object' && !Array.isArray(island.colors) ? island.colors : {}
  const color = (key, fallback) => typeof colors[key] === 'string' && /^#[0-9a-f]{6}$/i.test(colors[key]) ? colors[key].toLowerCase() : fallback
  const plainText = value => typeof value === 'string' && value.length <= 100 && !/[\x00-\x1f\x7f-\x9f]/.test(value)
  const position = island.position && ['x', 'y'].every(key => Number.isFinite(island.position[key]))
    ? Object.fromEntries(['x', 'y'].map(key => [key, Math.round(Math.max(-100000, Math.min(100000, island.position[key])))])) : null
  return {
    enabled: bool('enabled', false),
    showLogo: bool('showLogo', true),
    mode: ['mainland', 'floating'].includes(island.mode) ? island.mode : 'mainland',
    showTrackProgress: bool('showTrackProgress', false),
    displayId: plainText(island.displayId) && island.displayId.trim() ? island.displayId.trim() : 'primary',
    position,
    alwaysTwoLines: bool('alwaysTwoLines', false),
    hideTranslation: bool('hideTranslation', false),
    songInfoOnly: bool('songInfoOnly', false),
    boldText: bool('boldText', false),
    fontFamily: plainText(island.fontFamily) ? island.fontFamily.trim() : '',
    fontSize: Math.round(number('fontSize', 22, 14, 40)),
    karaokeEnabled: bool('karaokeEnabled', true),
    doubleClickToOpen: bool('doubleClickToOpen', true),
    autoHide: bool('autoHide', true),
    idleHideSeconds: Math.round(number('idleHideSeconds', 20, 0, 3600)),
    hideOnFullscreen: bool('hideOnFullscreen', false),
    hideOnLyricView: bool('hideOnLyricView', true),
    opacity: number('opacity', 1, .2, 1),
    backgroundOpacity: number('backgroundOpacity', 1, 0, 1),
    colors: { text: color('text', '#ffffff'), inactive: color('inactive', '#656565'), background: color('background', '#000000') },
    scale: number('scale', 1, .5, 2),
    leftContent: ['none', 'logo', 'cover'].includes(island.leftContent) ? island.leftContent : 'logo',
    rightContent: ['none', 'logo', 'cover'].includes(island.rightContent) ? island.rightContent : 'cover'
  }
}

/** 任务栏歌词只接受已实现的偏好；旧设置补全默认值，尺寸使用有限 DIP 数值。 */
function normalizeTaskbarLyrics(value) {
  const taskbar = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  const bool = (key, fallback) => typeof taskbar[key] === 'boolean' ? taskbar[key] : fallback
  const choice = (key, options, fallback) => options.includes(taskbar[key]) ? taskbar[key] : fallback
  const number = (key, fallback, minimum, maximum) => Number.isFinite(taskbar[key])
    ? Math.max(minimum, Math.min(maximum, taskbar[key])) : fallback
  const plainText = text => typeof text === 'string' && text.length <= 100 && !/[\x00-\x1f\x7f-\x9f]/.test(text)
  return {
    enabled: bool('enabled', false), embed: bool('embed', true),
    pollingRate: choice('pollingRate', ['low', 'medium', 'high'], 'medium'),
    displayId: plainText(taskbar.displayId) && taskbar.displayId.trim() ? taskbar.displayId.trim() : 'primary',
    region: choice('region', ['auto', 'start', 'end'], 'auto'),
    windowAlignment: choice('windowAlignment', ['auto', 'start', 'center', 'end'], 'auto'),
    contentAlignment: choice('contentAlignment', ['auto', 'left', 'center', 'right'], 'auto'),
    albumAlignment: choice('albumAlignment', ['auto', 'left', 'right'], 'auto'),
    originalPosition: choice('originalPosition', ['top', 'bottom'], 'top'),
    adaptive: bool('adaptive', true), colorMode: choice('colorMode', ['taskbar', 'light', 'dark'], 'taskbar'),
    doubleLine: bool('doubleLine', true), karaoke: bool('karaoke', true),
    hideTranslation: bool('hideTranslation', false), songInfoOnly: bool('songInfoOnly', false),
    autoHide: bool('autoHide', false), fontScale: number('fontScale', 1, .5, 2),
    fontFamily: plainText(taskbar.fontFamily) ? taskbar.fontFamily.trim() : '',
    transition: choice('transition', ['none', 'fade', 'slide'], 'slide'),
    showAlbum: bool('showAlbum', true), showControls: bool('showControls', true), showLogo: bool('showLogo', false),
    verticalOffset: Math.round(number('verticalOffset', 0, -200, 200)),
    lineGap: Math.round(number('lineGap', 0, -10, 40)),
    maxWidth: Number.isFinite(taskbar.maxWidth) && taskbar.maxWidth > 0 ? Math.round(number('maxWidth', 0, 120, 8192)) : 0,
    marginStart: Math.round(number('marginStart', 0, 0, 2000)), marginEnd: Math.round(number('marginEnd', 0, 0, 2000))
  }
}

function ensureSchema(settings) {
  assertSafeKeys(settings)
  let normalized = cloneDeep(settings)
  if (!isPlainObject(normalized)) {
    normalized = {}
  }
  if (normalized.schemaVersion == null) {
    normalized.schemaVersion = CURRENT_SCHEMA_VERSION
  }
  if (normalized.schemaVersion < CURRENT_SCHEMA_VERSION) {
    normalized.schemaVersion = CURRENT_SCHEMA_VERSION
    normalized = mergeDeep(defaultsCache, normalized)
  } else {
    normalized = mergeDeep(defaultsCache, normalized)
  }
  const desktop = isPlainObject(normalized.desktopLyrics) ? normalized.desktopLyrics : {}
  if (!isPlainObject(normalized.playback)) normalized.playback = cloneDeep(defaultsCache.playback)
  normalized.playback.showTranslation = typeof normalized.playback.showTranslation === 'boolean' ? normalized.playback.showTranslation : true
  normalized.playback.restartOnPreviousNearEnd = normalized.playback.restartOnPreviousNearEnd === true
  normalized.playback.volumeCurveEnabled = normalized.playback.volumeCurveEnabled === true
  for (const key of ['smoothTrackSwitch', 'preloadNextTrack', 'skipTrailingSilence']) {
    normalized.playback[key] = typeof normalized.playback[key] === 'boolean' ? normalized.playback[key] : true
  }
  normalized.playback.syncPlayHistory = typeof normalized.playback.syncPlayHistory === 'boolean' ? normalized.playback.syncPlayHistory : true
  const library = isPlainObject(normalized.playback.lyricLibrary) ? normalized.playback.lyricLibrary : {}
  normalized.playback.lyricLibrary = {
    enabled: typeof library.enabled === 'boolean' ? library.enabled : true,
    autoSave: typeof library.autoSave === 'boolean' ? library.autoSave : true,
    minMatch: ['exact', 'high', 'medium', 'any'].includes(library.minMatch) ? library.minMatch : 'high',
    autoUpdate: typeof library.autoUpdate === 'boolean' ? library.autoUpdate : true
  }
  normalized.playback.romanization = ['off', 'on'].includes(normalized.playback.romanization) ? normalized.playback.romanization : 'off'
  for (const [key, fallback] of Object.entries({ preferSimplifiedChinese: true, segmentLyrics: false, showProfanity: false })) {
    normalized.playback[key] = typeof normalized.playback[key] === 'boolean' ? normalized.playback[key] : fallback
  }
  normalized.playback.quality = ['128', '320', 'flac', 'high'].includes(normalized.playback.quality) ? normalized.playback.quality : '128'
  normalized.playback.audioOutput = normalizeAudioOutput(normalized.playback.audioOutput)
  if (!isPlainObject(normalized.download)) normalized.download = cloneDeep(defaultsCache.download)
  normalized.download.offlinePlaylistCacheEnabled = typeof normalized.download.offlinePlaylistCacheEnabled === 'boolean' ? normalized.download.offlinePlaylistCacheEnabled : true
  normalized.download.cacheSizeIndex = Number.isInteger(normalized.download.cacheSizeIndex) && normalized.download.cacheSizeIndex >= 0 && normalized.download.cacheSizeIndex <= 5 ? normalized.download.cacheSizeIndex : 0
  normalized.download.concurrentDownloads = Number.isInteger(normalized.download.concurrentDownloads) ? Math.min(10, Math.max(1, normalized.download.concurrentDownloads)) : 3
  normalized.download.quality = ['follow', '128', '320', 'flac', 'high'].includes(normalized.download.quality) ? normalized.download.quality : 'follow'
  normalized.download.downloadPath = typeof normalized.download.downloadPath === 'string' && path.isAbsolute(normalized.download.downloadPath) && !normalized.download.downloadPath.includes('\0') ? path.resolve(normalized.download.downloadPath) : defaultsCache.download.downloadPath
  for (const key of ['embedMetadata', 'embedCover', 'saveLyrics']) normalized.download[key] = typeof normalized.download[key] === 'boolean' ? normalized.download[key] : true
  const offlineCachePath = normalized.download.offlineCachePath
  normalized.download.offlineCachePath = typeof offlineCachePath === 'string' && path.isAbsolute(offlineCachePath) && !offlineCachePath.includes('\0') ? path.resolve(offlineCachePath) : ''
  normalized.fullscreenLyrics = normalizeFullscreenLyrics(normalized.fullscreenLyrics)
  normalized.desktopLyrics = normalizeDesktopLyrics(desktop)
  normalized.islandLyrics = normalizeIslandLyrics(normalized.islandLyrics)
  normalized.taskbarLyrics = normalizeTaskbarLyrics(normalized.taskbarLyrics)
  if (!isPlainObject(normalized.custom)) normalized.custom = cloneDeep(defaultsCache.custom)
  normalized.custom.disableDynamicCursor = normalized.custom.disableDynamicCursor === true
  normalized.custom.backgroundImage = normalizeBackgroundImageId(normalized.custom.backgroundImage)
  normalized.custom.backgroundThemeSource = normalizeBackgroundImageId(normalized.custom.backgroundThemeSource)
  const backgroundPaletteEnabled = settings?.custom?.backgroundPaletteEnabled
  normalized.custom.backgroundPaletteEnabled = typeof backgroundPaletteEnabled === 'boolean'
    ? backgroundPaletteEnabled : !normalized.custom.backgroundImage
  normalized.custom.backgroundEffects = normalizeBackgroundEffects(normalized.custom.backgroundEffects)
  normalized.audioEffects = normalizeAudioEffects(normalized.audioEffects)
  normalized.audioVisualizer = normalizeAudioVisualizer(normalized.audioVisualizer)
  if (!isPlainObject(normalized.software)) normalized.software = cloneDeep(defaultsCache.software)
  normalized.software.telemetryEnabled = normalized.software.telemetryEnabled === true
  normalized.software.minimizeToTray = normalized.software.minimizeToTray === true
  normalized.software.promptBeforeClose = typeof normalized.software.promptBeforeClose === 'boolean' ? normalized.software.promptBeforeClose : true
  normalized.software.proxy = normalizeProxySettings(normalized.software.proxy)
  const updates = isPlainObject(normalized.software.updates) ? normalized.software.updates : {}
  normalized.software.updates = {
    autoCheck: typeof updates.autoCheck === 'boolean' ? updates.autoCheck : true,
    autoDownload: typeof updates.autoDownload === 'boolean' ? updates.autoDownload : false,
    channel: ['stable', 'beta'].includes(updates.channel) ? updates.channel : 'stable'
  }
  const mirrorUrl = normalizeMirrorUrl(updates.mirror?.url)
  if (mirrorUrl) normalized.software.updates.mirror = { url: mirrorUrl, enabled: updates.mirror.enabled === true }
  return normalized
}

function notifyListeners() {
  const snapshot = cloneDeep(settingsCache)
  listeners.forEach((listener) => {
    try {
      listener(snapshot)
    } catch (err) {
      logger.error('settingsStore', 'listener error', err)
    }
  })
}

async function readSettingsFromDisk() {
  try {
    const raw = await fsp.readFile(settingsFilePath, 'utf8')
    return JSON.parse(raw)
  } catch (err) {
    if (err.code !== 'ENOENT') {
      logger.warn('settingsStore', '读取设置文件失败，将使用默认值', err)
      if (err instanceof SyntaxError) {
        const timestamp = new Date().toISOString().replace(/[:.]/g, '-')
        const backupPath = settingsFilePath.replace(/\.json$/i, `.corrupt-${timestamp}.json`)
        try {
          await fsp.rename(settingsFilePath, backupPath)
          logger.warn('settingsStore', `损坏的设置已备份到 ${backupPath}`)
        } catch (backupError) {
          logger.warn('settingsStore', '备份损坏设置失败', backupError)
        }
      }
    }
    return null
  }
}

/** 临时文件原子替换正式设置；失败时清理本次临时文件并保留原文件。 */
async function writeSettingsToDisk(settings) {
  const data = JSON.stringify(settings, null, 2)
  const temporaryPath = `${settingsFilePath}.${process.pid}.tmp`
  try {
    await fsp.writeFile(temporaryPath, data, 'utf8')
    await fsp.rename(temporaryPath, settingsFilePath)
  } catch (error) {
    try {
      await fsp.unlink(temporaryPath)
    } catch (cleanupError) {
      if (cleanupError.code !== 'ENOENT') {
        logger.warn('settingsStore', '清理设置临时文件失败', cleanupError)
      }
    }
    throw error
  }
}

function createDefaults(app) {
  const downloadsDir = app.getPath('downloads')
  const userDataDir = app.getPath('userData')
  const cacheDir = path.join(userDataDir, 'Cache')

  return {
    schemaVersion: CURRENT_SCHEMA_VERSION,
    playback: {
      fullscreenLyrics: true,
      enqueueFullPlaylist: true,
      restartOnPreviousNearEnd: false,
      volumeCurveEnabled: false,
      smoothTrackSwitch: true,
      preloadNextTrack: true,
      skipTrailingSilence: true,
      syncPlayHistory: true,
      showTranslation: true,
      lyricLibrary: { enabled: true, autoSave: true, minMatch: 'high', autoUpdate: true },
      romanization: 'off',
      preferSimplifiedChinese: true,
      segmentLyrics: false,
      showProfanity: false,
      quality: '128',
      audioOutput: normalizeAudioOutput()
    },
    fullscreenLyrics: normalizeFullscreenLyrics(),
    desktopLyrics: { ...desktopLyricDefaults },
    islandLyrics: normalizeIslandLyrics(),
    taskbarLyrics: normalizeTaskbarLyrics(),
    audioEffects: normalizeAudioEffects(),
    audioVisualizer: normalizeAudioVisualizer(),
    download: {
      offlinePlaylistCacheEnabled: true,
      offlineCachePath: '',
      downloadPath: path.join(downloadsDir, 'BetterKugou'),
      cachePath: cacheDir,
      cacheSizeIndex: 0,
      concurrentDownloads: 3,
      quality: 'follow', embedMetadata: true, embedCover: true, saveLyrics: true
    },
    custom: {
      playerStyle: 'default',
      disableDynamicCursor: false,
      theme: 'dark',
      themePackages: [],
      backgroundImage: '',
      backgroundThemeSource: '',
      backgroundPaletteEnabled: true,
      backgroundEffects: normalizeBackgroundEffects(),
      customTheme: {
        primary: '#667eea',
        hover: '#764ba2',
        background: '#1f1f1f'
      }
    },
    software: {
      autoLaunch: false,
      telemetryEnabled: false,
      updates: { autoCheck: true, autoDownload: false, channel: 'stable' },
      proxy: { mode: 'auto', server: '' },
      restorePlaylist: true,
      restorePlaybackState: true,
      defaultPage: 'home',
      minimizeToTray: false,
      promptBeforeClose: true
    },
    session: {
      playlist: [],
      playlistIndex: 0,
      currentSong: null,
      playbackState: {
        isPlaying: false,
        currentTime: 0,
        duration: 0,
        volume: 80,
        playMode: 'loop'
      }
    }
  }
}

async function initSettingsStore(app) {
  if (initPromise) return initPromise
  initPromise = (async () => {
    appRef = app
    const userDataDir = app.getPath('userData')
    settingsFilePath = path.join(userDataDir, 'settings.json')
    defaultsCache = createDefaults(app)

    let stored = await readSettingsFromDisk()
    if (!stored) {
      stored = cloneDeep(defaultsCache)
      await writeSettingsToDisk(stored)
    }

    const initialized = ensureSchema(stored)

    if (!initialized.software) {
      initialized.software = {}
    }

    if (isAutoLaunchSupported()) {
      try {
        const applied = setAutoLaunchEnabled(app, Boolean(initialized.software.autoLaunch))
        initialized.software.autoLaunch = applied
      } catch (err) {
        logger.warn('settingsStore', '初始化自启设置失败，将以系统实际状态为准', err)
        try {
          const actual = getAutoLaunchEnabled(app)
          initialized.software.autoLaunch = actual
        } catch (readErr) {
          logger.warn('settingsStore', '读取系统自启状态失败，默认关闭', readErr)
          initialized.software.autoLaunch = false
        }
      }
    } else {
      initialized.software.autoLaunch = false
    }

    // 如果 ensureSchema 增补了字段或修正了自启状态，写回磁盘
    await writeSettingsToDisk(initialized)
    settingsCache = initialized

    return settingsCache
  })()
  return initPromise
}

function getSettings() {
  if (!settingsCache) {
    throw new Error('Settings store not initialized')
  }
  return cloneDeep(settingsCache)
}

/** 按调用顺序执行整个设置事务，成功落盘后才发布缓存和通知。 */
async function setSettings(nextSettings, { merge = true, removedPaths = [], allowTelemetryChange = false, fromBackup = false } = {}) {
  if (!settingsCache) {
    throw new Error('Settings store not initialized')
  }
  if (!isPlainObject(nextSettings)) {
    throw new TypeError('Settings payload must be an object')
  }
  assertSafeKeys(nextSettings)
  if (!Array.isArray(removedPaths) || removedPaths.length > 4096 || removedPaths.some(keys =>
    !Array.isArray(keys) || !keys.length || keys.length > 32 || keys.some(key => typeof key !== 'string' || !key || UNSAFE_KEYS.has(key)))) {
    throw new TypeError('Invalid settings removal paths')
  }
  const payload = cloneDeep(nextSettings)
  const removals = cloneDeep(removedPaths)
  const task = commitQueue.then(() => commitSettings(payload, { merge, removals, allowTelemetryChange, fromBackup }))
  // 调用者仍能收到本次失败，后续事务继续使用最后一次成功的缓存。
  commitQueue = task.catch(() => {})
  return task
}

/** 队列内读取已提交状态，协调系统自启设置与磁盘提交，失败时保留旧缓存。 */
async function commitSettings(nextSettings, { merge, removals, allowTelemetryChange, fromBackup }) {
  let updated
  if (merge) {
    const base = removals.length ? cloneDeep(settingsCache) : settingsCache
    // Apply removals before the final patch: delete-then-edit of a subtree must not restore its old fields.
    for (const keys of removals) {
      let parent = base
      for (const key of keys.slice(0, -1)) parent = isPlainObject(parent) ? parent[key] : null
      if (isPlainObject(parent)) delete parent[keys.at(-1)]
    }
    updated = mergeDeep(base, nextSettings)
  } else {
    updated = cloneDeep(nextSettings)
  }
  updated = ensureSchema(updated)
  if (fromBackup) {
    if (updated.software.updates.mirror) updated.software.updates.mirror.enabled = false
    updated.software.proxy = cloneDeep(settingsCache.software.proxy)
  } else if (!merge && !Object.hasOwn(nextSettings.software?.updates || {}, 'mirror')) {
    delete updated.software.updates.mirror
  } else if (settingsCache.software.updates.mirror) {
    updated.software.updates.mirror = cloneDeep(settingsCache.software.updates.mirror)
  } else {
    delete updated.software.updates.mirror
  }
  if (fromBackup) updated.playback.audioOutput = cloneDeep(settingsCache.playback.audioOutput)
  // 只有主窗口显式编辑能改变本机授权，导入和排队中的旧快照保留最近一次已提交的选择。
  if (!merge || !allowTelemetryChange || typeof nextSettings.software?.telemetryEnabled !== 'boolean') {
    updated.software.telemetryEnabled = settingsCache.software.telemetryEnabled
  }
  // 路径只能在迁移已校验后提交；旧草稿、重置和导入不能绕过文件迁移。
  updated.download.offlineCachePath = settingsCache.download.offlineCachePath
  if (fromBackup) {
    // 新备份没有播放快照。读取事务中的最新会话，避免导入覆盖排队中的进度保存。
    if (!Object.hasOwn(nextSettings, 'session')) updated.session = settingsCache.session
    updated.download.cachePath = settingsCache.download.cachePath
  }
  if (!updated.software) {
    updated.software = {}
  }

  const requestedAutoLaunch = Boolean(updated.software.autoLaunch)
  let autoLaunchError = null

  if (!isAutoLaunchSupported()) {
    if (requestedAutoLaunch) {
      updated.software.autoLaunch = false
      autoLaunchError = new Error('AUTO_LAUNCH_UNSUPPORTED')
      autoLaunchError.code = 'AUTO_LAUNCH_UNSUPPORTED'
    }
  } else if (appRef) {
    try {
      const applied = setAutoLaunchEnabled(appRef, requestedAutoLaunch)
      updated.software.autoLaunch = applied
    } catch (err) {
      autoLaunchError = err
      try {
        const actual = getAutoLaunchEnabled(appRef)
        updated.software.autoLaunch = actual
      } catch (readErr) {
        updated.software.autoLaunch = false
        if (!autoLaunchError.code) {
          autoLaunchError.code = 'AUTO_LAUNCH_WRITE_FAILED'
        }
        autoLaunchError.cause = autoLaunchError.cause || readErr
        autoLaunchError.details = { readError: readErr }
      }
    }
  }

  try {
    await writeSettingsToDisk(updated)
  } catch (error) {
    if (isAutoLaunchSupported() && appRef && updated.software.autoLaunch !== settingsCache.software.autoLaunch) {
      try {
        setAutoLaunchEnabled(appRef, Boolean(settingsCache.software.autoLaunch))
      } catch (rollbackError) {
        logger.warn('settingsStore', '设置写入失败后恢复系统自启状态失败', rollbackError)
      }
    }
    throw error
  }
  settingsCache = updated
  notifyListeners()

  if (autoLaunchError) {
    throw autoLaunchError
  }

  return getSettings()
}

function onSettingsChange(listener) {
  if (typeof listener !== 'function') return () => {}
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** Only the native update confirmation handler may commit an enabled mirror. */
function setUpdateMirror(value) {
  const url = normalizeMirrorUrl(value?.url)
  if (!settingsCache || !url) return Promise.reject(new TypeError('请填写有效的公开 HTTPS 加速源。'))
  const task = commitQueue.then(async () => {
    const updated = cloneDeep(settingsCache)
    updated.software.updates.mirror = { url, enabled: value.enabled === true }
    await writeSettingsToDisk(updated)
    settingsCache = updated
    notifyListeners()
    return getSettings()
  })
  commitQueue = task.catch(() => {})
  return task
}

/** 迁移专用事务：只提交已验证的缓存目录，避免自启等无关系统副作用。 */
function setOfflineCacheDirectory(directory) {
  if (!settingsCache) return Promise.reject(new Error('Settings store not initialized'))
  if (typeof directory !== 'string' || !path.isAbsolute(directory) || directory.includes('\0')) {
    return Promise.reject(new TypeError('缓存目录必须是绝对路径'))
  }
  const task = commitQueue.then(async () => {
    const updated = cloneDeep(settingsCache)
    updated.download.offlineCachePath = path.resolve(directory)
    // Windows 索引或扫描可能短暂占用设置文件；保持原子替换并只重试占用错误。
    for (let attempt = 0; ; attempt++) {
      try { await writeSettingsToDisk(updated); break } catch (error) {
        if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 4) throw error
        await new Promise(resolve => setTimeout(resolve, 50 * 2 ** attempt))
      }
    }
    settingsCache = updated
    notifyListeners()
    return getSettings()
  })
  commitQueue = task.catch(() => {})
  return task
}

function getSettingsFilePath() {
  return settingsFilePath
}

function getDefaultSettings() {
  if (!defaultsCache) {
    throw new Error('Settings store not initialized')
  }
  return cloneDeep(defaultsCache)
}

function getDefaultPaths() {
  if (!defaultsCache) {
    throw new Error('Settings store not initialized')
  }
  return {
    downloadPath: defaultsCache.download.downloadPath,
    cachePath: defaultsCache.download.cachePath
  }
}

async function overwriteSettings(newSettings) {
  return setSettings(newSettings, { merge: false })
}

/** Prevent a trimmed backup from overwriting the live settings file, including through links. */
async function isLiveSettingsFile(targetPath) {
  const resolve = filename => process.platform === 'win32' ? path.resolve(filename).toLowerCase() : path.resolve(filename)
  if (resolve(targetPath) === resolve(settingsFilePath)) return true
  try {
    const target = await fsp.stat(targetPath, { bigint: true })
    const live = await fsp.stat(settingsFilePath, { bigint: true })
    return live.ino !== 0n && target.ino === live.ino && target.dev === live.dev
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return false
  }
}

/** 导出设置偏好，播放快照与缓存位置由本机设置文件维护。 */
async function exportSettings(targetPath) {
  if (!targetPath) {
    throw new Error('targetPath is required for export')
  }
  if (!settingsCache) throw new Error('Settings store not initialized')
  if (await isLiveSettingsFile(targetPath)) throw new Error('请选择其他位置，不能覆盖应用正在使用的设置文件。')
  const backup = {
    ...settingsCache,
    playback: { ...settingsCache.playback },
    download: { ...settingsCache.download },
    software: { ...settingsCache.software }
  }
  delete backup.session
  delete backup.playback.audioOutput
  delete backup.download.cachePath
  delete backup.download.offlineCachePath
  delete backup.software.telemetryEnabled
  delete backup.software.proxy
  if (backup.software.updates.mirror) {
    backup.software.updates = { ...backup.software.updates, mirror: { ...backup.software.updates.mirror, enabled: false } }
  }
  const data = JSON.stringify(backup, null, 2)
  await fsp.writeFile(targetPath, data, 'utf8')
  return targetPath
}

async function importSettings(sourcePath) {
  const raw = await fsp.readFile(sourcePath, 'utf8')
  const parsed = JSON.parse(raw)
  await setSettings(parsed, { merge: false, fromBackup: true })
  return getSettings()
}

async function ensureCacheDirectory() {
  if (!settingsCache) return
  const cacheDir = settingsCache.download?.cachePath
  if (!cacheDir) return
  try {
    await fsp.mkdir(cacheDir, { recursive: true })
  } catch (err) {
    logger.warn('settingsStore', '创建缓存目录失败', err)
  }
}

module.exports = {
  CURRENT_SCHEMA_VERSION,
  normalizeDesktopLyrics,
  normalizeTaskbarLyrics,
  initSettingsStore,
  getSettings,
  setSettings,
  setOfflineCacheDirectory,
  setUpdateMirror,
  overwriteSettings,
  onSettingsChange,
  getSettingsFilePath,
  getDefaultSettings,
  getDefaultPaths,
  exportSettings,
  importSettings,
  ensureCacheDirectory
}
