const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { EventEmitter } = require('node:events')
const vue = require('vue')

const quiet = Object.fromEntries(['trace', 'log', 'debug', 'info', 'warn', 'error'].map(key => [key, () => {}]))

function loadMain({ packaged = false, platform = 'linux', arch = 'x64', appImage, packageType } = {}) {
  const windows = [], handlers = new Map(), timeline = []
  const ipcMain = Object.assign(new EventEmitter(), { handle: (name, handler) => handlers.set(name, handler) })
  let options, listener, verifyHook, stopCalls = 0
  const file = { path: '/user-data/updates/1/setup.exe', assetId: 7, assetName: 'setup.exe', version: '1.0.0', format: 'exe' }
  const settings = { software: { minimizeToTray: true, updates: { autoCheck: true, autoDownload: false, channel: 'stable' } } }
  const service = {
    configure(policy) { timeline.push(['configure', policy]) },
    getState() { return { revision: 1, status: 'downloaded', currentVersion: '0.1.6-alpha-pre1' } },
    check() { timeline.push(['check']); return this.getState() },
    download(id) { timeline.push(['download', id]); return this.getState() },
    cancel() { timeline.push(['cancel']); return this.getState() },
    async getDownloadedFile() { timeline.push(['verify']); return verifyHook ? verifyHook() : { ...file } },
    async stop() { stopCalls += 1; timeline.push(['stop']) }
  }
  const app = Object.assign(new EventEmitter(), {
    isPackaged: packaged, commandLine: { appendSwitch() {} },
    requestSingleInstanceLock: () => true,
    whenReady: () => new Promise(() => {}), getPath: () => '/user-data',
    getAppPath: () => '/app', getVersion: () => '0.1.6-alpha-pre1',
    quit() { timeline.push(['quit']) }
  })
  class Window extends EventEmitter {
    constructor() {
      super()
      this.webContents = Object.assign(new EventEmitter(), {
        mainFrame: {},
        send: (channel, payload) => timeline.push(channel === 'app-dialog:request' ? ['confirm', payload] : ['send', channel, payload]),
        session: { clearCache: async () => {} }, openDevTools() {}
      })
      windows.push(this)
    }
    isDestroyed() { return false }
    loadURL() { return Promise.resolve() }
    loadFile() { return Promise.resolve() }
    close() { this.emit('closed') }
    hide() {}
    show() {}
    focus() {}
  }
  Window.getAllWindows = () => windows
  const context = vm.createContext({
    require(name) {
      if (name === './services/desktopLyricPolicy') return require('../electron/services/desktopLyricPolicy')
      if (name === './services/windowsForeground') return require('../electron/services/windowsForeground')
      if (name === 'electron') return {
        app, BrowserWindow: Window,
        ipcMain,
        globalShortcut: { unregisterAll() {} },
        dialog: { async showMessageBox() { throw new Error('unexpected native message box') } },
        shell: { async openPath(target) { timeline.push(['open', target]); return '' }, showItemInFolder(target) { timeline.push(['reveal', target]) } },
        nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
        Tray: class extends EventEmitter {
          setToolTip() {}
          setContextMenu(items) { this.items = items }
        },
        Menu: { buildFromTemplate: items => items }
      }
      if (name === './logger') return quiet
      if (name === 'fs') return {
        ...fs,
        readFileSync(file, encoding) {
          assert.equal(file, path.join('/resources', 'package-type'))
          assert.equal(encoding, 'utf8')
          if (packageType === undefined) throw Object.assign(new Error('missing marker'), { code: 'ENOENT' })
          return packageType
        }
      }

      if (name === './services/lyricLibraryService') return { createLyricLibraryService: () => ({ configure() {}, stop: async () => {} }) }
      if (name === './services/playlistCacheService') return { createPlaylistCacheService: () => ({ configure() {}, stop: async () => {} }) }
      if (name === './services/musicDownloadService') return { createMusicDownloadService: () => ({ configure: async () => {}, setSession: async () => {}, stop: async () => {} }) }
      if (name === './services/backendService') return { createBackendService: () => ({ start() {}, stop: async () => {} }) }
      if (name === './services/updateService') return { createUpdateService: opts => { options = opts; return service } }
      if (name === './services/updateWorker.cjs') return require('../electron/services/updateWorker.cjs')
      if (name === './settingsStore') return { normalizeDesktopLyrics: require('../electron/settingsStore').normalizeDesktopLyrics,
        setUpdateMirror: async value => timeline.push(['mirror', value]),
        getSettings: () => settings, onSettingsChange: callback => { listener = callback; return () => {} } }
      return require(name)
    },
    __dirname: path.join(__dirname, '../electron'),
    process: { platform, arch, resourcesPath: '/resources', env: { APPIMAGE: appImage, BK_SKIP_CHCP: '1' } },
    console: quiet, global: {}, setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, clearInterval() {}
  })
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../electron/main.js'), 'utf8'), context)
  const api = vm.runInContext('({initializeUpdateService, createWindow, createTray, subscribeToSettingsUpdates, performApplicationCleanup})', context)
  api.createWindow()
  api.initializeUpdateService()
  api.subscribeToSettingsUpdates()
  const event = { sender: windows[0].webContents, senderFrame: windows[0].webContents.mainFrame }
  ipcMain.emit('renderer:ready', event)
  timeline.length = 0
  return {
    api, options: () => options, service, timeline, file, event, settings,
    invoke: (name, eventOverride = event, ...args) => handlers.get('updates:' + name)(eventOverride, ...args),
    prompt: () => timeline.findLast(([name]) => name === 'confirm')?.[1],
    requestClose: () => windows[0].emit('close', { preventDefault() {} }),
    respond: (request, action, eventOverride = event) => {
      ipcMain.emit('app-dialog:response', eventOverride, request.requestId, { action, checked: false })
    },
    verify: callback => { verifyHook = callback },
    publish: snapshot => listener(snapshot), stopCalls: () => stopCalls
  }
}

const flush = () => new Promise(resolve => setImmediate(resolve))

test('update resources resolve in development and packaged apps; startup and shutdown never install', async () => {
  for (const packaged of [false, true]) {
    const f = loadMain({ packaged })
    assert.equal(f.options().workerPath, path.join(packaged ? '/resources/updater' : '/app/electron/services', 'updateWorker.cjs'))
    assert.equal(f.options().downloadRoot, path.join('/user-data', 'updates'))
    assert.equal(f.options().currentVersion, '0.1.6-alpha-pre1')
    f.options().onState({ status: 'downloaded' })
    await Promise.all([f.api.performApplicationCleanup(), f.api.performApplicationCleanup()])
    assert.equal(f.stopCalls(), 1)
    assert.equal(f.timeline.some(([name]) => ['open', 'confirm', 'quit'].includes(name)), false)
  }
})

test('update IPC rejects auxiliary windows and subframes before operating', async () => {
  const f = loadMain()
  for (const event of [{ sender: {}, senderFrame: {} }, { sender: f.event.sender, senderFrame: {} }]) {
    for (const action of ['get-state', 'check', 'download', 'cancel']) {
      assert.throws(() => f.invoke(action, event), /主窗口/)
    }
    for (const action of ['install', 'reveal', 'open-installer', 'restart', 'defer']) {
      const result = await f.invoke(action, event)
      assert.equal(result.success, false)
    }
  }
  assert.equal(f.timeline.some(([name]) => ['open', 'confirm', 'verify', 'check', 'download', 'cancel'].includes(name)), false)
})

test('quick installation stays in the player and only restart requests relaunch', async () => {
  const f = loadMain({ packaged: true })
  const calls = []
  f.service.getState = () => ({ status: 'downloaded', quickUpdate: true })
  f.service.prepareUpdate = () => calls.push('prepare')
  f.service.deferUpdate = () => calls.push('defer')
  f.service.applyUpdate = restart => calls.push(restart)
  for (const action of ['install', 'defer', 'restart']) {
    assert.equal((await f.invoke(action, f.event, 'untrusted-input')).success, true)
  }
  assert.deepEqual(calls, ['prepare', 'defer', true])
  assert.equal(f.timeline.some(([action]) => ['open', 'confirm', 'stop', 'quit'].includes(action)), false)
  const manual = f.invoke('open-installer')
  await flush()
  f.respond(f.prompt(), 'cancel')
  assert.equal((await manual).canceled, true)
})

test('normal exit hands off once before cleanup, minimizing to tray never applies an update', async () => {
  for (const action of ['tray', 'exit', 'tray-exit']) {
    const f = loadMain({ packaged: true })
    const calls = []
    let status = 'readyToRestart'
    f.service.getState = () => ({ status, quickUpdate: true })
    f.service.applyUpdate = restart => { calls.push(restart); status = 'applying' }
    if (action === 'tray-exit') {
      const quit = f.api.createTray().items.find(item => item.label === '退出应用')
      await quit.click()
      await quit.click()
    } else {
      f.requestClose()
      f.respond(f.prompt(), action)
      await flush()
    }
    assert.deepEqual(calls, action === 'tray' ? [] : [false])
    assert.equal(f.timeline.some(([name]) => ['stop', 'quit'].includes(name)), false)
  }
})

test('saved policies are passed to the update service and main-window checks return state', () => {
  const f = loadMain()
  const policy = { autoCheck: false, autoDownload: true, channel: 'beta' }
  f.publish({ software: { updates: policy } })
  assert.equal(f.timeline.at(-1)[0], 'configure')
  assert.equal(f.timeline.at(-1)[1], policy)
  assert.equal(f.invoke('get-state').currentVersion, '0.1.6-alpha-pre1')
  assert.equal(f.invoke('check').status, 'downloaded')
})

test('each custom accelerator URL is shown for confirmation before any trust is committed', async () => {
  const f = loadMain()
  const url = 'https://accelerator.example.org/forward/'
  const request = { url: url.slice(0, -1), enabled: true }
  const cancelled = f.invoke('configure-mirror', f.event, request)
  await flush()
  const oldPrompt = f.prompt()
  assert.match(oldPrompt.message, /https:\/\/accelerator\.example\.org\/forward\//)
  assert.equal(oldPrompt.defaultAction, 'cancel')
  assert.equal((await f.invoke('configure-mirror', f.event, { url: 'https://another.example.org/', enabled: true })).canceled, true)
  f.respond(oldPrompt, 'cancel')
  assert.equal((await cancelled).canceled, true)
  assert.equal(f.timeline.some(([name]) => name === 'mirror'), false)
  const accepted = f.invoke('configure-mirror', f.event, request)
  await flush()
  f.respond(oldPrompt, 'trust')
  f.respond(f.prompt(), 'trust')
  assert.equal((await accepted).success, true)
  assert.equal(f.timeline.at(-1)[1].url, url)
  assert.equal(f.timeline.at(-1)[1].enabled, true)
  assert.equal((await f.invoke('configure-mirror', f.event, { url, enabled: false })).success, true)
  assert.equal(f.timeline.at(-1)[1].enabled, false)
})

test('manual installation requires explicit in-app confirmation, verifies again, and leaves the app running', async () => {
  const f = loadMain()
  const cancelling = f.invoke('install')
  await flush()
  const dialog = f.prompt()
  assert.equal(dialog.defaultAction, 'cancel')
  assert.deepEqual(Array.from(dialog.actions, action => action.id), ['cancel', 'install'])
  f.respond(dialog, 'cancel')
  assert.equal((await cancelling).canceled, true)
  assert.equal(f.timeline.some(([name]) => name === 'open'), false)
  f.timeline.length = 0
  const pending = f.invoke('install')
  await flush()
  const prompt = f.prompt()
  f.respond(dialog, 'install')
  f.respond(prompt, 'install', { ...f.event, senderFrame: {} })
  await flush()
  assert.deepEqual(f.timeline.map(([name]) => name), ['verify', 'confirm'])
  f.respond(prompt, 'install')
  const result = await pending
  assert.equal(result.success, true)
  assert.deepEqual(f.timeline.map(([name]) => name), ['verify', 'confirm', 'verify', 'open'])
  assert.equal(f.timeline.at(-1)[1], f.file.path)
})

test('a changed or damaged package cannot open after confirmation; AppImage is never executed', async () => {
  const f = loadMain()
  let verifies = 0
  f.verify(() => ({ ...f.file, assetId: ++verifies === 1 ? 7 : 9 }))
  const pending = f.invoke('install')
  await flush()
  f.respond(f.prompt(), 'install')
  assert.equal((await pending).success, false)
  assert.equal(f.timeline.some(([name]) => name === 'open'), false)
  f.verify(() => { throw new Error('SHA256 校验失败') })
  assert.equal((await f.invoke('install')).success, false)
  assert.equal((await f.invoke('reveal')).success, false)
  assert.equal(f.timeline.some(([name]) => name === 'reveal'), false)
  f.timeline.length = 0
  f.verify(() => ({ ...f.file, format: 'AppImage' }))
  assert.equal((await f.invoke('install')).success, false)
  assert.deepEqual(f.timeline.map(([name]) => name), ['verify'])
})

test('repeated installation clicks share no second dialog and shutdown invalidates a pending confirmation', async () => {
  const f = loadMain()
  const pending = f.invoke('install')
  await flush()
  const prompt = f.prompt()
  assert.equal((await f.invoke('install')).canceled, true)
  await f.api.performApplicationCleanup()
  f.respond(prompt, 'install')
  assert.equal((await pending).canceled, true)
  assert.ok(f.timeline.some(([name, channel, requestId]) => name === 'send' && channel === 'app-dialog:cancel' && requestId === prompt.requestId))
  assert.equal(f.timeline.filter(([name]) => name === 'confirm').length, 1)
  assert.equal(f.timeline.some(([name]) => name === 'open'), false)
})

test('an overlapping close request can cancel independently of the installation confirmation', async () => {
  const f = loadMain()
  const pending = f.invoke('install')
  await flush()
  const install = f.prompt()
  f.requestClose()
  const close = f.prompt()
  assert.notEqual(close.requestId, install.requestId)
  f.respond(close, 'install')
  f.respond(close, null)
  await flush()
  assert.equal(f.timeline.some(([name]) => name === 'open' || name === 'quit'), false)
  f.respond(install, 'install')
  assert.equal((await pending).success, true)
  assert.equal(f.timeline.filter(([name]) => name === 'open').length, 1)
})

test('renderer update preferences migrate identically and never retain an automatic-install switch', async () => {
  function load(file, globals, exported) {
    const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8')
      .replace(/^import[^\n]*\n/gm, '').replace(/^export \{.*\}\s*$/gm, '').replace(/\bexport (?=(?:async )?function|const)/g, '')
    return vm.runInNewContext(`${source}\n;({${exported}})`, globals)
  }
  const utils = load('src/utils/objectUtils.js', { ...vue, structuredClone }, 'cloneDeep, mergeDeep, replaceReactive')
  const loaded = load('src/stores/settingsStore.js', {
    ...vue, ...utils, logger: quiet, applyTheme() {}, window: {},
    localStorage: { getItem: () => '{}', setItem() {} }
  }, 'initSettings, useSettingsStore')
  await loaded.initSettings()
  const store = loaded.useSettingsStore()
  const defaults = { autoCheck: true, autoDownload: false, channel: 'stable' }
  assert.deepEqual(JSON.parse(JSON.stringify(store.settings.software.updates)), defaults)
  for (const updates of [null, false, 'invalid', [], { autoCheck: 'false', autoDownload: 1, channel: 'unknown', autoInstall: true }]) {
    await store.overwriteSettings({ software: { updates } })
    assert.deepEqual(JSON.parse(JSON.stringify(store.settings.software.updates)), defaults)
  }
  await store.overwriteSettings({ software: { updates: { autoCheck: false, autoDownload: true, channel: 'beta' } } })
  assert.deepEqual(JSON.parse(JSON.stringify(store.settings.software.updates)), { autoCheck: false, autoDownload: true, channel: 'beta' })
})

test('packaged Linux passes its native package marker to the updater, with AppImage launch taking precedence', () => {
  for (const [settings, expected] of [
    [{ packageType: 'deb\n' }, 'deb'],
    [{ packageType: 'rpm' }, 'rpm'],
    [{ packageType: 'rpm', appImage: '/opt/BetterKuGou.AppImage' }, 'AppImage'],
    [{ packageType: 'unknown' }, null],
    [{ packageType: 'deb', packaged: false }, null],
    [{ packageType: 'deb', platform: 'darwin' }, null]
  ]) {
    const f = loadMain({ packaged: true, arch: 'arm64', ...settings })
    assert.equal(f.options().arch, 'arm64')
    assert.equal(f.options().preferredFormat, expected)
  }
})
