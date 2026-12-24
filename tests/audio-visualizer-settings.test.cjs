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
    createElement: node, createText: value => node('text', value), createComment: () => node('comment'),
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
    visualizerModeLabel: (await import('../electron/audioVisualizerPlot.mjs')).visualizerModeLabel,
    getComputedStyle: () => ({ color: '#222', fontFamily: 'Test', getPropertyValue: name => colors[name.slice('--color-'.length)] }),
    createAudioVisualizerPlot: (_canvas, readColors) => ({
      render: (mode, frame, sensitivity) => plots.push({ mode, frame, sensitivity, colors: readColors() }),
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
    button: label => nodes(root).find(item => item.type === 'button' && text(item) === label),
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
