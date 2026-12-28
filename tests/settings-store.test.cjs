const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { createRequire } = require('node:module')
const vm = require('node:vm')
const requireFromSettings = createRequire(path.join(__dirname, '../electron/settingsStore.js'))

function createStore() {
  const files = new Map()
  const links = new Map()
  const settingsPath = path.join('/user-data', 'settings.json')
  files.set(settingsPath, '{}')
  let writeHook = async () => {}
  const fileSystem = {
    async stat(file) {
      const index = [...files.keys()].indexOf(links.get(file) ?? file)
      if (index === -1) throw Object.assign(new Error('Missing file'), { code: 'ENOENT' })
      return { dev: 1n, ino: BigInt(index + 1) }
    },
    async readFile(file) {
      if (!files.has(file)) throw Object.assign(new Error('Missing file'), { code: 'ENOENT' })
      return files.get(file)
    },
    async writeFile(file, data) {
      await writeHook(file, data)
      files.set(file, data)
    },
    async rename(from, to) {
      files.set(to, files.get(from))
      files.delete(from)
    },
    async unlink(file) {
      files.delete(file)
    },
    async mkdir() {}
  }
  const context = {
    module: { exports: {} },
    process,
    setTimeout,
    structuredClone,
    require(name) {
      if (name === 'fs') return { promises: fileSystem }
      if (name === './logger') return { warn() {}, error() {} }
      if (name === './autoLaunch') return { isAutoLaunchSupported: () => false }
      return requireFromSettings(name)
    }
  }
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../electron/settingsStore.js'), 'utf8'), context)
  return {
    store: context.module.exports,
    files,
    links,
    settingsPath,
    setWriteHook(hook) { writeHook = hook },
    app: { getPath: (key) => key === 'userData' ? '/user-data' : '/downloads' }
  }
}

test('settings backups omit playback snapshots and cache locations while preserving preferences', async () => {
  const { store, files, app } = createStore()
  await store.initSettingsStore(app)
  const offlineCachePath = path.resolve('offline-cache-fixture')
  const cachePath = path.resolve('cache-fixture')
  const session = { playlist: [{ name: 'Synthetic track', hash: 'example' }],
    currentSong: { name: 'Synthetic track', hash: 'example' }, playbackState: { currentTime: 8 } }
  const audioOutput = { deviceId: 'shared-fixture', exclusiveDeviceId: 'exclusive-fixture', exclusive: true }
  await store.setOfflineCacheDirectory(offlineCachePath)
  await store.setSettings({ session, download: { cachePath, cacheSizeIndex: 4, concurrentDownloads: 2 },
    playback: { audioOutput }, shortcuts: { keys: { playPause: 'Ctrl+P' } }, custom: { theme: 'light' } })
  await store.setSettings({ software: { telemetryEnabled: true } }, { allowTelemetryChange: true })

  const target = path.resolve('preferences-backup.json')
  await store.exportSettings(target)
  const backup = JSON.parse(files.get(target))
  assert.equal(Object.hasOwn(backup, 'session'), false)
  assert.equal(Object.hasOwn(backup.playback, 'audioOutput'), false)
  assert.equal(Object.hasOwn(backup.download, 'cachePath'), false)
  assert.equal(Object.hasOwn(backup.download, 'offlineCachePath'), false)
  assert.equal(Object.hasOwn(backup.software, 'telemetryEnabled'), false)
  assert.equal(backup.custom.theme, 'light')
  assert.equal(backup.shortcuts.keys.playPause, 'Ctrl+P')
  assert.equal(backup.download.cacheSizeIndex, 4)
  assert.equal(backup.download.concurrentDownloads, 2)
  assert.equal(store.getSettings().session.playbackState.currentTime, 8)

  const [, imported] = await Promise.all([
    store.setSettings({ session: { playbackState: { currentTime: 42 } }, custom: { theme: 'dark' } }),
    store.importSettings(target)
  ])
  assert.deepEqual(imported.session.playlist, session.playlist)
  assert.deepEqual(imported.session.currentSong, session.currentSong)
  assert.equal(imported.session.playbackState.currentTime, 42)
  assert.equal(imported.custom.theme, 'light')
  assert.equal(imported.download.cachePath, cachePath)
  assert.equal(imported.download.offlineCachePath, offlineCachePath)
  assert.deepEqual(imported.playback.audioOutput, audioOutput)
  assert.equal(imported.software.telemetryEnabled, true)
})

test('legacy backups still import their explicit session and keep the current cache locations', async () => {
  const { store, files, app } = createStore()
  await store.initSettingsStore(app)
  const cachePath = store.getSettings().download.cachePath
  const target = path.resolve('legacy-backup.json')
  files.set(target, JSON.stringify({ session: { playbackState: { currentTime: 12 } },
    download: { cachePath: '/old-cache', offlineCachePath: '/old-offline-cache' }, playback: { quality: '320' } }))
  const imported = await store.importSettings(target)
  assert.equal(imported.session.playbackState.currentTime, 12)
  assert.equal(imported.download.cachePath, cachePath)
  assert.equal(imported.download.offlineCachePath, '')
  assert.equal(imported.playback.quality, '320')
})

test('export refuses the live settings path and aliases without changing the stored session', async () => {
  const { store, files, links, settingsPath, app } = createStore()
  await store.initSettingsStore(app)
  await store.setSettings({ session: { playbackState: { currentTime: 42 } } })
  const before = files.get(settingsPath)
  const alias = path.resolve('settings-link.json')
  links.set(alias, settingsPath)
  await assert.rejects(store.exportSettings(settingsPath), /不能覆盖应用正在使用的设置文件/)
  await assert.rejects(store.exportSettings(alias), /不能覆盖应用正在使用的设置文件/)
  assert.equal(files.get(settingsPath), before)
  assert.equal(JSON.parse(before).session.playbackState.currentTime, 42)
})

test('window close preferences prompt for old settings and preserve remembered choices across saves and restarts', async () => {
  for (const legacyAction of [undefined, false, true]) {
    const fixture = createStore()
    fixture.files.set(fixture.settingsPath, JSON.stringify({ software: { minimizeToTray: legacyAction } }))
    await fixture.store.initSettingsStore(fixture.app)
    assert.equal(fixture.store.getDefaultSettings().software.promptBeforeClose, true)
    assert.equal(fixture.store.getDefaultSettings().software.minimizeToTray, false)
    assert.equal(fixture.store.getSettings().software.promptBeforeClose, true)
    assert.equal(fixture.store.getSettings().software.minimizeToTray, legacyAction === true)

    for (const minimizeToTray of [true, false]) {
      await fixture.store.setSettings({ software: { minimizeToTray, promptBeforeClose: false } })
      await fixture.store.setSettings({ software: { defaultPage: 'favorites' }, playback: { quality: '320' } })
      const reopened = createStore()
      reopened.files.set(reopened.settingsPath, fixture.files.get(fixture.settingsPath))
      await reopened.store.initSettingsStore(reopened.app)
      assert.equal(reopened.store.getSettings().software.minimizeToTray, minimizeToTray)
      assert.equal(reopened.store.getSettings().software.promptBeforeClose, false)
      assert.equal(reopened.store.getSettings().software.defaultPage, 'favorites')
    }
    await fixture.store.setSettings({ software: { promptBeforeClose: true } })
    assert.equal(JSON.parse(fixture.files.get(fixture.settingsPath)).software.promptBeforeClose, true)
    assert.equal(fixture.store.getSettings().software.minimizeToTray, false)
  }
})

test('audio buffer preferences migrate, survive unrelated saves and restart, and normalize imports', async () => {
  const { store, app, files, settingsPath } = createStore()
  await store.initSettingsStore(app)
  assert.equal(store.getSettings().audioEffects.bufferMs, 128)
  await store.setSettings({ audioEffects: { bufferMs: 512 } })
  await store.setSettings({ playback: { quality: '320' } })
  const reopened = createStore()
  reopened.files.set(reopened.settingsPath, files.get(settingsPath))
  await reopened.store.initSettingsStore(reopened.app)
  assert.equal(reopened.store.getSettings().audioEffects.bufferMs, 512)
  for (const bufferMs of [64, 128, 256, 512, '512', 0, 10000]) {
    files.set('/buffer-import.json', JSON.stringify({ audioEffects: { bufferMs } }))
    await store.importSettings('/buffer-import.json')
    assert.equal(store.getSettings().audioEffects.bufferMs, [64, 128, 256, 512].includes(bufferMs) ? bufferMs : 128)
  }
})

test('imported close preferences accept only boolean values and keep prompting on malformed input', async () => {
  const { store, app, files } = createStore()
  await store.initSettingsStore(app)
  for (const invalid of ['true', 'false', 1, 0, null, {}, []]) {
    files.set('/close-import.json', JSON.stringify({ software: { minimizeToTray: invalid, promptBeforeClose: invalid } }))
    await store.importSettings('/close-import.json')
    assert.equal(store.getSettings().software.minimizeToTray, false)
    assert.equal(store.getSettings().software.promptBeforeClose, true)
  }
})

test('download enrichment and account history preferences normalize and survive unrelated saves', async () => {
  const { store, app, files, settingsPath } = createStore()
  await store.initSettingsStore(app)
  assert.equal(store.getDefaultSettings().playback.syncPlayHistory, true)
  assert.equal(store.getSettings().download.quality, 'follow')
  for (const key of ['embedMetadata', 'embedCover', 'saveLyrics']) assert.equal(store.getSettings().download[key], true)
  await store.setSettings({ playback: { syncPlayHistory: false }, download: { quality: 'flac', embedMetadata: false, embedCover: false, saveLyrics: false } })
  await store.setSettings({ playback: { quality: '320' } })
  const saved=JSON.parse(files.get(settingsPath))
  assert.equal(saved.playback.syncPlayHistory, false); assert.equal(saved.download.quality, 'flac')
  for (const key of ['embedMetadata', 'embedCover', 'saveLyrics']) assert.equal(saved.download[key], false)
  await store.setSettings({ playback: { syncPlayHistory: 'false' }, download: { quality: 'invalid', embedMetadata: 'false', embedCover: null, saveLyrics: 0 } })
  assert.equal(store.getSettings().playback.syncPlayHistory, true); assert.equal(store.getSettings().download.quality, 'follow')
  for (const key of ['embedMetadata', 'embedCover', 'saveLyrics']) assert.equal(store.getSettings().download[key], true)
})

test('track transition preferences default on, persist independently and reject malformed imports', async () => {
  const keys = ['smoothTrackSwitch', 'preloadNextTrack', 'skipTrailingSilence']
  const { store, app, files, settingsPath } = createStore()
  await store.initSettingsStore(app)
  for (const key of keys) {
    assert.equal(store.getDefaultSettings().playback[key], true)
    assert.equal(store.getSettings().playback[key], true)
  }
  await store.setSettings({ playback: Object.fromEntries(keys.map(key => [key, false])) })
  await store.setSettings({ playback: { preloadNextTrack: true, quality: '320' } })
  const reopened = createStore()
  reopened.files.set(reopened.settingsPath, files.get(settingsPath))
  await reopened.store.initSettingsStore(reopened.app)
  for (const key of keys) {
    assert.equal(reopened.store.getSettings().playback[key], key === 'preloadNextTrack')
    assert.equal(JSON.parse(files.get(settingsPath)).playback[key], key === 'preloadNextTrack')
  }
  for (const invalid of ['true', 'false', 1, 0, null, {}, []]) {
    files.set('/transition-import.json', JSON.stringify({ playback: Object.fromEntries(keys.map(key => [key, invalid])) }))
    await store.importSettings('/transition-import.json')
    for (const key of keys) assert.equal(store.getSettings().playback[key], true)
  }
  assert.equal(store.getSettings().schemaVersion, 1)
})

test('previous near-end restart defaults off and persists only explicit boolean preferences', async () => {
  const { store, app, files, settingsPath } = createStore()
  await store.initSettingsStore(app)
  assert.equal(store.getDefaultSettings().playback.restartOnPreviousNearEnd, false)
  assert.equal(store.getSettings().playback.restartOnPreviousNearEnd, false)
  for (const enabled of [true, false]) {
    await store.setSettings({ playback: { restartOnPreviousNearEnd: enabled } })
    await store.setSettings({ playback: { quality: '320' } })
    assert.equal(store.getSettings().playback.restartOnPreviousNearEnd, enabled)
    assert.equal(JSON.parse(files.get(settingsPath)).playback.restartOnPreviousNearEnd, enabled)
    const reopened = createStore()
    reopened.files.set(reopened.settingsPath, files.get(settingsPath))
    await reopened.store.initSettingsStore(reopened.app)
    assert.equal(reopened.store.getSettings().playback.restartOnPreviousNearEnd, enabled)
  }
  for (const invalid of ['true', 'false', 1, 0, null, {}, []]) {
    files.set('/previous-import.json', JSON.stringify({ playback: { restartOnPreviousNearEnd: invalid } }))
    await store.importSettings('/previous-import.json')
    assert.equal(store.getSettings().playback.restartOnPreviousNearEnd, false)
  }
})

test('volume curve is opt-in, survives restarts and imports independently of the slider level', async () => {
  const { store, app, files, settingsPath } = createStore()
  files.set(settingsPath, JSON.stringify({ session: { playbackState: { volume: 50 } } }))
  await store.initSettingsStore(app)
  assert.equal(store.getDefaultSettings().playback.volumeCurveEnabled, false)
  assert.equal(store.getSettings().playback.volumeCurveEnabled, false)
  await store.setSettings({ playback: { volumeCurveEnabled: true } })
  await store.setSettings({ session: { playbackState: { volume: 25 } } })
  const reopened = createStore()
  reopened.files.set(reopened.settingsPath, files.get(settingsPath))
  await reopened.store.initSettingsStore(reopened.app)
  assert.equal(reopened.store.getSettings().playback.volumeCurveEnabled, true)
  assert.equal(reopened.store.getSettings().session.playbackState.volume, 25)

  const backup = path.resolve('volume-curve-backup.json')
  await store.exportSettings(backup)
  await store.setSettings({ playback: { volumeCurveEnabled: false }, session: { playbackState: { volume: 10 } } })
  assert.equal(store.getSettings().playback.volumeCurveEnabled, false)
  const imported = await store.importSettings(backup)
  assert.equal(imported.playback.volumeCurveEnabled, true)
  assert.equal(imported.session.playbackState.volume, 10)
  for (const invalid of [undefined, 'true', 1, null, {}, []]) {
    files.set(backup, JSON.stringify({ playback: { volumeCurveEnabled: invalid } }))
    assert.equal((await store.importSettings(backup)).playback.volumeCurveEnabled, false)
  }
})

test('background palette defaults on for new images and preserves legacy and explicit settings', async () => {
  const image = 'a'.repeat(64)
  const fixture = createStore()
  fixture.files.set(fixture.settingsPath, JSON.stringify({ custom: { backgroundImage: image } }))
  await fixture.store.initSettingsStore(fixture.app)
  assert.equal(fixture.store.getDefaultSettings().custom.backgroundPaletteEnabled, true)
  assert.equal(fixture.store.getSettings().custom.backgroundPaletteEnabled, false)
  await fixture.store.setSettings({ custom: { backgroundPaletteEnabled: true } })
  await fixture.store.setSettings({ custom: { backgroundImage: '' } })
  await fixture.store.setSettings({ custom: { backgroundImage: image } })
  const reopened = createStore()
  reopened.files.set(reopened.settingsPath, fixture.files.get(fixture.settingsPath))
  await reopened.store.initSettingsStore(reopened.app)
  assert.equal(reopened.store.getSettings().custom.backgroundPaletteEnabled, true)
  await reopened.store.overwriteSettings({ custom: { backgroundImage: image, backgroundPaletteEnabled: 'true' } })
  assert.equal(reopened.store.getSettings().custom.backgroundPaletteEnabled, false)
})

test('background theme source saves only managed image IDs and rolls back failed changes', async () => {
  const first = 'a'.repeat(64)
  const second = 'b'.repeat(64)
  const fixture = createStore()
  const { store, app, files, settingsPath } = fixture
  files.set(settingsPath, JSON.stringify({ custom: { backgroundImage: first } }))
  await store.initSettingsStore(app)
  assert.equal(store.getDefaultSettings().custom.backgroundThemeSource, '')
  assert.equal(store.getSettings().custom.backgroundThemeSource, '')
  await store.setSettings({ custom: { backgroundThemeSource: first, backgroundPaletteEnabled: true } })
  await store.setSettings({ custom: { backgroundImage: second } })
  assert.equal(store.getSettings().custom.backgroundThemeSource, first)

  fixture.setWriteHook(() => { throw new Error('background appearance write failed') })
  await assert.rejects(store.setSettings({ custom: { backgroundThemeSource: second } }), /background appearance write failed/)
  assert.equal(store.getSettings().custom.backgroundThemeSource, first)
  fixture.setWriteHook(() => {})
  await store.setSettings({ custom: { backgroundThemeSource: second } })
  const reopened = createStore()
  reopened.files.set(reopened.settingsPath, files.get(settingsPath))
  await reopened.store.initSettingsStore(reopened.app)
  assert.equal(reopened.store.getSettings().custom.backgroundThemeSource, second)
  assert.equal(reopened.store.getSettings().custom.backgroundPaletteEnabled, true)

  for (const backgroundThemeSource of [null, [], {}, true, '../background.webp', 'A'.repeat(64), second + '/']) {
    const importPath = '/background-source-import.json'
    files.set(importPath, JSON.stringify({ custom: { backgroundImage: second, backgroundThemeSource } }))
    await store.importSettings(importPath)
    assert.equal(store.getSettings().custom.backgroundThemeSource, '')
    assert.equal(store.getSettings().custom.backgroundImage, second)
  }
})

test('background effects use automatic defaults, preserve zero and survive partial saves and restart', async () => {
  const defaults = { imageOpacity: null, componentOpacity: null, componentBlur: null }
  const configured = { imageOpacity: 0, componentOpacity: 100, componentBlur: 40 }
  const plain = value => JSON.parse(JSON.stringify(value))
  const fixture = createStore()
  const { store, app, files, settingsPath } = fixture
  files.set(settingsPath, JSON.stringify({ custom: { backgroundImage: 'a'.repeat(64) } }))
  await store.initSettingsStore(app)
  assert.deepEqual(plain(store.getDefaultSettings().custom.backgroundEffects), defaults)
  assert.deepEqual(plain(store.getSettings().custom.backgroundEffects), defaults)
  for (const [key, value] of Object.entries(configured)) {
    await store.setSettings({ custom: { backgroundEffects: { [key]: value } } })
  }
  const reopened = createStore()
  reopened.files.set(reopened.settingsPath, files.get(settingsPath))
  await reopened.store.initSettingsStore(reopened.app)
  assert.deepEqual(plain(reopened.store.getSettings().custom.backgroundEffects), configured)
  await store.setSettings({ custom: { backgroundEffects: { componentOpacity: null } } })
  assert.deepEqual(plain(store.getSettings().custom.backgroundEffects), { ...configured, componentOpacity: null })

  const rendererSource = fs.readFileSync(path.join(__dirname, '../src/stores/settingsStore.js'), 'utf8')
  const start = rendererSource.indexOf('function normalizeBackgroundEffects(')
  const end = rendererSource.indexOf('const baseDefaultSettings', start)
  const normalize = vm.runInNewContext(rendererSource.slice(start, end) + '\nnormalizeBackgroundEffects')
  const invalids = [
    null, false, [], { imageOpacity: '0', componentOpacity: 50.5, componentBlur: 41 },
    { imageOpacity: -1, componentOpacity: 101, componentBlur: -1, unused: 'discarded' }
  ]
  for (const backgroundEffects of invalids) {
    const importPath = '/background-effects-import.json'
    files.set(importPath, JSON.stringify({ custom: { backgroundEffects } }))
    await store.importSettings(importPath)
    assert.deepEqual(plain(store.getSettings().custom.backgroundEffects), defaults)
    assert.deepEqual(plain(normalize(backgroundEffects)), defaults)
  }
  assert.deepEqual(plain(normalize(configured)), configured)
})

test('fullscreen appearance migrates, validates imports and keeps the two image references independent', async () => {
  const { store, app, files, settingsPath } = createStore()
  await store.initSettingsStore(app)
  const defaults = store.getSettings().fullscreenLyrics
  assert.equal(defaults.position, 'right')
  assert.equal(defaults.alignment, 'center')
  assert.equal(defaults.karaokeEnabled, true)
  assert.equal(defaults.backgroundMode, 'frosted')
  assert.equal(defaults.controlsLayout, 'full')
  assert.equal(defaults.autoHideControls, false)
  assert.equal(defaults.lineAnimation, 'scroll')
  assert.equal(defaults.wheelOpening, null)
  assert.equal(defaults.wheelArcDegrees, 54)
  assert.equal(defaults.wheelPace, 'brisk')
  assert.equal(defaults.wheelSpacingPercent, 120)

  const mainImage = 'a'.repeat(64)
  const lyricImage = 'b'.repeat(64)
  await store.setSettings({ custom: { backgroundImage: mainImage }, playback: { fullscreenLyrics: false },
    fullscreenLyrics: { backgroundImage: lyricImage, backgroundMode: 'custom', blurEnabled: false, blurPercent: 79 } })
  await store.setSettings({ fullscreenLyrics: { showControls: false, fontFamily: ' Microsoft YaHei ', alignment: 'left' } })
  const persisted = JSON.parse(files.get(settingsPath))
  assert.equal(persisted.playback.fullscreenLyrics, false)
  assert.equal(persisted.custom.backgroundImage, mainImage)
  assert.deepEqual(persisted.fullscreenLyrics, { ...defaults, showControls: false, fontFamily: 'Microsoft YaHei', alignment: 'left',
    backgroundMode: 'custom', backgroundImage: lyricImage, blurEnabled: false, blurPercent: 79 })
  await store.setSettings({ fullscreenLyrics: { showControls: true, controlsLayout: 'compact', autoHideControls: true } })
  assert.deepEqual(JSON.parse(files.get(settingsPath)).fullscreenLyrics,
    { ...persisted.fullscreenLyrics, showControls: true, controlsLayout: 'compact', autoHideControls: true })
  await store.setSettings({ fullscreenLyrics: { lineAnimation: 'wheel', position: 'left', wheelOpening: 'right', wheelArcDegrees: 122 } })
  await store.setSettings({ fullscreenLyrics: { lineAnimation: 'scroll' } })
  const savedWheel = JSON.parse(files.get(settingsPath)).fullscreenLyrics
  assert.equal(savedWheel.wheelArcDegrees, 120)
  assert.equal(savedWheel.wheelOpening, 'right')
  assert.equal(savedWheel.position, 'left')
  await store.setSettings({ fullscreenLyrics: { lineAnimation: 'wheel' } })
  assert.equal(JSON.parse(files.get(settingsPath)).fullscreenLyrics.lineAnimation, 'wheel')

  const invalid = { fontSize: 500, lineSpacing: -1, blurPercent: '90', karaokeEnabled: 'false', backgroundMode: 'other',
    controlsLayout: 'unknown', autoHideControls: 'true', lineAnimation: 'unknown', wheelOpening: 'outside', wheelArcDegrees: '36',
    wheelPace: 'unknown', wheelSpacingPercent: '130',
    backgroundMotion: 'quicksand', backgroundImage: 'file:///wallpaper.webp', alignment: 'justify' }
  await store.overwriteSettings({ custom: { backgroundImage: '../../wallpaper.webp' }, fullscreenLyrics: invalid })
  const settings = store.getSettings()
  assert.equal(settings.custom.backgroundImage, '')
  assert.deepEqual(settings.fullscreenLyrics, { ...defaults, fontSize: 64, lineSpacing: 0, backgroundMotion: 'quicksand' })

  const renderer = fs.readFileSync(path.join(__dirname, '../src/stores/settingsStore.js'), 'utf8')
  const start = renderer.indexOf('function normalizeFullscreenLyrics(')
  const end = renderer.indexOf('const baseDefaultSettings', start)
  const normalize = vm.runInNewContext(renderer.slice(start, end) + '\nnormalizeFullscreenLyrics')
  assert.deepEqual(JSON.parse(JSON.stringify(normalize(invalid))), settings.fullscreenLyrics)
  assert.equal(normalize({ wheelOpening: 'left', position: 'right' }).wheelOpening, 'left')
  for (const [degrees, expected] of [[12, 36], [200, 144], [38, 36]]) {
    await store.setSettings({ fullscreenLyrics: { lineAnimation: 'wheel', wheelArcDegrees: degrees } })
    assert.equal(store.getSettings().fullscreenLyrics.wheelArcDegrees, expected)
    assert.equal(normalize({ lineAnimation: 'wheel', wheelArcDegrees: degrees }).wheelArcDegrees, expected)
  }
  for (const [value, expected] of [[90, 100], [153, 150], [133, 135], [122, 120]]) {
    await store.setSettings({ fullscreenLyrics: { wheelSpacingPercent: value } })
    assert.equal(store.getSettings().fullscreenLyrics.wheelSpacingPercent, expected)
    assert.equal(normalize({ wheelSpacingPercent: value }).wheelSpacingPercent, expected)
  }
  for (const wheelPace of ['old', 'soft', 'brisk']) {
    await store.setSettings({ fullscreenLyrics: { wheelPace } })
    assert.equal(store.getSettings().fullscreenLyrics.wheelPace, wheelPace)
    assert.equal(normalize({ wheelPace }).wheelPace, wheelPace)
  }
})

test('wheel settings preserve old appearance and restore independent spacing and pace from a backup', async () => {
  const { store, app, files, settingsPath } = createStore()
  const legacy = { lineAnimation: 'wheel', wheelOpening: 'left', wheelArcDegrees: 84, lineSpacing: 16, blurPercent: 70 }
  files.set(settingsPath, JSON.stringify({ fullscreenLyrics: legacy }))
  await store.initSettingsStore(app)
  const expected = { ...store.getDefaultSettings().fullscreenLyrics, ...legacy, wheelPace: 'brisk', wheelSpacingPercent: 120 }
  assert.deepEqual(store.getSettings().fullscreenLyrics, expected)
  const choices = { wheelPace: 'soft', wheelSpacingPercent: 135 }
  await store.setSettings({ fullscreenLyrics: choices })
  await store.setSettings({ fullscreenLyrics: { lineAnimation: 'scroll' } })
  const target = path.resolve('wheel-preferences.json')
  await store.exportSettings(target)
  await store.overwriteSettings({})
  await store.importSettings(target)
  const reopened = createStore()
  reopened.files.set(reopened.settingsPath, files.get(settingsPath))
  await reopened.store.initSettingsStore(reopened.app)
  assert.deepEqual(reopened.store.getSettings().fullscreenLyrics, { ...expected, ...choices, lineAnimation: 'scroll' })
})

test('desktop lyric preferences supplement old settings and reject invalid display values', async () => {
  const fixture = createStore()
  await fixture.store.initSettingsStore(fixture.app)
  assert.equal(fixture.store.getSettings().playback.showTranslation, true)
  const desktopDefaults = JSON.parse(JSON.stringify(fixture.store.getDefaultSettings().desktopLyrics))
  assert.deepEqual(JSON.parse(JSON.stringify(fixture.store.getSettings().desktopLyrics)), desktopDefaults)
  await fixture.store.setSettings({ desktopLyrics: { fontSize: 'large', theme: 'minimal', locked: true } })
  assert.deepEqual(JSON.parse(JSON.stringify(fixture.store.getSettings().desktopLyrics)), { ...desktopDefaults, fontSize: 'large', theme: 'minimal', locked: true })
  await fixture.store.setSettings({ desktopLyrics: { fontSize: 900, theme: 'arbitrary-css', locked: 'false' } })
  assert.deepEqual(JSON.parse(JSON.stringify(fixture.store.getSettings().desktopLyrics)), desktopDefaults)
  assert.deepEqual(JSON.parse(fixture.files.get(fixture.settingsPath)).desktopLyrics, desktopDefaults)
  for (const playback of [null, 'invalid', false, [], 1]) {
    await fixture.store.setSettings({ playback })
    assert.equal(fixture.store.getSettings().playback.showTranslation, true)
  }
  await fixture.store.setSettings({ playback: { showTranslation: false } })
  assert.equal(fixture.store.getSettings().playback.showTranslation, false)
  await fixture.store.setSettings({ playback: { showTranslation: 'false' } })
  assert.equal(fixture.store.getSettings().playback.showTranslation, true)
})

test('desktop geometry persists negative monitor coordinates and rejects malformed imported bounds', async () => {
  const { store, app } = createStore()
  await store.initSettingsStore(app)
  const bounds = { x: -1500, y: 80, width: 900, height: 220 }
  await store.setSettings({ desktopLyrics: { bounds } })
  await store.setSettings({ desktopLyrics: { fontSize: 'large' } })
  assert.deepEqual(JSON.parse(JSON.stringify(store.getSettings().desktopLyrics.bounds)), bounds)
  await store.overwriteSettings({ desktopLyrics: { bounds: { x: 0, y: 0, width: 20, height: 10 } } })
  assert.deepEqual(JSON.parse(JSON.stringify(store.getSettings().desktopLyrics.bounds)), { x: 0, y: 0, width: 420, height: 180 })
  for (const invalid of [null, {}, { x: '1', y: 2, width: 800, height: 200 }, { x: 0, y: 0, width: NaN, height: 200 }]) {
    await store.overwriteSettings({ desktopLyrics: { bounds: invalid } })
    assert.equal(store.getSettings().desktopLyrics.bounds, null)
  }
})

test('desktop display controls persist together and partial edits preserve saved appearance and geometry', async () => {
  const { store, app, files, settingsPath } = createStore()
  await store.initSettingsStore(app)
  const preferences = {
    doubleLine: false, efficientMode: true, transitionEnabled: false, transitionBlur: false,
    hideTranslation: true, songInfoOnly: true, karaokeEnabled: false,
    autoHidePaused: true, hideOnFullscreen: true, hideOnLyricView: false,
    hoverFade: true, hoverOpacity: 0, opacity: 72, strokeWidth: 125,
    alignment: 'right', fontFamily: 'Microsoft YaHei', activeColor: '#aabbcc', textColor: '#ddeeff', translationColor: '#112233',
    shadowEnabled: true, shadowColorMode: 'custom', shadowColor: '#102030', shadowDepth: 8,
    shadowDirection: 180, shadowOpacity: 65, shadowRadius: 12, alwaysOnTop: false, hideUnlockButton: true,
    bounds: { x: -800, y: 50, width: 500, height: 200 }
  }
  await store.setSettings({ desktopLyrics: preferences })
  await store.setSettings({ desktopLyrics: { fontSize: 'large' } })
  const saved = JSON.parse(files.get(settingsPath)).desktopLyrics
  for (const [key, value] of Object.entries(preferences)) assert.deepEqual(saved[key], value, key)
  assert.equal(saved.fontSize, 'large')
  await store.setSettings({ desktopLyrics: { fontFamily: '', activeColor: '' } })
  assert.equal(store.getSettings().desktopLyrics.fontFamily, '')
  assert.equal(store.getSettings().desktopLyrics.activeColor, '')
  assert.equal(store.getSettings().desktopLyrics.textColor, '#ddeeff')
  assert.equal(store.getSettings().playback.showTranslation, true, 'desktop translation override never rewrites the global preference')
})

test('desktop option imports reject invalid visual fields and renderer normalization matches the main process', () => {
  const { store } = createStore()
  const rendererSource = fs.readFileSync(path.join(__dirname, '../src/stores/settingsStore.js'), 'utf8')
  const start = rendererSource.indexOf('const desktopLyricDefaults =')
  const end = rendererSource.indexOf('const baseDefaultSettings =')
  const normalizeRenderer = vm.runInNewContext(rendererSource.slice(start, end) + '\nnormalizeDesktopLyrics')
  const plain = value => JSON.parse(JSON.stringify(value))
  const invalid = {
    doubleLine: 'false', karaokeEnabled: 0, alwaysOnTop: null, hideOnFullscreen: 1,
    opacity: -8, hoverOpacity: 999, shadowRadius: Infinity, shadowOpacity: '70', shadowDirection: -10, shadowDepth: 100,
    strokeWidth: 201, alignment: 'justify', fontFamily: 'bad\nfont', activeColor: 'red; display:none', textColor: '#ABCDEF',
    translationColor: 'url(https://example.test)', shadowColorMode: 'unsafe', shadowColor: '#fff', unknown: 'discarded'
  }
  const normalized = store.normalizeDesktopLyrics(invalid)
  assert.equal(normalized.doubleLine, true)
  assert.equal(normalized.karaokeEnabled, true)
  assert.equal(normalized.hideOnFullscreen, false)
  assert.equal(normalized.opacity, 0)
  assert.equal(normalized.hoverOpacity, 100)
  assert.equal(normalized.strokeWidth, 200)
  assert.equal(normalized.shadowDepth, 30)
  assert.equal(normalized.shadowDirection, 0)
  assert.equal(normalized.shadowRadius, 10)
  assert.equal(normalized.shadowOpacity, 50)
  assert.equal(normalized.fontFamily, '')
  assert.equal(normalized.activeColor, '')
  assert.equal(normalized.textColor, '#abcdef')
  assert.equal(normalized.translationColor, '')
  assert.equal(normalized.shadowColor, '#000000')
  assert.equal(normalized.unknown, undefined)
  for (const input of [undefined, null, false, [], {}, invalid, { fontFamily: '字体'.repeat(100), opacity: 32.4 },
    { doubleLine: false, shadowEnabled: true, alignment: 'left', hideUnlockButton: true, bounds: { x: -100, y: 10, width: 700, height: 200 } }]) {
    assert.deepEqual(plain(normalizeRenderer(input)), plain(store.normalizeDesktopLyrics(input)))
  }
})

test('offline cache defaults and imported controls are normalized without changing reserved paths', async () => {
  const { store, app } = createStore()
  await store.initSettingsStore(app)
  assert.equal(store.getSettings().download.offlinePlaylistCacheEnabled, true)
  assert.equal(store.getSettings().download.cacheSizeIndex, 0)
  assert.equal(store.getSettings().download.concurrentDownloads, 3)
  await store.setSettings({ download: { offlinePlaylistCacheEnabled: false, cacheSizeIndex: 5, concurrentDownloads: 10, cachePath: '/saved-reserved-cache' } })
  assert.equal(store.getSettings().download.offlinePlaylistCacheEnabled, false)
  assert.equal(store.getSettings().download.cacheSizeIndex, 5)
  assert.equal(store.getSettings().download.concurrentDownloads, 10)
  await store.setSettings({ download: { offlinePlaylistCacheEnabled: 'false', cacheSizeIndex: 100, concurrentDownloads: 20 } })
  assert.equal(store.getSettings().download.offlinePlaylistCacheEnabled, true)
  assert.equal(store.getSettings().download.cacheSizeIndex, 0)
  assert.equal(store.getSettings().download.concurrentDownloads, 10)
  assert.equal(store.getSettings().download.cachePath, '/saved-reserved-cache')
  await store.setSettings({ download: null })
  assert.equal(store.getSettings().download.concurrentDownloads, 3)
})

test('only the migration transaction can change the cache root; drafts and imports preserve it', async () => {
  const fixture = createStore()
  const { store } = fixture
  await store.initSettingsStore(fixture.app)
  assert.equal(store.getSettings().download.offlineCachePath, '')
  const target = path.resolve('cache-migration-fixture')
  await store.setSettings({ download: { offlineCachePath: target } })
  assert.equal(store.getSettings().download.offlineCachePath, '')
  const notified = []
  store.onSettingsChange(value => notified.push(value.download.offlineCachePath))
  await Promise.all([
    store.setOfflineCacheDirectory(target),
    store.setSettings({ download: { offlineCachePath: '', concurrentDownloads: 5 } })
  ])
  assert.equal(store.getSettings().download.offlineCachePath, target)
  assert.equal(store.getSettings().download.concurrentDownloads, 5)
  await store.overwriteSettings({ download: { offlineCachePath: path.resolve('untrusted-import') } })
  assert.equal(store.getSettings().download.offlineCachePath, target)
  assert.equal(JSON.parse(fixture.files.get(fixture.settingsPath)).download.offlineCachePath, target)
  assert.ok(notified.every(value => value === target))
  await assert.rejects(store.setOfflineCacheDirectory('relative-folder'))
})

test('migration path save failures preserve the old disk path and remain retryable', async () => {
  const fixture = createStore()
  const { store } = fixture
  await store.initSettingsStore(fixture.app)
  const before = fixture.files.get(fixture.settingsPath)
  const target = path.resolve('cache-migration-fixture')
  fixture.setWriteHook(async () => { throw Object.assign(new Error('Disk full'), { code: 'ENOSPC' }) })
  await assert.rejects(store.setOfflineCacheDirectory(target), /Disk full/)
  assert.equal(store.getSettings().download.offlineCachePath, '')
  assert.equal(fixture.files.get(fixture.settingsPath), before)
  fixture.setWriteHook(async () => {})
  await store.setOfflineCacheDirectory(target)
  assert.equal(store.getSettings().download.offlineCachePath, target)
})

test('migration path persistence retries transient Windows file locks without publishing early', { skip: process.platform !== 'win32' }, async () => {
  const fixture = createStore()
  const { store } = fixture
  await store.initSettingsStore(fixture.app)
  let attempts = 0
  const notifications = []
  store.onSettingsChange(value => notifications.push(value.download.offlineCachePath))
  fixture.setWriteHook(async () => {
    assert.equal(store.getSettings().download.offlineCachePath, '')
    if (++attempts < 3) throw Object.assign(new Error('File locked'), { code: 'EPERM' })
  })
  const target = path.resolve('cache-migration-fixture')
  await store.setOfflineCacheDirectory(target)
  assert.equal(attempts, 3)
  assert.deepEqual(notifications, [target])
  assert.equal(JSON.parse(fixture.files.get(fixture.settingsPath)).download.offlineCachePath, target)
})

test('permanent Windows file locks stop migration persistence after bounded retries', { skip: process.platform !== 'win32' }, async () => {
  const fixture = createStore()
  const { store } = fixture
  await store.initSettingsStore(fixture.app)
  const before = fixture.files.get(fixture.settingsPath)
  let attempts = 0
  fixture.setWriteHook(async () => { attempts++; throw Object.assign(new Error('File locked'), { code: 'EACCES' }) })
  await assert.rejects(store.setOfflineCacheDirectory(path.resolve('cache-migration-fixture')), { code: 'EACCES' })
  assert.equal(attempts, 5)
  assert.equal(store.getSettings().download.offlineCachePath, '')
  assert.equal(fixture.files.get(fixture.settingsPath), before)
})

test('failed settings writes preserve the committed cache and later transactions still work', async () => {
  const fixture = createStore()
  const { store } = fixture
  await store.initSettingsStore(fixture.app)
  const before = store.getSettings()
  const diskBefore = fixture.files.get(fixture.settingsPath)
  const notifications = []
  store.onSettingsChange((settings) => notifications.push(settings))
  fixture.setWriteHook(async () => { throw new Error('Disk full') })

  await assert.rejects(store.setSettings({ custom: { theme: 'light' } }), /Disk full/)
  assert.deepEqual(store.getSettings(), before)
  assert.equal(fixture.files.get(fixture.settingsPath), diskBefore)
  assert.equal(notifications.length, 0)
  assert.equal([...fixture.files.keys()].some((file) => file.endsWith('.tmp')), false)

  fixture.setWriteHook(async () => {})
  await store.setSettings({ playback: { enqueueFullPlaylist: false } })
  assert.equal(store.getSettings().custom.theme, 'dark')
  assert.equal(store.getSettings().playback.enqueueFullPlaylist, false)
  assert.equal(notifications.length, 1)
})

test('concurrent partial updates merge against the latest committed settings', async () => {
  const fixture = createStore()
  const { store } = fixture
  await store.initSettingsStore(fixture.app)
  let release
  let started
  const writeStarted = new Promise((resolve) => { started = resolve })
  const gate = new Promise((resolve) => { release = resolve })
  let writes = 0
  fixture.setWriteHook(async () => {
    writes += 1
    if (writes === 1) {
      started()
      await gate
    }
  })
  const notifications = []
  store.onSettingsChange((settings) => notifications.push(settings.custom.theme))
  const first = store.setSettings({ custom: { theme: 'light' } })
  await writeStarted
  const second = store.setSettings({ playback: { enqueueFullPlaylist: false } })
  assert.equal(store.getSettings().custom.theme, 'dark')
  assert.equal(writes, 1)
  release()
  const [firstResult, secondResult] = await Promise.all([first, second])
  assert.equal(firstResult.playback.enqueueFullPlaylist, true)
  assert.equal(secondResult.custom.theme, 'light')
  assert.equal(secondResult.playback.enqueueFullPlaylist, false)
  assert.deepEqual(notifications, ['light', 'light'])
  assert.deepEqual(JSON.parse(fixture.files.get(fixture.settingsPath)), store.getSettings())
})

test('unsafe configuration keys are rejected before writes or cache changes', async () => {
  const fixture = createStore()
  const { store } = fixture
  await store.initSettingsStore(fixture.app)
  const before = store.getSettings()
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    const payload = JSON.parse(`{"session":{"playlist":[{"${key}":{"polluted":true}}]}}`)
    await assert.rejects(store.setSettings(payload), /Unsafe settings key/)
    await assert.rejects(store.overwriteSettings(payload), /Unsafe settings key/)
    assert.deepEqual(store.getSettings(), before)
  }
  assert.equal({}.polluted, undefined)
})

test('an unsupported auto-launch update commits the corrected state and does not block later updates', async () => {
  const fixture = createStore()
  const { store } = fixture
  await store.initSettingsStore(fixture.app)
  await assert.rejects(store.setSettings({ software: { autoLaunch: true } }), /AUTO_LAUNCH_UNSUPPORTED/)
  assert.equal(store.getSettings().software.autoLaunch, false)
  await store.setSettings({ custom: { theme: 'light' } })
  assert.equal(store.getSettings().custom.theme, 'light')
})

test('update preferences fill old settings, preserve explicit choices and discard automatic-install fields', async () => {
  const fixture = createStore()
  const { store } = fixture
  await store.initSettingsStore(fixture.app)
  const read = () => JSON.parse(JSON.stringify(store.getSettings().software.updates))
  const defaults = { autoCheck: true, autoDownload: false, channel: 'stable' }
  assert.deepEqual(read(), defaults)
  await store.setSettings({ software: { updates: { autoCheck: false, autoDownload: true, channel: 'beta', autoInstall: true } } })
  assert.deepEqual(read(), { autoCheck: false, autoDownload: true, channel: 'beta' })
  for (const updates of [null, false, 5, 'invalid', [], { autoCheck: 'false', autoDownload: 1, channel: 'nightly' }]) {
    await store.overwriteSettings({ software: { updates } })
    assert.deepEqual(read(), defaults)
  }
  for (const software of [null, false, [], 'invalid']) {
    await store.overwriteSettings({ software })
    assert.deepEqual(read(), defaults)
  }
})

test('update mirror approval only persists from its dedicated transaction and never travels with a backup', async () => {
  const fixture = createStore()
  const { store } = fixture
  await store.initSettingsStore(fixture.app)
  const url = 'https://accelerator.example.org/forward/'
  const mirror = { url, enabled: true }
  await store.setSettings({ software: { updates: { mirror } } })
  assert.equal(store.getSettings().software.updates.mirror, undefined)
  await store.setUpdateMirror(mirror)
  assert.deepEqual(JSON.parse(JSON.stringify(store.getSettings().software.updates.mirror)), mirror)
  await store.setSettings({ software: { updates: { mirror: { url: 'https://wrong.example.org/', enabled: true } } } })
  assert.equal(store.getSettings().software.updates.mirror.url, url)
  await store.setSettings({ software: { updates: { mirror } } }, { merge: false, fromBackup: true })
  assert.equal(store.getSettings().software.updates.mirror.enabled, false)
  await assert.rejects(store.setUpdateMirror({ url: 'http://localhost', enabled: true }))
})

test('failed update preference saves do not publish a new automatic-download policy', async () => {
  const fixture = createStore()
  await fixture.store.initSettingsStore(fixture.app)
  let broadcasts = 0
  fixture.store.onSettingsChange(() => { broadcasts += 1 })
  fixture.setWriteHook(async () => { throw new Error('Disk full') })
  await assert.rejects(fixture.store.setSettings({ software: { updates: { autoDownload: true, channel: 'beta' } } }), /Disk full/)
  assert.equal(fixture.store.getSettings().software.updates.autoDownload, false)
  assert.equal(fixture.store.getSettings().software.updates.channel, 'stable')
  assert.equal(broadcasts, 0)
})
