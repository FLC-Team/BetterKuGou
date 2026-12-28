const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const test = require('node:test')
const vue = require('vue')
const { registerAppNotice } = require('./helpers/noticeHarness.cjs')
const { loadAnimatedSlider } = require('./helpers/animatedSliderHarness.cjs')
const { parse, compileTemplate } = require('@vue/compiler-sfc')

const root = path.resolve(__dirname, '..')
const filename = path.join(root, 'src/components/player/VolumeControl.vue')
const { descriptor } = parse(fs.readFileSync(filename, 'utf8'), { filename })

/** Mount the production template with native input events, Teleport and Vue prop updates. */
function mountControl(t, overrides = {}) {
  function eventTarget() {
    const listeners = new Map()
    return {
      listeners,
      addEventListener(name, callback) {
        if (!listeners.has(name)) listeners.set(name, new Set())
        listeners.get(name).add(callback)
      },
      removeEventListener(name, callback) { listeners.get(name)?.delete(callback) },
      dispatch(name, detail = {}) { for (const callback of [...(listeners.get(name) || [])]) callback(detail) }
    }
  }
  const document = { ...eventTarget(), activeElement: null }
  const window = { ...eventTarget(), innerWidth: 1280, innerHeight: 800 }
  const previousDocument = global.document
  global.document = document
  function node(type, text = '') {
    return {
      ...eventTarget(), type, tagName: type.toUpperCase(), text, props: {}, children: [], parent: null, value: '', isConnected: true,
      contains(other) { for (let item = other; item; item = item.parent) if (item === this) return true; return false },
      focus() { document.activeElement = this }, select() { this.selected = true },
      setPointerCapture(id) { this.capturedPointer = id },
      hasPointerCapture(id) { return this.capturedPointer === id },
      releasePointerCapture() { this.capturedPointer = null },
      setAttribute(name, value) { this.props[name] = value },
      removeAttribute(name) { delete this.props[name] },
      getBoundingClientRect() {
        return type === 'form' ? { width: 220, height: 130 } : { top: 742, bottom: 772, left: 1110, right: 1272 }
      }
    }
  }
  const body = node('body')
  document.body = body
  const sandbox = vm.createContext({ module: { exports: {} }, document, window, AnimatedSlider: loadAnimatedSlider(),
    sound0Icon: 'mute.svg', sound1Icon: 'low.svg', sound2Icon: 'medium.svg', sound3Icon: 'high.svg' })
  vm.runInContext(fs.readFileSync(path.join(root, 'electron/volumeControl.mjs'), 'utf8').replace(/^export /gm, ''), sandbox)
  vm.runInContext(fs.readFileSync(path.join(root, 'src/utils/contextMenuManager.js'), 'utf8')
    .replace('export default new ContextMenuManager()', 'globalThis.contextMenuManager = new ContextMenuManager()'), sandbox)
  vm.runInContext(descriptor.script.content.replace(/^import[^\n]*\n/gm, '')
    .replace('export default', 'module.exports ='), sandbox)
  const compiled = compileTemplate({ source: descriptor.template.content, filename, id: 'volume-control',
    compilerOptions: { mode: 'function', hoistStatic: false } })
  assert.deepEqual(compiled.errors, [])
  const transition = { inheritAttrs: false, setup(_props, { slots }) { return () => slots.default?.() } }
  const component = { ...sandbox.module.exports,
    render: new Function('Vue', compiled.code)({ ...vue, Transition: transition }) }
  const renderer = vue.createRenderer({
    createElement: node, createText: text => node('text', text), createComment: text => node('comment', text),
    setText: (item, text) => { item.text = text },
    setElementText: (item, text) => { item.text = text; item.children = [] },
    patchProp: (item, key, _old, value) => { item.props[key] = value; if (key === 'value') item.value = value },
    insert(item, parent, anchor) {
      if (item.parent) item.parent.children.splice(item.parent.children.indexOf(item), 1)
      item.parent = parent
      const index = anchor ? parent.children.indexOf(anchor) : -1
      parent.children.splice(index < 0 ? parent.children.length : index, 0, item)
    },
    remove(item) { item.parent?.children.splice(item.parent.children.indexOf(item), 1); item.parent = null },
    parentNode: item => item.parent,
    nextSibling: item => item.parent?.children[item.parent.children.indexOf(item) + 1] || null,
    querySelector: selector => selector === 'body' ? body : null
  })
  const state = vue.reactive({ volume: 65, isMuted: false, variant: 'player', active: true, ...overrides })
  const changes = []
  let toggles = 0
  let control
  const app = renderer.createApp({ render: () => vue.h(component, { ...state, ref: value => { control = value },
    onChange: value => { changes.push(value); state.volume = value; state.isMuted = value === 0 },
    onToggleMute: () => { toggles++; state.isMuted = !state.isMuted }
  }) })
  const container = node('root')
  const notices = registerAppNotice(app)
  app.mount(container)
  let mounted = true
  const unmount = () => { if (mounted) { app.unmount(); mounted = false } }
  t.after(() => { unmount(); global.document = previousDocument })
  const all = () => {
    const visit = item => [item, ...item.children.flatMap(visit)]
    return [...visit(container), ...visit(body)]
  }
  const find = predicate => all().find(predicate)
  const byClass = name => find(item => String(item.props.class || '').split(' ').includes(name))
  const input = () => find(item => item.props['aria-label'] === '音量百分比')
  return { state, changes, document, window, body, container, node, find, byClass, input, all, notices,
    get control() { return control }, get toggles() { return toggles }, unmount,
    menuManager: sandbox.contextMenuManager }
}

function dispatch(target, name, values = {}) {
  const event = { target, currentTarget: target, stopped: false, prevented: false,
    stopPropagation() { this.stopped = true }, preventDefault() { this.prevented = true }, ...values }
  target.dispatch(name, event)
  for (const handler of [].concat(target.props['on' + name[0].toUpperCase() + name.slice(1)] || [])) handler(event)
  return event
}

/** Use pointer timestamps to make speed comparisons independent of the test runner clock. */
function beginTimedDrag(fixture) {
  const pointer = { pointerId: 4, pointerType: 'mouse', button: 0, buttons: 1, isPrimary: true,
    clientX: 12, clientY: 100, timeStamp: 1000 }
  dispatch(fixture.byClass('volume-button'), 'pointerdown', pointer)
  return (distanceUp, elapsed) => fixture.window.dispatch('pointermove', {
    ...pointer, clientY: pointer.clientY - distanceUp, timeStamp: pointer.timeStamp + elapsed
  })
}

test('drag speed controls vertical sensitivity independently of the number of pointer events', async t => {
  const fixture = mountControl(t, { volume: 50 })
  for (const steps of [1, 4, 20]) {
    for (const [elapsed, expected] of [[200, 54], [50, 60], [20, 70]]) {
      fixture.state.volume = 50
      await vue.nextTick()
      const move = beginTimedDrag(fixture)
      for (let i = 1; i <= steps; i++) move(20 * i / steps, elapsed * i / steps)
      assert.equal(fixture.state.volume, expected, `20px in ${elapsed}ms over ${steps} events`)
      fixture.window.dispatch('pointerup', { pointerId: 4 })
    }
  }
})

test('speaker dragging smooths speed changes and stops exactly when vertical movement stops', t => {
  const fixture = mountControl(t, { volume: 50 })
  const move = beginTimedDrag(fixture)
  move(8, 8)
  move(12, 48)
  move(17, 548)
  assert.deepEqual(fixture.changes, [58, 60, 61])
  move(17, 556)
  move(17, 1100)
  assert.deepEqual(fixture.changes, [58, 60, 61])
})

test('fast lyric speaker drags discard overshoot and speed when reversing at either limit', t => {
  const fixture = mountControl(t, { variant: 'lyric', volume: 50 })
  const move = beginTimedDrag(fixture)
  move(120, 120)
  move(115, 170)
  move(-100, 370)
  move(-95, 420)
  assert.deepEqual(fixture.changes, [100, 99, 0, 1])
})

test('duplicate pointer timestamps fall back to fixed sensitivity and recover on the next sample', t => {
  const fixture = mountControl(t, { volume: 50 })
  const move = beginTimedDrag(fixture)
  move(10, 10)
  move(20, 10)
  move(25, 60)
  assert.deepEqual(fixture.changes, [60, 65, 66])
})

test('speaker dragging starts at five vertical pixels and leaves ordinary clicks available', async t => {
  const fixture = mountControl(t, { variant: 'lyric' })
  const button = fixture.byClass('volume-button')
  const pointer = { pointerId: 1, pointerType: 'mouse', button: 0, buttons: 1, isPrimary: true,
    clientX: 12, clientY: 100 }

  dispatch(button, 'pointerdown', { ...pointer, timeStamp: 1000 })
  fixture.window.dispatch('pointermove', { ...pointer, clientX: 200, clientY: 96, timeStamp: 1500 })
  assert.equal(button.capturedPointer, undefined)
  assert.deepEqual(fixture.changes, [])
  fixture.window.dispatch('pointerup', pointer)
  dispatch(button, 'click', { detail: 1 })
  assert.equal(fixture.toggles, 1)

  dispatch(button, 'pointerdown', pointer)
  fixture.window.dispatch('pointermove', { ...pointer, clientY: 95 })
  assert.equal(button.capturedPointer, 1)
  fixture.window.dispatch('pointermove', { ...pointer, clientX: 200, clientY: 84 })
  fixture.window.dispatch('pointermove', { ...pointer, clientY: -50 })
  fixture.window.dispatch('pointermove', { ...pointer, clientY: -30 })
  fixture.window.dispatch('pointermove', { ...pointer, clientY: 220 })
  fixture.window.dispatch('pointermove', { ...pointer, clientY: 204 })
  assert.deepEqual(fixture.changes, [68, 73, 100, 90, 0, 8])
  fixture.window.dispatch('pointerup', pointer)
  assert.equal(button.capturedPointer, null)
  dispatch(button, 'click', { detail: 1 })
  assert.equal(fixture.toggles, 1)
  await vue.nextTick()
  assert.equal(fixture.byClass('volume-slider').props.value, 8)

  dispatch(button, 'pointerdown', pointer)
  fixture.window.dispatch('pointerup', pointer)
  dispatch(button, 'click', { detail: 1 })
  dispatch(button, 'click', { detail: 0 })
  assert.equal(fixture.toggles, 3)
  assert.equal(button.capturedPointer, null)
})

test('focus loss, pointer cancellation, deactivation and unmount release volume dragging', async t => {
  const fixture = mountControl(t, { volume: 100 })
  const button = fixture.byClass('volume-button')
  const pointer = { pointerId: 5, pointerType: 'mouse', button: 0, buttons: 1, isPrimary: true, clientX: 12, clientY: 100 }
  for (const end of [
    () => fixture.window.dispatch('blur'),
    () => fixture.window.dispatch('pointercancel', pointer),
    async () => { fixture.state.active = false; await vue.nextTick() },
    () => fixture.unmount()
  ]) {
    fixture.state.active = true
    await vue.nextTick()
    dispatch(button, 'pointerdown', pointer)
    fixture.window.dispatch('pointermove', { ...pointer, clientY: 94 })
    assert.equal(button.capturedPointer, 5)
    await end()
    assert.equal(button.capturedPointer, null)
    assert.equal(fixture.window.listeners.get('blur')?.size, 0)
    assert.equal(fixture.window.listeners.get('pointermove')?.size, 0)
    fixture.window.dispatch('pointermove', { ...pointer, clientY: 150 })
  }
  assert.deepEqual(fixture.changes, [])
})

async function openEditor(fixture, rightClick = true) {
  const event = dispatch(fixture.byClass(rightClick ? 'volume-control' : 'volume-value'), rightClick ? 'contextmenu' : 'click')
  await vue.nextTick()
  await vue.nextTick()
  return event
}

async function typeVolume(fixture, value) {
  const input = fixture.input()
  input.value = String(value)
  dispatch(input, 'input')
  await vue.nextTick()
}

test('right-click opens an isolated focused numeric editor and committing synchronizes the range', async t => {
  const fixture = mountControl(t)
  const event = await openEditor(fixture)
  assert.equal(event.prevented, true)
  assert.equal(event.stopped, true)
  assert.equal(fixture.input().value, '65')
  assert.equal(fixture.document.activeElement, fixture.input())
  assert.equal(fixture.input().selected, true)
  const editor = fixture.byClass('volume-editor')
  assert.equal(editor.props.role, 'dialog')
  assert.ok(fixture.body.contains(editor), 'the editor escapes player and lyric clipping through Teleport')
  assert.ok(parseFloat(editor.props.style.left) + 220 <= 1272)
  assert.ok(parseFloat(editor.props.style.top) + 130 <= 792)
  await typeVolume(fixture, 37)
  assert.deepEqual(fixture.changes, [], 'typing does not change audio until confirmation')
  assert.equal(dispatch(editor, 'submit').prevented, true)
  await vue.nextTick()
  assert.deepEqual(fixture.changes, [37])
  assert.equal(fixture.byClass('volume-slider').props.value, 37)
  assert.equal(fixture.byClass('volume-editor'), undefined)
  assert.equal(fixture.document.activeElement, fixture.byClass('volume-value'))
})

test('both boundaries commit while blank, nonfinite, fractional and out-of-range drafts stay editable', async t => {
  const fixture = mountControl(t, { variant: 'lyric' })
  for (const value of ['', ' ', 'bad', 'Infinity', -1, 101, 5.5]) {
    await openEditor(fixture, false)
    await typeVolume(fixture, value)
    dispatch(fixture.byClass('volume-editor'), 'submit')
    await vue.nextTick()
    assert.deepEqual(fixture.changes, [], String(value))
    assert.equal(fixture.input().props['aria-invalid'], true)
    const notification = fixture.find(item => item.type === 'article' && item.props.role === 'alert')
    assert.ok(notification, 'invalid drafts use the shared notification surface')
    assert.equal(fixture.notices.entries.length, 1)
    assert.equal(fixture.notices.entries[0].title, '音量输入')
    assert.equal(fixture.find(item => item.type === 'span' && item.text === '请输入 0–100 之间的整数')?.text, '请输入 0–100 之间的整数')
  }
  for (const value of [0, 100]) {
    await typeVolume(fixture, value)
    dispatch(fixture.byClass('volume-editor'), 'submit')
    await vue.nextTick()
    assert.equal(fixture.state.volume, value)
    assert.equal(fixture.notices.entries.length, 0, 'valid input clears its notification')
    assert.equal(fixture.byClass('volume-button').props['aria-pressed'], value === 0)
    if (value === 0) await openEditor(fixture)
  }
  assert.deepEqual(fixture.changes, [0, 100])
})

test('Escape and cancel discard drafts without bubbling into lyric close or playback shortcuts', async t => {
  const fixture = mountControl(t)
  await openEditor(fixture)
  await typeVolume(fixture, 15)
  const event = dispatch(fixture.byClass('volume-editor'), 'keydown', { key: 'Escape' })
  await vue.nextTick()
  assert.equal(event.stopped, true)
  assert.equal(event.prevented, true)
  assert.deepEqual(fixture.changes, [])
  assert.equal(fixture.state.volume, 65)
  await openEditor(fixture, false)
  await typeVolume(fixture, 25)
  dispatch(fixture.find(item => item.type === 'button' && item.text === '取消'), 'click')
  await vue.nextTick()
  assert.deepEqual(fixture.changes, [])
  assert.equal(fixture.byClass('volume-editor'), undefined)
  assert.equal(dispatch(fixture.byClass('volume-control'), 'keydown', { key: 'ArrowUp', ctrlKey: true }).stopped, false,
    'after closing, focused volume buttons must still allow the application volume shortcut')
})

test('slider, mute and external state changes use the same controlled state in lyric and player variants', async t => {
  const fixture = mountControl(t)
  const slider = fixture.byClass('volume-slider')
  slider.value = '28'
  dispatch(slider, 'input')
  await vue.nextTick()
  assert.deepEqual(fixture.changes, [28])
  dispatch(fixture.byClass('volume-button'), 'click')
  await vue.nextTick()
  assert.equal(fixture.toggles, 1)
  assert.equal(fixture.byClass('volume-value').text, '0%')
  assert.equal(fixture.byClass('volume-button').props['aria-label'], '取消静音')
  fixture.state.variant = 'lyric'
  fixture.state.volume = 83
  fixture.state.isMuted = false
  await vue.nextTick()
  assert.ok(fixture.byClass('volume-control-lyric'))
  assert.equal(fixture.byClass('volume-slider').props.value, 83)
  assert.equal(fixture.byClass('volume-value').text, '83%')
  assert.equal(fixture.byClass('volume-button').props['aria-pressed'], false)
})

test('outside focus and pointer, window changes, menu replacement and inactive state release the editor', async t => {
  const fixture = mountControl(t)
  const outside = fixture.node('button')
  const closures = [
    () => fixture.document.dispatch('pointerdown', { target: outside }),
    () => dispatch(fixture.byClass('volume-editor'), 'focusout', { relatedTarget: outside }),
    () => fixture.window.dispatch('blur'),
    () => fixture.window.dispatch('resize'),
    () => fixture.menuManager.registerMenu(() => {}),
    () => { fixture.state.active = false }
  ]
  for (const close of closures) {
    fixture.state.active = true
    await vue.nextTick()
    await openEditor(fixture)
    fixture.document.dispatch('pointerdown', { target: fixture.input() })
    assert.ok(fixture.byClass('volume-editor'), 'a click inside the teleported editor leaves it open')
    dispatch(fixture.byClass('volume-editor'), 'focusout', { relatedTarget: fixture.input() })
    assert.equal(fixture.control.editorOpen, true)
    await typeVolume(fixture, 12)
    close()
    await vue.nextTick()
    assert.equal(fixture.byClass('volume-editor'), undefined)
    assert.equal(fixture.document.listeners.get('pointerdown')?.size, 0)
    assert.equal(fixture.window.listeners.get('blur')?.size, 0)
    assert.equal(fixture.window.listeners.get('resize')?.size, 0)
    assert.deepEqual(fixture.changes, [])
  }
  await openEditor(fixture)
  assert.equal(fixture.byClass('volume-editor'), undefined, 'hidden player controls cannot reopen an editor')
})

test('opening closes the prior menu and unmount cancels pending focus without leaking listeners', async t => {
  const fixture = mountControl(t)
  let closed = 0
  fixture.menuManager.registerMenu(() => closed++)
  await openEditor(fixture)
  assert.equal(closed, 1)
  dispatch(fixture.byClass('volume-value'), 'click')
  fixture.unmount()
  await vue.nextTick()
  assert.equal(fixture.menuManager.activeMenuCloser, null)
  assert.equal(fixture.document.listeners.get('pointerdown')?.size, 0)
  assert.equal(fixture.window.listeners.get('blur')?.size, 0)
  assert.equal(fixture.window.listeners.get('resize')?.size, 0)
  assert.deepEqual(fixture.changes, [])
})
