const { normalizeAudioVisualizer, normalizeVisualizerFrame, normalizeVisualizerTheme, AUDIO_VISUALIZER_SIZES } = require('../audioVisualizerConfig.cjs')

const DISPLAY_EVENTS = ['display-added', 'display-removed', 'display-metrics-changed']
const FRAME_INTERVAL_MS = 30

function getVisualizerCapabilities(platform, ozone, environment) {
  const nativeWayland = platform === 'linux' && (ozone === 'wayland' || ozone !== 'x11' &&
    (environment.ELECTRON_OZONE_PLATFORM_HINT === 'wayland' || environment.XDG_SESSION_TYPE === 'wayland' || Boolean(environment.WAYLAND_DISPLAY)))
  const floating = ['win32', 'darwin', 'linux'].includes(platform) && !nativeWayland
  return { floating, position: floating, topmost: floating, clickThrough: floating }
}

/** Coordinate one isolated overlay and route frames only while a preview or overlay is visible. */
function createAudioVisualizerService({ BrowserWindow, screen, preload, page, platform, ozone, environment = process.env,
  getMainWindow, canShow, setSettings, setFocusable, logger, onWindowChange = () => {}, onError = () => {} }) {
  const capabilities = getVisualizerCapabilities(platform, ozone, environment)
  let preferences = normalizeAudioVisualizer()
  let theme = null
  let revision = 0
  let window = null
  let ready = false
  let opening = null
  let preview = false
  let stopped = false
  let positionTimer = null
  let positionSave = Promise.resolve()
  let positionRevision = 0
  let writingPosition = null
  let lastFrameTime = -Infinity
  let lastFrame = null

  function send(target, channel, data) {
    if (target && !target.isDestroyed() && !target.webContents.isDestroyed?.()) target.webContents.send(channel, data)
  }

  function state() {
    const main = getMainWindow()
    const previewActive = !stopped && preview && !!main && !main.isDestroyed() && main.isVisible?.() !== false && !main.isMinimized?.()
    const visible = !stopped && ready && !!window && !window.isDestroyed()
    return { preferences, visible, previewActive, active: previewActive || visible, capabilities, revision, theme }
  }

  function publishState() {
    ++revision
    lastFrame = null
    lastFrameTime = -Infinity
    const snapshot = state()
    send(getMainWindow(), 'audio-visualizer:state', snapshot)
    if (ready) send(window, 'audio-visualizer:state', snapshot)
  }

  function bounds(position = preferences.position) {
    const [width, height] = AUDIO_VISUALIZER_SIZES[preferences.size]
    const fallback = { x: 0, y: 0, width: 1280, height: 720 }
    const rectangle = position && { ...position, width, height }
    const area = (rectangle && screen.getDisplayMatching?.(rectangle)?.workArea) || screen.getPrimaryDisplay?.()?.workArea || fallback
    const fittedWidth = Math.min(width, area.width)
    const fittedHeight = Math.min(height, area.height)
    return {
      x: Math.max(area.x, Math.min(area.x + area.width - fittedWidth, rectangle?.x ?? area.x + area.width - fittedWidth - 24)),
      y: Math.max(area.y, Math.min(area.y + area.height - fittedHeight, rectangle?.y ?? area.y + 24)),
      width: fittedWidth,
      height: fittedHeight
    }
  }

  function report(error, message) {
    logger.warn('audio-visualizer', message, error)
    onError(message)
  }

  function invalidatePosition() {
    ++positionRevision
    clearTimeout(positionTimer)
    positionTimer = null
  }

  /** Commit moves in order. A late settings broadcast may acknowledge a drag while the next one is underway. */
  function savePosition() {
    if (!positionTimer || !window || !ready) return positionSave
    clearTimeout(positionTimer)
    positionTimer = null
    const { x, y } = window.getBounds()
    const move = positionRevision
    positionSave = positionSave.then(async () => {
      if (move !== positionRevision || (x === preferences.position?.x && y === preferences.position?.y)) return
      writingPosition = { x, y, move }
      try { await save({ position: { x, y } }) }
      catch (error) { report(error, '可视化窗口位置保存失败。') }
      finally { writingPosition = null }
    })
    return positionSave
  }

  function schedulePosition() {
    if (stopped) return
    invalidatePosition()
    positionTimer = setTimeout(savePosition, 240)
  }

  function fitDisplay() {
    if (!window || window.isDestroyed()) return
    const { x, y } = window.getBounds()
    window.setBounds(bounds({ x, y }))
    schedulePosition()
  }

  function closeWindow() {
    const current = window
    if (!current) return
    invalidatePosition()
    window = null
    ready = false
    opening = null
    for (const event of DISPLAY_EVENTS) screen.removeListener?.(event, fitDisplay)
    if (!current.isDestroyed()) current.destroy()
    publishState()
    onWindowChange()
  }

  async function openWindow() {
    if (stopped || !preferences.enabled || !canShow() || !capabilities.floating) return false
    if (window) return opening || true
    const current = new BrowserWindow({ ...bounds(), frame: false, transparent: true, hasShadow: false,
      alwaysOnTop: preferences.alwaysOnTop, focusable: !preferences.clickThrough, skipTaskbar: true, show: false,
      resizable: false, minimizable: false, maximizable: false,
      webPreferences: { preload, nodeIntegration: false, contextIsolation: true }
    })
    window = current
    for (const event of DISPLAY_EVENTS) screen.on?.(event, fitDisplay)
    opening = new Promise(resolve => {
      const timeout = setTimeout(() => fail(new Error('可视化窗口加载超时')), 10000)
      timeout.unref?.()
      const finish = success => { clearTimeout(timeout); resolve(success) }
      const fail = error => {
        if (window !== current) return
        finish(false)
        closeWindow()
        report(error, '无法打开音频可视化窗口。')
      }
      current.setIgnoreMouseEvents(preferences.clickThrough)
      current.on('move', () => { if (window === current && ready) schedulePosition() })
      current.on('close', event => {
        if (window !== current) return
        event.preventDefault()
        void hide().catch(error => report(error, '无法关闭音频可视化窗口。'))
      })
      current.on('closed', () => {
        finish(false)
        if (window === current) closeWindow()
      })
      current.once('ready-to-show', () => {
        if (window !== current || stopped) return finish(false)
        ready = true
        current.showInactive()
        opening = null
        publishState()
        onWindowChange()
        finish(true)
      })
      current.webContents.on?.('render-process-gone', (_, details) => fail(new Error(details?.reason || '可视化页面退出')))
      void current.loadFile(page).catch(fail)
    })
    return opening
  }

  function apply(value) {
    const next = normalizeAudioVisualizer(value)
    if (JSON.stringify(next) === JSON.stringify(preferences)) return
    const previous = preferences
    preferences = next
    if (!next.enabled) closeWindow()
    else if (!previous.enabled) {
      void openWindow().catch(error => report(error, '无法打开音频可视化窗口。'))
    } else if (window && !window.isDestroyed()) {
      const current = window
      if (previous.alwaysOnTop !== next.alwaysOnTop) current.setAlwaysOnTop(next.alwaysOnTop)
      if (previous.clickThrough !== next.clickThrough) {
        current.setIgnoreMouseEvents(next.clickThrough)
        if (platform !== 'linux' && setFocusable(current, !next.clickThrough) && ready) current.showInactive()
      }
      const moved = previous.position?.x !== next.position?.x || previous.position?.y !== next.position?.y
      const ownMove = writingPosition && writingPosition.x === next.position?.x && writingPosition.y === next.position?.y
      if (moved && !ownMove) invalidatePosition()
      const staleMove = ownMove && writingPosition.move !== positionRevision
      if (moved && !staleMove) current.setBounds(bounds())
      else if (previous.size !== next.size) current.setBounds(bounds(positionTimer || writingPosition ? current.getBounds() : next.position))
    }
    publishState()
    onWindowChange()
  }

  async function save(patch) {
    const saved = await setSettings({ audioVisualizer: patch })
    if (!stopped) apply(saved.audioVisualizer)
    return state()
  }

  async function show() {
    if (stopped || !canShow() || !capabilities.floating) return state()
    await save({ enabled: true })
    await openWindow()
    return state()
  }

  async function hide() {
    await savePosition()
    if (!stopped) await save({ enabled: false })
    return state()
  }

  /** Validate only direct editable fields. Geometry comes from the native window. */
  function setPreferences(patch) {
    const fields = ['mode', 'opacity', 'smoothing', 'sensitivity', 'alwaysOnTop', 'clickThrough', 'size']
    const next = normalizeAudioVisualizer({ ...preferences, ...patch })
    const changed = Object.fromEntries(fields.filter(key => Object.hasOwn(patch || {}, key) && next[key] !== preferences[key])
      .map(key => [key, next[key]]))
    return Object.keys(changed).length ? save(changed) : Promise.resolve(state())
  }

  return {
    state, apply, show, hide, setPreferences,
    resetPosition() {
      invalidatePosition()
      return positionSave.then(async () => {
        const snapshot = await save({ position: null })
        if (window && !window.isDestroyed()) window.setBounds(bounds())
        return snapshot
      })
    },
    isSender(event) {
      return !!window && !window.isDestroyed() && event.sender === window.webContents && event.senderFrame === window.webContents.mainFrame
    },
    setPreview(active) {
      if (typeof active !== 'boolean' || preview === active) return
      preview = active
      publishState()
    },
    refreshPreview() {
      if (preview) publishState()
    },
    setTheme(value) {
      const next = normalizeVisualizerTheme(value)
      if (!next || stopped || JSON.stringify(theme) === JSON.stringify(next)) return
      theme = next
      publishState()
    },
    // An empty queue unmounts the player before another idle sample can arrive.
    // Advancing the revision clears both plots and rejects any queued frames from that player.
    clearPlayback() { if (state().active) publishState() },
    resetSource() { preview = false; publishState() },
    acceptFrame(value) {
      const snapshot = state()
      const now = performance.now()
      if (!snapshot.active || now - lastFrameTime < FRAME_INTERVAL_MS) return
      const frame = normalizeVisualizerFrame(value, preferences.mode, revision)
      if (!frame || frame.idle && lastFrame?.idle) return
      lastFrame = frame
      lastFrameTime = now
      if (snapshot.previewActive) send(getMainWindow(), 'audio-visualizer:frame', frame)
      if (snapshot.visible) send(window, 'audio-visualizer:frame', frame)
    },
    async dispose() {
      stopped = true
      await savePosition()
      closeWindow()
    }
  }
}

module.exports = { createAudioVisualizerService, getVisualizerCapabilities }
