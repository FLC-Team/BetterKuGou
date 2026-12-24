const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vue = require('vue')
const { parse, compileScript } = require('@vue/compiler-sfc')
const { getBuiltinEffect } = require('../electron/builtinAudioEffects.cjs')
const { registerAppNotice } = require('./helpers/noticeHarness.cjs')

function mount(t, builtin, save, api = {}) {
  const filename = path.join(__dirname, '../src/components/common/BuiltinEffectEditor.vue')
  const descriptor = parse(fs.readFileSync(filename, 'utf8'), { filename }).descriptor
  const compiled = compileScript(descriptor, { id: 'builtin-editor-test', inlineTemplate: true,
    templateOptions: { compilerOptions: { hoistStatic: false } } }).content
    .replace(/^import\s*\{([^}]+)\}\s*from\s*['"]vue['"]\s*;?\s*$/gm, (_match, names) => `const { ${names.replace(/\bas\b/g, ':')} } = Vue`)
    .replace(/^import\b[^\n]*$/gm, '').replace('export default', 'return')
  const Slider = { props: ['modelValue'], emits: ['update:modelValue'], setup(props, { emit }) {
    return () => vue.h('input', { type: 'range', value: props.modelValue, onInput: value => emit('update:modelValue', value) })
  } }
  const Graph = { props: ['spectrum', 'bands'], emits: ['drag'], setup: (props, { emit }) => () => vue.h('eq-graph', {
    frame: props.spectrum, bands: props.bands, onDrag: value => emit('drag', value)
  }) }
  const Faders = { props: ['bands'], emits: ['gain', 'commit'], setup: (props, { emit }) => () => vue.h('eq-faders', {
    bands: props.bands, onGain: value => emit('gain', value), onCommit: () => emit('commit')
  }) }
  const Reverb = { props: ['parameters'], emits: ['edit'], setup: (props, { emit }) => () => vue.h('input', {
    type: 'range', id: 'builtin-range-wet', value: props.parameters.wet,
    onInput: value => emit('edit', { key: 'wet', value, preview: true })
  }) }
  const Select = { props: ['modelValue', 'options'], emits: ['update:modelValue'], setup(props, { emit }) {
    return () => vue.h('select', { value: props.modelValue, onChange: event => emit('update:modelValue', event.target.value) },
      props.options.map(option => vue.h('option', { value: option.value }, option.label)))
  } }
  const Editor = new Function('Vue', 'window', 'AnimatedSelect', 'AnimatedSlider', 'BuiltinEqGraph', 'BuiltinEqFaders', 'BuiltinReverbPanel', 'logger', compiled)(vue,
    { electronAPI: { audioEffects: api } }, Select, Slider, Graph, Faders, Reverb, { warn() {} })
  const node = (type, text = '') => ({ type, text, props: {}, children: [], parent: null })
  const renderer = vue.createRenderer({
    createElement: node, createText: value => node('text', value), createComment: () => node('comment'),
    setText: (item, text) => { item.text = text }, setElementText: (item, text) => { item.text = text; item.children = [] },
    patchProp(item, key, _previous, value) { item.props[key] = value },
    insert(item, parent, anchor) {
      if (item.parent) item.parent.children = item.parent.children.filter(child => child !== item)
      item.parent = parent
      const index = parent.children.indexOf(anchor)
      if (index < 0) parent.children.push(item)
      else parent.children.splice(index, 0, item)
    },
    remove(item) { if (item.parent) item.parent.children = item.parent.children.filter(child => child !== item) },
    parentNode: item => item.parent, nextSibling: item => item.parent?.children[item.parent.children.indexOf(item) + 1]
  })
  const plugin = getBuiltinEffect(`builtin.${builtin}`)
  const instance = { builtin, instanceId: 'test-instance', parameters: plugin.defaultParameters }
  const state = vue.reactive({ active: true, audioActive: true, closed: false })
  const root = node('root')
  const editor = vue.ref(null)
  const app = renderer.createApp({ render: () => vue.h(Editor, { ref: editor, instance, plugin, active: state.active, audioActive: state.audioActive,
    saveParameters: save, onClose: () => { state.closed = true } }) })
  registerAppNotice(app)
  app.mount(root)
  let mounted = true
  const unmount = () => { if (mounted) { mounted = false; app.unmount() } }
  t.after(unmount)
  const nodes = item => [item, ...item.children.flatMap(nodes)]
  const text = item => item.text + item.children.map(text).join('')
  const find = predicate => nodes(root).find(predicate)
  return { find, flushPending: () => editor.value.flushPending(), text: () => text(root), state, unmount, slider: key => find(item => item.props.id === `builtin-range-${key}`),
    button: label => find(item => item.type === 'button' && text(item) === label) }
}

const flush = async () => { await new Promise(resolve => setImmediate(resolve)); await vue.nextTick() }

test('rapid slider previews cannot overtake a final write and factory presets apply as a whole', async t => {
  const calls = []
  let releasePreview
  const waiting = new Promise(resolve => { releasePreview = resolve })
  const editor = mount(t, 'delay', async (id, parameters, preview) => {
    calls.push({ id, parameters, preview })
    if (calls.length === 1) await waiting
    return parameters
  })
  const slider = editor.slider('time')
  slider.props.onInput(370)
  slider.props.onInput(410)
  slider.props.onChange()
  await flush()
  assert.deepEqual(calls.map(({ parameters, preview }) => [parameters.time, preview]), [[370, true]])
  releasePreview()
  await flush()
  assert.deepEqual(calls.map(({ parameters, preview }) => [parameters.time, preview]), [[370, true], [410, false]])
  editor.find(node => node.type === 'select').props.onChange({ target: { value: 'slap' } })
  await flush()
  assert.deepEqual(calls.at(-1), { id: 'test-instance', parameters: getBuiltinEffect('builtin.delay').presets[0].parameters, preview: false })
})

test('failed saves keep the draft and retrying finishes the pending close', async t => {
  let failure = true
  const editor = mount(t, 'reverb', async (_id, parameters, preview) => {
    if (!preview && failure) throw new Error('磁盘写入失败')
    return parameters
  })
  editor.slider('wet').props.onInput(47)
  editor.button('完成').props.onClick()
  await flush()
  assert.equal(editor.slider('wet').props.value, 47)
  assert.equal(editor.state.closed, false)
  assert.match(editor.text(), /磁盘写入失败/)
  failure = false
  await editor.button('重试保存').props.onClick()
  await flush()
  assert.equal(editor.state.closed, true)
})

test('leaving the editor drains the final edit after a pending preview', async t => {
  const calls = []
  let release
  const previewPending = new Promise(resolve => { release = resolve })
  const editor = mount(t, 'reverb', async (_id, parameters, preview) => {
    calls.push([parameters.wet, preview])
    if (preview) await previewPending
    return parameters
  })
  editor.slider('wet').props.onInput(42)
  editor.slider('wet').props.onInput(51)
  editor.unmount()
  assert.deepEqual(calls, [[42, true]])
  release()
  await flush()
  assert.deepEqual(calls, [[42, true], [51, false]])
})

test('EQ caps nodes, allows editing filter types and drops stale or hidden spectrum frames', async t => {
  let listener
  let unsubscribeCount = 0
  let subscriptionId = 0
  let latestParameters
  const calls = []
  const editor = mount(t, 'eq', async (_id, parameters) => { latestParameters = parameters; return parameters }, {
    async setBuiltinSpectrum(id) { calls.push(id); return { subscriptionId: ++subscriptionId } },
    onBuiltinSpectrum(callback) { listener = callback; return () => { unsubscribeCount++ } }
  })
  await flush()
  const defaultBands = getBuiltinEffect('builtin.eq').defaultParameters.bands
  assert.equal(defaultBands.length, 7)
  for (let i = defaultBands.length; i < 20; i++) {
    editor.button('添加频段').props.onClick()
    await flush()
  }
  assert.equal(latestParameters.bands.length, 20)
  assert.equal(editor.button('添加频段').props.disabled, true)
  editor.find(node => node.type === 'select' && node.children.some(option => option.props.value === 'lowCut'))
    .props.onChange({ target: { value: 'lowCut' } })
  await flush()
  assert.equal(latestParameters.bands[19].type, 'lowCut')

  const frame = { subscriptionId: 1, generation: 2, instanceId: 'test-instance', sampleRate: 48000 }
  listener(frame)
  listener({ ...frame, generation: 1 })
  await flush()
  assert.equal(editor.find(node => node.type === 'eq-graph').props.frame, frame)
  editor.state.active = false
  await flush()
  listener({ ...frame, generation: 3 })
  assert.equal(editor.find(node => node.type === 'eq-graph').props.frame, null)
  assert.equal(unsubscribeCount, 1)
  assert.deepEqual(calls, ['test-instance', null])
})

test('EQ faders and graph share one draft and serialize the final gesture', async t => {
  const saves = []
  const editor = mount(t, 'eq', async (_id, parameters, preview) => { saves.push({ parameters, preview }); return parameters })
  const graph = () => editor.find(node => node.type === 'eq-graph')
  const faders = () => editor.find(node => node.type === 'eq-faders')
  const id = faders().props.bands[0].id
  faders().props.onGain({ id, value: 6 })
  faders().props.onCommit()
  await flush()
  assert.equal(graph().props.bands[0].gain, 6)
  assert.deepEqual(saves.map(save => [save.parameters.bands[0].gain, save.preview]), [[6, true], [6, false]])
  graph().props.onDrag({ id, frequency: 240, gain: -3, preview: false })
  await flush()
  assert.equal(faders().props.bands[0].gain, -3)
  assert.equal(faders().props.bands[0].frequency, 240)
  assert.ok(faders().props.bands.slice(1).every(band => band.gain === 0))
})

test('response graph agrees with bell gain, output gain and Butterworth cutoff', async () => {
  const { equalizerSections, equalizerDecibels } = await import('../src/components/common/builtinEqResponse.mjs')
  const sampleRate = 48000
  const flat = getBuiltinEffect('builtin.eq').defaultParameters
  const flatSections = equalizerSections(flat.bands, sampleRate)
  for (const frequency of [20, 60, 500, 2200, 12000, 20000]) {
    assert.ok(Math.abs(equalizerDecibels(flatSections, frequency, sampleRate, flat.outputGain)) < 0.001)
  }
  const bell = { enabled: true, type: 'bell', frequency: 1200, gain: 9, q: 2 }
  assert.ok(Math.abs(equalizerDecibels(equalizerSections([bell], sampleRate), 1200, sampleRate, -3) - 6) < 0.001)
  assert.equal(equalizerDecibels(equalizerSections([{ ...bell, enabled: false }], sampleRate), 1200, sampleRate, -3), -3)
  for (const slope of [12, 24, 36, 48]) {
    const cut = { enabled: true, type: 'lowCut', frequency: 1000, slope }
    const sections = equalizerSections([cut], sampleRate)
    assert.ok(Math.abs(equalizerDecibels(sections, 1000, sampleRate, 0) - 10 * Math.log10(0.5)) < 0.001)
  }
})

test('leaving settings waits for a final write and keeps a failed draft available for retry', async t => {
  let release
  const blocked = new Promise(resolve => { release = resolve })
  let fail = true
  const writes = []
  const editor = mount(t, 'delay', async (_id, parameters, preview) => {
    if (preview) return blocked
    writes.push(parameters.time)
    if (fail) throw new Error('storage unavailable')
    return parameters
  })
  editor.slider('time').props.onInput(800)
  const leaving = editor.flushPending()
  assert.deepEqual(writes, [])
  release()
  assert.equal(await leaving, false)
  assert.equal(await editor.flushPending(), false)
  assert.deepEqual(writes, [800])
  assert.equal(editor.slider('time').props.value, 800)
  fail = false
  await editor.button('重试保存').props.onClick()
  assert.equal(await editor.flushPending(), true)
  assert.deepEqual(writes, [800, 800])
})

test('the plotted response captures high-Q peaks and valleys at their actual logarithmic positions', async () => {
  const { equalizerResponse } = await import('../src/components/common/builtinEqResponse.mjs')
  for (const frequency of [2000, 18000]) for (const gain of [12, -12]) {
    const response = equalizerResponse([{ enabled: true, type: 'bell', frequency, gain, q: 30 }], 48000, 0)
    const x = Math.log(frequency / 10) / Math.log(2280)
    assert.ok(response.some(point => Math.abs(point.x - x) < 1e-9 && Math.abs(point.db - gain) < 0.01))
    assert.ok(response.every((point, index) => !index || point.x >= response[index - 1].x))
  }
})
