const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { setImmediate: nextTurn } = require('node:timers/promises')
const { createTrayPanelService } = require('../electron/services/trayPanelService')

/** Run the real service against a secondary display and controllable document loads. */
function fixture(t, load = () => Promise.resolve()) {
  const ipcMain = new EventEmitter()
  const windows = [], actions = [], failures = []
  const workArea = { x: -1280, y: -100, width: 1280, height: 760 }
  const cursor = { x: -1, y: 677 }
  const screen = {
    getCursorScreenPoint: () => ({ ...cursor }),
    getDisplayNearestPoint(point) {
      return { workArea: point.x < 0 ? workArea : { x: 0, y: 0, width: 1920, height: 1040 } }
    }
  }
  class Window extends EventEmitter {
    constructor(options) {
      super()
      this.options = options
      this.bounds = { x: options.x, y: options.y, width: options.width, height: options.height }
      this.visible = this.destroyed = this.focused = false
      this.sent = []
      this.webContents = Object.assign(new EventEmitter(), {
        mainFrame: {}, setWindowOpenHandler: handler => { this.openHandler = handler },
        send: (...args) => this.sent.push(args)
      })
      windows.push(this)
    }
    loadFile() { return load() }
    setBounds(bounds) { this.bounds = bounds }
    getBounds() { return this.bounds }
    setPosition(x, y) { Object.assign(this.bounds, { x, y }) }
    setIgnoreMouseEvents(ignore) { this.ignoreMouse = ignore }
    isDestroyed() { return this.destroyed }
    isVisible() { return this.visible }
    show() { this.visible = true }
    focus() { this.focused = true }
    hide() { this.visible = this.focused = false }
    destroy() { this.hide(); this.destroyed = true; this.emit('closed') }
  }
  const state = { title: 'First', playing: false }
  const panel = createTrayPanelService({
    BrowserWindow: Window, screen, ipcMain, directory: __dirname, snapshot: () => ({ ...state }),
    onAction: action => actions.push(action), onFailure: error => failures.push(error),
    logger: { warn() {}, error() {} }
  })
  t.after(() => panel.dispose())
  return { panel, windows, ipcMain, state, workArea, cursor, actions, failures }
}

test('tray panel stays in the cursor work area and refreshes the reused window only while visible', async t => {
  const { panel, windows, state, workArea, cursor } = fixture(t)
  await panel.open()
  await nextTurn()
  const [win] = windows
  const { x, y, width, height } = win.bounds
  assert.deepEqual([width, height], [320, 256])
  assert.ok(x >= workArea.x && x + width <= workArea.x + workArea.width)
  assert.ok(y >= workArea.y && y + height <= workArea.y + workArea.height)
  assert.ok(win.visible && win.focused)
  assert.equal(win.options.webPreferences.contextIsolation, true)
  assert.equal(win.options.webPreferences.nodeIntegration, false)
  assert.equal(win.options.webPreferences.sandbox, true)
  assert.equal(win.openHandler().action, 'deny')
  assert.deepEqual(win.sent, [['tray-panel:state', { ...state }, true]])
  state.playing = true
  panel.refresh()
  panel.time(1500, 60000)
  assert.deepEqual(win.sent.slice(1), [['tray-panel:state', { ...state }, false], ['tray-panel:time', 1500, 60000]])
  win.emit('blur')
  assert.equal(win.visible, false)
  state.title = 'Second'
  panel.refresh()
  panel.time(2000, 60000)
  assert.equal(win.sent.length, 4)
  assert.deepEqual(win.sent.at(-1), ['tray-panel:state', null, false])
  Object.assign(cursor, { x: workArea.x, y: workArea.y })
  await panel.open()
  await nextTurn()
  assert.equal(windows.length, 1)
  assert.ok(win.visible && win.bounds.x >= workArea.x && win.bounds.x < x && win.bounds.y >= workArea.y && win.bounds.y < y)
  assert.deepEqual(win.sent.at(-1), ['tray-panel:state', state, true])
  await panel.open({ x: 1750, y: 1040, width: 30, height: 40 })
  assert.equal(win.bounds.x, 1600, 'keyboard activation uses tray bounds even with the cursor on another display')
  assert.equal(win.bounds.y, 1040 - height)
})

test('only the visible panel top frame may act or dismiss, and disposal unregisters the channel', async t => {
  const { panel, ipcMain, windows, actions } = fixture(t)
  await panel.open()
  await nextTurn()
  const [win] = windows
  const sender = win.webContents
  const event = { sender, senderFrame: sender.mainFrame }
  const send = (action, source = event) => ipcMain.emit('tray-panel:action', source, action)
  send('next', { sender, senderFrame: {} })
  send('dismiss', { sender: {}, senderFrame: sender.mainFrame })
  send({ action: 'next' })
  assert.ok(win.visible)
  assert.deepEqual(actions, [])
  send('prev')
  send('dismiss')
  assert.equal(win.visible, false)
  send('next')
  assert.deepEqual(actions, ['prev'])
  panel.dispose()
  assert.ok(win.destroyed)
  assert.equal(ipcMain.listenerCount('tray-panel:action'), 0)
})

/** Enable motion using the same top-frame signal as the panel renderer. */
async function animatedPanel(t) {
  const f = fixture(t)
  await f.panel.open()
  const [win] = f.windows
  const sender = win.webContents
  const send = action => f.ipcMain.emit('tray-panel:action', { sender, senderFrame: sender.mainFrame }, action)
  send('motion-on')
  return { ...f, win, send }
}

test('blur starts one non-interactive exit and stops playback updates before the native hide', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { win, panel, send, actions } = await animatedPanel(t)
  win.emit('blur')
  assert.equal(win.ignoreMouse, true)
  send('dismiss')
  send('next')
  panel.refresh()
  panel.time(1500, 60000)
  t.mock.timers.tick(119)
  assert.ok(win.visible)
  assert.deepEqual(actions, [])
  assert.deepEqual(win.sent.slice(1), [['tray-panel:state', null, false, 120]])
  t.mock.timers.tick(41)
  assert.equal(win.visible, false)
  assert.deepEqual(win.sent.slice(2), [['tray-panel:state', null, false]])
})

test('reopening during dismissal restores interaction and cancels the old hide', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { win, panel, send, actions, state } = await animatedPanel(t)
  send('dismiss')
  assert.equal(win.ignoreMouse, true)
  t.mock.timers.tick(60)
  state.playing = true
  await panel.open()
  t.mock.timers.tick(200)
  assert.ok(win.visible)
  assert.equal(win.ignoreMouse, false)
  assert.deepEqual(win.sent.at(-1), ['tray-panel:state', state, true])
  send('prev')
  assert.deepEqual(actions, ['prev'])
})

test('reduced motion, forced hide and disposal end a pending exit immediately', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const stop of ['motion-off', 'hide', 'dispose']) {
    const { win, panel, send } = await animatedPanel(t)
    send('dismiss')
    assert.ok(win.visible)
    if (stop === 'motion-off') send(stop)
    else panel[stop]()
    assert.equal(win.visible, false)
    if (stop === 'dispose') assert.ok(win.destroyed)
    const count = win.sent.length
    t.mock.timers.tick(200)
    assert.equal(win.sent.length, count)
  }
})

test('failed loads and undersized work areas invoke fallback without leaving a visible window', async t => {
  for (const tiny of [false, true]) {
    const f = fixture(t, () => tiny ? Promise.resolve() : Promise.reject(new Error('missing page')))
    if (tiny) Object.assign(f.workArea, { width: 180, height: 140 })
    await f.panel.open()
    await nextTurn()
    assert.equal(f.failures.length, 1)
    assert.ok(f.windows.every(win => !win.visible))
  }
})

test('preload failure falls back exactly once even if the HTML document finishes loading', async t => {
  let finish
  const f = fixture(t, () => new Promise(resolve => { finish = resolve }))
  const opening = f.panel.open()
  const [win] = f.windows
  win.webContents.emit('preload-error', {}, 'trayPreload.js', new Error('missing bridge'))
  finish()
  await opening
  assert.equal(f.failures.length, 1)
  assert.ok(win.destroyed)
  assert.equal(win.sent.length, 0)
})

test('a late document load cannot reopen a dismissed or disposed panel', async t => {
  for (const stop of ['hide', 'dispose']) {
    let finish
    const loading = new Promise(resolve => { finish = resolve })
    const { panel, windows, failures } = fixture(t, () => loading)
    const opening = panel.open()
    await nextTurn()
    const [win] = windows
    panel[stop]()
    finish()
    await opening
    await nextTurn()
    assert.equal(win.visible, false)
    assert.deepEqual(win.sent, [])
    assert.deepEqual(failures, [])
  }
})
