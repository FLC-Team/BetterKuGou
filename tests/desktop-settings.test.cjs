const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { EventEmitter } = require('node:events')

/** Load real IPC handlers with isolated windows and no OS registration or backend. */
function desktopFixture({ realMain = false, platform = 'linux' } = {}) {
  const ipc = new EventEmitter()
  const handlers = new Map()
  ipc.handle = (channel, handler) => handlers.set(channel, handler)
  const app = new EventEmitter()
  Object.assign(app, { isPackaged: true, requestSingleInstanceLock: () => true, whenReady: () => new Promise(() => {}), commandLine: { appendSwitch() {} } })
  const windows = []
  const dialogs = []
  const screen = Object.assign(new EventEmitter(), {
    area: { x: 0, y: 0, width: 1280, height: 800 }, point: { x: 0, y: 0 },
    getPrimaryDisplay() { return { workArea: this.area } },
    getDisplayMatching() { return { workArea: this.area } },
    getCursorScreenPoint() { return this.point }
  })
  let loadFailure = false
  let writeFailure = false
  let delayClose = false
  let writeGate = null
  class Window extends EventEmitter {
    constructor(options = {}) {
      super(); this.messages = []; this.options = options; this.bounds = { x: options.x ?? 0, y: options.y ?? 0, width: options.width ?? 1280, height: options.height ?? 720 }
      this.destroyed = false; this.shows = 0; this.visible = options.show !== false
      this.movable = options.movable !== false
      this.focusable = options.focusable !== false
      this.skipTaskbar = options.skipTaskbar === true
      this.focusableCalls = []
      this.webContents = Object.assign(new EventEmitter(), { mainFrame: {}, send: (...args) => this.messages.push(args), openDevTools() {} })
      windows.push(this)
    }
    loadFile() { return loadFailure ? Promise.reject(new Error('Missing HTML')) : Promise.resolve() }
    loadURL() { return Promise.resolve() }
    isDestroyed() { return this.destroyed }
    isVisible() { return this.visible }
    isMinimized() { return this.minimized === true }
    show() { this.shows++; this.visible = true; this.emit('show') }
    showInactive() { this.show() }
    hide() { this.visible = false; this.emit('hide') }
    minimize() { this.minimized = true; this.emit('minimize') }
    restore() { this.minimized = false; this.emit('restore') }
    setOpacity(value) { this.opacity = value }
    setAlwaysOnTop(value) { this.alwaysOnTop = value }
    getBounds() { return { ...this.bounds } }
    setBounds(bounds) { this.bounds = { ...bounds }; this.emit('resize') }
    setIgnoreMouseEvents(value) { this.ignoresMouse = value }
    setMovable(value) { this.movable = value }
    isFocusable() { return this.focusable }
    setFocusable(value) {
      this.focusableCalls.push({ value, visible: this.isVisible() })
      this.focusable = value
      // Electron 32 for Windows changes taskbar membership as a side effect.
      if (platform === 'win32') this.skipTaskbar = !value
    }
    setSkipTaskbar(value) { this.skipTaskbar = value }
    close() { this.emit('close'); if (!delayClose) this.destroy() }
    destroy() { this.destroyed = true; this.emit('closed') }
    static getAllWindows() { return windows }
  }
  let initialized = false
  let snapshot = { desktopLyrics: { fontSize: 'large', theme: 'minimal', locked: true } }
  let listener
  const writes = []
  const silent = Object.fromEntries(['trace', 'warn', 'error', 'info', 'debug'].map(name => [name, () => {}]))
  const sandbox = vm.createContext({
    require(name) {
      if (name === './services/desktopLyricPolicy') return require('../electron/services/desktopLyricPolicy')
      if (name === './services/windowsForeground') return require('../electron/services/windowsForeground')
      if (name === 'electron') return { app, BrowserWindow: Window, ipcMain: ipc, screen,
        dialog: { async showMessageBox(options) { dialogs.push(options) } } }
      if (name === './logger') return silent
      if (name === './services/lyricLibraryService') return { createLyricLibraryService: () => ({ configure() {}, stop: async () => {} }) }
      if (name === './services/playlistCacheService') return { createPlaylistCacheService: () => ({ configure() {}, stop: async () => {} }) }
      if (name === './services/musicDownloadService') return { createMusicDownloadService: () => ({ configure: async () => {}, setSession: async () => {}, stop: async () => {} }) }
      if (name === './services/backendService') return { createBackendService: () => ({}) }
      if (name === './settingsStore') return {
        normalizeDesktopLyrics: require('../electron/settingsStore').normalizeDesktopLyrics,
        getSettings() { if (!initialized) throw new Error('Settings store not initialized'); return snapshot },
        onSettingsChange(callback) { listener = callback; return () => {} },
        async setSettings(patch) {
          if (writeGate) { const gate = writeGate; writeGate = null; await gate }
          if (writeFailure) throw new Error('Disk full')
          writes.push(patch)
          for (const [group, value] of Object.entries(patch)) snapshot[group] = { ...snapshot[group], ...value }
          listener?.(snapshot); return snapshot
        }
      }
      if (name === './services/updateService') return { createUpdateService: () => ({ configure() {}, stop: async () => {} }) }
      return require(name)
    },
    __dirname: path.resolve(__dirname, '../electron'), process: { platform, resourcesPath: '/resources', env: {} }, setTimeout, clearTimeout, setInterval, clearInterval
  })
  vm.runInContext(fs.readFileSync(path.resolve(__dirname, '../electron/main.js'), 'utf8'), sandbox)
  const api = vm.runInContext('({createDesktopLyricWindow, subscribeToSettingsUpdates, closeDesktopLyricWindow, flushDesktopLyricBounds, getDesktopLyricBounds, runDesktopTrayAction, saveDesktopPreference, updateDesktopLyricPolicy})', sandbox)
  if (realMain) vm.runInContext('createWindow()', sandbox)
  const main = realMain ? windows[0] : new Window()
  main.show()
  sandbox.testMain = main
  vm.runInContext('mainWindow = testMain; mainWindowReady = true', sandbox)
  const event = win => ({ sender: win.webContents, senderFrame: win.webContents.mainFrame })
  return { ...api, ipc, writes, windows, screen, main, event, handlers, dialogs,
    mainEvent: event(main), ready() { initialized = true },
    open() { const win = api.createDesktopLyricWindow(); win.emit('ready-to-show'); return win },
    latest() { return windows.at(-1) }, invoke(channel, win = main, value) { return handlers.get(channel)(event(win), value) },
    failLoad(value) { loadFailure = value }, failWrite(value) { writeFailure = value }, delayClose(value) { delayClose = value },
    holdNextWrite() { let release; writeGate = new Promise(resolve => { release = resolve }); return release },
    quit() { vm.runInContext('isQuitting = true', sandbox) },
    update(settings) { snapshot = settings; listener?.(snapshot) } }
}

test('Windows desktop lyrics preserve foreground and taskbar state when playback progress is saved', t => {
  const fixture = desktopFixture({ platform: 'win32' })
  t.after(() => fixture.closeDesktopLyricWindow())
  fixture.ready()
  fixture.subscribeToSettingsUpdates()
  const update = (locked, currentTime, autoHidePaused = false) => fixture.update({
    desktopLyrics: { locked, autoHidePaused }, session: { playbackState: { currentTime } }, software: { updates: {} }
  })
  update(true, 0)
  const win = fixture.open()
  assert.equal(win.options.focusable, false)
  assert.equal(win.movable, false)
  assert.equal(win.skipTaskbar, true)
  assert.equal(win.isVisible(), true)
  const shows = win.shows
  for (const time of [5, 10, 15]) update(true, time)
  assert.deepEqual(win.focusableCalls, [])
  assert.equal(win.shows, shows)

  update(false, 15)
  assert.equal(win.isFocusable(), true)
  assert.equal(win.movable, true)
  assert.equal(win.skipTaskbar, true)
  assert.equal(win.isVisible(), true)
  update(false, 20)
  update(false, 25, true)
  assert.equal(win.isVisible(), false)
  update(true, 25, true)
  assert.equal(win.isVisible(), false)
  assert.equal(win.isFocusable(), false)
  assert.equal(win.skipTaskbar, true)
  assert.deepEqual(win.focusableCalls, [{ value: true, visible: false }, { value: false, visible: false }])
})

test('same-display lyric visibility follows hide/minimize/show and clears on document loss, with a strict sender boundary', t => {
  const fixture = desktopFixture({ realMain: true })
  t.after(() => fixture.closeDesktopLyricWindow())
  fixture.ready()
  fixture.subscribeToSettingsUpdates()
  fixture.update({ desktopLyrics: { hideOnLyricView: true } })
  fixture.screen.getDisplayMatching = bounds => ({ id: bounds.x >= 1280 ? 2 : 1, workArea: fixture.screen.area })
  const win = fixture.open()
  const tell = (event, value) => fixture.ipc.emit('player:lyric-view-visible', event, value)
  tell(fixture.event(win), true)
  tell({ sender: fixture.main.webContents, senderFrame: {} }, true)
  tell(fixture.mainEvent, 'true')
  assert.equal(win.visible, true)
  tell(fixture.mainEvent, true)
  assert.equal(win.visible, false)
  fixture.main.hide()
  assert.equal(win.visible, true)
  fixture.main.show()
  assert.equal(win.visible, false)
  fixture.main.minimize()
  assert.equal(win.visible, true)
  fixture.main.restore()
  assert.equal(win.visible, false)
  fixture.main.setBounds({ ...fixture.main.getBounds(), x: 1500 })
  assert.equal(win.visible, true)
  fixture.main.setBounds({ ...fixture.main.getBounds(), x: 0 })
  assert.equal(win.visible, false)
  fixture.main.webContents.emit('did-start-navigation', {}, '/reload', false, true)
  assert.equal(win.visible, true)
  tell(fixture.mainEvent, true)
  assert.equal(win.visible, false)
  fixture.main.webContents.emit('render-process-gone')
  assert.equal(win.visible, true)
  tell(fixture.mainEvent, true)
  fixture.main.destroy()
  assert.equal(win.visible, true)
  assert.deepEqual(win.messages.filter(([channel]) => channel === 'desktop-lyric:runtime-state').map(([, value]) => value.hidden),
    [false, true, false, true, false, true, false, true, false, true, false, true, false])
})

test('native opacity, paused hiding and hotspot click-through react to committed settings without persisting runtime state', t => {
  const fixture = desktopFixture()
  t.after(() => fixture.closeDesktopLyricWindow())
  fixture.ready()
  fixture.subscribeToSettingsUpdates()
  const settings = { desktopLyrics: { locked: true, hoverFade: true, hoverOpacity: 0, opacity: 70, autoHidePaused: true, alwaysOnTop: false } }
  fixture.update(settings)
  const win = fixture.open()
  assert.equal(win.visible, false)
  assert.equal(win.alwaysOnTop, false)
  fixture.ipc.emit('player:playback-state', fixture.mainEvent, 'playing')
  assert.equal(win.visible, true)
  assert.equal(win.opacity, 0.7)
  const bounds = win.getBounds()
  fixture.screen.point = { x: bounds.x + 100, y: bounds.y + 100 }
  fixture.updateDesktopLyricPolicy()
  assert.equal(win.opacity, 0)
  assert.equal(win.ignoresMouse, true)
  fixture.screen.point = { x: bounds.x + bounds.width - 30, y: bounds.y + 20 }
  fixture.updateDesktopLyricPolicy()
  assert.equal(win.opacity, 0.2)
  assert.equal(win.ignoresMouse, false)
  fixture.update({ desktopLyrics: { ...settings.desktopLyrics, hideUnlockButton: true } })
  assert.equal(win.ignoresMouse, true)
  fixture.screen.point = { x: bounds.x - 1, y: bounds.y }
  fixture.updateDesktopLyricPolicy()
  assert.equal(win.opacity, 0.7)
  fixture.ipc.emit('player:playback-state', fixture.mainEvent, 'paused')
  assert.equal(win.visible, false)
  assert.equal(fixture.writes.length, 0)
})

test('desktop lyrics tolerate early opening and replay the current lyrics, position and committed preferences', async () => {
  const fixture = desktopFixture()
  fixture.ipc.emit('player:track-update', fixture.mainEvent, { title: 'Controlled track', artist: 'Placeholder' })
  const lyrics = [{ time: 0, text: 'A controlled lyric' }, { time: 10000, text: 'Another line' }]
  fixture.ipc.emit('player:lyric-update', fixture.mainEvent, lyrics)
  fixture.ipc.emit('player:time-update', fixture.mainEvent, 12345)
  const win = fixture.createDesktopLyricWindow()
  assert.doesNotThrow(() => win.emit('ready-to-show'))
  assert.equal(win.messages.find(([channel]) => channel === 'desktop-lyric:lyric-update')[1], lyrics)
  assert.equal(win.messages.find(([channel]) => channel === 'desktop-lyric:time-update')[1], 12345)
  fixture.ready()
  fixture.subscribeToSettingsUpdates()
  fixture.update({ desktopLyrics: { fontSize: 'large', theme: 'gradient', locked: false } })
  const display = win.messages.filter(([channel]) => channel === 'desktop-lyric:settings-update').at(-1)[1]
  const { bounds: _bounds, ...expected } = require('../electron/settingsStore').normalizeDesktopLyrics({ fontSize: 'large', theme: 'gradient', locked: false })
  assert.deepEqual(JSON.parse(JSON.stringify(display)), { ...expected, showTranslation: true })
  await fixture.handlers.get('desktop-lyric:size-changed')({ sender: {} }, 'small')
  await fixture.invoke('desktop-lyric:size-changed', win, 'huge')
  await fixture.invoke('desktop-lyric:theme-changed', win, { theme: 'minimal' })
  assert.equal(fixture.writes.length, 0)
  await fixture.invoke('desktop-lyric:size-changed', win, 'small')
  await fixture.invoke('desktop-lyric:theme-changed', win, 'minimal')
  assert.equal(fixture.writes.length, 2)
  assert.equal(fixture.writes[0].desktopLyrics.fontSize, 'small')
  assert.equal(fixture.writes[1].desktopLyrics.theme, 'minimal')
  fixture.ipc.emit('player:track-update', fixture.mainEvent, { title: 'A new track' })
  assert.equal(win.messages.filter(([channel]) => channel === 'desktop-lyric:lyric-update').at(-1)[1].length, 0)
})

test('translation preferences immediately update an already mounted lyric view', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '../src/components/player/LyricView.js'), 'utf8')
    .replace(/^import\b[\s\S]*?from\s+['"][^'"]+['"]\s*;?\s*$/gm, '')
    .replace('export default', 'module.exports =')
  const sandbox = { module: { exports: {} }, ContextMenu: {}, VolumeControl: {}, ArtistLinks: {}, ArtworkCover: {}, LibraryActions: {}, AnimatedSlider: {}, LyricTimingControl: {} }
  vm.runInNewContext(source, sandbox)
  let measured = 0
  const lyric = { showTranslation: true, styleCache: new Map([['line', 'cached']]), handleLongLyric() { measured++ } }
  const watch = sandbox.module.exports.watch['settingsStore.settings.playback.showTranslation']
  watch.call(lyric, false)
  assert.equal(lyric.showTranslation, false)
  assert.equal(lyric.styleCache.size, 0)
  assert.equal(measured, 1)
  watch.call(lyric, true)
  assert.equal(lyric.showTranslation, true)
})

test('imported geometry replaces pending movement and applies while open or closed', async () => {
  const fixture = desktopFixture()
  fixture.ready()
  fixture.subscribeToSettingsUpdates()
  const win = fixture.open()
  win.setBounds({ x: 50, y: 50, width: 500, height: 220 })
  const oldWrite = fixture.flushDesktopLyricBounds()
  const imported = { x: 120, y: 160, width: 700, height: 240 }
  fixture.update({ desktopLyrics: { bounds: imported }, software: { updates: {} } })
  await oldWrite
  assert.deepEqual(win.getBounds(), imported)
  assert.equal(fixture.writes.some(patch => patch.desktopLyrics.bounds.x === 50), false)
  await fixture.flushDesktopLyricBounds()
  fixture.closeDesktopLyricWindow()
  await fixture.flushDesktopLyricBounds()
  const closedImport = { x: 220, y: 200, width: 600, height: 200 }
  fixture.update({ desktopLyrics: { bounds: closedImport }, software: { updates: {} } })
  assert.deepEqual(fixture.open().getBounds(), closedImport)
  fixture.closeDesktopLyricWindow()
  await fixture.flushDesktopLyricBounds()
})

test('failed geometry persistence stays retryable and tray unlock failure is visible outside the locked window', async () => {
  const fixture = desktopFixture()
  fixture.ready()
  fixture.subscribeToSettingsUpdates()
  const win = fixture.open()
  win.setBounds({ x: 30, y: 40, width: 600, height: 200 })
  fixture.failWrite(true)
  assert.equal(await fixture.flushDesktopLyricBounds(), false)
  assert.ok(win.messages.some(([channel]) => channel === 'desktop-lyric:error'))
  fixture.main.hide()
  const showsBeforeFailure = fixture.main.shows
  await fixture.runDesktopTrayAction(() => fixture.saveDesktopPreference({ desktopLyrics: { locked: false } }), '解锁失败')
  assert.equal(fixture.dialogs.length, 0, 'tray errors use Fue notifications instead of a separate native dialog')
  const notices = fixture.main.messages.filter(([channel]) => channel === 'app:notice')
  assert.equal(notices.length, 1)
  assert.equal(notices[0][1].type, 'error')
  assert.equal(notices[0][1].title, '桌面歌词')
  assert.match(notices[0][1].message, /失败|未能/)
  assert.equal(fixture.main.visible, true, 'the failure must be visible even when the lyric window is locked')
  assert.equal(fixture.main.shows, showsBeforeFailure + 1)
  assert.equal(win.ignoresMouse, true)
  fixture.failWrite(false)
  assert.equal(await fixture.flushDesktopLyricBounds(), true)
  assert.equal(fixture.writes.at(-1).desktopLyrics.bounds.x, 30)
  await fixture.runDesktopTrayAction(() => fixture.saveDesktopPreference({ desktopLyrics: { locked: false } }), '解锁失败')
  assert.equal(win.ignoresMouse, false, 'retry still unlocks only after persistence succeeds')
  assert.equal(fixture.writes.at(-1).desktopLyrics.locked, false)
  assert.equal(fixture.main.messages.filter(([channel]) => channel === 'app:notice').length, 1, 'successful retry must not repeat the old failure')
  fixture.closeDesktopLyricWindow()
  await fixture.flushDesktopLyricBounds()
})

test('a position write already awaiting the settings queue cannot persist over a later import with the window closed', async () => {
  const fixture = desktopFixture()
  fixture.ready()
  fixture.subscribeToSettingsUpdates()
  const win = fixture.open()
  win.setBounds({ x: 50, y: 50, width: 500, height: 220 })
  const release = fixture.holdNextWrite()
  const saving = fixture.flushDesktopLyricBounds()
  await Promise.resolve()
  fixture.closeDesktopLyricWindow()
  const imported = { x: 220, y: 200, width: 600, height: 200 }
  fixture.update({ desktopLyrics: { bounds: imported }, software: { updates: {} } })
  release()
  await saving
  await fixture.flushDesktopLyricBounds()
  assert.deepEqual(JSON.parse(JSON.stringify(fixture.writes.at(-1).desktopLyrics.bounds)), imported)
  assert.deepEqual(fixture.open().getBounds(), imported)
  fixture.closeDesktopLyricWindow()
  await fixture.flushDesktopLyricBounds()
})

test('same-title tracks use identity and reject stale lyric/time reports; stopping clears reopened snapshots', () => {
  const fixture = desktopFixture()
  const win = fixture.open()
  const publish = (id) => fixture.ipc.emit('player:track-update', fixture.mainEvent, { trackId: id, title: 'Same', artist: 'Artist' })
  publish('first')
  fixture.ipc.emit('player:lyric-update', fixture.mainEvent, [{ time: 0, text: 'first lyric' }], 'first')
  fixture.ipc.emit('player:time-update', fixture.mainEvent, 12500, { trackId: 'first', duration: 30000 })
  publish('second')
  fixture.ipc.emit('player:lyric-update', fixture.mainEvent, [{ time: 0, text: 'stale lyric' }], 'first')
  fixture.ipc.emit('player:time-update', fixture.mainEvent, 15000, { trackId: 'first' })
  assert.equal(win.messages.filter(([channel]) => channel === 'desktop-lyric:lyric-update').at(-1)[1].length, 0)
  assert.equal(win.messages.filter(([channel]) => channel === 'desktop-lyric:time-update').at(-1)[1], 0)
  fixture.ipc.emit('player:lyric-update', fixture.mainEvent, [{ time: 0, text: 'second lyric' }], 'second')
  fixture.ipc.emit('player:track-update', fixture.mainEvent, { trackId: 'second', title: 'Corrected title' })
  assert.equal(win.messages.filter(([channel]) => channel === 'desktop-lyric:lyric-update').at(-1)[1][0].text, 'second lyric')
  fixture.ipc.emit('player:track-update', fixture.mainEvent, null)
  fixture.closeDesktopLyricWindow()
  const reopened = fixture.open()
  assert.equal(reopened.messages.find(([channel]) => channel === 'desktop-lyric:song-update')[1], null)
  assert.equal(reopened.messages.find(([channel]) => channel === 'desktop-lyric:lyric-update')[1].length, 0)
  assert.equal(reopened.messages.find(([channel]) => channel === 'desktop-lyric:time-update')[1], 0)
  assert.equal(reopened.messages.find(([channel]) => channel === 'desktop-lyric:playback-update')[1].playing, false)
})

test('desktop time forwards only valid animation metadata and reopening never advances a cached position', () => {
  const fixture = desktopFixture()
  const win = fixture.open()
  fixture.ipc.emit('player:track-update', fixture.mainEvent, { trackId: 'current', title: 'Controlled track' })
  fixture.ipc.emit('player:playback-state', fixture.mainEvent, 'playing')
  const latestTime = target => target.messages.filter(([channel]) => channel === 'desktop-lyric:time-update').at(-1)
  const plain = value => JSON.parse(JSON.stringify(value))
  fixture.ipc.emit('player:time-update', fixture.mainEvent, 1250, {
    trackId: 'current', duration: 30000, advancing: true, playbackRate: 1.5, discontinuity: false, ignored: 'not forwarded'
  })
  assert.deepEqual(plain(latestTime(win)), ['desktop-lyric:time-update', 1250,
    { duration: 30000, playbackRate: 1.5, advancing: true, discontinuity: false }])
  fixture.ipc.emit('player:time-update', fixture.mainEvent, 9900, { trackId: 'old', advancing: true, playbackRate: 2 })
  fixture.ipc.emit('player:time-update', fixture.event(win), 9900, { trackId: 'current', advancing: true })
  fixture.ipc.emit('player:time-update', { sender: fixture.main.webContents, senderFrame: {} }, 9900, { advancing: true })
  assert.equal(latestTime(win)[1], 1250, 'stale tracks and non-main top frames cannot change the timing anchor')

  fixture.closeDesktopLyricWindow()
  const reopened = fixture.open()
  const timing = { duration: 30000, playbackRate: 1.5, advancing: false, discontinuity: true }
  assert.deepEqual(plain(latestTime(reopened)), ['desktop-lyric:time-update', 1250, timing])
  assert.deepEqual(plain(reopened.messages.find(([channel]) => channel === 'desktop-lyric:playback-update')[1]), {
    playing: true, time: 1250, available: true, ...timing
  })
  fixture.ipc.emit('player:time-update', fixture.mainEvent, 1500, {
    trackId: 'current', advancing: true, playbackRate: 1.5, discontinuity: false
  })
  assert.equal(latestTime(reopened)[2].advancing, true, 'only a fresh real sample permits interpolation')
  fixture.ipc.emit('player:time-update', fixture.mainEvent, 2000, {
    trackId: 'current', duration: NaN, advancing: 'true', playbackRate: -1, discontinuity: 'true'
  })
  assert.deepEqual(plain(latestTime(reopened)[2]), {
    duration: 30000, playbackRate: 1, advancing: false, discontinuity: false
  })
  fixture.ipc.emit('player:time-update', fixture.mainEvent, 4000, {
    trackId: 'current', advancing: false, playbackRate: Infinity, discontinuity: true
  })
  assert.equal(latestTime(reopened)[2].discontinuity, true)
  assert.equal(latestTime(reopened)[2].playbackRate, 1)
  fixture.ipc.emit('player:track-update', fixture.mainEvent, { trackId: 'next', title: 'Next track' })
  assert.deepEqual(plain(latestTime(reopened)), ['desktop-lyric:time-update', 0,
    { duration: 0, playbackRate: 1, advancing: false, discontinuity: true }])
})

test('close during loading and old close callbacks cannot revive or detach a new desktop window', async () => {
  const fixture = desktopFixture()
  fixture.delayClose(true)
  const firstOpening = fixture.invoke('desktop-lyric:toggle')
  const first = fixture.latest()
  assert.equal(await fixture.invoke('desktop-lyric:toggle'), false)
  const secondOpening = fixture.invoke('desktop-lyric:toggle')
  const second = fixture.latest()
  assert.notEqual(first, second)
  first.emit('ready-to-show')
  first.destroy()
  second.emit('ready-to-show')
  assert.equal(await firstOpening, false)
  assert.equal(await secondOpening, true)
  assert.equal(first.shows, 0)
  assert.ok(second.shows > 0)
  assert.equal(fixture.createDesktopLyricWindow(), second)
  fixture.quit()
  assert.equal(await fixture.invoke('desktop-lyric:show'), false)
  assert.equal(fixture.createDesktopLyricWindow(), null)
})

test('failed HTML load reports failure and a subsequent opening creates a recoverable window', async () => {
  const fixture = desktopFixture()
  fixture.failLoad(true)
  assert.equal(await fixture.invoke('desktop-lyric:show'), false)
  assert.equal(fixture.latest().destroyed, true)
  fixture.failLoad(false)
  const retry = fixture.invoke('desktop-lyric:show')
  const win = fixture.latest()
  win.emit('ready-to-show')
  assert.equal(await retry, true)
  win.webContents.emit('render-process-gone', {}, { reason: 'crashed' })
  assert.equal(win.destroyed, true)
  assert.notEqual(fixture.createDesktopLyricWindow(), win)
})

test('native locking and controls accept only the desktop top frame and only committed preferences', async () => {
  const fixture = desktopFixture()
  fixture.ready()
  fixture.subscribeToSettingsUpdates()
  const win = fixture.open()
  assert.equal(win.ignoresMouse, true)
  assert.equal(win.movable, false)
  assert.equal(win.focusable, false)
  const initial = win.getBounds()
  assert.equal((await fixture.invoke('desktop-lyric:resize-by', win, { width: 40, height: 20 })).success, false)
  assert.deepEqual(win.getBounds(), initial)
  const childEvent = { sender: win.webContents, senderFrame: {} }
  assert.equal((await fixture.handlers.get('desktop-lyric:set-locked')(childEvent, false)).success, false)
  fixture.failWrite(true)
  assert.equal((await fixture.invoke('desktop-lyric:set-locked', win, false)).success, false)
  assert.equal(win.ignoresMouse, true)
  fixture.failWrite(false)
  assert.equal((await fixture.invoke('desktop-lyric:set-locked', win, false)).success, true)
  assert.equal(win.ignoresMouse, false)
  assert.equal(win.movable, true)
  assert.equal(win.focusable, true)
  assert.equal((await fixture.invoke('desktop-lyric:set-translation', win, false)).success, true)
  assert.equal(win.messages.filter(([channel]) => channel === 'desktop-lyric:settings-update').at(-1)[1].showTranslation, false)
  assert.equal((await fixture.invoke('desktop-lyric:control', win, 'toggle')).success, false)
  fixture.ipc.emit('player:track-update', fixture.mainEvent, { trackId: 'song', title: 'Song' })
  fixture.ipc.emit('player:playback-state', fixture.mainEvent, 'playing')
  assert.equal((await fixture.invoke('desktop-lyric:control', win, 'toggle')).success, true)
  assert.equal(fixture.main.messages.filter(([channel]) => channel === 'player:control').at(-1)[1], 'pause')
  assert.equal((await fixture.invoke('desktop-lyric:control', win, 'arbitrary')).success, false)
  fixture.ipc.emit('player:track-update', fixture.event(win), null)
  assert.equal(win.messages.filter(([channel]) => channel === 'desktop-lyric:song-update').at(-1)[1].trackId, 'song')
})

test('custom resizing uses screen coordinates, stores geometry, and recovers disconnected displays', async () => {
  const fixture = desktopFixture()
  fixture.ready()
  fixture.subscribeToSettingsUpdates()
  fixture.update({ desktopLyrics: { locked: false }, software: { updates: {} } })
  const win = fixture.open()
  assert.equal(win.options.resizable, false)
  const original = win.getBounds()
  await fixture.invoke('desktop-lyric:resize-by', win, { width: -40, height: 20 })
  assert.equal(win.bounds.width, original.width - 40)
  fixture.screen.point = { x: 500, y: 500 }
  await fixture.invoke('desktop-lyric:begin-resize', win)
  fixture.screen.point = { x: 540, y: 480 }
  fixture.ipc.emit('desktop-lyric:resize', fixture.event(win))
  fixture.ipc.emit('desktop-lyric:end-resize', fixture.event(win))
  assert.equal(win.bounds.width, original.width)
  await fixture.flushDesktopLyricBounds()
  const saved = fixture.writes.at(-1).desktopLyrics.bounds
  assert.deepEqual(JSON.parse(JSON.stringify(saved)), win.getBounds())
  fixture.closeDesktopLyricWindow()
  const reopened = fixture.open()
  assert.deepEqual(reopened.getBounds(), win.getBounds())
  fixture.screen.area = { x: -1024, y: 0, width: 1024, height: 768 }
  fixture.screen.emit('display-removed')
  assert.ok(reopened.bounds.x >= -1024)
  assert.ok(reopened.bounds.x + reopened.bounds.width <= 0)
  assert.ok(reopened.bounds.y + reopened.bounds.height <= 768)
  fixture.closeDesktopLyricWindow()
  assert.equal(fixture.screen.listenerCount('display-removed'), 0)
  await fixture.flushDesktopLyricBounds()
})
