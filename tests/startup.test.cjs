const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

function deferred() {
  let resolve
  let reject
  const promise = new Promise((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

/** Execute the real renderer entry with only Vue mounting, IPC and frame scheduling controlled. */
function startRenderer({ settings, backend, failure, browser = false, forwarded, now } = {}) {
  const calls = []
  const frames = []
  const diagnostics = []
  const component = {}
  const NotificationRoot = {}
  const AppNotice = {}
  let shell, root
  const sandbox = {
    App: component,
    NotificationRoot,
    AppNotice,
    h: (type, props, slots) => ({ type, props, slots }),
    logger: Object.fromEntries(['error', 'warn'].map(level => [level, (...args) => diagnostics.push({ level, args })])),
    initSettings() { calls.push('settings'); return settings?.promise ?? Promise.resolve() },
    createApp(value) {
      calls.push('create')
      root = value
      return {
        component(name, registered) { assert.equal(name, 'AppNotice'); assert.equal(registered, AppNotice); calls.push('register-notice') },
        mount(target) { calls.push(`mount:${target}`); shell = value.render(); assert.equal(shell.type, NotificationRoot) }
      }
    },
    requestAnimationFrame(callback) { calls.push('schedule-frame'); frames.push(callback); return frames.length },
    window: browser ? {} : {
      electronAPI: {
        getStartupFailure() { calls.push('startup-failure'); return failure?.promise ?? Promise.resolve(null) },
        waitForBackend() { calls.push('backend'); return backend?.promise ?? Promise.resolve(true) },
        notifyReady() { calls.push('ready') }
      }
    }
  }
  if (forwarded) {
    // Inspect the payload after the actual renderer logger has filtered the stack.
    sandbox.window = Object.assign(new EventTarget(), sandbox.window, { location: { href: 'file:///C:/private/dist/index.html' } })
    sandbox.window.electronAPI.writeLog = entry => forwarded.push(entry)
    sandbox.AbortController = AbortController
    sandbox.URL = URL
    sandbox.performance = { now }
    const loggerSource = fs.readFileSync(path.join(__dirname, '../src/utils/logger.js'), 'utf8')
      .replace('export const logger', 'globalThis.logger')
    vm.runInNewContext(loggerSource, sandbox)
  }
  const source = fs.readFileSync(path.join(__dirname, '../src/main.js'), 'utf8')
    .replace(/^import\b[^\n]*$/gm, '')
    .replace('void bootstrap()', 'globalThis.startupTask = bootstrap()')
  vm.runInNewContext(source, sandbox)
  return { calls, frames, diagnostics, task: sandbox.startupTask, shell: () => shell, component, window: sandbox.window, root: () => root }
}

const flush = () => new Promise(resolve => setImmediate(resolve))

for (const first of ['settings', 'backend']) {
  test(`renderer waits for both startup gates when ${first} finishes first`, async () => {
    const settings = deferred()
    const backend = deferred()
    const startup = startRenderer({ settings, backend })
    await flush()
    assert.deepEqual(startup.calls, ['startup-failure', 'settings', 'backend'], 'both independent reads start together after the startup-failure check')
    const gates = { settings, backend }
    gates[first].resolve(true)
    await flush()
    assert.deepEqual(startup.calls, ['startup-failure', 'settings', 'backend'])
    assert.equal(startup.frames.length, 0)
    gates[first === 'settings' ? 'backend' : 'settings'].resolve(true)
    await startup.task
    assert.deepEqual(startup.calls, ['startup-failure', 'settings', 'backend', 'create', 'register-notice', 'mount:#app'])
    assert.equal(startup.shell().props.startupFailure, null)
    assert.equal(startup.shell().slots.default().type, startup.component)
  })
}

test('a failed settings read still waits for backend readiness before mounting', async () => {
  const settings = deferred()
  const backend = deferred()
  const startup = startRenderer({ settings, backend })
  await flush()
  const failure = new Error('settings unavailable')
  settings.reject(failure)
  await flush()
  assert.deepEqual(startup.calls, ['startup-failure', 'settings', 'backend'])
  backend.resolve(true)
  await startup.task
  assert.equal(startup.calls.includes('mount:#app'), true)
  assert.equal(startup.diagnostics.length, 1)
  assert.equal(startup.diagnostics[0].level, 'error')
  assert.equal(startup.diagnostics[0].args.at(-1), failure)
})

for (const failure of ['false', 'rejected']) {
  test(`backend ${failure} result permits mounting after settings finish`, async () => {
    const settings = deferred()
    const backend = deferred()
    const startup = startRenderer({ settings, backend })
    await flush()
    const reason = new Error('backend unavailable')
    if (failure === 'false') backend.resolve(false)
    else backend.reject(reason)
    await flush()
    assert.deepEqual(startup.calls, ['startup-failure', 'settings', 'backend'])
    settings.resolve()
    await startup.task
    assert.equal(startup.calls.includes('mount:#app'), true)
    assert.equal(startup.diagnostics.length, 1)
    assert.equal(startup.diagnostics[0].level, 'warn')
    if (failure === 'rejected') assert.equal(startup.diagnostics[0].args.at(-1), reason)
  })
}

test('browser preview mounts the same notification shell without an Electron bridge', async () => {
  const startup = startRenderer({ browser: true })
  await startup.task
  assert.deepEqual(startup.calls, ['settings', 'create', 'register-notice', 'mount:#app'])
  assert.equal(startup.diagnostics.length, 0)
  assert.equal(startup.frames.length, 0, 'readiness belongs to the mounted notification shell')
  assert.equal(startup.root().errorCaptured(new Error('preview')), undefined, 'Vue retains its default error handling')
})

test('renderer failures preserve normal propagation and report only bounded, local diagnostics', async () => {
  const forwarded = []
  let clock = 0
  const startup = startRenderer({ forwarded, now: () => clock })
  const error = new TypeError('private message', { cause: new Error('private cause') })
  error.stack = 'TypeError: private message\n    at privateFn (file:///C:/private/dist/assets/index.js?private:10:42)\n' +
    '    at other (https://private.test/assets/foreign.js:1:2)'
  const emit = (type, detail) => startup.window.dispatchEvent(Object.assign(new Event(type, { cancelable: true }), detail))
  assert.equal(emit('error', { error, message: 'private script' }), true)
  await startup.task
  for (let i = 0; i < 50; i++) {
    assert.equal(startup.root().errorCaptured(error, { component: 'private' }, 'private info'), undefined)
    assert.equal(emit('error', { error }), true)
    assert.equal(emit('unhandledrejection', { reason: 'private rejection' }), true)
  }
  assert.deepEqual(forwarded.map(entry => entry.event), ['window.error', 'vue.error', 'promise.rejected'])
  assert.equal(forwarded[1].fields.error.name, 'TypeError')
  assert.match(forwarded[1].fields.error.stack, /at \/assets\/index\.js:10:42/)
  assert.equal(forwarded[2].fields.error.name, 'Error')
  clock += 10000
  assert.equal(emit('unhandledrejection', { reason: { name: 'PrivateError', get stack() { throw error } } }), true)
  assert.equal(forwarded.length, 4)
  assert.ok(forwarded.every(entry => entry.type === 'error' && entry.module === 'main'))
  assert.doesNotMatch(JSON.stringify(forwarded), /private|foreign|file:|https:/i)
  assert.equal(startup.calls.filter(call => call === 'mount:#app').length, 1)
  startup.root().unmounted()
  clock += 10000
  emit('error', { error })
  emit('unhandledrejection', { reason: error })
  assert.equal(forwarded.length, 4)
})

test('a fatal startup failure mounts the notification shell without starting normal application work', async () => {
  const failure = deferred()
  const startup = startRenderer({ failure })
  assert.deepEqual(startup.calls, ['startup-failure'])
  const report = { title: '启动失败', message: '本地服务无法启动' }
  failure.resolve(report)
  await startup.task
  assert.deepEqual(startup.calls, ['startup-failure', 'create', 'register-notice', 'mount:#app'])
  assert.equal(startup.shell().props.startupFailure, report)
})

test('a persistent backend port conflict displays the startup error before mounting the business app', async () => {
  const backend = deferred()
  const failure = { promise: Promise.resolve(null) }
  const startup = startRenderer({ failure, backend })
  await flush()
  const report = { title: '启动失败', message: '本地服务端口 6500 仍被占用' }
  failure.promise = Promise.resolve(report)
  backend.resolve(false)
  await startup.task
  assert.deepEqual(startup.calls, ['startup-failure', 'settings', 'backend', 'startup-failure', 'create', 'register-notice', 'mount:#app'])
  assert.equal(startup.shell().props.startupFailure, report)
})

test('a failed startup-failure query still initializes settings and backend before showing the app', async () => {
  const failure = deferred()
  const startup = startRenderer({ failure })
  failure.reject(new Error('startup query unavailable'))
  await startup.task
  assert.ok(startup.calls.includes('settings'))
  assert.ok(startup.calls.includes('backend'))
  assert.equal(startup.shell().props.startupFailure, null)
  assert.equal(startup.diagnostics.length, 1)
})

/** Run the real shell lifecycle while controlling only browser mounting and frame scheduling. */
function notificationShell({ browser = false } = {}) {
  const vue = require('vue')
  const tick = deferred()
  const calls = [], frames = [], listeners = new Map()
  let mount, unmount
  const element = () => ({
    style: {}, isConnected: true, children: [],
    setAttribute() {}, append(...nodes) { this.children.push(...nodes) },
    attachShadow() { this.shadowRoot = element(); return this.shadowRoot },
    addEventListener: (name, handler) => listeners.set(name, handler),
    removeEventListener: name => listeners.delete(name),
    remove() { this.isConnected = false; calls.push('remove') }, querySelector() { return null }
  })
  const sandbox = {
    ...vue, AbortController, defineProps() {}, fueStyles: '',
    onMounted: callback => { mount = callback }, onBeforeUnmount: callback => { unmount = callback },
    nextTick: () => tick.promise,
    document: { body: element(), createElement: element,
      addEventListener: (name, handler) => listeners.set(`document:${name}`, handler),
      removeEventListener: name => listeners.delete(`document:${name}`) },
    window: Object.assign(new EventTarget(), { innerWidth: 1024 }, browser ? {} : { electronAPI: { notifyReady() { calls.push('ready') } } }),
    requestAnimationFrame(callback) { calls.push('schedule-frame'); frames.push(callback); return frames.length },
    cancelAnimationFrame(id) { if (id) frames[id - 1] = null }
  }
  const source = fs.readFileSync(path.join(__dirname, '../src/components/common/NotificationRoot.vue'), 'utf8')
    .match(/<script setup>([\s\S]*?)<\/script>/)[1].replace(/^import\b[^\n]*$/gm, '')
  vm.runInNewContext(source, sandbox)
  return { tick, calls, frames, listeners, mount, unmount, window: sandbox.window }
}

/** Drive the shell through its host and captured pointer events, including a replaced Fue close button. */
test('only a rightward mouse drag on a closable notification dismisses that same entry', async () => {
  const shell = notificationShell()
  shell.tick.resolve()
  await shell.mount()
  let captured = null, clicks = 0
  const close = { click() { clicks++ } }
  const item = {
    isConnected: true, offsetWidth: 372, style: {}, dataset: {}, close,
    querySelector() { return this.close },
    setPointerCapture(id) { captured = id },
    hasPointerCapture(id) { return captured === id },
    releasePointerCapture() { captured = null }
  }
  let startX = 700
  const start = ({ button = 0, onButton = false, pointerType = 'mouse' } = {}) => shell.listeners.get('pointerdown')({
    button, pointerType, pointerId: 1, clientX: startX, clientY: 30, preventDefault() {},
    composedPath: () => [{ closest: selector => selector.includes('button') ? onButton : item }]
  })
  const send = (type, dx, dy = 0, pointerId = 1) => shell.window.dispatchEvent(Object.assign(new Event(type),
    { clientX: startX + dx, clientY: 30 + dy, pointerId }))

  start({ button: 2 })
  start({ onButton: true })
  start({ pointerType: 'touch' })
  item.close = null
  start()
  assert.equal(captured, null)
  item.close = close
  for (const [type, dx, dy] of [['pointerup', -100], ['pointerup', 20], ['pointerup', 90, 110],
    ['pointercancel', 120], ['lostpointercapture', 120], ['blur', 120]]) {
    start()
    send('pointermove', dx)
    assert.equal(item.style.translate, `${Math.max(0, dx)}px`)
    send(type, dx, dy)
    assert.equal(item.style.translate, '')
    assert.equal(captured, null)
    assert.equal(clicks, 0)
  }
  start()
  item.close = { click() { assert.fail('drag must not dismiss a replacement') } }
  send('pointerup', 120)
  assert.equal(clicks, 0)
  item.close = close
  start()
  send('pointerup', 120, 0, 2)
  assert.equal(captured, 1)
  send('pointerup', 120)
  assert.equal(clicks, 1)
  assert.equal(captured, null)
  startX = 984
  start({ pointerType: '' })
  send('pointerup', 38)
  assert.equal(clicks, 2, 'dragging from the right end can dismiss before reaching the screen edge')
  start()
  send('pointermove', 120)
  shell.unmount()
  send('pointerup', 120)
  assert.equal(captured, null)
  assert.equal(clicks, 2)
})

for (const browser of [false, true]) {
  test(`notification readiness waits for provider children and the first frame (browser: ${browser})`, async () => {
    const shell = notificationShell({ browser })
    const mounted = shell.mount()
    assert.equal(shell.frames.length, 0)
    shell.tick.resolve()
    await mounted
    assert.equal(shell.calls.includes('ready'), false)
    assert.equal(shell.frames.length, 1)
    assert.doesNotThrow(() => shell.frames[0]())
    assert.equal(shell.calls.includes('ready'), !browser)
    shell.unmount()
    assert.equal(shell.listeners.size, 0)
    assert.ok(shell.calls.includes('remove'))
  })
}

test('unmounting the notification shell before its next tick cannot announce readiness', async () => {
  const startup = notificationShell()
  const mounting = startup.mount()
  startup.unmount()
  startup.tick.resolve()
  await mounting
  assert.equal(startup.calls.includes('ready'), false)
  assert.equal(startup.frames.length, 0)
  assert.equal(startup.listeners.size, 0)
})
