// preload.js
const { contextBridge, ipcRenderer, webFrame } = require('electron')

/** 仅订阅白名单频道，隐藏 Electron event 并返回成对的解绑函数。 */
function subscribe(channel, callback) {
  if (typeof callback !== 'function') return () => {}
  const listener = (_event, ...args) => callback(...args)
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}

/** Apply the same pointer policy in the main window and independent overlays. */
if (typeof document !== 'undefined' && webFrame && process.isMainFrame) {
  const cursorAttribute = 'data-bk-default-cursor'
  let enabled = false
  let receivedUpdate = false
  const update = settings => {
    enabled = settings?.custom?.disableDynamicCursor === true
    document.documentElement?.toggleAttribute(cursorAttribute, enabled)
  }
  subscribe('settings:updated', settings => {
    receivedUpdate = true
    update(settings)
  })
  window.addEventListener('DOMContentLoaded', () => {
    // User-origin priority keeps a theme's author CSS from restoring a component cursor.
    webFrame.insertCSS(`html[${cursorAttribute}], html[${cursorAttribute}] *,
      html[${cursorAttribute}] *::before, html[${cursorAttribute}] *::after { cursor: default !important; }`,
    { cssOrigin: 'user' })
    document.documentElement.toggleAttribute(cursorAttribute, enabled)
  }, { once: true })
  ipcRenderer.invoke('settings:get').then(settings => {
    if (!receivedUpdate) update(settings)
  }).catch(() => {
    // The startup window may load before settings; the default is retained until a broadcast.
  })
}

const electronAPI = {
  telemetry: {
    foregroundActivity: () => ipcRenderer.send('telemetry:foreground-activity'),
    getPending: () => ipcRenderer.invoke('telemetry:get-pending'),
    clearPending: () => ipcRenderer.invoke('telemetry:clear-pending')
  },
  audioEffects: {
    getStatus: () => ipcRenderer.invoke('audio-effects:getStatus'),
    listPlugins: () => ipcRenderer.invoke('audio-effects:listPlugins'),
    scan: () => ipcRenderer.invoke('audio-effects:scan'),
    cancelScan: () => ipcRenderer.invoke('audio-effects:cancelScan'),
    chooseDirectory: () => ipcRenderer.invoke('audio-effects:chooseDirectory'),
    addPlugin: id => ipcRenderer.invoke('audio-effects:addPlugin', id),
    removePlugin: id => ipcRenderer.invoke('audio-effects:removePlugin', id),
    movePlugin: request => ipcRenderer.invoke('audio-effects:movePlugin', request),
    setBypass: request => ipcRenderer.invoke('audio-effects:setBypass', request),
    setBuiltinParameters: request => ipcRenderer.invoke('audio-effects:setBuiltinParameters', request),
    setBuiltinSpectrum: instanceId => ipcRenderer.invoke('audio-effects:setBuiltinSpectrum', instanceId),
    setEnabled: enabled => ipcRenderer.invoke('audio-effects:setEnabled', enabled),
    setBufferMs: bufferMs => ipcRenderer.invoke('audio-effects:setBufferMs', bufferMs),
    openEditor: request => ipcRenderer.invoke('audio-effects:openEditor', request),
    closeEditor: id => ipcRenderer.invoke('audio-effects:closeEditor', id),
    setTempoOverride: request => ipcRenderer.invoke('audio-effects:setTempoOverride', request),
    retry: () => ipcRenderer.invoke('audio-effects:retry'),
    retrySave: () => ipcRenderer.invoke('audio-effects:retrySave'),
    acquireMedia: request => ipcRenderer.invoke('audio-effects:acquireMedia', request),
    releaseMedia: id => ipcRenderer.invoke('audio-effects:releaseMedia', id),
    connectAudio: id => ipcRenderer.invoke('audio-effects:connectAudio', id),
    onStatus: callback => subscribe('audio-effects:status', callback),
    onBuiltinSpectrum: callback => subscribe('audio-effects:builtin-spectrum', callback)
  },
  audioVisualizer: {
    getState: () => ipcRenderer.invoke('audio-visualizer:get-state'),
    setPreferences: patch => ipcRenderer.invoke('audio-visualizer:set-preferences', patch),
    show: () => ipcRenderer.invoke('audio-visualizer:show'),
    hide: () => ipcRenderer.invoke('audio-visualizer:hide'),
    resetPosition: () => ipcRenderer.invoke('audio-visualizer:reset-position'),
    setPreviewActive: active => ipcRenderer.send('audio-visualizer:preview', active),
    publishTheme: theme => ipcRenderer.send('audio-visualizer:theme', theme),
    publishFrame: frame => ipcRenderer.send('audio-visualizer:frame', frame),
    onState: callback => subscribe('audio-visualizer:state', callback),
    onFrame: callback => subscribe('audio-visualizer:frame', callback)
  },
  audioOutput: {
    listDevices: () => ipcRenderer.invoke('audio-output:listDevices'),
    connectExclusive: request => ipcRenderer.invoke('audio-output:connectExclusive', request),
    releaseExclusive: connectionId => ipcRenderer.invoke('audio-output:releaseExclusive', connectionId),
    onFailure: callback => subscribe('audio-output:failure', callback)
  },
  waitForBackend: () => ipcRenderer.invoke('backend:ready'),
  notifyReady: () => ipcRenderer.send('renderer:ready'),
  onAppNotice: callback => subscribe('app:notice', callback),
  appDialog: {
    onRequest: callback => subscribe('app-dialog:request', callback),
    onCancel: callback => subscribe('app-dialog:cancel', callback),
    respond: (requestId, result) => ipcRenderer.send('app-dialog:response', requestId, result)
  },
  getStartupFailure: () => ipcRenderer.invoke('app:get-startup-failure'),
  quitAfterStartupFailure: () => ipcRenderer.invoke('app:quit-after-startup-failure'),
  minimize: () => ipcRenderer.send('window-minimize'),
  maximize: () => ipcRenderer.send('window-maximize'),
  toggleFullscreen: () => ipcRenderer.send('window-toggle-fullscreen'),
  unmaximize: () => ipcRenderer.send('window-unmaximize'),
  close: () => ipcRenderer.send('window-close'),
  onMaximized: (cb) => subscribe('window-is-maximized', cb),
  onUnmaximized: (cb) => subscribe('window-is-unmaximized', cb),
  onWindowVisibility: callback => subscribe('window:visibility', callback),

  // 外部链接打开 API
  openExternal: (url) => ipcRenderer.invoke('open-external', url),
  writeClipboardText: (text) => ipcRenderer.invoke('clipboard:write-text', text),
  downloads: {
    getState: () => ipcRenderer.invoke('downloads:get-state'),
    enqueue: (request) => ipcRenderer.invoke('downloads:enqueue', request),
    pause: (id) => ipcRenderer.invoke('downloads:pause', id),
    resume: (id) => ipcRenderer.invoke('downloads:resume', id),
    cancel: (id) => ipcRenderer.invoke('downloads:cancel', id),
    retry: (id) => ipcRenderer.invoke('downloads:retry', id),
    retryMetadata: (id) => ipcRenderer.invoke('downloads:retry-metadata', id),
    reveal: (id) => ipcRenderer.invoke('downloads:reveal', id),
    chooseDirectory: () => ipcRenderer.invoke('downloads:choose-directory'),
    onState: (callback) => subscribe('downloads:state', callback)
  },

  // 私有离线资源只通过固定操作访问，不暴露文件路径或通用下载能力。
  playlistCache: {
    setSession: (session) => ipcRenderer.invoke('playlist-cache:set-session', session),
    getState: () => ipcRenderer.invoke('playlist-cache:get-state'),
    chooseDirectory: () => ipcRenderer.invoke('playlist-cache:choose-directory'),
    readPlaylist: (id = null) => ipcRenderer.invoke('playlist-cache:read-playlist', id),
    touchPlaylist: (id) => ipcRenderer.invoke('playlist-cache:touch-playlist', id),
    updatePlaylist: request => ipcRenderer.invoke('playlist-cache:update-playlist', request),
    listSongs: page => ipcRenderer.invoke('playlist-cache:list-songs', page),
    removeSong: request => ipcRenderer.invoke('playlist-cache:remove-song', request),
    invalidateSource: leaseId => ipcRenderer.invoke('playlist-cache:invalidate-source', leaseId),
    putPlaylist: (snapshot) => ipcRenderer.invoke('playlist-cache:put-playlist', snapshot),
    removePlaylist: (id) => ipcRenderer.invoke('playlist-cache:remove-playlist', id),
    cacheSong: (request) => ipcRenderer.invoke('playlist-cache:cache-song', request),
    getSource: (request) => ipcRenderer.invoke('playlist-cache:get-source', request),
    releaseSource: (leaseId) => ipcRenderer.invoke('playlist-cache:release-source', leaseId),
    readLyrics: (hash) => ipcRenderer.invoke('playlist-cache:read-lyrics', hash),
    putLyrics: (request) => ipcRenderer.invoke('playlist-cache:put-lyrics', request),
    getArtwork: (url) => ipcRenderer.invoke('playlist-cache:get-artwork', url),
    getArtworkForDisplay: url => ipcRenderer.invoke('playlist-cache:get-artwork-for-display', url),
    cacheArtwork: (url) => ipcRenderer.invoke('playlist-cache:cache-artwork', url),
    pause: (id = null) => ipcRenderer.invoke('playlist-cache:pause', id),
    resume: (id = null) => ipcRenderer.invoke('playlist-cache:resume', id),
    retry: (id = null) => ipcRenderer.invoke('playlist-cache:retry', id),
    retryNetwork: () => ipcRenderer.invoke('playlist-cache:retry-network'),
    clear: () => ipcRenderer.invoke('playlist-cache:clear'),
    onState: (callback) => subscribe('playlist-cache:state', callback),
    onSourceReady: (callback) => subscribe('playlist-cache:source-ready', callback),
    onAuthExpired: (callback) => subscribe('playlist-cache:auth-expired', callback)
  },

  // 歌词版本仅按歌曲标识读写，不提供文件路径或通用文件系统能力。
  lyricLibrary: {
    list: () => ipcRenderer.invoke('lyric-library:list'),
    read: (hash) => ipcRenderer.invoke('lyric-library:read', hash),
    saveOnline: (request) => ipcRenderer.invoke('lyric-library:save-online', request),
    saveEdit: (request) => ipcRenderer.invoke('lyric-library:save-edit', request),
    select: (request) => ipcRenderer.invoke('lyric-library:select', request),
    onChanged: (callback) => subscribe('lyric-library:changed', callback)
  },

  // 更新任务只接受已检查出的资产 ID；安装始终经过主窗口确认。
  networkProxy: {
    getState: () => ipcRenderer.invoke('network-proxy:get-state'),
    refresh: (testServer = false) => ipcRenderer.invoke('network-proxy:refresh', testServer)
  },
  updates: {
    getState: () => ipcRenderer.invoke('updates:get-state'),
    check: () => ipcRenderer.invoke('updates:check'),
    download: (assetId) => ipcRenderer.invoke('updates:download', assetId),
    cancel: () => ipcRenderer.invoke('updates:cancel'),
    configureMirror: (request) => ipcRenderer.invoke('updates:configure-mirror', request),
    revealDownloadedFile: () => ipcRenderer.invoke('updates:reveal'),
    requestInstall: () => ipcRenderer.invoke('updates:install'),
    openInstaller: () => ipcRenderer.invoke('updates:open-installer'),
    restart: () => ipcRenderer.invoke('updates:restart'),
    defer: () => ipcRenderer.invoke('updates:defer'),
    onState: (callback) => subscribe('updates:state', callback),
    onPrepareForInstall: (callback) => subscribe('updates:prepare-install', callback),
    completePrepareForInstall: (requestId, result) => ipcRenderer.invoke('updates:prepare-install-complete', requestId, result)
  },

  // 全局快捷键 API
  registerGlobalShortcut: (accelerator, action) =>
    ipcRenderer.invoke('shortcut:register', accelerator, action),
  unregisterGlobalShortcut: (accelerator) =>
    ipcRenderer.invoke('shortcut:unregister', accelerator),
  testGlobalShortcut: (accelerator) =>
    ipcRenderer.invoke('shortcut:test', accelerator),
  onGlobalShortcut: (callback) => {
    if (typeof callback !== 'function') return () => {}
    const listener = (_event, action) => callback(action)
    ipcRenderer.on('shortcut:triggered', listener)
    return () => ipcRenderer.removeListener('shortcut:triggered', listener)
  },

  // 内存清理 API
  onMemoryCleanup: (callback) => {
    if (typeof callback !== 'function') return () => {}
    const listener = () => callback()
    ipcRenderer.on('memory-cleanup', listener)
    return () => ipcRenderer.removeListener('memory-cleanup', listener)
  },

  // 播放器相关: 向主进程汇报当前歌曲/状态
  updateTrack: (track, instance) => {
    if (track === null) { ipcRenderer.send('player:track-update', null); return }
    if (!track || typeof track !== 'object') return
    const payload = {
      trackId: typeof track.trackId === 'string' ? track.trackId : null,
      title: track.title || track.name || '未知歌曲',
      cover: track.cover || track.pic || track.image || null,
      artist: track.artist || track.singername || '未知歌手'
    }
    if (Number.isSafeInteger(instance?.id) && instance.id > 0) {
      ipcRenderer.send('player:track-update', payload, { id: instance.id, natural: instance.natural === true })
    } else ipcRenderer.send('player:track-update', payload)
  },
  updatePlaybackState: (isPlaying) => {
    ipcRenderer.send('player:playback-state', isPlaying ? 'playing' : 'paused')
  },
  updateVolume: (volume, isMuted) => {
    if (Number.isFinite(volume) && volume >= 0 && volume <= 100 && typeof isMuted === 'boolean') {
      ipcRenderer.send('player:volume-update', volume, isMuted)
    }
  },
  setLyricViewVisible: (visible) => {
    if (typeof visible === 'boolean') ipcRenderer.send('player:lyric-view-visible', visible)
  },
  updateLyrics: (lyrics, trackId) => {
    if (Array.isArray(lyrics)) {
      ipcRenderer.send('player:lyric-update', lyrics, typeof trackId === 'string' ? trackId : undefined)
    } else {
      console.warn('preload', '歌词必须是数组')
    }
  },
  updateCurrentTime: (time) => {
    if (Number.isFinite(time) && time >= 0) {
      ipcRenderer.send('player:time-update', time * 1000) // 转换为毫秒
    }
  },
  updatePlaybackTime: (time, meta) => {
    if (Number.isFinite(time) && time >= 0) {
      ipcRenderer.send('player:time-update', time, {
        trackId: typeof meta?.trackId === 'string' ? meta.trackId : undefined,
        duration: Number.isFinite(meta?.duration) && meta.duration >= 0 ? meta.duration : undefined,
        advancing: meta?.advancing === true,
        playbackRate: Number.isFinite(meta?.playbackRate) && meta.playbackRate > 0 ? meta.playbackRate : 1,
        discontinuity: meta?.discontinuity === true
      })
    }
  },
  onPlayerControl: callback => subscribe('player:control', callback),

  // 桌面歌词相关API
  taskbarLyric: {
    show: () => ipcRenderer.invoke('taskbar-lyric:show'),
    hide: () => ipcRenderer.invoke('taskbar-lyric:hide'),
    resetPosition: () => ipcRenderer.invoke('taskbar-lyric:reset-position'),
    getDisplays: () => ipcRenderer.invoke('taskbar-lyric:get-displays'),
    getCapabilities: () => ipcRenderer.invoke('taskbar-lyric:get-capabilities'),
    getState: () => ipcRenderer.invoke('taskbar-lyric:get-state'),
    onState: callback => subscribe('taskbar-lyric:state', callback),
    onDisplaysChanged: callback => subscribe('taskbar-lyric:displays-changed', callback)
  },
  islandLyric: {
    show: () => ipcRenderer.invoke('island-lyric:show'),
    getDisplays: () => ipcRenderer.invoke('island-lyric:get-displays'),
    getCapabilities: () => ipcRenderer.invoke('island-lyric:get-capabilities'),
    onDisplaysChanged: callback => subscribe('island-lyric:displays-changed', callback),
    setLyricViewOpen: visible => { if (typeof visible === 'boolean') ipcRenderer.send('island-lyric:main-lyrics', visible) }
  },
  desktopLyric: {
    toggle: () => ipcRenderer.invoke('desktop-lyric:toggle'),
    show: () => ipcRenderer.invoke('desktop-lyric:show'),
    hide: () => ipcRenderer.invoke('desktop-lyric:hide'),
    resetPosition: () => ipcRenderer.invoke('desktop-lyric:reset-position')
  },

  // 日志 API
  initLogger: () => ipcRenderer.invoke('logger:init'),
  writeLog: entry => ipcRenderer.invoke('logger:write', entry),
  logs: {
    getStatus: () => ipcRenderer.invoke('logger:status'),
    export: scope => scope === 'current' || scope === 'previous'
      ? ipcRenderer.invoke('logger:export', scope)
      : { status: 'unavailable' }
  },

  // 配置 API
  getConfig: () => ipcRenderer.invoke('config:get'),
  setConfig: (config) => ipcRenderer.invoke('config:set', config),

  // 主题管理 API
  storeBackgroundImage: bytes => ipcRenderer.invoke('background-image:store', bytes),
  readBackgroundImageForSampling: id => ipcRenderer.invoke('background-image:read-for-sampling', id),
  loadThemesConfig: () => ipcRenderer.invoke('theme:load-config'),
  getAvailableThemes: () => ipcRenderer.invoke('theme:get-available'),
  setActiveTheme: (themeName) => ipcRenderer.invoke('theme:set-active', themeName),
  onThemeChange: (callback) => {
    if (typeof callback !== 'function') return () => {}
    const listener = (_event, theme) => callback(theme)
    ipcRenderer.on('theme:changed', listener)
    return () => ipcRenderer.removeListener('theme:changed', listener)
  }
}

// MessagePorts cannot cross contextBridge as return values. Transfer only this fixed audio capability.
ipcRenderer.on('audio-effects:port', (event, data) => {
  const port = event.ports?.[0]
  if (!port || typeof data?.connectionId !== 'string') { port?.close(); return }
  window.postMessage({ type: 'bk-audio-effects-port', connectionId: data.connectionId }, '*', [port])
})

ipcRenderer.on('audio-output:port', (event, data) => {
  const port = event.ports?.[0]
  if (!port) return
  if (typeof data?.connectionId !== 'string') { port.close(); return }
  window.postMessage({ type: 'bk-audio-output-port', connectionId: data.connectionId }, '*', [port])
})

const settingsAPI = {
  get: () => ipcRenderer.invoke('settings:get'),
  getDefaults: () => ipcRenderer.invoke('settings:get-defaults'),
  getDefaultPaths: () => ipcRenderer.invoke('settings:get-default-paths'),
  set: (payload) => ipcRenderer.invoke('settings:set', payload),
  patch: (payload, removedPaths = []) => ipcRenderer.invoke('settings:patch', payload, removedPaths),
  export: (targetPath) => ipcRenderer.invoke('settings:export', targetPath),
  import: () => ipcRenderer.invoke('settings:import'),
  chooseDirectory: (options) => ipcRenderer.invoke('settings:choose-directory', options),
  onUpdate: (callback) => {
    if (typeof callback !== 'function') return () => {}
    const listener = (_event, settings) => callback(settings)
    ipcRenderer.on('settings:updated', listener)
    return () => ipcRenderer.removeListener('settings:updated', listener)
  }
}

contextBridge.exposeInMainWorld('electronAPI', electronAPI)
contextBridge.exposeInMainWorld('settingsAPI', settingsAPI)

contextBridge.exposeInMainWorld('loadingAPI', {
  onProgress: (callback) => subscribe('loading-progress', callback)
})

contextBridge.exposeInMainWorld('desktopLyricAPI', {
  reportNotice: payload => ipcRenderer.send('app:report-notice', payload),
  onSongUpdate: (callback) => subscribe('desktop-lyric:song-update', callback),
  onLyricUpdate: (callback) => subscribe('desktop-lyric:lyric-update', callback),
  onTimeUpdate: (callback) => subscribe('desktop-lyric:time-update', callback),
  onPlaybackUpdate: (callback) => subscribe('desktop-lyric:playback-update', callback),
  onRuntimeState: (callback) => subscribe('desktop-lyric:runtime-state', callback),
  onError: (callback) => subscribe('desktop-lyric:error', callback),
  onSettingsUpdate: (callback) => subscribe('desktop-lyric:settings-update', callback),
  onLockChanged: (callback) => subscribe('desktop-lyric:lock-changed', callback),
  changeSize: (size) => {
    return ['small', 'medium', 'large'].includes(size)
      ? ipcRenderer.invoke('desktop-lyric:size-changed', size)
      : Promise.resolve({ success: false, error: '无效的歌词字号' })
  },
  changeTheme: (theme) => {
    return ['classic', 'gradient', 'minimal'].includes(theme)
      ? ipcRenderer.invoke('desktop-lyric:theme-changed', theme)
      : Promise.resolve({ success: false, error: '无效的歌词样式' })
  },
  setLocked: (locked) => typeof locked === 'boolean'
    ? ipcRenderer.invoke('desktop-lyric:set-locked', locked)
    : Promise.resolve({ success: false, error: '无效的锁定状态' }),
  setTranslation: (show) => typeof show === 'boolean'
    ? ipcRenderer.invoke('desktop-lyric:set-translation', show)
    : Promise.resolve({ success: false, error: '无效的翻译状态' }),
  control: (action) => ['prev', 'toggle', 'next'].includes(action)
    ? ipcRenderer.invoke('desktop-lyric:control', action)
    : Promise.resolve({ success: false, error: '无效的播放操作' }),
  beginResize: () => ipcRenderer.invoke('desktop-lyric:begin-resize'),
  resize: () => ipcRenderer.send('desktop-lyric:resize'),
  endResize: () => ipcRenderer.send('desktop-lyric:end-resize'),
  resizeBy: (delta) => ipcRenderer.invoke('desktop-lyric:resize-by', {
    width: delta?.width, height: delta?.height
  }),
  close: () => ipcRenderer.send('desktop-lyric:close')
})

contextBridge.exposeInMainWorld('audioVisualizerAPI', {
  getState: () => ipcRenderer.invoke('audio-visualizer:get-state'),
  hide: () => ipcRenderer.invoke('audio-visualizer:hide'),
  onState: callback => subscribe('audio-visualizer:state', callback),
  onFrame: callback => subscribe('audio-visualizer:frame', callback)
})

contextBridge.exposeInMainWorld('taskbarLyricAPI', {
  reportNotice: payload => ipcRenderer.send('app:report-notice', payload),
  onSongUpdate: callback => subscribe('taskbar-lyric:song-update', callback),
  onLyricUpdate: callback => subscribe('taskbar-lyric:lyric-update', callback),
  onTimeUpdate: callback => subscribe('taskbar-lyric:time-update', callback),
  onPlaybackUpdate: callback => subscribe('taskbar-lyric:playback-update', callback),
  onSettingsUpdate: callback => subscribe('taskbar-lyric:settings-update', callback),
  onRuntimeState: callback => subscribe('taskbar-lyric:runtime-state', callback),
  onState: callback => subscribe('taskbar-lyric:state', callback),
  onError: callback => subscribe('taskbar-lyric:error', callback),
  control: action => ['prev', 'toggle', 'next'].includes(action)
    ? ipcRenderer.invoke('taskbar-lyric:control', action)
    : Promise.resolve({ success: false, error: '无效的播放操作' }),
  close: () => ipcRenderer.invoke('taskbar-lyric:close'),
  ready: () => ipcRenderer.send('taskbar-lyric:ready'),
  resize: size => {
    if (Number.isFinite(size?.width) && size.width > 0) ipcRenderer.send('taskbar-lyric:resize', { width: size.width, height: size.height })
  }
})

contextBridge.exposeInMainWorld('islandLyricAPI', {
  reportNotice: payload => ipcRenderer.send('app:report-notice', payload),
  openMainWindow: () => ipcRenderer.send('island-lyric:open-main'),
  requestRaise: () => { if (process.platform === 'win32') ipcRenderer.send('island-lyric:raise') },
  beginDrag: () => ipcRenderer.invoke('island-lyric:begin-drag'),
  drag: () => ipcRenderer.send('island-lyric:drag'),
  endDrag: () => ipcRenderer.invoke('island-lyric:end-drag'),
  onPointerUpdate: callback => subscribe('island-lyric:pointer-update', callback),
  onSongUpdate: callback => subscribe('island-lyric:song-update', callback),
  onLyricUpdate: callback => subscribe('island-lyric:lyric-update', callback),
  onTimeUpdate: callback => subscribe('island-lyric:time-update', callback),
  onPlaybackUpdate: callback => subscribe('island-lyric:playback-update', callback),
  onVolumeUpdate: callback => subscribe('island-lyric:volume-update', callback),
  onSettingsUpdate: callback => subscribe('island-lyric:settings-update', callback),
  onError: callback => subscribe('island-lyric:error', callback),
  control: (action, volume) => {
    if (['prev', 'toggle', 'next', 'toggle-mute'].includes(action)) return ipcRenderer.invoke('island-lyric:control', action)
    if (action === 'set-volume' && Number.isInteger(volume) && volume >= 0 && volume <= 100) {
      return ipcRenderer.invoke('island-lyric:control', action, volume)
    }
    return Promise.resolve({ success: false, error: '无效的播放操作' })
  },
  setTranslation: show => typeof show === 'boolean'
    ? ipcRenderer.invoke('island-lyric:set-translation', show)
    : Promise.resolve({ success: false, error: '无效的翻译状态' }),
  setInteractive: interactive => {
    if (typeof interactive === 'boolean') ipcRenderer.send('island-lyric:set-interactive', interactive)
  },
  close: () => ipcRenderer.invoke('island-lyric:close')
})

// 为了防止 undefined 错误，暴露一个 API 检查函数
contextBridge.exposeInMainWorld('checkElectronAPI', () => {
  return {
    electronAPI: typeof window.electronAPI !== 'undefined' ? 'available' : 'undefined',
    settingsAPI: typeof window.settingsAPI !== 'undefined' ? 'available' : 'undefined'
  }
})
