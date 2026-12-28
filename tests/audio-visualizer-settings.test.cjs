const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vue = require('vue')
const { parse, compileScript } = require('@vue/compiler-sfc')
const { normalizeAudioVisualizer } = require('../electron/audioVisualizerConfig.cjs')
const { registerAppNotice } = require('./helpers/noticeHarness.cjs')
const { loadAnimatedSlider } = require('./helpers/animatedSliderHarness.cjs')

const filename = path.join(__dirname, '../src/components/common/AudioVisualizerSettings.vue')
const { descriptor } = parse(fs.readFileSync(filename, 'utf8'), { filename })
const compiled = compileScript(descriptor, { id: 'visualizer-settings-test', inlineTemplate: true,
  templateOptions: { compilerOptions: { hoistStatic: false } } }).content
  .replace(/^import\s*\{([^}]+)\}\s*from\s*['"]vue['"]\s*;?\s*$/gm, (_match, names) => `const { ${names.replace(/\bas\b/g, ':')} } = Vue`)
  .replace(/^import\b[^\n]*$/gm, '').replace('export default', 'return')
const flush = async () => { await new Promise(resolve => setImmediate(resolve)); await vue.nextTick() }

/** Mount the panel with real slider events and capture its IPC, observer and canvas boundaries. */
async function mount(t, save = async () => {}, floating = false) {
  const writes = [], previews = [], plots = [], released = []
  let suspensions = 0
  const active = vue.ref(true), panel = vue.ref(null)
  let state = { revision: 1, preferences: normalizeAudioVisualizer(), capabilities: { floating } }
  const events = {}
  const publish = patch => {
    state = { ...state, revision: state.revision + 1, preferences: { ...state.preferences, ...patch } }
    events.state(state)
    return state
  }
  const api = {
    getState: async () => state,
    async setPreferences(patch) { writes.push(patch); await save(); return publish(patch) },
    setPreviewActive: value => previews.push(value),
    onState(fn) { events.state = fn; return () => released.push('state') },
    onFrame(fn) { events.frame = fn; return () => released.push('frame') }
  }
  const observer = key => class {
    constructor(fn) { events[key] = fn }
    observe() {}
    disconnect() { released.push(key) }
  }
  const node = (type, text = '') => ({ type, text, props: {}, children: [], parent: null })
  const renderer = vue.createRenderer({
    createElement: type => node(type), createText: value => node('text', value), createComment: () => node('comment'),
    setText(item, text) { item.text = text }, setElementText(item, text) { item.text = text; item.children = [] },
    patchProp(item, key, _old, value) { item.props[key] = value },
    insert(item, parent, anchor) {
      if (item.parent) item.parent.children = item.parent.children.filter(child => child !== item)
      item.parent = parent
      const index = parent.children.indexOf(anchor)
      parent.children.splice(index < 0 ? parent.children.length : index, 0, item)
    },
    remove(item) { if (item.parent) item.parent.children = item.parent.children.filter(child => child !== item) },
    parentNode: item => item.parent, nextSibling: item => item.parent?.children[item.parent.children.indexOf(item) + 1]
  })
  const root = node('root')
  const app = renderer.createApp({ render: () => vue.h(Panel, { active: active.value, ref: panel }) })
  registerAppNotice(app)
  const colors = { primary: ' #d97435 ', border: '#cccccc', error: '#b00', 'text-secondary': '#666' }
  const imports = {
    Vue: vue, window: { electronAPI: { audioVisualizer: api } }, document: { documentElement: {} }, logger: { warn() {} },
    AnimatedSlider: loadAnimatedSlider(), AppNotice: app.component('AppNotice'),
    AnimatedDetails: { render() { return vue.h('details', this.$slots.default()) } }, AnimatedSelect: { render() { return null } },
    MutationObserver: observer('theme'), IntersectionObserver: observer('viewport'),
    ...await import('../electron/audioVisualizerPlot.mjs'),
    getComputedStyle: () => ({ color: '#222', fontFamily: 'Test', getPropertyValue: name => colors[name.slice('--color-'.length)] }),
    createAudioVisualizerPlot: (_canvas, readColors) => ({
      render: (mode, frame, sensitivity, options) => plots.push({ mode, frame, sensitivity, options, colors: readColors() }),
      suspend() { suspensions++ },
      dispose: () => released.push('plot')
    })
  }
  const Panel = new Function(...Object.keys(imports), compiled)(...Object.values(imports))
  app.mount(root)
  const unmount = () => { if (panel.value) app.unmount() }
  t.after(unmount)
  await flush()
  const nodes = item => [item, ...item.children.flatMap(nodes)]
  const text = item => item.text + item.children.map(text).join('')
  const slider = key => nodes(root).find(item => item.props.id === 'visualizer-' + key).props
  return { active, panel, events, unmount, publish, writes, plots, previews, released, colors, slider,
    get suspensions() { return suspensions },
    get canvas() { return nodes(root).find(item => item.type === 'canvas').props },
    selectMode: mode => nodes(root).find(item => item.props.name === 'audio-visualizer-mode' && item.props.value === mode).props.onChange(),
    button: label => nodes(root).find(item => item.type === 'button' && text(item).trim() === label),
    edit: (key, value) => slider(key).onInput({ target: { value: String(value) } }) }
}

test('a failed save preserves only edited fields across broadcasts and blocks leaving until retry', async t => {
  let fail = true
  const ui = await mount(t, async () => { if (fail) throw new Error('disk busy') }, true)
  ui.edit('sensitivity', 9)
  await ui.slider('sensitivity').onChange()
  ui.publish({ sensitivity: -3, smoothing: 0.8 })
  ui.active.value = false
  await flush()
  assert.equal(await ui.panel.value.flushPending(), false)
  assert.deepEqual(ui.writes, [{ sensitivity: 9 }])
  ui.active.value = true
  await flush()
  assert.equal(ui.slider('sensitivity').value, 9)
  assert.equal(ui.slider('smoothing').value, 0.8)
  assert.equal(ui.button('打开悬浮窗').props.disabled, true)
  assert.equal(ui.button('重置位置').props.disabled, true)
  fail = false
  await ui.button('重试保存').props.onClick()
  await flush()
  assert.deepEqual(ui.writes, [{ sensitivity: 9 }, { sensitivity: 9 }])
  assert.equal(ui.button('重试保存'), undefined)
  assert.equal(ui.button('打开悬浮窗').props.disabled, false)
  assert.equal(ui.button('重置位置').props.disabled, false)
  assert.equal(await ui.panel.value.flushPending(), true)
})

test('leaving mid-gesture saves the latest value once and waits for the in-flight write', async t => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  const ui = await mount(t, () => gate)
  ui.edit('smoothing', 0.2)
  ui.edit('smoothing', 0.4)
  let done = false
  const leave = ui.panel.value.flushPending().then(saved => { done = saved })
  const concurrent = ui.panel.value.flushPending()
  await flush()
  assert.equal(done, false)
  assert.deepEqual(ui.writes, [{ smoothing: 0.4 }])
  release()
  await leave
  assert.equal(done, true)
  assert.equal(await concurrent, true)
  assert.equal(ui.writes.length, 1)
})

test('preview follows category and viewport visibility, repaints with computed theme colors and drops stale frames', async t => {
  const ui = await mount(t)
  assert.equal(ui.button('打开悬浮窗'), undefined)
  assert.equal(ui.plots.length, 0)
  ui.events.viewport([{ isIntersecting: true }])
  const frame = { revision: 1, mode: 'spectrum', bands: [-12, -4] }
  ui.events.frame(frame)
  assert.deepEqual(ui.plots.at(-1).colors, { text: '#222', muted: '#666', grid: '#cccccc', accent: '#d97435', error: '#b00', fontFamily: 'Test' })
  ui.colors.primary = '#27a'
  ui.events.theme()
  assert.equal(ui.plots.at(-1).colors.accent, '#27a')
  assert.equal(ui.plots.at(-1).frame, frame)
  ui.active.value = false
  await flush()
  const count = ui.plots.length
  ui.events.frame(frame)
  ui.events.theme()
  assert.equal(ui.plots.length, count)
  ui.active.value = true
  await flush()
  assert.equal(ui.plots.at(-1).frame, null)
  ui.publish({ sensitivity: 3 })
  ui.events.frame(frame)
  assert.equal(ui.plots.at(-1).frame, null)
  ui.events.viewport([{ isIntersecting: false }])
  ui.events.frame({ ...frame, revision: 2 })
  assert.equal(ui.plots.at(-1).frame, null)
  assert.deepEqual(ui.previews, [true, false, true, false])
  ui.unmount()
  assert.deepEqual(ui.released.sort(), ['frame', 'plot', 'state', 'theme', 'viewport'])
})

function spectrumFrame(peakIndex = 40, revision = 1) {
  const bands = Array(96).fill(-60)
  bands[peakIndex] = -12
  return { mode: 'spectrum', revision, maximumHz: 20000, bands }
}

test('freezing preserves the preview while new frames arrive and resumes immediately at the latest frame', async t => {
  const ui = await mount(t)
  ui.events.viewport([{ isIntersecting: true }])
  assert.equal(ui.button('定格').props.disabled, true)
  const first = spectrumFrame()
  ui.events.frame(first)
  await flush()
  assert.equal(ui.button('定格').props.disabled, false)
  ui.button('定格').props.onClick()
  await flush()
  const count = ui.plots.length
  const latest = spectrumFrame(80)
  ui.events.frame(spectrumFrame(10))
  ui.events.frame(latest)
  assert.equal(ui.plots.length, count)
  ui.events.theme()
  assert.equal(ui.plots.at(-1).frame, first)
  assert.equal(ui.canvas['aria-valuenow'], 41)
  ui.button('继续').props.onClick()
  await flush()
  assert.equal(ui.plots.at(-1).frame, latest)
  assert.equal(ui.canvas['aria-valuenow'], 81)
  assert.deepEqual(ui.previews, [true])
  assert.deepEqual(ui.writes, [])
})

test('hiding the preview, clearing playback and changing modes discard frozen frames', async t => {
  const ui = await mount(t)
  ui.events.viewport([{ isIntersecting: true }])
  const freeze = async frame => {
    ui.events.frame(frame)
    await flush()
    ui.button('定格').props.onClick()
    await flush()
    assert.equal(ui.button('继续').props['aria-pressed'], true)
  }
  await freeze(spectrumFrame())
  const before = ui.suspensions
  ui.events.viewport([{ isIntersecting: false }])
  assert.equal(ui.suspensions, before + 1)
  ui.events.viewport([{ isIntersecting: true }])
  await flush()
  assert.equal(ui.button('定格').props.disabled, true)
  assert.equal(ui.plots.at(-1).frame, null)

  await freeze(spectrumFrame())
  // clearPlayback broadcasts a new revision without changing any preferences.
  const { revision } = ui.publish({})
  ui.events.frame(spectrumFrame())
  await flush()
  assert.equal(ui.button('定格').props.disabled, true)
  assert.equal(ui.canvas.role, 'img')
  assert.equal(ui.plots.at(-1).frame, null)

  await freeze(spectrumFrame(10, revision))
  await ui.selectMode('level')
  await flush()
  assert.equal(ui.button('定格').props.disabled, true)
  assert.equal(ui.plots.at(-1).mode, 'level')
  assert.equal(ui.plots.at(-1).frame, null)
  assert.deepEqual(ui.writes, [{ mode: 'level' }])
})

test('saving display adjustments preserves the frozen view and rejects older audio on resume', async t => {
  const ui = await mount(t)
  ui.events.viewport([{ isIntersecting: true }])
  const first = spectrumFrame()
  ui.events.frame(first)
  await flush()
  ui.button('定格').props.onClick()
  ui.edit('sensitivity', 12)
  await ui.slider('sensitivity').onChange()
  await flush()
  assert.equal(ui.button('继续').props['aria-pressed'], true)
  assert.equal(ui.plots.at(-1).frame, first)
  assert.equal(ui.plots.at(-1).sensitivity, 12)
  const next = spectrumFrame(51, 2)
  ui.events.frame(next)
  ui.events.frame(first)
  ui.button('继续').props.onClick()
  assert.equal(ui.plots.at(-1).frame, next)
})

test('keyboard spectrum inspection and peak hold only affect the local plot', async t => {
  const ui = await mount(t)
  ui.events.viewport([{ isIntersecting: true }])
  ui.events.frame(spectrumFrame())
  await flush()
  assert.equal(ui.canvas.role, 'slider')
  assert.equal(ui.canvas['aria-valuemax'], 96)
  assert.equal(ui.canvas['aria-valuenow'], 41)
  const inspect = async (key, index) => {
    let prevented = false
    ui.canvas.onKeydown({ key, preventDefault() { prevented = true } })
    await flush()
    if (key !== 'Escape') assert.equal(prevented, true)
    assert.equal(ui.plots.at(-1).options.probe, index)
    assert.equal(ui.canvas['aria-valuenow'], (index ?? 40) + 1)
  }
  await inspect('ArrowRight', 41)
  await inspect('Home', 0)
  await inspect('ArrowLeft', 0)
  await inspect('End', 95)
  await inspect('ArrowRight', 95)
  await inspect('Escape', null)
  for (const enabled of [false, true]) {
    ui.button('峰值保持').props.onClick()
    await flush()
    assert.equal(ui.button('峰值保持').props['aria-pressed'], enabled)
    assert.equal(ui.plots.at(-1).options.hold, enabled)
  }
  assert.deepEqual(ui.writes, [])
  assert.deepEqual(ui.previews, [true])
})
