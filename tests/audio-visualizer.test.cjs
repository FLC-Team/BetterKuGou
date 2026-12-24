const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const test = require('node:test')
const { normalizeAudioVisualizer } = require('../electron/audioVisualizerConfig.cjs')
const { createAudioVisualizerService, getVisualizerCapabilities } = require('../electron/services/audioVisualizerService')

test('visualizer preferences normalize untrusted and legacy values', () => {
  assert.deepEqual(normalizeAudioVisualizer(), {
    enabled: false, mode: 'spectrum', opacity: 0.72, sensitivity: 0, smoothing: 0.65,
    alwaysOnTop: true, clickThrough: false, size: 'normal', position: null
  })
  assert.deepEqual(normalizeAudioVisualizer({ enabled: 'true', mode: 'waterfall', size: '__proto__',
    opacity: 0, sensitivity: 100, smoothing: -1, clickThrough: true, alwaysOnTop: false, position: { x: -2042.7, y: 220000 } }), {
    enabled: false, mode: 'spectrum', opacity: 0, sensitivity: 24, smoothing: 0,
    alwaysOnTop: false, clickThrough: true, size: 'normal', position: { x: -2043, y: 100000 }
  })
})

test('phase and level reflect paired stereo samples, including silence and polarity', async () => {
  const { analyzeVisualizerStereo } = await import('../src/utils/audioVisualizerAnalysis.js')
  const tone = Float32Array.from({ length: 1024 }, (_, i) => 0.5 * Math.sin(i * Math.PI / 16))
  const inverse = tone.map(value => -value)
  const zero = new Float32Array(tone.length)
  const { peak, rms } = analyzeVisualizerStereo('level', tone, zero)
  assert.ok(Math.abs(peak[0] + 6.0206) < 0.001)
  assert.ok(Math.abs(rms[0] + 9.0309) < 0.001)
  assert.equal(peak[1], -96)
  assert.equal(rms[1], -96)
  const matching = analyzeVisualizerStereo('stereo', tone, tone)
  const opposing = analyzeVisualizerStereo('stereo', tone, inverse)
  assert.equal(matching.correlation, 1)
  assert.equal(opposing.correlation, -1)
  assert.ok(matching.points.every((point, index) => index % 2 !== 0 || point === 0))
  assert.ok(opposing.points.every((point, index) => index % 2 !== 1 || point === 0))
  assert.equal(analyzeVisualizerStereo('stereo', tone, zero).correlation, 0)
  assert.equal(analyzeVisualizerStereo('stereo', zero, zero).correlation, 0)
})

test('frequency bands are logarithmic, preserve narrow peaks and exclude ultrasonic bins', async () => {
  const { projectVisualizerSpectrum } = await import('../src/utils/audioVisualizerAnalysis.js')
  const sampleRate = 48000
  const raw = new Float32Array(2048).fill(-Infinity)
  raw[Math.round(1000 * 4096 / sampleRate)] = -12
  raw[Math.round(12000 * 4096 / sampleRate)] = -4
  raw[Math.round(23000 * 4096 / sampleRate)] = 10
  const { bands, maximumHz } = projectVisualizerSpectrum(raw, sampleRate)
  assert.equal(maximumHz, 20000)
  assert.equal(bands.length, 96)
  assert.equal(Math.max(...bands), -4)
  const first = bands.indexOf(-12)
  const second = bands.indexOf(-4)
  assert.ok(Math.abs(20 * 1000 ** ((first + 0.5) / 96) - 1000) < 50)
  assert.ok(Math.abs(20 * 1000 ** ((second + 0.5) / 96) - 12000) < 450)
  assert.equal(projectVisualizerSpectrum(raw, 32000).maximumHz, 16000)
})

test('analysis attaches silently to the post-volume output and releases only its own branch', async () => {
  const { createAudioVisualizerTap } = await import('../src/utils/audioVisualizerAnalysis.js')
  const masterLinks = new Set(['existing output'])
  const master = { connect(node) { masterLinks.add(node) }, disconnect(node) { masterLinks.delete(node) } }
  const splitLinks = []
  const splitter = { connect(node, channel) { splitLinks.push([node, channel]) }, disconnect() { splitLinks.length = 0 } }
  let next = 0
  const context = { sampleRate: 48000, createChannelSplitter: () => splitter, createAnalyser() {
    const channel = next++
    return { getFloatTimeDomainData(target) { target.fill(channel ? -0.25 : 0.25) } }
  } }
  const analysis = createAudioVisualizerTap(context, master, 'level')
  assert.deepEqual(splitLinks.map(link => link[1]), [0, 1])
  assert.deepEqual(analysis.read().peak, analysis.read().rms)
  assert.equal(analysis.read().peak[0], analysis.read().peak[1])
  analysis.close()
  assert.deepEqual([...masterLinks], ['existing output'])
  assert.equal(splitLinks.length, 0)
})

function createWindowFixture(platform = 'win32', environment = {}, beforeSave) {
  const screen = new EventEmitter()
  screen.getPrimaryDisplay = () => ({ workArea: { x: 0, y: 0, width: 1000, height: 700 } })
  screen.getDisplayMatching = screen.getPrimaryDisplay
  const windows = []
  const warnings = []
  class Window extends EventEmitter {
    constructor(options) {
      super()
      this.options = options
      this.destroyed = false
      this.visible = false
      this.events = []
      this.webContents = new EventEmitter()
      this.webContents.mainFrame = {}
      this.webContents.send = (name, value) => this.events.push({ name, value })
      this.bounds = { x: options.x, y: options.y, width: options.width, height: options.height }
      windows.push(this)
    }
    loadFile() { queueMicrotask(() => this.emit('ready-to-show')); return Promise.resolve() }
    isDestroyed() { return this.destroyed }
    isVisible() { return this.visible }
    destroy() { this.destroyed = true; this.emit('closed') }
    showInactive() { this.visible = true }
    setBounds(bounds) { this.bounds = bounds }
    getBounds() { return this.bounds }
    setIgnoreMouseEvents(value) { this.ignoreMouse = value }
    setAlwaysOnTop(value) { this.topmost = value }
  }
  const main = new Window({})
  let saved = normalizeAudioVisualizer()
  const service = createAudioVisualizerService({ BrowserWindow: Window, screen, platform, environment,
    preload: 'preload.js', page: 'visualizer.html', getMainWindow: () => main, canShow: () => true,
    setSettings: async ({ audioVisualizer }) => {
      await beforeSave?.(audioVisualizer)
      saved = normalizeAudioVisualizer({ ...saved, ...audioVisualizer })
      service.apply(saved)
      return { audioVisualizer: saved }
    }, setFocusable: (win, focusable) => { win.focusable = focusable; return true },
    logger: { warn(...args) { warnings.push(args) } }
  })
  return { service, main, windows, screen, warnings, get saved() { return saved } }
}

test('overlay restores preferences, keeps capture on while the main window is hidden, and cleans up', async () => {
  const fixture = createWindowFixture()
  const { service, main, windows, screen } = fixture
  await service.setPreferences({ mode: 'level', opacity: 0, clickThrough: true })
  assert.equal(service.state().active, false)
  const state = await service.show()
  const overlay = windows.at(-1)
  assert.equal(state.visible, true)
  assert.equal(overlay.options.transparent, true)
  assert.equal(overlay.options.frame, false)
  assert.equal(overlay.options.focusable, false)
  assert.equal(overlay.ignoreMouse, true)
  assert.equal(overlay.visible, true)
  assert.equal(service.isSender({ sender: overlay.webContents, senderFrame: {} }), false)
  assert.equal(service.isSender({ sender: overlay.webContents, senderFrame: overlay.webContents.mainFrame }), true)
  const frame = { mode: 'level', revision: state.revision, peak: [-3, -2], rms: [-10, -9] }
  service.acceptFrame({ ...frame, revision: state.revision - 1 })
  service.acceptFrame({ ...frame, peak: [Infinity, -2] })
  assert.equal(overlay.events.filter(event => event.name === 'audio-visualizer:frame').length, 0)
  service.acceptFrame(frame)
  service.acceptFrame(frame)
  assert.deepEqual(overlay.events.filter(event => event.name === 'audio-visualizer:frame').map(event => event.value), [frame])
  assert.equal(main.events.some(event => event.name === 'audio-visualizer:frame'), false)

  await service.setPreferences({ clickThrough: false, alwaysOnTop: false })
  assert.equal(overlay.ignoreMouse, false)
  assert.equal(overlay.focusable, true)
  assert.equal(overlay.topmost, false)
  overlay.setBounds({ x: -1000, y: -2000, width: 480, height: 278 })
  screen.emit('display-removed')
  assert.deepEqual(overlay.getBounds(), { x: 0, y: 0, width: 480, height: 278 })
  await service.dispose()
  assert.equal(overlay.isDestroyed(), true)
  assert.equal(fixture.saved.enabled, true)
  for (const event of ['display-added', 'display-removed', 'display-metrics-changed']) assert.equal(screen.listenerCount(event), 0)
  assert.deepEqual(fixture.warnings, [])
})

test('queue clear immediately clears both plots, keeps their subscriptions and rejects late frames', async () => {
  const { service, main, windows } = createWindowFixture()
  main.visible = true
  service.setPreview(true)
  await service.setPreferences({ mode: 'level' })
  const { revision } = await service.show()
  const frame = { mode: 'level', revision, peak: [-3, -2], rms: [-10, -9] }
  service.acceptFrame(frame)
  for (const target of windows) assert.equal(target.events.at(-1).name, 'audio-visualizer:frame')
  service.clearPlayback()
  service.acceptFrame(frame)
  const cleared = service.state()
  assert.ok(cleared.revision > revision)
  assert.equal(cleared.previewActive && cleared.visible, true)
  for (const target of windows) assert.deepEqual(target.events.at(-1), { name: 'audio-visualizer:state', value: cleared })
  service.acceptFrame({ ...frame, revision: cleared.revision })
  for (const target of windows) assert.equal(target.events.at(-1).name, 'audio-visualizer:frame')
  await service.dispose()
})

test('a delayed position commit cannot undo a newer drag or a pending return to the original location', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let release
  const paused = new Promise(resolve => { release = resolve })
  const writes = []
  const fixture = createWindowFixture('win32', {}, async patch => {
    if (patch.position) { writes.push(patch.position.x); if (patch.position.x === 50) await paused }
  })
  const { service, windows } = fixture
  await service.show()
  const overlay = windows.at(-1)
  const move = x => {
    overlay.setBounds({ ...overlay.getBounds(), x })
    overlay.emit('move')
  }
  move(290)
  t.mock.timers.tick(240)
  await new Promise(resolve => setImmediate(resolve))
  move(50)
  t.mock.timers.tick(240)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(writes, [290, 50])
  move(290)
  release()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(overlay.getBounds().x, 290)
  await service.hide()
  assert.deepEqual(writes, [290, 50, 290])
  assert.equal(fixture.saved.position.x, 290)
  await service.show()
  assert.equal(windows.at(-1).getBounds().x, 290)
  await service.dispose()
})

test('overlay theme is live, limited to display tokens and independent of persistent window preferences', async () => {
  const fixture = createWindowFixture()
  const { service, windows } = fixture
  const light = require('../src/themes/default-light.json')
  service.setTheme(light)
  await service.setPreferences({ opacity: 0 })
  await service.show()
  const overlay = windows.at(-1)
  assert.equal(overlay.events.at(-1).value.theme.base, 'light')
  const dark = require('../src/themes/default-dark.json')
  const tokens = { ...dark.tokens, '--font-family': '"Example var(Text)", sans-serif', '--color-primary': '#a3c98b' }
  service.setTheme({ base: 'dark', tokens, css: '.app { display:none }' })
  const { theme, revision, preferences } = overlay.events.at(-1).value
  assert.equal(theme.base, 'dark')
  assert.equal(theme.tokens['--color-primary'], '#a3c98b')
  assert.equal(theme.tokens['--font-family'], tokens['--font-family'])
  assert.equal(theme.tokens['--lyric-text'], undefined)
  assert.equal(theme.css, undefined)
  assert.equal(preferences.opacity, 0)
  assert.equal(fixture.saved.theme, undefined)
  for (const bad of ['url(example)', 'red;display:none', 'var(--other)', 'color-mix(in srgb, url(example), black)']) {
    service.setTheme({ base: 'light', tokens: { ...tokens, '--color-primary': bad } })
  }
  service.setTheme({ base: 'dark', tokens })
  assert.equal(service.state().revision, revision)
  await service.dispose()
})

test('Wayland preserves the in-app preview and does not create a partially working window', async () => {
  const fixture = createWindowFixture('linux', { WAYLAND_DISPLAY: 'wayland-0' })
  const { service, main, windows } = fixture
  main.visible = true
  service.setPreview(true)
  const state = await service.show()
  assert.equal(state.capabilities.floating, false)
  assert.equal(state.visible, false)
  assert.equal(state.previewActive, true)
  assert.equal(windows.length, 1)
  service.acceptFrame({ mode: 'spectrum', revision: state.revision, idle: true })
  assert.equal(main.events.at(-1).name, 'audio-visualizer:frame')
  main.visible = false
  service.refreshPreview()
  assert.equal(service.state().active, false)
  assert.equal(getVisualizerCapabilities('linux', 'x11', { WAYLAND_DISPLAY: 'wayland-0' }).floating, true)
})
