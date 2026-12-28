const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const rendererDirectory = path.join(__dirname, '../electron')
const html = fs.readFileSync(path.join(rendererDirectory, 'islandLyric.html'), 'utf8')
const source = html.match(/<script type="module">([\s\S]*?)<\/script>/)[1]
  .replace(/import .* from '\.\/volumeControl\.mjs'/, () =>
    fs.readFileSync(path.join(rendererDirectory, 'volumeControl.mjs'), 'utf8').replace(/^export /gm, ''))
const motionScript = html.match(/<script src="([^"]+)"><\/script>/)[1]
const motionSource = fs.readFileSync(path.join(rendererDirectory, motionScript), 'utf8')

/** Execute the production renderer with controlled IPC, measured text, image loads and browser events. */
function rendererFixture({ reducedMotion = false, actions = {}, lyricBounds = {} } = {}) {
  const animations = []
  const images = []
  class Element {
    constructor(name = 'div') {
      this.name = name
      this.children = []
      this.dataset = {}
      this.attributes = new Map()
      this.listeners = new Map()
      this.className = ''
      this._text = ''
      this.clientWidth = 260
      this.disabled = false
      this.isConnected = true
      this.inert = false
      this.hidden = false
      this.captured = new Set()
      this.style = { setProperty(name, value) { this[name] = value } }
      this.classList = {
        add: (...names) => { this.className = [...new Set(this.className.split(/\s+/).filter(Boolean).concat(names))].join(' ') },
        remove: (...names) => { this.className = this.className.split(/\s+/).filter(name => !names.includes(name)).join(' ') },
        contains: name => this.className.split(/\s+/).includes(name),
        toggle: (name, force) => { const enabled = force ?? !this.classList.contains(name); this.classList[enabled ? 'add' : 'remove'](name); return enabled }
      }
    }
    get textContent() { return this.children.length ? this.children.map(child => child.textContent).join('') : this._text }
    set textContent(value) { this._text = String(value); this.children = [] }
    get firstElementChild() { return this.children[0] ?? null }
    get scrollWidth() { return this.measuredWidth ?? Array.from(this.textContent).length * 20 }
    appendChild(child) {
      this._text = ''
      if (child.name === 'fragment') child.children.forEach(item => this.appendChild(item))
      else { child.parentElement = this; this.children.push(child) }
      return child
    }
    replaceChildren(...children) { this.children = []; this._text = ''; children.forEach(child => this.appendChild(child)) }
    cloneNode(deep) {
      const copy = new Element(this.name)
      Object.assign(copy, { id: this.id, className: this.className, _text: this._text, attributes: new Map(this.attributes) })
      Object.assign(copy.style, this.style)
      if (deep) this.children.forEach(child => copy.appendChild(child.cloneNode(true)))
      return copy
    }
    remove() {
      if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(child => child !== this)
      this.parentElement = null
    }
    setAttribute(name, value) { this.attributes.set(name, String(value)) }
    getAttribute(name) { return this.attributes.get(name) ?? null }
    toggleAttribute(name, force) {
      if (force) this.setAttribute(name, '')
      else this.removeAttribute(name)
      return force
    }
    removeAttribute(name) {
      this.attributes.delete(name)
      if (name === 'src') this.src = ''
      if (name === 'id') this.id = ''
    }
    addEventListener(name, callback) {
      if (!this.listeners.has(name)) this.listeners.set(name, new Set())
      this.listeners.get(name).add(callback)
    }
    removeEventListener(name, callback) {
      const callbacks = this.listeners.get(name)
      callbacks?.delete(callback)
      if (!callbacks?.size) this.listeners.delete(name)
    }
    dispatch(name, event = {}) {
      let result
      this.listeners.get(name)?.forEach(callback => { result = callback({ preventDefault() {}, target: this, currentTarget: this, ...event }) })
      return result
    }
    click() { return !this.disabled && !this.inert ? this.dispatch('click') : undefined }
    focus() { document.activeElement = this; nodes.get('island').dispatch('focusin') }
    select() { this.selected = true }
    blur() { if (document.activeElement === this) document.activeElement = document.body; nodes.get('island').dispatch('focusout') }
    contains(element) { return element === this || Boolean(element && this.containsParent(element.parentElement)) }
    containsParent(element) { return Boolean(element && (element === this || this.containsParent(element.parentElement))) }
    closest(name) { return this.name === name ? this : this.parentElement?.closest(name) || null }
    setPointerCapture(id) { this.captured.add(id) }
    hasPointerCapture(id) { return this.captured.has(id) }
    releasePointerCapture(id) { this.captured.delete(id) }
    getBoundingClientRect() {
      const root = nodes.get('island')
      const scale = Number(document.body.style.transform?.match(/scale\(([^)]+)\)/)?.[1]) || 1
      const width = Math.min(380 * scale, window.innerWidth)
      const height = parseFloat(root.style[root.classList.contains('expanded') ? '--expanded-height' : '--compact-height']) || (root.classList.contains('expanded') ? 132 : 50)
      const islandLeft = (window.innerWidth - width) / 2
      const islandTop = root.classList.contains('floating') ? 8 * scale : 0
      const bounds = lyricBounds[this.id] ?? lyricBounds[this.parentElement?.id] ?? (this.id === 'details'
        ? { left: 12, top: 24, width: width / scale - 24, height: height - 24 }
        : { left: 0, top: 0, width: width / scale, height })
      const left = islandLeft + bounds.left * scale
      const top = islandTop + bounds.top * scale
      return { left, top, width: bounds.width * scale, height: bounds.height * scale, bottom: top + bounds.height * scale, right: left + bounds.width * scale }
    }
    animate(keyframes, options) {
      const animation = {
        element: this, keyframes, options, cancelled: false,
        cancel() { this.cancelled = true },
        finish() { this.onfinish?.() }
      }
      animations.push(animation)
      return animation
    }
  }
  const nodes = new Map()
  for (const match of html.matchAll(/<([a-z-]+)[^>]*\bid="([^"]+)"[^>]*>/g)) {
    const element = new Element(match[1])
    element.id = match[2]
    element.className = match[0].match(/class="([^"]*)"/)?.[1] || ''
    element.inert = /\binert\b/.test(match[0])
    element.hidden = /\bhidden\b/.test(match[0])
    nodes.set(element.id, element)
  }
  const document = {
    body: new Element('body'), listeners: new Map(),
    getElementById: id => nodes.get(id),
    createElement(name) {
      const element = new Element(name)
      if (name === 'img') images.push(element)
      if (name === 'canvas') element.getContext = () => {
        let image
        return { drawImage(value) { image = value }, getImageData: () => ({ data: image.samplePixels }) }
      }
      return element
    },
    createDocumentFragment: () => new Element('fragment'),
    addEventListener(name, callback) { this.listeners.set(name, callback) }
  }
  document.activeElement = document.body
  nodes.forEach(node => { if (node.id !== 'island') node.parentElement = nodes.get('island') })
  for (const id of ['previousBtn', 'playBtn', 'nextBtn', 'translationBtn', 'closeBtn', 'volumeBtn', 'volumeValue', 'volumeEditor']) nodes.get(id).parentElement = nodes.get('details')
  for (const id of ['volumeInput', 'volumeCancel']) nodes.get(id).parentElement = nodes.get('volumeEditor')
  for (const id of ['currentViewport', 'nextViewport', 'leftSlot', 'rightSlot']) nodes.get(id).parentElement = nodes.get('notchToggle')
  nodes.get('currentViewport').appendChild(nodes.get('currentLyric'))
  nodes.get('nextViewport').appendChild(nodes.get('nextLyric'))
  const subscriptions = new Map()
  const calls = []
  const notices = []
  const api = { reportNotice: notice => notices.push(JSON.parse(JSON.stringify(notice))) }
  for (const name of ['onSongUpdate', 'onLyricUpdate', 'onTimeUpdate', 'onSettingsUpdate', 'onPlaybackUpdate', 'onVolumeUpdate', 'onError', 'onPointerUpdate']) {
    api[name] = callback => { subscriptions.set(name, callback); return () => subscriptions.delete(name) }
  }
  for (const name of ['setTranslation', 'control', 'close', 'beginDrag', 'endDrag']) {
    api[name] = (...args) => { calls.push({ name, args }); return actions[name] ? actions[name](...args) : Promise.resolve({ success: true }) }
  }
  api.setInteractive = value => calls.push({ name: 'setInteractive', args: [value] })
  api.openMainWindow = () => calls.push({ name: 'openMainWindow', args: [] })
  api.requestRaise = () => calls.push({ name: 'requestRaise', args: [] })
  api.drag = () => calls.push({ name: 'drag', args: [] })
  const media = new Element('media')
  media.matches = reducedMotion
  const window = new Element('window')
  window.innerWidth = 560
  window.innerHeight = 160
  window.islandLyricAPI = api
  window.matchMedia = () => media
  window.getComputedStyle = element => element.style
  const frames = new Map()
  const timers = new Map()
  let nextId = 0
  let now = 0
  let resizeCallback
  let resizeDisconnected = false
  const warnings = []
  const context = vm.createContext({
    window, document, Intl, console: { warn: (...args) => warnings.push(args) },
    performance: { now: () => now },
    requestAnimationFrame(callback) { const id = ++nextId; frames.set(id, callback); return id },
    cancelAnimationFrame(id) { frames.delete(id) },
    setTimeout(callback, delay) { const id = ++nextId; timers.set(id, { callback, delay }); return id }, clearTimeout(id) { timers.delete(id) },
    ResizeObserver: class { constructor(callback) { resizeCallback = callback } observe() {} disconnect() { resizeDisconnected = true } }
  })
  vm.runInContext(motionSource, context, { filename: motionScript })
  vm.runInContext(source, context, { filename: 'islandLyric.html' })
  document.listeners.get('DOMContentLoaded')()
  return {
    calls, notices, animations, media, window, document, subscriptions, frames, timers, warnings, images,
    node: id => nodes.get(id),
    emit(name, ...args) { subscriptions.get(name)?.(...args) },
    flush(elapsed = 0) { now += elapsed; const pending = [...frames.values()]; frames.clear(); pending.forEach(callback => callback()) },
    expire(delay) { for (const [id, timer] of [...timers]) if (timer.delay === delay) { timers.delete(id); timer.callback() } },
    resize() { resizeCallback() },
    dispose() { window.dispatch('beforeunload') },
    get resizeDisconnected() { return resizeDisconnected },
    fills() { return nodes.get('currentLyric').children.map(element => element.style['--fill-progress']) }
  }
}

function krc(time = 0, texts = ['甲', '乙', '丙']) {
  return { time, duration: texts.length * 1000, text: texts.join(''), isKrc: true, words: texts.map((word, i) => ({ word, startTime: i * 1000, duration: 1000 })) }
}
function song(view, trackId = 'controlled', cover = null) {
  view.emit('onSongUpdate', { trackId, title: 'Controlled track', artist: 'Placeholder', cover })
}

test('fresh audio samples interpolate each frame at the real rate and repeated samples cannot extend 300 ms', () => {
  const view = rendererFixture()
  song(view)
  view.emit('onLyricUpdate', [krc()])
  view.emit('onPlaybackUpdate', { playing: true, available: true })
  view.emit('onTimeUpdate', 100, { advancing: true, playbackRate: 2, duration: 3000 })
  view.flush(50)
  assert.deepEqual(view.fills(), ['20%', '0%', '0%'])
  assert.equal(view.frames.size, 1)
  view.emit('onTimeUpdate', 100, { advancing: true, playbackRate: 2 })
  view.flush(100)
  assert.deepEqual(view.fills(), ['40%', '0%', '0%'])
  view.flush(150)
  assert.deepEqual(view.fills(), ['70%', '0%', '0%'])
  assert.equal(view.frames.size, 0)
  view.emit('onTimeUpdate', 100, { advancing: true, playbackRate: 2 })
  view.flush(1000)
  assert.deepEqual(view.fills(), ['70%', '0%', '0%'])
  assert.equal(view.frames.size, 0)
  view.dispose()
})

test('pause, buffering, seeks, replay and track changes freeze or reset the island clock without old frames', () => {
  const view = rendererFixture()
  song(view)
  view.emit('onLyricUpdate', [krc()])
  view.emit('onPlaybackUpdate', { playing: true, available: true })
  view.emit('onTimeUpdate', 100, { advancing: true })
  view.flush(100)
  assert.deepEqual(view.fills(), ['20%', '0%', '0%'])
  view.emit('onPlaybackUpdate', { playing: false })
  view.flush(1000)
  assert.deepEqual(view.fills(), ['20%', '0%', '0%'])
  assert.equal(view.frames.size, 0)
  view.emit('onPlaybackUpdate', { playing: true })
  view.flush(1000)
  assert.deepEqual(view.fills(), ['20%', '0%', '0%'], 'play state alone cannot revive an old audio anchor')
  view.emit('onTimeUpdate', 500, { advancing: false })
  view.flush(1000)
  assert.deepEqual(view.fills(), ['50%', '0%', '0%'])
  view.emit('onTimeUpdate', 50, { advancing: true, discontinuity: true, playbackRate: 0.5 })
  view.flush(100)
  assert.deepEqual(view.fills(), ['10%', '0%', '0%'])
  view.emit('onPlaybackUpdate', { playing: true, time: 1500, discontinuity: true })
  view.flush(1000)
  assert.deepEqual(view.fills(), ['100%', '50%', '0%'], 'reopening uses a frozen replay until a new advancing sample')
  song(view, 'replacement')
  view.emit('onLyricUpdate', [krc()])
  view.flush(1000)
  assert.deepEqual(view.fills(), ['0%', '0%', '0%'])
  assert.equal(view.frames.size, 0)
  view.dispose()
})

test('reduced motion preserves accurate word feedback without decorative replacements and unload cancels interpolation', () => {
  const view = rendererFixture({ reducedMotion: true })
  song(view)
  view.emit('onLyricUpdate', [krc()])
  view.emit('onPlaybackUpdate', { playing: true, available: true })
  view.emit('onTimeUpdate', 100, { advancing: true })
  view.flush(50)
  assert.deepEqual(view.fills(), ['15%', '0%', '0%'])
  assert.equal(view.animations.length, 0)
  assert.equal(view.frames.size, 1)
  view.dispose()
  assert.equal(view.frames.size, 0)
  assert.equal(view.subscriptions.size, 0)
})

test('paused reopen, forward/backward seeks and repeated lines calculate glyphs from absolute playback time', () => {
  const view = rendererFixture()
  song(view)
  view.emit('onLyricUpdate', [krc(), krc(5000)])
  view.emit('onPlaybackUpdate', { playing: false, time: 7500, duration: 12000, available: true })
  view.flush()
  assert.deepEqual(view.fills(), ['100%', '100%', '50%'])
  assert.equal(view.node('playBtn').getAttribute('aria-label'), '播放')
  assert.equal(view.node('island').classList.contains('playing'), false)
  assert.equal(view.node('progressFill').style.transform, 'scaleX(0.625)')
  view.emit('onTimeUpdate', 50)
  view.flush()
  assert.deepEqual(view.fills(), ['5%', '0%', '0%'])
  view.emit('onTimeUpdate', 5100)
  view.flush()
  assert.deepEqual(view.fills(), ['10%', '0%', '0%'])
  assert.equal(view.frames.size, 0)
  view.dispose()
})

test('coalesced updates keep the last valid paused position and never create a playback clock', () => {
  const view = rendererFixture()
  song(view)
  view.emit('onLyricUpdate', [{ time: 0, text: 'first' }, { time: 10000, text: 'second' }])
  view.emit('onTimeUpdate', 2000)
  view.emit('onTimeUpdate', 12000)
  view.emit('onTimeUpdate', NaN)
  view.emit('onTimeUpdate', -1)
  assert.equal(view.frames.size, 1)
  view.flush()
  assert.equal(view.node('currentLyric').textContent, 'second')
  assert.equal(view.frames.size, 0)
  assert.equal(view.timers.size, 0)
  view.dispose()
})

test('Unicode graphemes, spaces, original and translated markup remain plain text', () => {
  const view = rendererFixture()
  song(view)
  const words = ['こ', 'ん', '  ', '👨‍👩‍👧‍👦', 'e\u0301', '<img src=x>']
  view.emit('onLyricUpdate', [{ ...krc(0, words), translation: '  <b>翻译</b>  ' }])
  assert.equal(view.node('currentLyric').textContent, words.join(''))
  const spans = view.node('currentLyric').children
  assert.equal(spans.filter(span => span.textContent === '👨‍👩‍👧‍👦').length, 1)
  assert.equal(spans.filter(span => span.textContent === 'e\u0301').length, 1)
  assert.ok(spans.every(span => span.name === 'span'))
  assert.equal(view.node('nextLyric').textContent, '  <b>翻译</b>  ')
  assert.equal(view.node('nextLyric').children.length, 0)
  view.emit('onTimeUpdate', 3500)
  view.flush()
  assert.equal(spans.find(span => span.textContent === '👨‍👩‍👧‍👦').style['--fill-progress'], '50%')
  view.dispose()
})

test('intro, translation preference and the next line remain synchronized across settings changes', () => {
  const view = rendererFixture()
  song(view)
  view.emit('onLyricUpdate', [{ time: 1000, text: '  First line  ', translation: '  第一行  ' }, { time: 4000, text: 'Second line' }])
  assert.equal(view.node('currentLyric').textContent, '♪ 前奏')
  assert.equal(view.node('nextLyric').textContent, '  First line  ')
  view.emit('onTimeUpdate', 1000)
  view.flush()
  assert.equal(view.node('nextLyric').textContent, '  第一行  ')
  view.emit('onSettingsUpdate', { showTranslation: false })
  assert.equal(view.node('nextLyric').textContent, 'Second line')
  view.emit('onSettingsUpdate', { showTranslation: true })
  assert.equal(view.node('nextLyric').textContent, '  第一行  ')
  view.dispose()
})

test('romanization and translation share the secondary row and obey the island annotation preference', () => {
  const view = rendererFixture()
  song(view)
  view.emit('onSettingsUpdate', { alwaysTwoLines: true })
  view.emit('onLyricUpdate', [{ time: 0, text: '原句', romanization: '<b>fu shui</b> 😀', translation: 'Translation' }, { time: 10000, text: '下一句' }])
  assert.equal(view.node('nextLyric').textContent, '<b>fu shui</b> 😀 · Translation')
  assert.equal(view.node('nextLyric').children.length, 0)
  assert.equal(view.node('nextLyric').dataset.kind, 'annotation')
  view.emit('onSettingsUpdate', { showTranslation: false })
  assert.equal(view.node('nextLyric').textContent, '<b>fu shui</b> 😀')
  view.emit('onSettingsUpdate', { hideTranslation: true })
  assert.equal(view.node('nextLyric').textContent, '下一句')
  view.emit('onSettingsUpdate', { hideTranslation: false, songInfoOnly: true })
  assert.equal(view.node('nextLyric').textContent, 'Placeholder')
  view.emit('onSettingsUpdate', { songInfoOnly: false, alwaysTwoLines: false })
  assert.equal(view.node('island').classList.contains('two-lines'), false)
  view.emit('onLyricUpdate', [{ time: 0, text: '原句', romanization: { invalid: true } }, { time: 10000, text: '下一句' }])
  assert.equal(view.node('nextLyric').textContent, '下一句')
  view.dispose()
})

test('forced double-line layout reserves window height but only uses a second track for visible text', () => {
  for (const mode of ['mainland', 'floating']) {
    const view = rendererFixture({ reducedMotion: true })
    const island = view.node('island')
    view.emit('onSettingsUpdate', { mode, alwaysTwoLines: true })
    assert.equal(island.classList.contains('two-lines'), true)
    assert.equal(island.classList.contains('has-secondary'), false)
    const height = island.style['--compact-height']
    const expandedHeight = island.style['--expanded-height']
    song(view)
    view.emit('onLyricUpdate', [{ time: 0, text: '第一句' }, { time: 1000, text: '最后一句', translation: '译文' }])
    assert.equal(island.classList.contains('has-secondary'), true)
    if (mode === 'floating') {
      view.node('notchToggle').click()
      assert.equal(island.classList.contains('expanded'), true)
    }
    view.emit('onTimeUpdate', 1000)
    view.flush()
    assert.equal(view.node('nextLyric').textContent, '译文')
    view.emit('onSettingsUpdate', { hideTranslation: true })
    assert.equal(view.node('currentLyric').textContent, '最后一句')
    assert.equal(view.node('nextLyric').textContent, '')
    assert.equal(island.classList.contains('has-secondary'), false)
    assert.equal(island.style['--compact-height'], height)
    assert.equal(island.style['--expanded-height'], expandedHeight)
    view.emit('onSettingsUpdate', { hideTranslation: false })
    assert.equal(island.classList.contains('has-secondary'), true)
    view.dispose()
  }
})

test('long lines follow paused position and remeasure when the island expands', () => {
  const view = rendererFixture({ reducedMotion: true })
  song(view)
  view.node('currentLyric').measuredWidth = 1000
  view.node('nextLyric').measuredWidth = 800
  view.node('currentViewport').clientWidth = 400
  view.node('nextViewport').clientWidth = 400
  view.emit('onLyricUpdate', [{ time: 0, text: 'long original', translation: 'long translation' }, { time: 10000, text: 'next' }])
  view.emit('onPlaybackUpdate', { playing: false, time: 5000, duration: 20000 })
  view.flush()
  assert.equal(view.node('currentLyric').style.transform, 'translateX(-300px)')
  assert.equal(view.node('nextLyric').style.transform, 'translateX(-200px)')
  view.node('currentViewport').clientWidth = 800
  view.resize()
  view.flush()
  assert.equal(view.node('currentLyric').style.transform, 'translateX(-100px)')
  assert.equal(view.frames.size, 0)
  assert.equal(view.animations.length, 0)
  view.dispose()
})

test('the zoomed island slides three lyric rows through the canvas and cancels the exchange on seek', () => {
  const view = rendererFixture({ lyricBounds: {
    notchToggle: { left: 0, top: 0, width: 380, height: 76 },
    currentViewport: { left: 75, top: 13, width: 230, height: 27 },
    nextViewport: { left: 75, top: 44, width: 230, height: 19 }
  } })
  const stage = view.node('notchToggle')
  const current = view.node('currentLyric')
  const next = view.node('nextLyric')
  view.window.innerWidth = 600
  current.measuredWidth = next.measuredWidth = 1000
  current.style.fontSize = '22px'
  next.style.fontSize = '13px'
  view.emit('onSettingsUpdate', { alwaysTwoLines: true, scale: 1.5 })
  song(view)
  view.emit('onLyricUpdate', [krc(), krc(3000, ['下', '一', '句']), krc(6000, ['再', '一', '句']), krc(9000, ['最', '末', '句'])])
  view.emit('onPlaybackUpdate', { playing: true, available: true })
  view.emit('onTimeUpdate', 2800, { advancing: true })
  view.flush()
  const outgoingScroll = current.style.transform
  assert.notEqual(outgoingScroll, 'translateX(0px)')
  assert.equal(next.style.transform, 'translateX(0px)')
  assert.equal(next.textContent, '下一句')

  const initialCount = view.animations.length
  view.flush(220)
  assert.equal(current.textContent, '下一句')
  assert.equal(next.textContent, '再一句')
  const exchange = view.animations.slice(initialCount)
  assert.equal(exchange.length, 3)
  const promotion = exchange.find(animation => animation.element.id === 'currentViewport')
  const entrance = exchange.find(animation => animation.element.id === 'nextViewport')
  const exit = exchange.find(animation => animation.element.classList.contains('lyric-retiring'))
  assert.equal(promotion.keyframes[0].translate, '0px 27px')
  assert.equal(promotion.keyframes[0].scale, 13 / 22)
  assert.equal(promotion.keyframes[0].opacity, '1')
  assert.equal(promotion.keyframes[1].translate, '0 0')
  assert.equal(entrance.keyframes[0].translate, '0 34px')
  assert.equal(entrance.keyframes[1].translate, '0 0')
  assert.equal(exit.keyframes[0].translate, '0 0')
  assert.equal(exit.keyframes[1].translate, '0 -42px')
  assert.equal(exit.element.textContent, '甲乙丙')
  assert.equal(exit.element.firstElementChild.style.transform, outgoingScroll)
  assert.equal(exit.element.id, '')
  assert.equal(exit.element.firstElementChild.id, '')
  assert.equal(exit.element.getAttribute('aria-hidden'), 'true')
  assert.equal(exit.element.parentElement, stage)
  assert.equal(stage.classList.contains('lyric-motion'), true)
  exchange.forEach(animation => animation.finish())
  assert.equal(stage.classList.contains('lyric-motion'), false)
  assert.equal(exit.element.parentElement, null)

  view.emit('onTimeUpdate', 5800, { advancing: true })
  view.flush()
  const firstExchangeCount = view.animations.length
  view.flush(220)
  const interrupted = view.animations.slice(firstExchangeCount)
  assert.equal(interrupted.length, 3)
  const interruptedExit = interrupted.find(animation => animation.element.classList.contains('lyric-retiring'))
  view.emit('onTimeUpdate', 9000, { advancing: true, discontinuity: true })
  view.flush()
  assert.equal(current.textContent, '最末句')
  assert.equal(interruptedExit.element.parentElement, null)
  assert.ok(interrupted.every(animation => animation.cancelled))
  assert.equal(view.animations.length, firstExchangeCount + interrupted.length)
  assert.equal(stage.classList.contains('lyric-motion'), false)

  view.emit('onTimeUpdate', 8800, { advancing: true, discontinuity: true })
  view.flush()
  assert.equal(next.textContent, '最末句')
  const finalExchangeStart = view.animations.length
  view.flush(220)
  const finalExchange = view.animations.slice(finalExchangeStart)
  assert.equal(current.textContent, '最末句')
  assert.equal(next.textContent, '')
  assert.equal(view.node('island').classList.contains('has-secondary'), false)
  assert.equal(finalExchange.length, 2, 'the final preview is promoted without animating an empty row')
  assert.equal(finalExchange.find(animation => animation.element.id === 'currentViewport').keyframes[0].scale, 13 / 22)
  view.dispose()
})

test('track identity, metadata updates and stopping clear all stale content and progress', () => {
  const view = rendererFixture()
  song(view, 'first')
  view.emit('onLyricUpdate', [krc()])
  view.emit('onTimeUpdate', 2500, { duration: 10000 })
  view.flush()
  song(view, 'different')
  assert.equal(view.node('currentLyric').textContent, 'Controlled track')
  assert.equal(view.node('nextLyric').textContent, '暂无歌词 · 享受此刻的音乐')
  assert.equal(view.node('progressFill').style.transform, 'scaleX(0)')
  view.emit('onSongUpdate', { trackId: 'different', title: 'Updated metadata', artist: 'Singer' })
  assert.equal(view.node('currentLyric').textContent, 'Updated metadata')
  view.emit('onSongUpdate', null)
  assert.equal(view.node('currentLyric').textContent, '等待播放音乐')
  assert.equal(view.node('nextLyric').textContent, '')
  assert.equal(view.node('playBtn').disabled, true)
  view.dispose()
})

test('late artwork loads cannot reappear after switching, clearing or unloading', () => {
  const view = rendererFixture()
  song(view, 'one', 'https://example.test/one.jpg')
  const first = view.images[1]
  song(view, 'two', 'https://example.test/two.jpg')
  const second = view.images[3]
  first.onload()
  assert.equal(view.node('rightCover').children.length, 0)
  second.onload()
  assert.equal(view.node('rightCover').children[0], second)
  song(view, 'three', 'javascript:alert(1)')
  assert.equal(view.node('rightCover').children.length, 0)
  assert.equal(view.images.length, 4)
  song(view, 'four', 'https://example.test/four.jpg')
  view.dispose()
  view.images[5].onload()
  assert.equal(view.node('rightCover').children.length, 0)
})

test('optional track progress overlays the completed cover color and clears it only on a committed manual change', () => {
  const view = rendererFixture({ reducedMotion: true })
  const first = { trackId: 'first', cover: 'https://example.test/first.jpg' }
  const second = { trackId: 'second', cover: 'https://example.test/second.jpg' }
  const overlay = view.node('trackProgress')
  const base = view.node('trackProgressBase')
  const current = view.node('trackProgressCurrent')
  const head = view.node('trackProgressHead')
  const applySample = (image, rgb) => { image.samplePixels = [...rgb, 255]; image.onload(); view.flush() }

  view.emit('onSongUpdate', first, null)
  assert.equal(overlay.getAttribute('hidden'), '')
  assert.equal(view.images.length, 2)
  view.emit('onSettingsUpdate', { showTrackProgress: true, songInfoOnly: true })
  assert.equal(overlay.getAttribute('hidden'), null)
  assert.equal(current.getAttribute('d'), 'M0 1.25H380')
  applySample(view.images[2], [200, 70, 60])
  assert.equal(overlay.style['--track-progress-color'], 'rgb(200, 70, 60)')

  view.emit('onSongUpdate', second, first)
  assert.equal(base.getAttribute('stroke'), 'rgb(200, 70, 60)')
  assert.equal(current.getAttribute('stroke-dasharray'), '0 1')
  applySample(view.images.at(-1), [55, 140, 210])
  view.emit('onPlaybackUpdate', { playing: true, available: true })
  view.emit('onTimeUpdate', 200, { duration: 1000, advancing: true })
  view.flush(50)
  assert.equal(current.getAttribute('stroke-dasharray'), '0.25 1')
  view.flush(50)
  assert.equal(current.getAttribute('stroke-dasharray'), '0.3 1')
  assert.equal(overlay.style['--track-progress-color'], 'rgb(55, 140, 210)')
  view.emit('onPlaybackUpdate', { playing: false, time: 300 })
  view.flush(300)
  assert.equal(current.getAttribute('stroke-dasharray'), '0.3 1')

  view.emit('onSongUpdate', second, second)
  view.emit('onTimeUpdate', 500, { duration: 1000, discontinuity: true })
  view.flush()
  assert.equal(base.getAttribute('stroke'), 'rgb(55, 140, 210)')
  const [headLength] = head.getAttribute('stroke-dasharray').split(' ').map(Number)
  assert.ok(headLength > 0)
  assert.ok(Math.abs(Number(head.getAttribute('stroke-dashoffset')) - headLength + .5) < 1e-10)

  view.emit('onSettingsUpdate', { mode: 'floating', scale: 2 })
  assert.match(current.getAttribute('d'), /^M140 1\.25H255A23\.75 23\.75 0 0 1 278\.75 25/)
  assert.equal(base.getAttribute('d'), current.getAttribute('d'))
  view.node('notchToggle').dispatch('click')
  view.resize()
  view.flush()
  assert.equal(overlay.getAttribute('viewBox'), '0 0 280 132')
  assert.equal(current.getAttribute('stroke-dasharray'), '0.5 1')

  view.emit('onSongUpdate', { trackId: 'third' }, null)
  assert.equal(base.getAttribute('stroke'), 'none')
  assert.equal(head.getAttribute('stroke-dasharray'), '0 1')
  view.emit('onSettingsUpdate', { showTrackProgress: false })
  assert.equal(overlay.getAttribute('hidden'), '')
  view.dispose()
})

test('track color samples stay with their cover through automatic advance and stale manual results are ignored', () => {
  const view = rendererFixture()
  const first = { trackId: 'first', cover: 'https://example.test/first.jpg' }
  const second = { trackId: 'second', cover: 'https://example.test/second.jpg' }
  const base = view.node('trackProgressBase')
  view.emit('onSettingsUpdate', { showTrackProgress: true })
  view.emit('onSongUpdate', first, null)
  const firstSample = view.images.at(-1)
  view.emit('onSongUpdate', second, first)
  const secondLoad = view.images.at(-1).onload
  firstSample.samplePixels = [200, 70, 60, 255]
  firstSample.onload()
  view.flush()
  assert.equal(base.getAttribute('stroke'), 'rgb(200, 70, 60)')
  view.emit('onSongUpdate', null, null)
  secondLoad()
  view.flush()
  assert.equal(view.node('trackProgress').getAttribute('hidden'), '')
  view.dispose()
})

test('floating controls open only on click, context menu or keyboard activation, never on hover or focus', () => {
  const view = rendererFixture()
  view.emit('onSettingsUpdate', { mode: 'floating' })
  const island = view.node('island')
  const toggle = view.node('notchToggle')
  assert.equal(view.node('details').inert, true)
  view.window.dispatch('mousemove', { clientX: 200, clientY: 40 })
  assert.equal(island.classList.contains('expanded'), false)
  toggle.focus()
  assert.equal(island.classList.contains('expanded'), false)
  toggle.click()
  assert.equal(island.classList.contains('expanded'), true)
  assert.equal(view.node('details').inert, false)
  island.dispatch('mouseleave')
  view.expire(220)
  assert.equal(island.classList.contains('expanded'), false)
  island.dispatch('keydown', { key: 'Enter', target: toggle })
  assert.equal(island.classList.contains('expanded'), true)
  island.dispatch('keydown', { key: 'Escape' })
  assert.equal(island.classList.contains('expanded'), false)
  assert.equal(view.node('details').inert, true)
  assert.equal(view.document.activeElement, toggle)
  island.dispatch('keydown', { key: ' ', target: toggle })
  assert.equal(island.classList.contains('expanded'), true)
  view.window.dispatch('blur')
  view.expire(220)
  assert.equal(island.classList.contains('expanded'), false)
  toggle.dispatch('contextmenu')
  assert.equal(island.classList.contains('expanded'), true)
  view.dispose()
})

test('a trusted press on a docked lyric child requests restacking without changing DOM focus', () => {
  const view = rendererFixture()
  const island = view.node('island')
  const target = view.node('currentLyric')
  island.dispatch('pointerdown', { target, isTrusted: false })
  assert.equal(view.calls.some(call => call.name === 'requestRaise'), false)
  island.dispatch('pointerdown', { target, isTrusted: true })
  assert.deepEqual(view.calls.filter(call => call.name === 'requestRaise'), [{ name: 'requestRaise', args: [] }])
  assert.equal(view.document.activeElement, view.document.body)
  assert.equal(island.classList.contains('expanded'), false)
  view.dispose()
})

test('only the rounded visible island receives mouse input; transparent margins and stale positions stay pass-through', () => {
  const view = rendererFixture()
  view.emit('onSettingsUpdate', { mode: 'floating' })
  view.window.dispatch('mousemove', { clientX: 200, clientY: 40 })
  assert.deepEqual(view.calls.at(-1), { name: 'setInteractive', args: [true] })
  view.window.dispatch('mousemove', { clientX: 10, clientY: 10 })
  assert.deepEqual(view.calls.at(-1), { name: 'setInteractive', args: [false] })
  view.window.dispatch('mousemove', { clientX: 200, clientY: 40 })
  view.window.dispatch('mouseleave')
  const count = view.calls.length
  view.emit('onTimeUpdate', 50)
  view.flush()
  assert.equal(view.calls.length, count)
  assert.deepEqual(view.calls.at(-1), { name: 'setInteractive', args: [false] })
  view.dispose()
})

test('external pointer polling enables floating input without auto-expanding and does not reset the collapse timer', () => {
  const view = rendererFixture()
  view.emit('onSettingsUpdate', { mode: 'floating' })
  const island = view.node('island')
  view.emit('onPointerUpdate', { clientX: 71, clientY: 9 })
  assert.equal(island.classList.contains('expanded'), false)
  assert.equal(view.calls.length, 0)
  view.emit('onPointerUpdate', { clientX: 200, clientY: 40 })
  assert.equal(island.classList.contains('expanded'), false)
  assert.deepEqual(view.calls.at(-1), { name: 'setInteractive', args: [true] })
  view.node('notchToggle').click()
  assert.equal(island.classList.contains('expanded'), true)
  island.dispatch('keydown', { key: 'Escape' })
  assert.equal(island.classList.contains('expanded'), false)
  view.flush()
  view.emit('onPointerUpdate', { clientX: 200, clientY: 40 })
  view.emit('onPointerUpdate', { clientX: 200, clientY: 40 })
  assert.equal(island.classList.contains('expanded'), false)
  view.emit('onPointerUpdate', { clientX: -20, clientY: 40 })
  assert.deepEqual(view.calls.at(-1), { name: 'setInteractive', args: [false] })
  view.emit('onPointerUpdate', { clientX: 200, clientY: 40 })
  assert.equal(island.classList.contains('expanded'), false)
  view.node('notchToggle').click()
  assert.equal(island.classList.contains('expanded'), true)
  view.emit('onPointerUpdate', { clientX: 600, clientY: 40 })
  const timerIds = [...view.timers.keys()]
  view.emit('onPointerUpdate', { clientX: 600, clientY: 40 })
  view.emit('onPointerUpdate', { clientX: 600, clientY: 40 })
  assert.deepEqual([...view.timers.keys()], timerIds)
  view.expire(220)
  assert.equal(island.classList.contains('expanded'), false)
  const count = view.calls.length
  view.emit('onPointerUpdate', { clientX: Infinity, clientY: 40 })
  view.emit('onPointerUpdate', { clientX: 200, clientY: NaN })
  view.emit('onPointerUpdate', null)
  assert.equal(view.calls.length, count)
  assert.equal(island.classList.contains('expanded'), false)
  view.dispose()
  assert.equal(view.subscriptions.has('onPointerUpdate'), false)
  view.emit('onPointerUpdate', { clientX: 200, clientY: 40 })
  assert.equal(island.classList.contains('expanded'), false)
})

test('native visibility resets restore floating input even when the last pointer remains inside', () => {
  const view = rendererFixture()
  view.emit('onSettingsUpdate', { mode: 'floating' })
  view.emit('onPointerUpdate', { clientX: 200, clientY: 40 })
  assert.deepEqual(view.calls.at(-1), { name: 'setInteractive', args: [true] })
  const count = view.calls.length
  view.emit('onPointerUpdate', { clientX: 200, clientY: 40 })
  assert.equal(view.calls.length, count)
  view.emit('onPointerUpdate', { clientX: 200, clientY: 40, resetInteractive: true })
  assert.equal(view.calls.length, count + 1)
  assert.deepEqual(view.calls.at(-1), { name: 'setInteractive', args: [true] })
  assert.equal(view.node('island').classList.contains('expanded'), false)
  view.emit('onPointerUpdate', { clientX: -20, clientY: 40, resetInteractive: true })
  assert.deepEqual(view.calls.at(-1), { name: 'setInteractive', args: [false] })
  const resetCount = view.calls.length
  view.emit('onPointerUpdate', { clientX: Infinity, clientY: 40, resetInteractive: true })
  view.emit('onPointerUpdate', { clientX: -20, clientY: 40 })
  assert.equal(view.calls.length, resetCount)
  view.dispose()
})

test('controls reflect actual playback, wait for acknowledgement and preserve visible retryable errors', async () => {
  let rejectClose = true
  const view = rendererFixture({ actions: { close: async () => ({ success: !rejectClose, error: '设置保存失败，请重试。' }) } })
  view.emit('onSettingsUpdate', { mode: 'floating' })
  assert.equal(view.node('playBtn').disabled, true)
  song(view)
  view.emit('onPlaybackUpdate', { playing: true, available: true })
  assert.equal(view.node('island').classList.contains('playing'), true)
  assert.equal(view.node('playBtn').getAttribute('aria-label'), '暂停')
  await view.node('playBtn').click()
  await view.node('previousBtn').click()
  await view.node('nextBtn').click()
  assert.deepEqual(view.calls.filter(call => call.name === 'control').map(call => call.args[0]), ['toggle', 'prev', 'next'])
  assert.equal(view.node('playBtn').getAttribute('aria-label'), '暂停')
  view.emit('onPlaybackUpdate', { playing: false, available: false })
  assert.equal(view.node('playBtn').disabled, true)
  assert.equal(view.node('island').classList.contains('playing'), false)
  await view.node('closeBtn').click()
  assert.equal(view.notices.at(-1).message, '设置保存失败，请重试。')
  assert.equal(view.notices.at(-1).type, 'error')
  assert.equal(view.node('closeBtn').disabled, false)
  view.expire(220)
  assert.equal(view.node('island').classList.contains('expanded'), false, 'error feedback does not keep a separate local popup open')
  rejectClose = false
  await view.node('closeBtn').click()
  assert.equal(view.notices.length, 1, 'successful retry does not repeat the old error')
  view.dispose()
})

function openVolumeControls() {
  const view = rendererFixture()
  view.emit('onSettingsUpdate', { mode: 'floating' })
  song(view)
  view.emit('onPlaybackUpdate', { available: true, playing: false })
  view.window.dispatch('mousemove', { clientX: 140, clientY: 40 })
  view.node('notchToggle').click()
  assert.equal(view.node('volumeBtn').disabled, true)
  view.emit('onVolumeUpdate', { volume: 50, isMuted: false })
  return view
}

test('the island shares speaker sensitivity, holds input across transparent margins and ignores the drag click', async () => {
  const view = openVolumeControls()
  const button = view.node('volumeBtn')
  const controls = () => view.calls.filter(call => call.name === 'control').map(call => call.args)
  const pointer = { button: 0, buttons: 1, pointerType: 'mouse', pointerId: 7, isPrimary: true, clientX: 140, clientY: 110, timeStamp: 100 }
  button.dispatch('pointerdown', pointer)
  view.node('island').dispatch('pointerdown', { ...pointer, target: button })
  const move = (clientY, timeStamp) => view.window.dispatch('pointermove', { ...pointer, clientY, timeStamp })
  move(106, 140)
  assert.deepEqual(controls(), [])
  move(105, 150)
  song(view, 'next-track')
  view.emit('onPlaybackUpdate', { available: true, playing: true })
  assert.equal(button.hasPointerCapture(7), true)
  view.window.dispatch('mouseleave')
  view.expire(220)
  assert.equal(view.node('details').inert, false)
  assert.equal(view.calls.filter(call => call.name === 'setInteractive').at(-1).args[0], true)
  move(155, 200)
  move(165, 210)
  view.window.dispatch('pointerup', pointer)
  assert.equal(button.hasPointerCapture(7), false)
  assert.equal(view.calls.filter(call => call.name === 'setInteractive').at(-1).args[0], false)
  await button.dispatch('click', { detail: 1 })
  assert.deepEqual(controls(), [['set-volume', 51], ['set-volume', 1], ['set-volume', 0]])
  assert.equal(view.calls.some(call => call.name === 'beginDrag'), false)
  await button.dispatch('click', { detail: 0 })
  assert.deepEqual(controls().at(-1), ['toggle-mute'])
  view.emit('onVolumeUpdate', { volume: 75, isMuted: true })
  assert.equal(view.node('volumeValue').textContent, '0%')
  assert.equal(button.getAttribute('aria-pressed'), 'true')
  assert.ok(view.node('muteMark').classList.contains('visible'))
  view.emit('onVolumeUpdate', { volume: 75, isMuted: false })
  assert.equal(view.node('volumeValue').textContent, '75%')
  assert.ok(view.node('wave3').classList.contains('visible'))
  view.dispose()
})

test('island volume drafts are isolated from updates and support validation, cancellation and focus restoration', () => {
  const view = openVolumeControls()
  const editor = view.node('volumeEditor')
  const input = view.node('volumeInput')
  const value = view.node('volumeValue')
  const island = view.node('island')
  view.emit('onVolumeUpdate', { volume: 38, isMuted: true })
  view.node('volumeControl').dispatch('contextmenu')
  assert.equal(view.document.activeElement, input)
  assert.equal(input.value, '38')
  assert.ok(input.selected)
  island.dispatch('pointerdown', { target: input, button: 0, pointerId: 2, clientX: 150, clientY: 110 })
  assert.equal(input.hasPointerCapture(2), false)
  for (const draft of ['', '5.5', '101', '-1']) {
    input.value = draft
    editor.dispatch('submit')
    assert.equal(input.getAttribute('aria-invalid'), 'true')
    assert.equal(editor.inert, false)
  }
  input.value = '27'
  song(view, 'next-track')
  view.emit('onPlaybackUpdate', { available: true, playing: true })
  view.emit('onVolumeUpdate', { volume: 22, isMuted: false })
  assert.equal(input.value, '27')
  assert.equal(editor.inert, false)
  island.dispatch('keydown', { key: 'Escape' })
  assert.equal(view.node('details').inert, false)
  assert.equal(view.document.activeElement, value)
  value.click()
  assert.equal(input.value, '22')
  view.node('volumeCancel').click()
  assert.equal(view.calls.some(call => call.name === 'control'), false)
  value.click()
  input.value = '100'
  editor.dispatch('submit')
  assert.deepEqual(view.calls.at(-1), { name: 'control', args: ['set-volume', 100] })
  assert.equal(editor.inert, true)
  assert.equal(view.document.activeElement, value)
  value.click()
  view.emit('onPlaybackUpdate', { available: false })
  assert.equal(editor.inert, true)
  assert.ok(value.disabled)
  view.dispose()
})

test('island resets an active volume gesture on blur, disable, mode change or unload', () => {
  for (const finish of [v => v.window.dispatch('blur'), v => v.emit('onPlaybackUpdate', { available: false }),
    v => v.emit('onSettingsUpdate', { mode: 'mainland' }), v => v.dispose()]) {
    const view = openVolumeControls()
    const button = view.node('volumeBtn')
    const event = { button: 0, buttons: 1, pointerType: 'mouse', pointerId: 3, isPrimary: true, clientY: 120 }
    button.dispatch('pointerdown', event)
    view.window.dispatch('pointermove', { ...event, clientY: 108 })
    assert.equal(button.hasPointerCapture(3), true)
    finish(view)
    assert.equal(button.hasPointerCapture(3), false)
    assert.equal(view.window.listeners.has('pointermove'), false)
    view.dispose()
    assert.equal(view.window.listeners.size, 0)
  }
})

test('translation settings remain authoritative over delayed acknowledgements and failed saves', async () => {
  let finish
  const view = rendererFixture({ actions: { setTranslation: () => new Promise(resolve => { finish = resolve }) } })
  song(view)
  view.emit('onLyricUpdate', [{ time: 0, text: 'original', translation: 'translation' }, { time: 4000, text: 'next' }])
  const request = view.node('translationBtn').click()
  assert.equal(view.node('translationBtn').getAttribute('aria-busy'), 'true')
  view.emit('onSettingsUpdate', { showTranslation: true })
  finish({ success: true })
  await request
  assert.equal(view.node('nextLyric').textContent, 'translation')
  assert.equal(view.node('translationBtn').getAttribute('aria-pressed'), 'true')
  const failed = view.node('translationBtn').click()
  finish({ success: false, error: 'Controlled failure' })
  await failed
  assert.equal(view.node('nextLyric').textContent, 'translation')
  assert.equal(view.node('translationBtn').disabled, false)
  view.dispose()
})

test('dynamic reduced motion cancels running replacements and unload releases all events, frames and timers', () => {
  const view = rendererFixture()
  song(view)
  view.emit('onLyricUpdate', [krc()])
  assert.ok(view.animations.length > 0)
  view.media.matches = true
  view.media.dispatch('change')
  assert.ok(view.animations.every(animation => animation.cancelled))
  const count = view.animations.length
  song(view, 'changed')
  assert.equal(view.animations.length, count)
  view.emit('onError', '<controlled-error>')
  assert.deepEqual(view.notices.at(-1), { title: '灵动岛歌词', message: '<controlled-error>', type: 'error' })
  assert.equal(view.node('feedback'), undefined)
  view.dispose()
  assert.equal(view.frames.size, 0)
  assert.equal(view.timers.size, 0)
  assert.equal(view.subscriptions.size, 0)
  assert.equal(view.window.listeners.size, 0)
  assert.equal(view.node('island').listeners.size, 0)
  assert.equal(view.media.listeners.size, 0)
  assert.equal(view.resizeDisconnected, true)
})

test('late action results cannot change an unloaded window', async () => {
  let finish
  const view = rendererFixture({ actions: { setTranslation: () => new Promise(resolve => { finish = resolve }) } })
  song(view)
  view.emit('onLyricUpdate', [{ time: 0, text: 'original', translation: 'translation' }])
  const request = view.node('translationBtn').click()
  view.dispose()
  finish({ success: true })
  await request
  assert.equal(view.node('translationBtn').getAttribute('aria-pressed'), 'true')
  assert.equal(view.timers.size, 0)
  assert.equal(view.frames.size, 0)
})

test('mainland with double-click disabled keeps its inverse-corner hitbox, fade and passthrough', () => {
  const view = rendererFixture()
  view.emit('onSettingsUpdate', { doubleClickToOpen: false })
  const island = view.node('island')
  view.emit('onPointerUpdate', { clientX: 91, clientY: 6 })
  assert.equal(island.classList.contains('avoiding'), false)
  view.emit('onPointerUpdate', { clientX: 91, clientY: 0 })
  assert.equal(island.classList.contains('avoiding'), true)
  view.emit('onPointerUpdate', { clientX: 200, clientY: 25 })
  assert.equal(island.classList.contains('avoiding'), true)
  island.dispatch('mouseleave')
  view.window.dispatch('blur')
  view.emit('onTimeUpdate', 1000)
  view.flush()
  assert.equal(island.classList.contains('avoiding'), true)
  view.node('notchToggle').click()
  view.node('notchToggle').dispatch('contextmenu')
  island.dispatch('keydown', { key: 'Enter', target: view.node('notchToggle') })
  assert.equal(island.classList.contains('expanded'), false)
  assert.equal(view.node('details').inert, true)
  assert.equal(view.calls.some(call => call.name === 'setInteractive' && call.args[0]), false)
  view.emit('onPointerUpdate', { clientX: 115, clientY: 49 })
  assert.equal(island.classList.contains('avoiding'), false)
  view.emit('onPointerUpdate', { clientX: 200, clientY: 25 })
  view.emit('onSettingsUpdate', { mode: 'floating' })
  assert.equal(island.classList.contains('avoiding'), false)
  assert.deepEqual(view.calls.at(-1), { name: 'setInteractive', args: [true] })
  view.node('notchToggle').click()
  assert.equal(island.classList.contains('expanded'), true)
  view.emit('onSettingsUpdate', { mode: 'mainland' })
  assert.equal(island.classList.contains('expanded'), false)
  assert.deepEqual(view.calls.at(-1), { name: 'setInteractive', args: [false] })
  view.dispose()
})

test('double-click opens the main window from both notch modes but not after a drag or opt-out', async () => {
  const view = rendererFixture()
  const island = view.node('island')
  const notch = view.node('notchToggle')
  const opened = () => view.calls.filter(call => call.name === 'openMainWindow').length
  const click = detail => notch.dispatch('click', { button: 0, detail })
  const doubleClick = () => notch.dispatch('dblclick', { button: 0, detail: 2 })
  view.emit('onPointerUpdate', { clientX: 91, clientY: 6 })
  assert.equal(view.calls.some(call => call.name === 'setInteractive' && call.args[0]), false)
  view.emit('onPointerUpdate', { clientX: 200, clientY: 25 })
  assert.equal(island.classList.contains('avoiding'), false)
  assert.deepEqual(view.calls.at(-1), { name: 'setInteractive', args: [true] })
  click(1)
  assert.equal(opened(), 0)
  click(2)
  doubleClick()
  assert.equal(opened(), 1)
  assert.equal(island.classList.contains('expanded'), false)

  view.emit('onSettingsUpdate', { mode: 'floating' })
  click(1)
  assert.equal(island.classList.contains('expanded'), true)
  click(2)
  doubleClick()
  assert.equal(opened(), 2)
  assert.equal(island.classList.contains('expanded'), false)
  island.dispatch('pointerdown', { target: notch, button: 0, pointerId: 1, clientX: 200, clientY: 25 })
  assert.equal(notch.hasPointerCapture(1), true)
  await island.dispatch('pointermove', { pointerId: 1, clientX: 209, clientY: 25 })
  await island.dispatch('pointerup', { pointerId: 1 })
  assert.equal(notch.hasPointerCapture(1), false)
  click(1)
  island.dispatch('pointerdown', { target: notch, button: 0, pointerId: 2, clientX: 200, clientY: 25 })
  island.dispatch('pointerup', { pointerId: 2 })
  click(2)
  doubleClick()
  assert.equal(opened(), 2)
  view.emit('onSettingsUpdate', { doubleClickToOpen: false })
  click(1)
  click(2)
  doubleClick()
  assert.equal(opened(), 2)
  view.dispose()
})

test('left/right content choices use the bundled Logo and reclaim hidden slots without placeholder symbols', () => {
  const view = rendererFixture()
  view.emit('onSettingsUpdate', { logoUrl: 'file:///application/public/logo.png', showLogo: true })
  assert.equal(view.node('leftLogo').src, 'file:///application/public/logo.png')
  assert.equal(view.node('rightLogo').src, 'file:///application/public/logo.png')
  assert.equal(view.node('leftSlot').hidden, false)
  assert.equal(view.node('leftLogo').hidden, false)
  assert.equal(view.node('rightCover').hidden, false)
  assert.equal(view.node('currentViewport').style.gridColumn, '2')
  view.emit('onSettingsUpdate', { showLogo: false })
  assert.equal(view.node('leftSlot').hidden, true)
  assert.equal(view.node('currentViewport').style.gridColumn, '1')
  assert.equal(view.node('notchToggle').style.gridTemplateColumns, 'minmax(0, 1fr) 30px')
  view.emit('onSettingsUpdate', { leftContent: 'cover', rightContent: 'logo' })
  assert.equal(view.node('leftCover').hidden, false)
  assert.equal(view.node('rightSlot').hidden, true)
  view.emit('onSettingsUpdate', { showLogo: true })
  assert.equal(view.node('rightSlot').hidden, false)
  assert.equal(view.node('rightLogo').hidden, false)
  view.emit('onSettingsUpdate', { leftContent: 'none', rightContent: 'none' })
  assert.equal(view.node('leftSlot').hidden, true)
  assert.equal(view.node('rightSlot').hidden, true)
  assert.equal(view.node('notchToggle').style.gridTemplateColumns, 'minmax(0, 1fr)')
  view.emit('onSettingsUpdate', { leftContent: 'logo', logoUrl: 'https://example.test/not-the-app-logo.png' })
  assert.equal(view.node('leftSlot').hidden, true)
  assert.equal(view.node('leftLogo').src, '')
  view.dispose()
})

test('two-line, translation, song-information and karaoke preferences affect the real lyric renderer', () => {
  const view = rendererFixture()
  song(view)
  view.emit('onLyricUpdate', [{ ...krc(), translation: 'translation' }, { time: 5000, text: 'next' }])
  view.emit('onSettingsUpdate', { alwaysTwoLines: true, hideTranslation: true })
  assert.equal(view.node('island').classList.contains('two-lines'), true)
  assert.equal(view.node('nextLyric').textContent, 'next')
  assert.equal(view.node('translationBtn').disabled, true)
  view.emit('onSettingsUpdate', { hideTranslation: false, showTranslation: false })
  assert.equal(view.node('nextLyric').textContent, 'next')
  view.emit('onSettingsUpdate', { showTranslation: true })
  assert.equal(view.node('nextLyric').textContent, 'translation')
  view.emit('onSettingsUpdate', { karaokeEnabled: false })
  assert.equal(view.node('currentLyric').children.length, 0)
  assert.equal(view.node('currentLyric').textContent, '甲乙丙')
  view.emit('onSettingsUpdate', { karaokeEnabled: true })
  assert.equal(view.node('currentLyric').children.length, 3)
  view.emit('onSettingsUpdate', { songInfoOnly: true })
  assert.equal(view.node('currentLyric').textContent, 'Controlled track')
  assert.equal(view.node('nextLyric').textContent, 'Placeholder')
  assert.equal(view.node('translationBtn').disabled, true)
  view.emit('onSongUpdate', { trackId: 'controlled', title: 'Updated title', artist: 'Updated artist' })
  assert.equal(view.node('currentLyric').textContent, 'Updated title')
  view.emit('onSettingsUpdate', { alwaysTwoLines: false })
  assert.equal(view.node('currentLyric').textContent, 'Updated title · Updated artist')
  view.emit('onSettingsUpdate', { songInfoOnly: false })
  assert.equal(view.node('currentLyric').textContent, '甲乙丙')
  view.dispose()
})

test('font, colors, background opacity and scale are applied once while maximum-size content fits the window', () => {
  const view = rendererFixture()
  view.window.innerWidth = 1120
  view.window.innerHeight = 320
  view.emit('onSettingsUpdate', {
    mode: 'floating', scale: 2, fontSize: 40, boldText: true, fontFamily: 'Example Sans',
    alwaysTwoLines: true, opacity: .5, backgroundOpacity: .4,
    colors: { text: '#aaccee', inactive: '#223344', background: '#112233' }
  })
  const island = view.node('island')
  assert.equal(island.classList.contains('bold-text'), true)
  assert.equal(view.node('currentLyric').style.fontFamily, '"Example Sans", system-ui, sans-serif')
  assert.equal(island.style['--lyric-font-size'], '40px')
  assert.equal(island.style['--lyric-text'], '#aaccee')
  assert.equal(island.style['--lyric-inactive'], '#223344')
  assert.equal(island.style['--panel-background'], 'rgba(17,34,51,0.4)')
  assert.equal(view.node('notchShape').style.fillOpacity, '0.4')
  assert.equal(view.document.body.style.transform, 'scale(2)')
  assert.equal(view.document.body.style.width, '560px')
  assert.equal(view.document.body.style.opacity, '1')
  assert.equal(island.style.opacity, undefined)
  assert.ok(parseFloat(island.style['--compact-height']) <= 90)
  assert.ok(parseFloat(island.style['--expanded-height']) + 8 <= 160)
  view.emit('onPointerUpdate', { clientX: 560, clientY: 66 })
  assert.deepEqual(view.calls.at(-1), { name: 'setInteractive', args: [true] })
  view.emit('onSettingsUpdate', { colors: { text: 'url(https://example.test/invalid)' }, fontSize: 999, scale: 999 })
  assert.equal(island.style['--lyric-text'], '#aaccee')
  assert.equal(island.style['--lyric-font-size'], '40px')
  assert.equal(view.document.body.style.transform, 'scale(2)')
  view.dispose()
})

test('unchanged preference broadcasts do not replay the current line transition', () => {
  const view = rendererFixture()
  song(view)
  view.emit('onLyricUpdate', [krc()])
  view.emit('onSettingsUpdate', { mode: 'mainland', showLogo: true, karaokeEnabled: true })
  const count = view.animations.length
  view.emit('onSettingsUpdate', { mode: 'mainland', showLogo: true, karaokeEnabled: true })
  view.flush()
  assert.equal(view.animations.length, count)
  view.dispose()
})

test('renderer opacity only applies when the main process selects the Linux fallback', () => {
  const view = rendererFixture()
  view.emit('onSettingsUpdate', { opacity: .4, opacityInRenderer: true, doubleClickToOpen: false })
  assert.equal(view.document.body.style.opacity, '0.4')
  view.emit('onPointerUpdate', { clientX: 200, clientY: 25 })
  assert.equal(view.node('island').classList.contains('avoiding'), true)
  assert.equal(view.node('island').style.opacity, undefined)
  view.emit('onSettingsUpdate', { opacity: .4, opacityInRenderer: false })
  assert.equal(view.document.body.style.opacity, '1')
  view.emit('onSettingsUpdate', { opacity: 0, opacityInRenderer: true })
  assert.equal(view.document.body.style.opacity, '0.2')
  view.dispose()
})

test('floating dragging starts only beyond six pixels, sends no coordinates and suppresses the resulting click', async () => {
  const view = rendererFixture()
  const island = view.node('island')
  const target = view.node('notchToggle')
  island.dispatch('pointerdown', { button: 0, pointerId: 1, clientX: 200, clientY: 25, target })
  assert.equal(view.calls.some(call => call.name === 'beginDrag'), false)
  view.emit('onSettingsUpdate', { mode: 'floating' })
  island.dispatch('pointerdown', { button: 0, pointerId: 2, clientX: 200, clientY: 25, target: view.node('playBtn') })
  assert.equal(island.hasPointerCapture(2), false)
  island.dispatch('pointerdown', { button: 0, pointerId: 3, clientX: 200, clientY: 25, target })
  await island.dispatch('pointermove', { pointerId: 3, clientX: 206, clientY: 25 })
  assert.equal(view.calls.some(call => call.name === 'beginDrag'), false)
  await island.dispatch('pointermove', { pointerId: 3, clientX: 207, clientY: 25 })
  assert.equal(view.calls.filter(call => call.name === 'beginDrag').length, 1)
  assert.deepEqual(view.calls.find(call => call.name === 'beginDrag').args, [])
  assert.deepEqual(view.calls.find(call => call.name === 'drag').args, [])
  view.window.dispatch('mouseleave')
  assert.equal(view.calls.filter(call => call.name === 'setInteractive').at(-1).args[0], true)
  await island.dispatch('pointerup', { pointerId: 3 })
  assert.equal(island.hasPointerCapture(3), false)
  assert.equal(view.calls.filter(call => call.name === 'endDrag').length, 1)
  assert.deepEqual(view.calls.at(-1), { name: 'setInteractive', args: [false] })
  target.click()
  assert.equal(island.classList.contains('expanded'), false)
  island.dispatch('pointerdown', { button: 0, pointerId: 4, clientX: 200, clientY: 25, target })
  island.dispatch('pointerup', { pointerId: 4 })
  target.click()
  assert.equal(island.classList.contains('expanded'), true)
  view.dispose()
})

test('drag cancellation during begin, failed position saving and unload finish the native gesture exactly once', async () => {
  let start
  const view = rendererFixture({ actions: {
    beginDrag: () => new Promise(resolve => { start = resolve }),
    endDrag: async () => ({ success: false, error: '位置保存失败，请重试。' })
  } })
  view.emit('onSettingsUpdate', { mode: 'floating' })
  const island = view.node('island')
  island.dispatch('pointerdown', { button: 0, pointerId: 7, clientX: 200, clientY: 25 })
  const moving = island.dispatch('pointermove', { pointerId: 7, clientX: 220, clientY: 25 })
  island.dispatch('pointercancel', { pointerId: 7 })
  start({ success: true })
  await moving
  assert.equal(view.calls.filter(call => call.name === 'drag').length, 0)
  assert.equal(view.calls.filter(call => call.name === 'endDrag').length, 1)
  assert.equal(view.notices.at(-1).message, '位置保存失败，请重试。')
  assert.equal(island.classList.contains('expanded'), false)
  island.dispatch('pointerdown', { button: 0, pointerId: 8, clientX: 200, clientY: 25 })
  const unloading = island.dispatch('pointermove', { pointerId: 8, clientX: 220, clientY: 25 })
  view.dispose()
  start({ success: true })
  await unloading
  assert.equal(view.calls.filter(call => call.name === 'endDrag').length, 2)
  assert.equal(view.timers.size, 0)
  assert.equal(view.frames.size, 0)
})
