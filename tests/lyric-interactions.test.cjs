const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const vm = require('node:vm')
const vue = require('vue')
const { registerAppNotice } = require('./helpers/noticeHarness.cjs')
const { loadAnimatedSlider } = require('./helpers/animatedSliderHarness.cjs')
const { compile } = require('@vue/compiler-dom')

const directory = path.join(__dirname, '..', 'src', 'components', 'player')
const AnimatedSlider = loadAnimatedSlider()
const source = fs.readFileSync(path.join(directory, 'LyricView.js'), 'utf8')
  .replace(/^import[^\n]*\n/gm, '').replace('export default {', 'globalThis.component = {')
const menuManagerSource = fs.readFileSync(path.join(directory, '../../utils/contextMenuManager.js'), 'utf8')
  .replace('export default', 'globalThis.menuManager =')
const template = fs.readFileSync(path.join(directory, 'LyricView.vue'), 'utf8').match(/^<template>([\s\S]*)<\/template>\s*<script/m)[1]
const words = Array.from({ length: 50 }, (_, index) => {
  const seconds = index * 5
  return `[${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}.00]line ${index} with spaces`
}).join('\n')

function clock() {
  let now = 0
  let nextId = 0
  const timers = new Map()
  return {
    timers,
    setTimeout(callback, duration) { const id = ++nextId; timers.set(id, { at: now + duration, callback }); return id },
    clearTimeout(id) { timers.delete(id) },
    advance(duration) {
      const end = now + duration
      while (true) {
        const next = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0]
        if (!next) break
        now = next[1].at
        timers.delete(next[0])
        next[1].callback()
      }
      now = end
    }
  }
}

function environment(options = {}) {
  const time = clock()
  const listeners = new Map()
  const frames = new Map()
  let frameId = 0
  const warnings = []
  const clipboard = []
  const window = {
    innerWidth: 1200, innerHeight: 800,
    addEventListener(name, callback) {
      if (!listeners.has(name)) listeners.set(name, new Set())
      listeners.get(name).add(callback)
    },
    removeEventListener(name, callback) { listeners.get(name)?.delete(callback) },
    dispatch(name, event) { [...(listeners.get(name) || [])].forEach(callback => callback(event)) },
    electronAPI: options.browser ? undefined : { writeClipboardText: async text => { clipboard.push(text); return true } }
  }
  const menuManager = vm.runInNewContext(menuManagerSource)
  const settingsStore = vue.reactive({ settings: { playback: { showTranslation: true } }, async updateSettings() {} })
  const document = { body: { style: { overflow: 'auto' } }, activeElement: null }
  const sandbox = {
    window, document, navigator: options.browser ? { clipboard: { writeText: async text => clipboard.push(text) } } : {},
    process: { env: { NODE_ENV: 'test' } }, performance, ContextMenu: { render: () => null }, VolumeControl: { render: () => null }, ArtistLinks: { render: () => null }, ArtworkCover: { render: () => null }, LibraryActions: { render: () => null }, contextMenuManager: menuManager,
    AnimatedSlider, LyricTimingControl: { render: () => null }, useSettingsStore: () => settingsStore, repeatAllIcon: '', repeatOneIcon: '', shuffleIcon: '',
    logger: Object.fromEntries(['trace', 'debug', 'info', 'error', 'warn'].map(level => [level, (...args) => {
      if (level === 'warn') warnings.push(args)
    }])),
    setTimeout: time.setTimeout, clearTimeout: time.clearTimeout,
    requestAnimationFrame(callback) { const id = ++frameId; frames.set(id, callback); return id },
    cancelAnimationFrame(id) { frames.delete(id) },
    TextDecoder,
    atob: value => Buffer.from(value, 'base64').toString('binary')
  }
  vm.createContext(sandbox)
  const timeline = fs.readFileSync(path.join(directory, '../../utils/desktopLyrics.js'), 'utf8').replace(/\bexport (?=(?:function|const))/g, '')
  vm.runInContext(timeline, sandbox)
  const metadata = fs.readFileSync(path.join(directory, '../../utils/songMetadata.js'), 'utf8').replace(/^export /gm, '')
  vm.runInContext(`(() => { ${metadata}; globalThis.getSongSearchKeyword = getSongSearchKeyword })()`, sandbox)
  vm.runInContext(source, sandbox, { filename: 'LyricView.js' })
  return { ...sandbox, time, frames, listeners, warnings, clipboard, menuManager, settingsStore, component: sandbox.component }
}

function fixture(t, options = {}) {
  const env = environment(options)
  const { component } = env
  const emitted = []
  const defaults = Object.fromEntries(Object.entries(component.props).map(([name, definition]) => [name,
    typeof definition.default === 'function' ? definition.default() : definition.default]))
  const lyric = {
    ...defaults, ...component.data(), visible: true, song: { hash: 'A', name: 'A' }, lyricsInteractive: true,
    lyrics: words, duration: 300, settingsStore: env.settingsStore,
    $nextTick: callback => Promise.resolve().then(() => callback?.()),
    $emit: (name, value) => emitted.push({ name, value }),
    $refs: { lyricsContainer: { clientHeight: 500, querySelectorAll: () => [] }, closeButton: { focus() {} } }
  }
  for (const [name, method] of Object.entries(component.methods)) lyric[name] = method.bind(lyric)
  for (const [name, getter] of Object.entries(component.computed)) Object.defineProperty(lyric, name, { get: () => getter.call(lyric) })
  lyric.parseLyrics(lyric.lyrics)
  lyric.syncPlaybackTime(0)
  t.after(() => component.beforeUnmount.call(lyric))
  return { ...env, lyric, emitted }
}

function pointer(overrides = {}) {
  const captured = new Set()
  return {
    type: 'pointerdown', pointerId: 1, clientX: 20, clientY: 100, button: 0, isPrimary: true,
    target: { closest: () => null },
    currentTarget: {
      setPointerCapture: id => captured.add(id), hasPointerCapture: id => captured.has(id),
      releasePointerCapture: id => captured.delete(id)
    },
    prevented: false,
    preventDefault() { this.prevented = true }, stopPropagation() {},
    ...overrides
  }
}

function wheel(lyric, deltaY, overrides = {}) {
  const event = pointer({ type: 'wheel', deltaY, deltaMode: 0, ...overrides })
  lyric.handleLyricWheel(event, lyric.lyricContentKey)
  return event
}

function doubleClickLyric(lyric, index) {
  const key = lyric.lyricContentKey
  lyric.recordLyricClick(index, pointer({ type: 'click', detail: 1 }), key)
  lyric.recordLyricClick(index, pointer({ type: 'click', detail: 2 }), key)
  lyric.activateLyricLine(index, pointer({ type: 'dblclick', detail: 2 }), key)
}

test('whole-line highlighting still follows time and custom blur keeps the current line clear', t => {
  const { lyric, settingsStore } = fixture(t)
  let wordReads = 0
  lyric.$refs.lyricsContainer.querySelectorAll = () => { wordReads++; return [] }
  settingsStore.settings.fullscreenLyrics = { karaokeEnabled: false, blurEnabled: true, blurPercent: 25 }
  lyric.syncPlaybackTime(15)
  assert.equal(lyric.currentLyricIndex, 3)
  assert.equal(wordReads, 0)
  assert.equal(lyric.getLyricLineStyle(3)['--lyric-line-filter'], 'none')
  const previousBlur = lyric.getLyricLineStyle(2)['--lyric-line-filter']
  settingsStore.settings.fullscreenLyrics.blurPercent = 100
  assert.equal(lyric.getLyricLineStyle(2)['--lyric-line-filter'], `blur(${Number.parseFloat(previousBlur.slice(5)) * 4}px)`)
  settingsStore.settings.fullscreenLyrics.blurEnabled = false
  assert.equal(lyric.getLyricLineStyle(2)['--lyric-line-filter'], 'none')
})

test('wheel arc controls visible neighbors while keyboard browsing reaches lines outside a short column', async t => {
  const { lyric, settingsStore } = fixture(t)
  settingsStore.settings.fullscreenLyrics = { lineAnimation: 'wheel', wheelArcDegrees: 36, position: 'right', alignment: 'center' }
  lyric.wheelViewport = { width: 700, height: 1000 }
  lyric.syncPlaybackTime(100, true)
  const shown = () => Array.from(lyric.parsedLyrics.keys()).filter(index => lyric.getLyricLineStyle(index).opacity > 0)

  assert.deepEqual(shown(), [18, 19, 20, 21, 22])
  assert.equal(lyric.lyricTypography['--fullscreen-lyric-alignment'], 'left')
  const previousAngle = Number.parseFloat(lyric.getLyricLineStyle(19)['--bk-lyric-wheel-angle'])
  const nextAngle = Number.parseFloat(lyric.getLyricLineStyle(21)['--bk-lyric-wheel-angle'])
  assert.ok(nextAngle > 0 && nextAngle < 18)
  assert.equal(previousAngle, -nextAngle)
  assert.equal(lyric.getLyricLineStyle(20)['--bk-lyric-wheel-angle'], '0deg')
  assert.equal(lyric.getLyricLineStyle(23).visibility, 'visible', 'render an outside row for its fade at the edge')
  assert.equal(lyric.isLyricLineInteractive(23), false)
  assert.ok(shown().every(index => lyric.getLyricLineStyle(index).fontSize === 'var(--base-font-size)'))
  assert.ok(shown().every(index => lyric.getLyricLineStyle(index).fontWeight === 400))

  settingsStore.settings.fullscreenLyrics.wheelArcDegrees = 144
  assert.deepEqual(shown(), [15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25])
  assert.equal(lyric.isLyricLineInteractive(23), true)
  const right = lyric.lyricWheelGeometry
  assert.ok(right.pivot > 0)
  assert.equal(right.direction, -1)
  assert.equal(right.pivot + right.contentWidth / 2, right.radius)
  settingsStore.settings.fullscreenLyrics.position = 'left'
  assert.equal(lyric.lyricWheelGeometry.pivot, -right.pivot)
  assert.equal(lyric.lyricWheelGeometry.direction, -right.direction)
  assert.equal(lyric.lyricTypography['--fullscreen-lyric-alignment'], 'right')
  settingsStore.settings.fullscreenLyrics.wheelOpening = 'right'
  assert.equal(lyric.lyricWheelGeometry.pivot, right.pivot)
  assert.equal(lyric.lyricWheelContainerStyle['--lyric-wheel-direction'], right.direction)
  assert.equal(lyric.lyricTypography['--fullscreen-lyric-alignment'], 'left')
  settingsStore.settings.fullscreenLyrics.position = 'right'
  settingsStore.settings.fullscreenLyrics.wheelOpening = 'left'
  assert.equal(lyric.lyricWheelGeometry.pivot, -right.pivot)
  assert.equal(lyric.lyricWheelGeometry.direction, -right.direction)
  assert.equal(lyric.lyricTypography['--fullscreen-lyric-alignment'], 'right')
  assert.deepEqual(shown(), [15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25])
  settingsStore.settings.fullscreenLyrics.lineSpacing = 0
  assert.ok(lyric.lyricLineHeight < right.pitch, 'smaller line gaps still reduce the distance between lyrics')

  lyric.wheelViewport = { width: 360, height: 100 }
  assert.deepEqual(shown(), [20])
  assert.equal(lyric.isLyricLineInteractive(19), false)
  assert.equal(lyric.isLyricLineInteractive(20), true)
  lyric.beginLyricBrowsing()
  lyric.setBrowsePosition(20.5)
  assert.deepEqual(shown(), [20, 21], 'the closest pair fades through the middle of a one-row viewport')
  assert.equal(lyric.isLyricLineInteractive(21), true)
  lyric.setBrowsePosition(20)
  const arrow = pointer({ type: 'keydown' })
  let focused = false
  lyric.lyricLineRefs[21] = { focus() { focused = true } }
  lyric.browseLyricWheelByKey(20, 1, arrow, lyric.lyricContentKey)
  await Promise.resolve()
  assert.equal(arrow.prevented, true)
  assert.deepEqual(shown(), [21])
  assert.equal(focused, true)
  settingsStore.settings.fullscreenLyrics.lineAnimation = 'scroll'
  assert.equal(lyric.lyricTypography['--fullscreen-lyric-alignment'], 'center')
})

test('wheel keeps a single pivot and equal angular steps for fractional positions and different captions', t => {
  const { lyric, settingsStore } = fixture(t)
  settingsStore.settings.fullscreenLyrics = { lineAnimation: 'wheel', wheelOpening: 'left', wheelArcDegrees: 54 }
  lyric.wheelViewport = { width: 720, height: 820 }
  lyric.wheelContent = { width: 235, translationHeight: 20 }
  lyric.showTranslation = lyric.hasTranslation = true
  lyric.parsedLyrics[21].translation = 'A translation'
  lyric.syncPlaybackTime(100, true)
  const geometry = lyric.lyricWheelGeometry
  assert.equal(geometry.caption, 31)
  assert.equal(geometry.contentWidth, 235)
  assert.equal(lyric.lyricWheelContainerStyle['--lyric-wheel-pivot'], geometry.pivot + 'px')
  lyric.beginLyricBrowsing()
  lyric.setBrowsePosition(20.375)
  const angles = [19, 20, 21].map(i => Number.parseFloat(lyric.getLyricLineStyle(i)['--bk-lyric-wheel-angle']))
  assert.equal(angles[1] - angles[0], geometry.step)
  assert.equal(angles[2] - angles[1], geometry.step)
  assert.equal(lyric.lyricWheelGeometry.pivot, geometry.pivot)
  lyric.wheelContent = { width: 3000, translationHeight: 40 }
  assert.ok(lyric.lyricWheelGeometry.contentWidth < lyric.wheelViewport.width * 0.8)
  assert.equal(lyric.lyricWheelGeometry.caption, 51)
  lyric.showTranslation = false
  assert.equal(lyric.lyricWheelGeometry.caption, 0)
})

test('wheel spacing remains adjustable across every step on a tall viewport and keeps the same arc', t => {
  const { lyric, settingsStore } = fixture(t)
  const prefs = settingsStore.settings.fullscreenLyrics = { lineAnimation: 'wheel', wheelArcDegrees: 54, lineSpacing: 12 }
  lyric.wheelViewport = { width: 720, height: 920 }
  lyric.wheelContent = { width: 235 }
  let previous = 0
  for (let spacing = 100; spacing <= 150; spacing += 5) {
    prefs.wheelSpacingPercent = spacing
    const { radius, step, maxDistance } = lyric.lyricWheelGeometry
    assert.ok(radius > previous, 'radius should increase at ' + spacing + '%')
    assert.equal(2 * step * maxDistance, 54)
    previous = radius
  }
  prefs.lineSpacing = 0
  assert.ok(lyric.lyricWheelGeometry.radius < previous)
})

test('wheel dragging takes over the displayed angle midway through a transition and follows the pointer arc', t => {
  const { lyric, settingsStore, window, emitted } = fixture(t)
  settingsStore.settings.fullscreenLyrics = { lineAnimation: 'wheel', wheelOpening: 'left', wheelArcDegrees: 54 }
  lyric.wheelViewport = { width: 700, height: 820 }
  lyric.syncPlaybackTime(99.9, true)
  lyric.syncPlaybackTime(100.01)
  const { pivot, step } = lyric.lyricWheelGeometry
  const event = pointer({ clientX: 350, clientY: 410 })
  event.currentTarget.getBoundingClientRect = () => ({ left: 0, top: 0, width: 700, height: 820 })
  let reads = 0
  lyric.lyricLineRefs[20] = {}
  window.getComputedStyle = () => ({ getPropertyValue: () => { reads++; return step / 2 + 'deg' } })
  lyric.startLyricPointer(event, lyric.lyricContentKey)
  for (const dy of [12, 36]) {
    lyric.moveLyricPointer(pointer({ clientX: 350, clientY: 410 + dy }))
    const expected = 19.5 - Math.atan2(dy, -pivot) * 180 / Math.PI / step
    assert.ok(Math.abs(lyric.browsePosition - expected) < 1e-6)
    assert.equal(lyric.getLyricLineStyle(20).transition, 'none')
  }
  assert.equal(reads, 1)
  assert.deepEqual(emitted, [])
})

test('wheel pace drives angle, blur and opacity together and short lines finish before the next lyric', t => {
  const { lyric, settingsStore } = fixture(t)
  const prefs = settingsStore.settings.fullscreenLyrics = { lineAnimation: 'wheel' }
  for (const [pace, duration] of [[undefined, 0.32], ['brisk', 0.32], ['soft', 0.44], ['old', 0.45]]) {
    prefs.wheelPace = pace
    lyric.syncPlaybackTime(74.9, true)
    lyric.syncPlaybackTime(75.01)
    assert.equal(lyric.lineTransitionDuration, duration)
    const { transition } = lyric.getLyricLineStyle(15)
    for (const property of ['--bk-lyric-wheel-angle', 'filter', 'opacity']) {
      assert.ok(transition.includes(property + ' ' + duration + 's ' + lyric.wheelPace.easing))
    }
  }
  lyric.parsedLyrics[16].time = 75.31
  lyric.syncPlaybackTime(74.9, true)
  lyric.syncPlaybackTime(75.01)
  assert.ok(Math.abs(lyric.lineTransitionDuration - 0.186) < 1e-6)
})

test('wheel follows a natural adjacent line, holds its angle within the line and jumps directly during seeking', t => {
  const { lyric, settingsStore, emitted } = fixture(t)
  settingsStore.settings.fullscreenLyrics = { lineAnimation: 'wheel', wheelPace: 'old' }
  lyric.syncPlaybackTime(74.9, true)
  assert.ok(Number.parseFloat(lyric.getLyricLineStyle(15)['--bk-lyric-wheel-angle']) > 0)

  lyric.syncPlaybackTime(75.01)
  const current = lyric.getLyricLineStyle(15)
  assert.equal(current['--bk-lyric-wheel-angle'], '0deg')
  assert.match(current.transition, /--bk-lyric-wheel-angle 0\.45s/)
  lyric.syncPlaybackTime(75.5)
  assert.equal(lyric.getLyricLineStyle(15)['--bk-lyric-wheel-angle'], '0deg')

  lyric.previewSeek({ target: { value: '95' } })
  assert.doesNotMatch(lyric.getLyricLineStyle(19).transition, /--bk-lyric-wheel-angle/)
  assert.equal(lyric.getLyricLineStyle(19)['--bk-lyric-wheel-angle'], '0deg')
  assert.deepEqual(emitted, [])
  lyric.cancelSeek()
  lyric.syncPlaybackTime(95, true)
  wheel(lyric, lyric.lyricLineHeight)
  assert.equal(lyric.getLyricLineStyle(20)['--bk-lyric-wheel-angle'], '0deg')
  doubleClickLyric(lyric, 20)
  assert.deepEqual(emitted, [{ name: 'seek', value: 100 }])
  assert.doesNotMatch(lyric.getLyricLineStyle(20).transition, /--bk-lyric-wheel-angle/)
})

test('wheel keeps the bridge on the same arc as the lyrics while browsing', t => {
  const { lyric, settingsStore } = fixture(t)
  settingsStore.settings.fullscreenLyrics = { lineAnimation: 'wheel' }
  lyric.lyrics = '[00:00.00]first\n[00:50.00]next\n[00:55.00]last'
  lyric.parseLyrics(lyric.lyrics)
  lyric.syncPlaybackTime(45, true)
  assert.equal(lyric.bridgeIndicatorStyle['--bk-lyric-wheel-angle'], '0deg')
  const previousAngle = lyric.getLyricLineStyle(0)['--bk-lyric-wheel-angle']
  assert.ok(Number.parseFloat(previousAngle) < 0)
  assert.equal(Number.parseFloat(lyric.getLyricLineStyle(1)['--bk-lyric-wheel-angle']), -Number.parseFloat(previousAngle))
  wheel(lyric, lyric.lyricLineHeight)
  assert.equal(lyric.bridgeIndicatorStyle['--bk-lyric-wheel-angle'], previousAngle)
  assert.equal(lyric.getLyricLineStyle(1)['--bk-lyric-wheel-angle'], '0deg')
})

test('fullscreen playback controls hide only after an uninterrupted idle period', async t => {
  const { lyric, time, settingsStore, document, window, menuManager, listeners } = fixture(t)
  const playButton = { focus() { document.activeElement = playButton } }
  lyric.$refs.playbackPanel = { contains: target => target === playButton }
  time.advance(4000)
  assert.equal(lyric.playbackControlsHidden, false, 'legacy controls remain visible')

  settingsStore.settings.fullscreenLyrics = { autoHideControls: true }
  lyric.syncPlaybackControlsAutoHide()
  time.advance(2999)
  assert.equal(lyric.playbackControlsHidden, false)
  time.advance(1)
  assert.equal(lyric.playbackControlsHidden, true)

  lyric.revealPlaybackControls({ type: 'keydown' })
  playButton.focus()
  assert.equal(document.activeElement, playButton)
  time.advance(5000)
  assert.equal(lyric.playbackControlsHidden, false, 'focused controls stay available')
  document.activeElement = null
  lyric.handlePlaybackControlsFocusout()
  await lyric.$nextTick()

  lyric.setPlaybackControlsHover({ pointerType: 'mouse' }, true)
  time.advance(5000)
  assert.equal(lyric.playbackControlsHidden, false, 'hover protects the panel')
  lyric.setPlaybackControlsHover({ pointerType: 'mouse' }, false)
  lyric.lockPlaybackControlPointer(pointer({ pointerId: 5 }))
  window.dispatch('pointerup', { type: 'pointerup', pointerId: 7 })
  time.advance(5000)
  assert.equal(lyric.playbackControlsHidden, false, 'drag stays active when released outside by a different pointer')
  window.dispatch('pointercancel', { type: 'pointercancel', pointerId: 5 })

  const closeMenu = () => menuManager.unregisterMenu(closeMenu)
  menuManager.registerMenu(closeMenu)
  time.advance(5000)
  assert.equal(lyric.playbackControlsHidden, false, 'a teleported menu suspends hiding')
  menuManager.closeActiveMenu()
  time.advance(2999)
  assert.equal(lyric.playbackControlsHidden, false)
  time.advance(1)
  assert.equal(lyric.playbackControlsHidden, true)

  lyric.revealPlaybackControls({ type: 'pointermove', pointerType: 'touch' })
  assert.equal(lyric.playbackControlsHidden, true, 'a touch gesture from the backdrop waits for its click')
  lyric.revealPlaybackControls({ type: 'pointermove', pointerType: 'mouse' })
  assert.equal(lyric.playbackControlsHidden, false)
  settingsStore.settings.fullscreenLyrics.showControls = false
  lyric.syncPlaybackControlsAutoHide()
  time.advance(5000)
  assert.equal(lyric.playbackControlsHidden, false)
  assert.equal(menuManager.activeMenuListeners.size, 0)
  assert.equal(listeners.get('pointerup').size, 0)
  assert.equal(listeners.get('pointercancel').size, 0)
})

test('dragging starts only beyond six pixels and cannot supply either click of a double-click seek', t => {
  const { lyric, window, emitted, listeners } = fixture(t)
  const key = lyric.lyricContentKey
  lyric.currentPlayTime = 10
  lyric.syncPlaybackTime(10)
  lyric.startLyricPointer(pointer(), lyric.lyricContentKey)
  window.dispatch('pointermove', pointer({ clientY: 105 }))
  assert.equal(lyric.browsePosition, null)
  window.dispatch('pointermove', pointer({ clientY: 106 }))
  assert.equal(lyric.browsePosition, null)
  window.dispatch('pointermove', pointer({ clientY: 107 }))
  assert.ok(lyric.browsePosition < 2)
  assert.equal(lyric.currentLyricIndex, 2)
  assert.equal(lyric.getLyricLineStyle(2).transition, 'none')
  window.dispatch('pointerup', pointer({ clientY: 107 }))
  lyric.recordLyricClick(3, pointer({ type: 'click', detail: 1 }), key)
  assert.deepEqual(emitted, [])
  assert.equal(listeners.get('pointermove').size, 0)
  lyric.startLyricPointer(pointer(), lyric.lyricContentKey)
  window.dispatch('pointerup', pointer())
  lyric.recordLyricClick(3, pointer({ type: 'click', detail: 2 }), key)
  lyric.activateLyricLine(3, pointer({ type: 'dblclick', detail: 2 }), key)
  assert.deepEqual(emitted, [])
  doubleClickLyric(lyric, 3)
  assert.deepEqual(emitted, [{ name: 'seek', value: 15 }])
  assert.equal(lyric.browsePosition, null)
})

test('wheel browsing reaches previously hidden distant lyrics without changing audio time or highlighting', t => {
  const { lyric, emitted, component } = fixture(t)
  assert.equal(lyric.getLyricLineStyle(35).visibility, 'hidden')
  assert.equal(wheel(lyric, 35 * lyric.lyricLineHeight).prevented, true)
  assert.equal(lyric.browsePosition, 35)
  assert.equal(lyric.getLyricLineStyle(35).visibility, 'visible')
  assert.match(lyric.getLyricLineStyle(35).transform, /translateY\(0px\)/)
  lyric.currentPlayTime = 0.25
  component.watch.currentPlayTime.call(lyric)
  assert.equal(lyric.internalPlayTime, 0.25)
  assert.equal(lyric.currentLyricIndex, 0)
  assert.equal(lyric.browsePosition, 35)
  assert.equal(lyric.getLyricLineStyle(35).pointerEvents, 'auto')
  assert.deepEqual(emitted, [])
  wheel(lyric, 100000)
  assert.equal(lyric.browsePosition, 49)
  wheel(lyric, -100000)
  assert.equal(lyric.browsePosition, 0)
})

test('wheel line and page units are supported while zoom and invalid wheel input remain untouched', t => {
  const { lyric } = fixture(t)
  wheel(lyric, 3, { deltaMode: 1 })
  assert.equal(lyric.browsePosition, 3)
  wheel(lyric, 1, { deltaMode: 2 })
  assert.equal(lyric.browsePosition, 3 + 500 / lyric.lyricLineHeight)
  const position = lyric.browsePosition
  for (const event of [wheel(lyric, 100, { ctrlKey: true }), wheel(lyric, NaN), wheel(lyric, 0)]) {
    assert.equal(event.prevented, false)
  }
  assert.equal(lyric.browsePosition, position)
})

test('returning after five seconds pauses throughout dragging and an open context menu', t => {
  const { lyric, time, window, emitted } = fixture(t)
  wheel(lyric, lyric.lyricLineHeight * 10)
  time.advance(4999)
  assert.equal(lyric.browsePosition, 10)
  lyric.startLyricPointer(pointer(), lyric.lyricContentKey)
  time.advance(10000)
  assert.equal(lyric.browsePosition, 10)
  window.dispatch('pointerup', pointer())
  time.advance(4999)
  assert.equal(lyric.browsePosition, 10)
  lyric.showLyricMenu(pointer(), 10, lyric.lyricContentKey)
  time.advance(10000)
  assert.equal(lyric.lyricMenuVisible, true)
  assert.equal(lyric.browsePosition, 10)
  lyric.closeLyricMenu()
  time.advance(4999)
  assert.equal(lyric.browsePosition, 10)
  time.advance(1)
  assert.equal(lyric.browsePosition, null)
  assert.deepEqual(emitted, [])
  assert.equal(time.timers.size, 0)
})

test('bridge layout is continuous when browsing begins and the real bridge can end without moving the browsed lyrics', t => {
  const { lyric } = fixture(t)
  lyric.lyrics = '[00:00.00]first\n[00:50.00]next\n[00:55.00]last'
  lyric.parseLyrics(lyric.lyrics)
  lyric.currentPlayTime = 49.5
  lyric.syncPlaybackTime(49.5)
  assert.equal(lyric.isBridgeActive, true)
  assert.equal(lyric.getLyricRelativePosition(0), -1)
  lyric.startLyricPointer(pointer(), lyric.lyricContentKey)
  lyric.moveLyricPointer(pointer({ clientY: 107 }))
  assert.equal(lyric.getLyricRelativePosition(0), -1 + 7 / lyric.lyricLineHeight)
  lyric.endLyricPointer(pointer())
  const position = lyric.getLyricRelativePosition(1)
  lyric.currentPlayTime = 50.1
  lyric.syncPlaybackTime(50.1)
  assert.equal(lyric.isBridgeActive, false)
  assert.equal(lyric.currentLyricIndex, 1)
  assert.equal(lyric.getLyricRelativePosition(1), position)
})

test('double-click and keyboard activation use timestamps and preserve the current pause state', t => {
  const { lyric, emitted } = fixture(t)
  lyric.isPlaying = false
  wheel(lyric, 30 * lyric.lyricLineHeight)
  doubleClickLyric(lyric, 30)
  assert.deepEqual(emitted, [{ name: 'seek', value: 150 }])
  assert.equal(lyric.isPlaying, false)
  assert.equal(lyric.browsePosition, null)
  lyric.suppressLyricClick = true
  lyric.activateLyricLine(1, pointer({ type: 'keydown' }), lyric.lyricContentKey)
  assert.deepEqual(emitted.at(-1), { name: 'seek', value: 5 })
  lyric.focusLyricLine(40, lyric.lyricContentKey)
  assert.equal(lyric.browsePosition, 40)
})

test('automatic return moves lyric keyboard focus to the current row instead of leaving it hidden', async t => {
  const { lyric, document, time } = fixture(t)
  let focused = 0
  document.activeElement = {}
  lyric.$refs.lyricsContainer.contains = element => element === document.activeElement
  lyric.lyricLineRefs[0] = { querySelector: () => null, focus() { focused++ } }
  wheel(lyric, lyric.lyricLineHeight * 30)
  time.advance(5000)
  await Promise.resolve()
  assert.equal(lyric.browsePosition, null)
  assert.equal(focused, 1)
})

test('only real active lyric layers browse, copy or seek; placeholders, inert layers and stale keys cannot', t => {
  const { lyric, emitted, clipboard } = fixture(t)
  for (const reason of ['source', 'placeholder', 'inert', 'stale', 'switching']) {
    lyric.lyricsInteractive = reason !== 'source'
    lyric.pauseUpdates = reason === 'switching'
    lyric.hasTimedLyrics = reason !== 'placeholder'
    const event = pointer({ target: { closest: () => reason === 'inert' ? {} : null } })
    const key = reason === 'stale' ? 'old:ready' : lyric.lyricContentKey
    lyric.handleLyricWheel({ ...event, deltaY: 100 }, key)
    lyric.startLyricPointer(event, key)
    lyric.activateLyricLine(1, { ...event, type: 'keydown' }, key)
    lyric.showLyricMenu(event, 1, key)
    assert.equal(lyric.browsePosition, null, reason)
    assert.equal(lyric.lyricPointer, null, reason)
    assert.equal(lyric.lyricMenuVisible, false, reason)
  }
  assert.deepEqual(emitted, [])
  assert.deepEqual(clipboard, [])
})

test('context menu copies text snapshots with original spaces, complete original lyrics and optional translation', async t => {
  const { lyric, clipboard, menuManager } = fixture(t)
  lyric.parsedLyrics[1].translation = '对应翻译'
  lyric.showTranslation = false
  lyric.showLyricMenu(pointer({ clientX: 1190, clientY: 790 }), 1, lyric.lyricContentKey)
  assert.equal(menuManager.activeMenuCloser, lyric.closeLyricMenu)
  const items = lyric.lyricMenuItems
  const originalAll = lyric.parsedLyrics.map(line => line.text).join('\n')
  lyric.parsedLyrics[1].text = 'changed while menu open'
  lyric.parsedLyrics[1].translation = 'changed translation'
  await items[0].action()
  await items[1].action()
  await items[2].action()
  assert.deepEqual(clipboard, ['line 1 with spaces', originalAll, 'line 1 with spaces\n对应翻译'])
  assert.equal(lyric.copyFeedback, '已复制歌词')
  assert.equal(clipboard.some(text => text.includes('\u200b')), false)
  lyric.closeLyricMenu()
  assert.equal(menuManager.activeMenuCloser, null)
  lyric.showLyricMenu(pointer(), 0, lyric.lyricContentKey)
  assert.equal(lyric.lyricMenuItems.length, 2)
})

test('clipboard falls back in a browser and failures provide visible feedback without logging text', async t => {
  const browser = fixture(t, { browser: true })
  await browser.lyric.copyLyricText('browser lyrics')
  assert.deepEqual(browser.clipboard, ['browser lyrics'])
  const desktop = fixture(t)
  desktop.window.electronAPI.writeClipboardText = async () => { throw new Error('private lyric content') }
  await desktop.lyric.copyLyricText('private lyric content')
  assert.equal(desktop.lyric.copyFeedback, '复制失败，请重试')
  assert.equal(JSON.stringify(desktop.warnings).includes('private lyric content'), false)
})

test('late clipboard completion cannot update feedback after a new song or unmount', async t => {
  const { lyric, window, component } = fixture(t)
  let resolve
  window.electronAPI.writeClipboardText = () => new Promise(done => { resolve = done })
  const copying = lyric.copyLyricText('old text')
  component.watch.song.call(lyric)
  resolve(true)
  await copying
  assert.equal(lyric.copyFeedback, '')
  const copyingAgain = lyric.copyLyricText('old text')
  component.beforeUnmount.call(lyric)
  resolve(true)
  await copyingAgain
  assert.equal(lyric.copyFeedback, '')
})

test('Escape, pointer cancellation, blur and lifecycle resets release browsing resources and never seek', t => {
  for (const mode of ['escape', 'cancel', 'blur', 'song', 'hidden', 'pause', 'placeholder', 'lyrics', 'unmount']) {
    const { lyric, window, component, listeners, time, emitted, menuManager, frames } = fixture(t)
    component.mounted.call(lyric)
    wheel(lyric, lyric.lyricLineHeight * 8)
    lyric.showLyricMenu(pointer(), 8, lyric.lyricContentKey)
    lyric.startLyricPointer(pointer(), lyric.lyricContentKey)
    lyric.moveLyricPointer(pointer({ clientY: 120 }))
    if (mode === 'escape') lyric.handleLyricEscape()
    if (mode === 'cancel') window.dispatch('pointercancel', pointer())
    if (mode === 'blur') window.dispatch('blur', {})
    if (mode === 'song') component.watch.song.call(lyric)
    if (mode === 'hidden') { lyric.visible = false; component.watch.visible.call(lyric, false) }
    if (mode === 'pause') { lyric.pauseUpdates = true; component.watch.pauseUpdates.call(lyric, true) }
    if (mode === 'placeholder') { lyric.lyricsInteractive = false; component.watch.lyricsInteractive.call(lyric, false) }
    if (mode === 'lyrics') lyric.parseLyrics('[00:00.00]replacement')
    if (mode === 'unmount') component.beforeUnmount.call(lyric)
    assert.equal(lyric.browsePosition, null, mode)
    assert.equal(lyric.lyricPointer, null, mode)
    assert.equal(lyric.lyricMenuVisible, false, mode)
    assert.equal(menuManager.activeMenuCloser, null, mode)
    assert.equal(listeners.get('pointermove').size, 0, mode)
    assert.equal(listeners.get('pointerup').size, 0, mode)
    assert.equal(listeners.get('pointercancel').size, 0, mode)
    assert.equal(time.timers.size, 0, mode)
    assert.equal(emitted.some(event => event.name === 'seek'), false, mode)
    if (mode === 'unmount') {
      assert.equal(frames.size, 0)
      assert.equal(listeners.get('blur').size, 0)
      assert.equal(listeners.get('keydown').size, 0)
      assert.equal(listeners.get('resize').size, 0)
    }
  }
})

test('progress previews and external seeks restore automatic following while manual browsing never replaces preview time', t => {
  const { lyric, component } = fixture(t)
  wheel(lyric, lyric.lyricLineHeight * 20)
  lyric.previewSeek({ target: { value: '32' } })
  assert.equal(lyric.browsePosition, null)
  assert.equal(lyric.internalPlayTime, 32)
  lyric.cancelSeek()
  wheel(lyric, lyric.lyricLineHeight * 20)
  lyric.previewTime = 40
  component.watch.previewTime.call(lyric)
  assert.equal(lyric.browsePosition, null)
  assert.equal(lyric.internalPlayTime, 40)
  lyric.previewTime = null
  lyric.syncPlaybackTime(0)
  wheel(lyric, lyric.lyricLineHeight * 20)
  lyric.syncPlaybackTime(90)
  assert.equal(lyric.browsePosition, null)
})

test('song-title search emits the original song without seeking or changing playback', t => {
  const { lyric, emitted } = fixture(t)
  lyric.searchSong(pointer({ type: 'click' }))
  assert.deepEqual(emitted, [{ name: 'search', value: lyric.song }])
  lyric.searchSong(pointer({ target: { closest: () => ({ inert: true }) } }))
  assert.equal(emitted.length, 1)
})

test('the production template exposes keyboard seek, the return button, copy feedback and song search', async t => {
  const env = environment()
  const transition = { setup(_props, { slots }) { return () => slots.default?.() } }
  const render = new Function('Vue', compile(template, { mode: 'function' }).code)({ ...vue, Transition: transition })
  function node(type, text = '') {
    return { type, text, parent: null, children: [], props: {}, style: { setProperty(name, value) { this[name] = value } },
      clientHeight: 500, offsetHeight: 96,
      focus() {}, contains: () => false, querySelector: () => null, querySelectorAll: () => [],
      setAttribute(name, value) { this.props[name] = value }
    }
  }
  const renderer = vue.createRenderer({
    createElement: node, createText: text => node('text', text), createComment: () => node('comment'),
    setText: (element, text) => { element.text = text },
    setElementText: (element, text) => { element.text = text; element.children = [] },
    patchProp: (element, key, _old, value) => { element.props[key] = value },
    insert(element, parent, anchor) {
      if (element.parent) element.parent.children.splice(element.parent.children.indexOf(element), 1)
      element.parent = parent
      const position = anchor ? parent.children.indexOf(anchor) : -1
      if (position < 0) parent.children.push(element)
      else parent.children.splice(position, 0, element)
    },
    remove(element) { element.parent?.children.splice(element.parent.children.indexOf(element), 1); element.parent = null },
    parentNode: element => element.parent,
    nextSibling: element => element.parent?.children[element.parent.children.indexOf(element) + 1] || null
  })
  const seeks = []
  const searches = []
  const qualities = []
  let qualityRetries = 0
  let lyricCloses = 0
  const container = node('root')
  let lyric
  const component = { ...env.component, render }
  const app = renderer.createApp({ render: () => vue.h(component, {
    ref: value => { lyric = value },
    visible: true, lyricsInteractive: true, lyrics: '[00:00.00]first\n[00:10.00]second', duration: 20,
    song: { hash: 'A', name: 'song A' }, onSeek: value => seeks.push(value), onSearch: value => searches.push(value),
    onClose: () => lyricCloses++,
    qualityOptions: [
      { value: '128', label: '标准 128 kbps', name: '标准', detail: '128 kbps', shortLabel: '128K' },
      { value: '320', label: '高品 320 kbps', name: '高品', detail: '320 kbps', shortLabel: '320K' }
    ], qualityPreference: '320', qualityStatus: '实际音质 · 128 kbps',
    onChangeQuality: value => qualities.push(value), qualityMessage: '音质切换失败', onRetryQuality: () => qualityRetries++
  }) })
  app.config.warnHandler = () => {}
  const notices = registerAppNotice(app)
  app.mount(container)
  let mounted = true
  const unmount = () => { if (mounted) { mounted = false; app.unmount() } }
  t.after(unmount)
  await vue.nextTick()
  const all = () => {
    const visit = element => [element, ...element.children.flatMap(visit)]
    return visit(container)
  }
  const line = all().find(element => element.props['aria-label'] === '跳转至 00:10，second')
  assert.equal(line.props.role, 'button')
  assert.equal(line.props.tabindex, 0)
  const firstLine = all().find(element => element.props['aria-label'] === '跳转至 00:00，first')
  firstLine.props.onClick(pointer({ type: 'click', detail: 1 }))
  assert.deepEqual(seeks, [])
  line.props.onClick(pointer({ type: 'click', detail: 2 }))
  line.props.onDblclick(pointer({ type: 'dblclick', detail: 2 }))
  assert.deepEqual(seeks, [])
  line.props.onClick(pointer({ type: 'click', detail: 1 }))
  line.props.onClick(pointer({ type: 'click', detail: 2 }))
  line.props.onDblclick(pointer({ type: 'dblclick', detail: 2 }))
  assert.deepEqual(seeks, [10])
  line.props.onKeydown[1](pointer({ type: 'keydown', key: ' ', code: 'Space' }))
  assert.deepEqual(seeks, [10, 10])
  wheel(lyric, lyric.lyricLineHeight)
  await vue.nextTick()
  const back = all().find(element => element.props.class === 'return-current-lyric')
  assert.equal(back.text, '回到当前歌词')
  back.props.onClick()
  assert.equal(lyric.browsePosition, null)
  const title = all().find(element => element.props.class === 'song-title-search')
  title.props.onClick(pointer({ type: 'click' }))
  assert.equal(searches[0].hash, 'A')
  await lyric.copyLyricText('first')
  await vue.nextTick()
  const text = element => element.text + element.children.map(text).join('')
  const copyNotice = all().find(element => element.type === 'article' && text(element).includes('复制歌词'))
  assert.ok(copyNotice)
  assert.match(text(copyNotice), /已复制歌词/)
  const trigger = all().find(element => element.props['aria-haspopup'] === 'menu')
  assert.equal(trigger.props['aria-expanded'], false)
  assert.match(trigger.props['aria-label'], /高品 320 kbps.*实际音质 · 128 kbps/)
  trigger.props.onClick()
  await vue.nextTick()
  const options = all().filter(element => element.props.role === 'menuitemradio')
  assert.deepEqual(options.map(element => element.props['aria-checked']), [false, true])
  assert.equal(all().some(element => element.type === 'select'), false)
  options[1].props.onClick()
  await vue.nextTick()
  assert.deepEqual(qualities, ['320'])
  assert.equal(trigger.props['aria-expanded'], false)
  let translationRetries = 0
  lyric.translationMessage = '翻译偏好保存失败'
  lyric.saveTranslationPreference = () => translationRetries++
  await vue.nextTick()
  const feedbacks = all().filter(element => element.type === 'article' && element.props.role === 'alert')
  assert.equal(feedbacks.length, 2)
  assert.match(feedbacks.map(text).join(' '), /音质切换失败/)
  assert.match(feedbacks.map(text).join(' '), /翻译偏好保存失败/)
  for (const feedback of feedbacks) {
    const descendants = element => [element, ...element.children.flatMap(descendants)]
    await descendants(feedback).find(element => element.type === 'button' && text(element).includes('重试')).props.onClick()
  }
  assert.equal(qualityRetries, 1)
  assert.equal(translationRetries, 1)

  env.settingsStore.settings.fullscreenLyrics = { showControls: true, controlsLayout: 'compact', autoHideControls: true }
  await vue.nextTick()
  await vue.nextTick()
  const panel = all().find(element => element.props.class?.includes?.('playback-panel is-compact'))
  const view = all().find(element => element.props.role === 'dialog')
  const albumSection = all().find(element => element.props.class === 'album-section')
  assert.ok(panel)
  assert.equal(albumSection.style['--lyric-playback-controls-height'], '96px')
  assert.equal(all().some(element => element.props['aria-label'] === '歌曲进度'), true)
  assert.equal(all().some(element => element.props['aria-label'] === '上一首'), true)
  assert.equal(all().some(element => element.props['aria-label'] === '播放'), true)
  assert.equal(all().some(element => element.props['aria-label'] === '下一首'), true)
  assert.equal(all().some(element => element.props.class?.includes?.('lyric-tools')), false)
  env.time.advance(3000)
  await vue.nextTick()
  assert.equal(panel.props.inert, true)
  assert.equal(panel.props['aria-hidden'], true)
  assert.equal(albumSection.props.class, 'album-section are-controls-hidden')
  assert.equal(all().some(element => element.type === 'button' && text(element).includes('显示播放控件')), false)
  view.props.onPointermove(pointer({ type: 'pointermove', pointerType: 'mouse' }))
  await vue.nextTick()
  assert.equal(panel.props.inert, false)
  assert.equal(panel.props['aria-hidden'], null)
  assert.equal(albumSection.props.class, 'album-section')
  env.time.advance(3000)
  await vue.nextTick()
  view.props.onKeydownCapture(pointer({ type: 'keydown', key: 'Tab' }))
  await vue.nextTick()
  assert.equal(panel.props.inert, false)
  env.time.advance(3000)
  await vue.nextTick()
  view.props.onClick(pointer({ type: 'click', pointerType: 'touch' }))
  await vue.nextTick()
  assert.equal(lyricCloses, 0)
  assert.equal(panel.props.inert, false)
  env.time.advance(3000)
  await vue.nextTick()
  const content = all().find(element => element.props.class === 'lyric-container')
  content.props.onPointerdownCapture(pointer({ pointerType: 'touch' }))
  await vue.nextTick()
  assert.equal(panel.props.inert, false)
  view.props.onClick(pointer({ type: 'click', pointerType: 'mouse' }))
  assert.equal(lyricCloses, 1)
  env.settingsStore.settings.fullscreenLyrics.showControls = false
  await vue.nextTick()
  assert.equal(all().some(element => element.props.class?.includes?.('playback-panel')), false)
  unmount()
  assert.equal(notices.entries.length, 0, 'unmount closes every lyric-owned notification')
})

test('translation decoding preserves UTF-8 and only mapped nonempty translations enable the switch', t => {
  const { lyric } = fixture(t)
  const language = content => Buffer.from(JSON.stringify({ version: 1, content }), 'utf8').toString('base64')
  lyric.parseLyrics('[00:00.00]hello', { language: language([{ type: 1, lyricContent: [['你好，世界 🌙']] }]) })
  assert.equal(lyric.parsedLyrics[0].translation, '你好，世界 🌙')
  assert.equal(lyric.hasTranslation, true)
  for (const content of [
    [{ type: 0, lyricContent: [['hello']] }],
    [{ type: 1, lyricContent: [] }],
    [{ type: 1, lyricContent: [['   ']] }],
    [{ type: 1, lyricContent: [[42]] }]
  ]) {
    lyric.parseLyrics('[00:00.00]hello', { language: language(content) })
    assert.equal(lyric.hasTranslation, false)
  }
})

test('translation save failure retains the latest display intent across rollback and can retry', async t => {
  const { lyric, component } = fixture(t)
  const writes = []
  lyric.hasTranslation = true
  lyric.showTranslation = true
  lyric.settingsStore.updateSettings = patch => new Promise((resolve, reject) => writes.push({ patch, resolve, reject }))
  const hiding = lyric.toggleTranslation()
  const showing = lyric.toggleTranslation()
  component.watch['settingsStore.settings.playback.showTranslation'].call(lyric, false)
  assert.equal(lyric.showTranslation, true)
  writes[0].reject(new Error('first write failed'))
  await hiding
  assert.equal(lyric.translationMessage, '')
  writes[1].reject(new Error('latest write failed'))
  await showing
  assert.match(lyric.translationMessage, /保存失败/)
  assert.equal(lyric.translationPreferenceDraft, true)
  assert.equal(lyric.showTranslation, true)
  const retry = lyric.saveTranslationPreference()
  assert.equal(writes[2].patch.playback.showTranslation, true)
  writes[2].resolve()
  await retry
  assert.equal(lyric.translationMessage, '')
  assert.equal(lyric.translationPreferenceDraft, null)
  component.watch['settingsStore.settings.playback.showTranslation'].call(lyric, false)
  assert.equal(lyric.showTranslation, false)
})

test('quality menus support keyboard movement, Escape, outside clicks and context-menu exclusivity', async t => {
  const { lyric, menuManager, emitted } = fixture(t)
  let focused = null
  const options = ['128', '320', 'flac', 'high'].map(value => ({ value, focus() { focused = value } }))
  const trigger = { focus() { focused = 'trigger' } }
  lyric.$refs.qualityTrigger = trigger
  lyric.$refs.qualityControl = {
    querySelector: () => options[1], querySelectorAll: () => options,
    contains: target => target === trigger || options.includes(target)
  }
  let previousMenuClosed = false
  menuManager.registerMenu(() => { previousMenuClosed = true })
  lyric.openQualityMenu()
  await vue.nextTick()
  assert.equal(previousMenuClosed, true)
  assert.equal(focused, '320')
  lyric.handleQualityMenuKeydown({ key: 'ArrowUp', target: options[0], preventDefault() {} })
  assert.equal(focused, 'high')
  lyric.handleQualityMenuKeydown({ key: 'Home', target: options[3], preventDefault() {} })
  assert.equal(focused, '128')
  lyric.handleQualityMenuKeydown({ key: 'Escape', preventDefault() {} })
  assert.equal(lyric.qualityMenuOpen, false)
  assert.equal(focused, 'trigger')
  assert.equal(emitted.length, 0)
  lyric.openQualityMenu()
  lyric.dismissQualityMenu({ target: {} })
  assert.equal(lyric.qualityMenuOpen, false)
  assert.equal(menuManager.activeMenuCloser, null)
})

test('quality menus clamp their measured edges into compact viewports and close when resized', t => {
  const { lyric, window } = fixture(t)
  window.innerWidth = 520
  window.innerHeight = 480
  lyric.$refs.qualityMenu = { getBoundingClientRect: () => ({ top: 264, bottom: 517, left: 109, right: 347 }) }
  lyric.positionQualityMenu()
  assert.equal(lyric.qualityMenuPosition.x, 0)
  assert.equal(lyric.qualityMenuPosition.y, -49)
  lyric.$refs.qualityMenu = { getBoundingClientRect: () => ({ top: -27, bottom: 226, left: -10, right: 228 }) }
  lyric.positionQualityMenu()
  assert.equal(lyric.qualityMenuPosition.x, 22)
  assert.equal(lyric.qualityMenuPosition.y, 39)
  lyric.qualityMenuOpen = true
  lyric.onWindowResize()
  assert.equal(lyric.qualityMenuOpen, false)
})
