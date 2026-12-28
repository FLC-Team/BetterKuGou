// 引入 Electron 模块
const { app, BrowserWindow, ipcMain, dialog, globalShortcut, shell, Tray, Menu, nativeImage, nativeTheme, clipboard, protocol, screen, powerMonitor } = require('electron')
const ownsAppInstance = app.requestSingleInstanceLock()
if (!ownsAppInstance) app.exit(0)
const logger = require('./logger')
// 解决 Windows 控制台中文/emoji 乱码: 尝试切换到 UTF-8 代码页 (仅开发态且是 win32)
if (ownsAppInstance && process.platform === 'win32' && !process.env.BK_SKIP_CHCP && !app.isPackaged) {
  try {
    const { execSync } = require('child_process')
    execSync('chcp 65001 >NUL')
    process.env.BK_CONSOLE_UTF8 = '1'
  } catch (error) {
    // 控制台编码失败不影响客户端启动，诊断只在 Trace 模式输出。
    logger.trace('main', '切换控制台编码失败', { code: error.code })
  }
}
const path = require('path')
const { readFileSync } = require('fs')
const { pathToFileURL, URL } = require('url')
const { randomUUID } = require('node:crypto')
const { createBackendService } = require('./services/backendService')
const { createUpdateService } = require('./services/updateService')
const { createPlaylistCacheService } = require('./services/playlistCacheService')
const { createMusicDownloadService } = require('./services/musicDownloadService')
const { evaluateDesktopLyricPolicy, sameMonitorBounds } = require('./services/desktopLyricPolicy')
const { createWindowsForegroundMonitor } = require('./services/windowsForeground')
const { createLyricLibraryService } = require('./services/lyricLibraryService')
const {
  initSettingsStore,
  getSettings,
  setSettings,
  setOfflineCacheDirectory,
  setUpdateMirror,
  getDefaultSettings,
  normalizeDesktopLyrics,
  getDefaultPaths,
  onSettingsChange,
  exportSettings,
  importSettings,
  ensureCacheDirectory
} = require('./settingsStore')

// 检查是否在开发环境中（手动检测，避免 ESM 依赖问题）
const isDev = !app.isPackaged
const mainWindowEntry = isDev
  ? (process.env.VITE_DEV_SERVER_URL || 'http://localhost:5173')
  : pathToFileURL(path.join(__dirname, '../dist/index.html')).href
const mainWindowUrl = URL.canParse(mainWindowEntry) ? new URL(mainWindowEntry).href : mainWindowEntry
const logDocumentUrl = mainWindowUrl.split('#')[0]

// 本地媒体协议在 ready 前注册，开发页面和打包页面共用受限的资源入口。
protocol?.registerSchemesAsPrivileged([{
  scheme: 'bk-cache', privileges: { standard: true, secure: true, stream: true, corsEnabled: true, supportFetchAPI: true }
}, {
  scheme: 'bk-audio', privileges: { standard: true, secure: true, stream: true, corsEnabled: true, supportFetchAPI: true }
}, {
  scheme: 'bk-background', privileges: { standard: true, secure: true }
}])

// 禁用 GPU 缓存以避免权限错误
app.commandLine.appendSwitch('disable-http-cache')
app.commandLine.appendSwitch('disable-gpu-shader-disk-cache')

// 禁用硬件加速（可选，如果仍有 GPU 相关错误）
// app.disableHardwareAcceleration()

let mainWindow
let hasCreatedMainWindow = false
let loadingWindow = null
let desktopLyricWindow = null
let tray = null
let trayPanel = null
let trayDefaultCursor = false
const pendingTrayWidgets = new Set()
// 应用退出状态标志，防止重复清理
let isQuitting = false
let cleanupPromise = null
let cleanupComplete = false
let mainWindowReady = false
let mainWindowDisplay = null
let mainWindowDocumentGeneration = 0
let logExportInProgress = false
let startupFailure = null
let startupFailureTimer = null
let unsubscribeSettings = null
let updateService = null
let startupUpdate = null
let networkProxyService = null
let mediaProxyServer = ''
let mediaProxyModules = null
let telemetryService = null
let telemetryEnabled = null
let countNextWindowReady = false
let countNextRefocus = false
let playlistCacheService = null
let musicDownloadService = null
let audioEffectsIntegration = null
let audioVisualizerService = null
let audioOutputIntegration = null
let downloadDirectorySelection = false
let lyricLibraryService = null
let cacheDirectorySelection = false
let installRequest = null
let installQuitService = null
let installPreparation = null
const pendingAppDialogs = new Map()
// 用户主动退出标志，用于区分托盘驻留和真正退出
let userRequestedQuit = false
// 当前播放信息(由渲染进程通过 IPC 推送)
let currentTrack = {
  title: '暂无播放',
  cover: null // 可以是文件路径或 dataURL/base64
}
let currentTrackInstanceId = null
let currentVolume = null
let isPlaying = false
let taskbarIcons = null
let currentDesktopLyrics = []
let currentDesktopTime = 0
let currentDesktopDuration = 0
let currentDesktopPlaybackRate = 1
let mainLyricViewVisible = false
let desktopPolicyTimer = null
let desktopPolicyInterval = 0
let desktopForegroundMonitor = null
let desktopAppearanceGeneration = 0
const desktopWindowStates = new WeakMap()
let desktopBoundsTimer = null
let pendingDesktopBounds = null
let lastDesktopBounds = null
let desktopBoundsSave = Promise.resolve(true)
let desktopCommittedBoundsKey
let desktopCommittedBounds = null
let activeDesktopBoundsWrite = null
let desktopBoundsRevision = 0
// 桌面歌词与灵动岛歌词
let desktopLyricEnabled = false
let islandLyricEnabled = false
let islandLyricService = null
let islandPreviousTrack = null
let islandOpening = null
let islandPositionSave = Promise.resolve()
let islandFullscreenMonitor = null
let releaseIslandDisplayNotifications = null
let taskbarLyricEnabled = false
let taskbarLyricService = null
let taskbarOpening = null
let taskbarClosing = Promise.resolve()
let releaseTaskbarTheme = null
// 若窗口尚未准备好, 暂存需要发送的播放器控制指令
const pendingPlayerControls = []
const pendingAppNotices = []

/** 通知只携带有界纯文本，独立歌词窗口不能指定 HTML、动作或任意频道。 */
function normalizeAppNotice(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null
  const allowed = new Set(['id', 'title', 'message', 'type'])
  if (Object.keys(payload).some(key => !allowed.has(key))) return null
  if (typeof payload.message !== 'string' || !payload.message.trim() || payload.message.length > 2000) return null
  if (payload.title !== undefined && (typeof payload.title !== 'string' || payload.title.length > 120)) return null
  if (payload.id !== undefined && (typeof payload.id !== 'string' || !payload.id || payload.id.length > 80)) return null
  if (payload.type !== undefined && !['info', 'success', 'warning', 'error'].includes(payload.type)) return null
  return { ...(payload.id === undefined ? {} : { id: payload.id }), title: payload.title || '提示',
    message: payload.message, type: payload.type || 'info' }
}

/** 将系统操作结果交给主窗口的 Fue 通知；启动期间有限缓存，错误时找回隐藏主窗。 */
function showAppNotice(payload, { reveal = false } = {}) {
  const notice = normalizeAppNotice(payload)
  if (!notice || isQuitting) return false
  if (!mainWindow || mainWindow.isDestroyed()) createWindow()
  if (!mainWindow || mainWindow.isDestroyed()) return false
  if (mainWindowReady) {
    if (reveal) {
      countNextRefocus = false
      if (mainWindow.isMinimized?.()) mainWindow.restore()
      if (mainWindow.isVisible?.() === false) {
        if (mainWindow.showInactive) mainWindow.showInactive()
        else mainWindow.show()
      }
    }
    mainWindow.webContents.send('app:notice', notice)
  } else {
    if (notice.id) {
      const previous = pendingAppNotices.findIndex(item => item.id === notice.id)
      if (previous >= 0) pendingAppNotices.splice(previous, 1)
    }
    pendingAppNotices.push(notice)
    if (pendingAppNotices.length > 20) pendingAppNotices.shift()
  }
  return true
}

/** 启动失败时只显示 Fue 错误界面，关闭后仍走统一清理。 */
function showStartupFailure(message = '无法读取或保存设置，请检查目录权限后重新启动。', reason = 'settings') {
  if (isQuitting || startupFailure) return
  logger.diagnostic?.('main', 'error', 'main', 'app.startup-failed', { reason })
  startupFailure = { title: '启动失败', message }
  createWindow()
  startupFailureTimer = setTimeout(() => {
    startupFailureTimer = null
    if (mainWindowReady || isQuitting) return
    logger.error('main', '启动错误界面未能就绪，退出应用')
    userRequestedQuit = true
    app.quit()
  }, 15000)
}

ipcMain.handle('app:get-startup-failure', event => isMainWindowSender(event) ? startupFailure : null)
ipcMain.handle('app:quit-after-startup-failure', event => {
  if (!startupFailure || !isMainWindowSender(event) || isQuitting) return false
  userRequestedQuit = true
  app.quit()
  return true
})

/** 只接受当前独立歌词窗口的顶层文档，旧窗口和嵌入 frame 不得发送提醒。 */
ipcMain.on('app:report-notice', (event, payload) => {
  if (isQuitting || !(isDesktopLyricSender(event) || islandLyricService?.isSender(event) || taskbarLyricService?.isSender(event))) return
  const notice = normalizeAppNotice(payload)
  if (notice) showAppNotice(notice, { reveal: notice.type === 'error' || notice.type === 'warning' })
})

const backendService = createBackendService({
  isDev,
  developmentRoot: path.join(__dirname, '..'),
  resourcesPath: process.resourcesPath,
  onProgress: (progress, message, type) => updateLoadingProgress(progress, message, type),
  onStatus: (payload) => {
    if (payload.code === 'EADDRINUSE') {
      showStartupFailure('本地服务端口 6500 仍被占用，请关闭占用端口的程序后重启 BetterKuGou。', 'backend')
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('backend-status', payload)
    }
  },
  isQuitting: () => isQuitting
})

function broadcastPlayerControl(action) {
  if (installPreparation) return
  const wins = BrowserWindow.getAllWindows().filter(w => !w.isDestroyed())
  if (!mainWindowReady || wins.length === 0) {
    pendingPlayerControls.push(action)
    logger.trace('main', '🕒 窗口未就绪, 已缓存控制指令:', action)
    return
  }
  logger.trace('main', '📤 广播播放器控制指令:', action)
  wins.forEach(w => w.webContents.send('player:control', action))
}

/** 将任务栏预览按钮接入现有播放器；回调读取实时状态，不激活或还原主窗口。 */
function updateTaskbarButtons() {
  if (process.platform !== 'win32' || !mainWindow || mainWindow.isDestroyed()) return
  const window = mainWindow
  try {
    if (!taskbarIcons) {
      const directory = path.join(__dirname, isDev ? '../public/taskbar' : '../dist/taskbar')
      const icons = Object.fromEntries(['previous', 'play', 'pause', 'next'].map(name => {
        const icon = nativeImage.createFromPath(path.join(directory, `${name}.png`))
        if (icon.isEmpty()) throw new Error(`任务栏图标加载失败: ${name}`)
        return [name, icon]
      }))
      taskbarIcons = icons
    }
    const canControl = () => mainWindow === window && !window.isDestroyed() &&
      mainWindowReady && !isQuitting && !installPreparation
    // Electron 32 的原生实现以空 flags 表示启用，不接受文档中的 'enabled'。
    const flags = canControl() ? [] : ['disabled']
    const send = action => {
      if (canControl()) broadcastPlayerControl(action)
    }
    const added = window.setThumbarButtons([
      { tooltip: '上一首', icon: taskbarIcons.previous, flags, click: () => send('prev') },
      { tooltip: isPlaying ? '暂停' : '播放', icon: isPlaying ? taskbarIcons.pause : taskbarIcons.play,
        flags, click: () => send(isPlaying ? 'pause' : 'play') },
      { tooltip: '下一首', icon: taskbarIcons.next, flags, click: () => send('next') }
    ])
    if (!added) logger.warn('main', 'Windows 未能更新任务栏播放按钮')
  } catch (error) {
    // 任务栏暂不可用时保留播放器运行，后续显示窗口或播放状态变化时再尝试。
    logger.warn('main', '更新任务栏播放按钮失败', error)
  }
}

function resolveIcon(p) {
  if (!p) return null
  try {
    if (p.startsWith('data:image/')) {
      return nativeImage.createFromDataURL(p)
    }
    return path.isAbsolute(p) && !p.startsWith('//') ? nativeImage.createFromPath(p) : null
  } catch (error) {
    logger.trace('main', '解析托盘封面失败，使用默认图标', { name: error.name })
    return null
  }
}

function getAppTrayIcon() {
  const bundledIcon = isDev
    ? path.join(__dirname, '../public/logo.png')
    : path.join(__dirname, '../dist/logo.png')
  const candidates = [
    bundledIcon,
    path.join(process.resourcesPath, 'logo.png'),
    path.join(process.resourcesPath, 'assets/logo.png')
  ]
  for (const c of candidates) {
    if (require('fs').existsSync(c)) return c
  }
  return bundledIcon
}

/** 托盘两个呈现方式共用开关、找回和解锁动作。仅在锁定时提供独立解锁。 */
function trayWidgets() {
  const visualizer = audioVisualizerService?.state()
  const widgets = [
    {
      id: 'desktop', label: '桌面歌词', active: desktopLyricEnabled,
      toggle: () => desktopLyricEnabled ? closeDesktopLyricWindow()
        : runDesktopTrayAction(showDesktopLyricWindow, '打开桌面歌词失败，请重试。'),
      unlock: desktopWindowStates.get(desktopLyricWindow)?.locked
        ? () => runDesktopTrayAction(() => saveDesktopPreference({ desktopLyrics: { locked: false } }), '解锁桌面歌词失败，请重试。')
        : null,
      recover: () => runDesktopTrayAction(resetDesktopLyricPosition, '找回桌面歌词失败，请重试。')
    },
    {
      id: 'island', label: '灵动岛歌词', active: islandLyricEnabled,
      toggle: () => runIslandTrayAction(() => saveIslandEnabled(!islandLyricEnabled, true)),
      recover: () => runIslandTrayAction(() => saveIslandEnabled(true, true))
    }
  ]
  if (process.platform === 'win32') widgets.push({
    id: 'taskbar', label: '任务栏歌词', active: taskbarLyricEnabled,
    toggle: () => runTaskbarTrayAction(() => saveTaskbarEnabled(!taskbarLyricEnabled, true)),
    recover: () => runTaskbarTrayAction(resetTaskbarLyricPosition)
  })
  if (visualizer?.capabilities.floating) widgets.push({
    id: 'visualizer', label: '音频可视化', active: visualizer.visible,
    toggle: () => runVisualizerTrayAction(() => visualizer.visible ? audioVisualizerService.hide() : audioVisualizerService.show()),
    unlock: visualizer.preferences.clickThrough
      ? () => runVisualizerTrayAction(() => audioVisualizerService.setPreferences({ clickThrough: false }))
      : null,
    recover: () => runVisualizerTrayAction(async () => {
      await audioVisualizerService.setPreferences({ clickThrough: false })
      await audioVisualizerService.resetPosition()
      await audioVisualizerService.show()
    })
  })
  return widgets
}

/** 沿用主动退出时的快速更新交接与清理顺序。 */
async function quitFromTray() {
  if (handleExitUpdate()) return
  userRequestedQuit = true
  await performApplicationCleanup()
  app.quit()
}

/** macOS、Linux 和 Windows 面板不可用时保留系统菜单，同类操作收在二级菜单。 */
function nativeTrayMenu() {
  const widgets = trayWidgets()
  const cover = resolveIcon(currentTrack.cover)
  const icon = cover && !cover.isEmpty() ? cover : nativeImage.createFromPath(getAppTrayIcon())
  const title = [currentTrack.title, currentTrack.artist].filter(Boolean).join(' · ')
  return Menu.buildFromTemplate([
    { label: title.length > 38 ? title.slice(0, 37) + '…' : title, enabled: false,
      icon: icon.isEmpty() ? undefined : icon.resize({ width: 16, height: 16 }) },
    { type: 'separator' },
    { label: isPlaying ? '暂停' : '播放', click: () => broadcastPlayerControl(isPlaying ? 'pause' : 'play') },
    { label: '上一首', click: () => broadcastPlayerControl('prev') },
    { label: '下一首', click: () => broadcastPlayerControl('next') },
    { type: 'separator' },
    { label: '歌词与悬浮窗', submenu: [
      ...widgets.map(item => ({
        label: item.label, type: 'checkbox', checked: item.active,
        async click() {
          // 原生复选框先行翻转，保存失败后也要恢复实际状态。
          try { await item.toggle() } finally { updateTrayMenu() }
        }
      })),
      { type: 'separator' },
      ...widgets.filter(item => item.unlock).map(item => ({ label: '解锁' + item.label, click: item.unlock })),
      ...widgets.map(item => ({ label: '找回' + item.label, click: item.recover }))
    ] },
    { label: '显示主界面', click: restoreMainWindowOnActivate },
    { type: 'separator' },
    { label: '退出应用', click: quitFromTray }
  ])
}

function trayPanelSnapshot() {
  return {
    ...desktopPlaybackSnapshot(),
    track: currentTrack.title === '暂无播放' ? null : {
      title: currentTrack.title, artist: currentTrack.artist, cover: currentTrack.cover
    },
    widgets: trayWidgets().map(({ id, label, active, unlock }) => ({
      id, label, active, locked: Boolean(unlock), busy: pendingTrayWidgets.has(id)
    })),
    theme: audioVisualizerService?.state().theme,
    defaultCursor: trayDefaultCursor
  }
}

/** 只分发当前可用的固定动作，异步窗口操作在同一行完成前不重复提交。 */
async function handleTrayPanelAction(action) {
  if (isQuitting || userRequestedQuit || installPreparation) return
  if (action === 'open' || action === 'quit') {
    trayPanel.hide()
    if (action === 'open') restoreMainWindowOnActivate()
    else await quitFromTray()
    return
  }
  if (['prev', 'toggle', 'next'].includes(action)) {
    if (desktopPlaybackSnapshot().available) {
      broadcastPlayerControl(action === 'toggle' ? (isPlaying ? 'pause' : 'play') : action)
    }
    return
  }
  const match = /^(toggle|unlock|recover):([a-z]+)$/.exec(action)
  if (!match || !mainWindowReady) return
  const [, operation, id] = match
  const item = trayWidgets().find(widget => widget.id === id)
  if (!item?.[operation] || pendingTrayWidgets.has(id)) return
  pendingTrayWidgets.add(id)
  trayPanel.refresh()
  try {
    await item[operation]()
  } finally {
    pendingTrayWidgets.delete(id)
    trayPanel?.refresh()
  }
}

function updateTrayMenu() {
  if (!tray || isQuitting) return
  if (process.platform === 'win32') trayPanel?.refresh()
  else tray.setContextMenu(nativeTrayMenu())
  const song = [currentTrack.title, currentTrack.artist].filter(Boolean).join(' · ')
  tray.setToolTip('BetterKuGou\n' + song + (!isPlaying && currentTrack.artist ? ' (已暂停)' : ''))
}

/** Windows 使用独立小窗，初始化期间和加载失败时仍能直接打开系统菜单。 */
function openTrayPanel(_event, bounds) {
  if (isQuitting || userRequestedQuit || installPreparation) return
  const fallback = () => {
    if (!isQuitting && tray) tray.popUpContextMenu(nativeTrayMenu())
  }
  if (!mainWindowReady || startupFailure) return fallback()
  if (!trayPanel) {
    const { createTrayPanelService } = require('./services/trayPanelService')
    trayDefaultCursor = getSettings().custom?.disableDynamicCursor === true
    trayPanel = createTrayPanelService({
      BrowserWindow, screen, ipcMain, directory: __dirname, logger,
      snapshot: trayPanelSnapshot, onAction: handleTrayPanelAction, onFailure: fallback
    })
  }
  void trayPanel.open(bounds)
}

function createTray() {
  if (tray) return tray
  const iconPath = getAppTrayIcon()
  tray = new Tray(iconPath)
  if (process.platform === 'win32') tray.on('right-click', openTrayPanel)
  tray.on('click', () => {
    trayPanel?.hide()
    // 左键单击显示/隐藏窗口
    if (mainWindow) {
      if (mainWindow.isVisible()) {
        mainWindow.hide()
      } else {
        if (mainWindow.isMinimized()) mainWindow.restore()
        noteMainWindowOpen()
        mainWindow.show(); mainWindow.focus()
      }
    } else {
      noteMainWindowOpen()
      createWindow()
    }
  })
  updateTrayMenu()
  return tray
}

/** 坐标使用 Electron DIP；显示器移除或缩放改变时把整个窗口放回可见工作区。 */
function getDesktopLyricBounds(saved) {
  const valid = saved && ['x', 'y', 'width', 'height'].every(key => Number.isFinite(saved[key]))
  const fallback = { x: 0, y: 0, width: 1920, height: 1080 }
  const area = (valid ? screen?.getDisplayMatching?.(saved) : screen?.getPrimaryDisplay?.())?.workArea || fallback
  const width = Math.min(area.width, Math.max(420, Math.round(valid ? saved.width : 800)))
  const height = Math.min(area.height, Math.max(180, Math.round(valid ? saved.height : 200)))
  const x = valid ? saved.x : area.x + (area.width - width) / 2
  const y = valid ? saved.y : area.y + area.height - height - 48
  return { x: Math.round(Math.max(area.x, Math.min(area.x + area.width - width, x))),
    y: Math.round(Math.max(area.y, Math.min(area.y + area.height - height, y))), width, height }
}

/** 仅最后移动结果落盘；关闭与退出等待同一队列，失败保留本次位置供重试。 */
function flushDesktopLyricBounds() {
  clearTimeout(desktopBoundsTimer)
  desktopBoundsTimer = null
  if (!pendingDesktopBounds) return desktopBoundsSave
  const bounds = pendingDesktopBounds
  const revision = desktopBoundsRevision
  pendingDesktopBounds = null
  desktopBoundsSave = desktopBoundsSave.then(async () => {
    // 导入/恢复设置优先于尚未开始写入的旧移动结果。
    if (revision !== desktopBoundsRevision) return true
    let writeBounds = bounds
    let writeRevision = revision
    try {
      while (true) {
        activeDesktopBoundsWrite = { bounds: writeBounds, revision: writeRevision }
        await setSettings({ desktopLyrics: { bounds: writeBounds } })
        if (writeRevision === desktopBoundsRevision) return true
        // 事务可能已排在导入后面；落盘后补回最新已接受的位置，窗口关闭时同样有效。
        writeBounds = desktopCommittedBounds
        writeRevision = desktopBoundsRevision
      }
    }
    finally { activeDesktopBoundsWrite = null }
  }).catch(error => {
    if (!pendingDesktopBounds) pendingDesktopBounds = lastDesktopBounds || getDesktopLyricBounds(desktopCommittedBounds)
    logger.error('main', '保存桌面歌词窗口位置失败', error)
    sendDesktopLyric('desktop-lyric:error', '窗口位置保存失败，移动或关闭窗口时将重试。')
    return false
  })
  return desktopBoundsSave
}

function rememberDesktopLyricBounds(win) {
  if (!win || win.isDestroyed() || !win.getBounds) return
  lastDesktopBounds = win.getBounds()
  pendingDesktopBounds = lastDesktopBounds
  clearTimeout(desktopBoundsTimer)
  desktopBoundsTimer = setTimeout(() => { void flushDesktopLyricBounds() }, 300)
  desktopBoundsTimer.unref?.()
}

function sendDesktopLyric(channel, ...payload) {
  const win = desktopLyricWindow
  if (win && !win.isDestroyed() && desktopWindowStates.get(win)?.loaded) win.webContents.send(channel, ...payload)
  // 辅助窗口消费同一已确认音源；各窗口自己的设置/位置错误不互相传播。
  if (['song-update', 'lyric-update', 'time-update', 'playback-update'].some(name => channel === `desktop-lyric:${name}`)) {
    if (channel === 'desktop-lyric:song-update') {
      islandLyricService?.send('island-lyric:song-update', payload[0], islandPreviousTrack)
    } else islandLyricService?.send(channel.replace('desktop-lyric:', 'island-lyric:'), ...payload)
    taskbarLyricService?.send(channel.replace('desktop-lyric:', 'taskbar-lyric:'), ...payload)
  }
}

/** 任务栏窗口只消费播放器快照；系统探测及可逆嵌入交给独立服务。 */
function getTaskbarLyricService() {
  if (!taskbarLyricService) {
    const { createTaskbarLyricService } = require('./services/taskbarLyricService')
    taskbarLyricService = createTaskbarLyricService({
      BrowserWindow, screen, logger, platform: process.platform,
      preload: path.join(__dirname, 'preload.js'), page: path.join(__dirname, 'taskbarLyric.html'),
      scriptPath: path.join(app.getAppPath?.() || path.join(__dirname, '..'), 'electron', 'services', 'windowsTaskbar.ps1'),
      isQuitting: () => isQuitting, onReady: replayTaskbarLyrics,
      onCloseRequest: () => { void runTaskbarTrayAction(() => saveTaskbarEnabled(false)) },
      onFailure: () => publishTaskbarState({ ...taskbarLyricService?.getState(), error: '任务栏歌词无法显示，请点击“重新显示 / 找回”重试。' }),
      onState: publishTaskbarState
    })
    const update = () => taskbarLyricService?.send('taskbar-lyric:settings-update', taskbarDisplayPreferences(getSettings()))
    nativeTheme?.on?.('updated', update)
    releaseTaskbarTheme = () => nativeTheme?.removeListener?.('updated', update)
  }
  return taskbarLyricService
}

function publishTaskbarState(state) {
  if (!isQuitting && mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('taskbar-lyric:state', state)
}

function taskbarDisplayPreferences(settings) {
  return { ...settings?.taskbarLyrics, showTranslation: settings?.playback?.showTranslation !== false,
    dark: taskbarLyricService?.getState()?.dark ?? (nativeTheme?.shouldUseDarkColors !== false),
    logoUrl: pathToFileURL(path.join(__dirname, isDev ? '../public/logo.png' : '../dist/logo.png')).href }
}

/** 暂停重开也立即恢复歌曲、歌词、时间与控制状态，不启动第二个播放时钟。 */
function replayTaskbarLyrics() {
  taskbarLyricService?.send('taskbar-lyric:settings-update', taskbarDisplayPreferences(getSettings()))
  taskbarLyricService?.send('taskbar-lyric:song-update', currentTrack.title === '暂无播放' ? null : currentTrack)
  taskbarLyricService?.send('taskbar-lyric:lyric-update', currentDesktopLyrics)
  taskbarLyricService?.send('taskbar-lyric:time-update', currentDesktopTime, {
    duration: currentDesktopDuration, playbackRate: currentDesktopPlaybackRate, advancing: false, discontinuity: true
  })
  taskbarLyricService?.send('taskbar-lyric:playback-update', desktopPlaybackSnapshot())
}

function openTaskbarLyricWindow() {
  taskbarOpening = taskbarClosing.then(() => {
    if (!taskbarLyricEnabled || isQuitting) return false
    return getTaskbarLyricService().show()
  }).catch(error => {
    logger.error('taskbar-lyrics', '打开任务栏歌词失败', error)
    publishTaskbarState({ supported: true, visible: false, error: '任务栏歌词无法显示，请重试。' })
    return false
  })
  return taskbarOpening
}

function closeTaskbarLyricWindow() {
  if (!taskbarLyricService) return taskbarClosing
  taskbarClosing = Promise.resolve(taskbarLyricService.close()).catch(error => {
    logger.error('taskbar-lyrics', '关闭任务栏歌词失败', error)
  })
  taskbarOpening = null
  return taskbarClosing
}

/** 仅成功落盘的启用偏好创建窗口，会话广播不会重开失败的窗口。 */
function syncTaskbarLyricSettings(settings) {
  if (isQuitting) return
  const enabled = process.platform === 'win32' && settings?.taskbarLyrics?.enabled === true
  const changed = taskbarLyricEnabled !== enabled
  taskbarLyricEnabled = enabled
  if (enabled) getTaskbarLyricService().configure(settings.taskbarLyrics)
  else taskbarLyricService?.configure(settings?.taskbarLyrics || {})
  if (!enabled || isQuitting) { if (changed) void closeTaskbarLyricWindow() }
  else if (changed) void openTaskbarLyricWindow()
  taskbarLyricService?.send('taskbar-lyric:settings-update', taskbarDisplayPreferences(settings))
  if (changed) updateTrayMenu()
}

async function saveTaskbarEnabled(enabled, preview = false) {
  if (isQuitting || process.platform !== 'win32') return { success: false, error: '任务栏歌词仅在 Windows 上可用。' }
  const previousOpening = taskbarOpening
  try {
    await setSettings({ taskbarLyrics: { enabled } })
    syncTaskbarLyricSettings(getSettings())
    if (enabled && taskbarLyricEnabled) {
      const opened = await (taskbarOpening && taskbarOpening !== previousOpening ? taskbarOpening : openTaskbarLyricWindow())
      if (!opened) return { success: false, error: '任务栏歌词无法显示，请重试。' }
      if (preview) taskbarLyricService?.preview()
    } else if (!enabled) await taskbarClosing
    return { success: !isQuitting, state: taskbarLyricService?.getState() }
  } catch (error) {
    logger.error('taskbar-lyrics', '保存任务栏歌词开关失败', error)
    return { success: false, error: '任务栏歌词设置保存失败，请重试。' }
  }
}

async function resetTaskbarLyricPosition() {
  if (isQuitting || process.platform !== 'win32') return { success: false, error: '任务栏歌词仅在 Windows 上可用。' }
  try {
    await setSettings({ taskbarLyrics: { displayId: 'primary', region: 'auto', windowAlignment: 'auto',
      verticalOffset: 0, marginStart: 0, marginEnd: 0 } })
    const result = await saveTaskbarEnabled(true, true)
    if (result.success) await taskbarLyricService?.resetPosition()
    return result
  } catch (error) {
    logger.error('taskbar-lyrics', '找回任务栏歌词失败', error)
    return { success: false, error: '找回任务栏歌词失败，请重试。' }
  }
}

async function runTaskbarTrayAction(action) {
  try {
    const result = await action()
    if (!result.success && !isQuitting) showAppNotice({ type: 'error', title: '任务栏歌词',
      message: result.error || '任务栏歌词操作失败，请重试。' }, { reveal: true })
  } catch (error) { logger.error('taskbar-lyrics', '任务栏歌词托盘操作失败', error) }
}

/** 仅按需创建窗口服务，不改变播放器与歌词获取链路。 */
function getIslandLyricService() {
  if (!islandLyricService) {
    const { createIslandLyricService } = require('./services/islandLyricService')
    islandLyricService = createIslandLyricService({
      BrowserWindow, screen, logger, platform: process.platform, setLyricWindowFocusable,
      preload: path.join(__dirname, 'preload.js'), page: path.join(__dirname, 'islandLyric.html'),
      isQuitting: () => isQuitting, onReady: replayIslandLyrics,
      onCloseRequest: () => { void runIslandTrayAction(() => saveIslandEnabled(false)) },
      onFailure: reportIslandWindowFailure,
      onPosition: saveIslandPosition
    })
  }
  return islandLyricService
}

function reportIslandWindowFailure() {
  if (isQuitting) return
  showAppNotice({ type: 'error', title: '灵动岛歌词',
    message: '灵动岛窗口无法显示，请在设置 → 播放与歌词中点击“重新显示 / 找回”重试。',
    id: 'island-window-failure' }, { reveal: true })
}

function openIslandLyricWindow() {
  islandOpening = getIslandLyricService().show().catch(error => {
    logger.error('island-lyrics', '打开灵动岛失败', error)
    reportIslandWindowFailure()
    return false
  })
  return islandOpening
}

/** 应用标识仅由主进程解析固定资源路径，显隐沿用已提交的偏好。 */
function islandDisplayPreferences(settings) {
  return {
    ...settings?.islandLyrics,
    showTranslation: settings?.playback?.showTranslation !== false,
    showLogo: settings?.islandLyrics?.showLogo !== false,
    opacityInRenderer: process.platform === 'linux',
    logoUrl: pathToFileURL(path.join(__dirname, isDev ? '../public/logo.png' : '../dist/logo.png')).href
  }
}

/** 拖动结束后只落盘窗口偏好，保存失败由窗口服务恢复最后已提交的位置。 */
function saveIslandPosition(position) {
  if (isQuitting) return Promise.resolve({ success: false, error: '应用正在退出。' })
  islandPositionSave = islandPositionSave.then(async () => {
    try {
      await setSettings({ islandLyrics: position })
      syncIslandLyricSettings(getSettings())
      return { success: true }
    } catch (error) {
      logger.error('island-lyrics', '保存灵动岛位置失败', error)
      return { success: false, error: '位置保存失败，请重试。' }
    }
  })
  return islandPositionSave
}

function islandDisplays() {
  const primary = screen.getPrimaryDisplay()
  return (screen.getAllDisplays?.() || [primary]).map((display, index) => ({
    id: String(display.id), primary: display.id === primary.id,
    label: `屏幕 ${index + 1}`
  }))
}

function watchIslandDisplays() {
  if (releaseIslandDisplayNotifications) return
  const update = () => {
    if (!isQuitting && mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('island-lyric:displays-changed', islandDisplays())
    if (!isQuitting && mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('taskbar-lyric:displays-changed', islandDisplays())
    syncIslandLyricView()
  }
  const events = ['display-added', 'display-removed', 'display-metrics-changed']
  for (const event of events) screen.on(event, update)
  releaseIslandDisplayNotifications = () => { for (const event of events) screen.removeListener(event, update) }
}

function syncIslandLyricView() {
  const visible = mainLyricViewVisible && mainWindow && !mainWindow.isDestroyed() &&
    mainWindow.isVisible?.() !== false && mainWindow.isMinimized?.() !== true
  const display = visible ? screen.getDisplayMatching?.(mainWindow.getBounds()) : null
  islandLyricService?.setLyricView(Boolean(visible), display?.bounds || display?.workArea)
}

/** 全屏检测仅在用户开启后运行独立系统探针，不在主进程做同步系统调用。 */
function configureIslandFullscreenMonitor(enabled) {
  if (enabled && process.platform === 'win32' && !isQuitting) {
    if (!islandFullscreenMonitor) {
      const { createFullscreenMonitor } = require('./services/fullscreenMonitor')
      islandFullscreenMonitor = createFullscreenMonitor({ logger, platform: process.platform,
        scriptPath: path.join(app.getAppPath?.() || path.join(__dirname, '..'), 'electron', 'services', 'windowsForeground.ps1'), onChange(value) {
        let bounds = value.bounds
        if (bounds && screen.screenToDipRect) bounds = screen.screenToDipRect(null, bounds)
        islandLyricService?.setExternalFullscreen({ fullscreen: value.fullscreen, bounds })
      } })
    }
    islandFullscreenMonitor.start()
  } else {
    void islandFullscreenMonitor?.stop().catch(error => logger.error('island-lyrics', '关闭全屏检测失败', error))
    islandLyricService?.setExternalFullscreen({ fullscreen: false })
  }
}

/** 首次就绪和重开都按同一顺序重放；暂停时无需等待下一次播放时间事件。 */
function replayIslandLyrics() {
  let settings
  try { settings = getSettings() } catch (error) { logger.trace('island-lyrics', '等待设置初始化', error) }
  islandLyricService?.send('island-lyric:settings-update', islandDisplayPreferences(settings))
  const song = currentTrack.trackId || currentTrack.title !== '暂无播放' ? currentTrack : null
  islandLyricService?.send('island-lyric:song-update', song, islandPreviousTrack)
  islandLyricService?.send('island-lyric:lyric-update', currentDesktopLyrics)
  islandLyricService?.send('island-lyric:time-update', currentDesktopTime, { duration: currentDesktopDuration })
  islandLyricService?.send('island-lyric:playback-update', desktopPlaybackSnapshot())
  if (currentVolume) islandLyricService?.send('island-lyric:volume-update', currentVolume)
  syncIslandLyricView()
}

/** 仅成功提交的开关生效；普通会话广播不重开失败窗口或打断正在展开的胶囊。 */
function syncIslandLyricSettings(settings) {
  const enabled = settings?.islandLyrics?.enabled === true
  const changed = islandLyricEnabled !== enabled
  islandLyricEnabled = enabled
  if (enabled) getIslandLyricService().configure(settings.islandLyrics)
  else islandLyricService?.configure(settings?.islandLyrics)
  if (!enabled || isQuitting) { islandLyricService?.close(); islandOpening = null }
  else if (changed) void openIslandLyricWindow()
  configureIslandFullscreenMonitor(enabled && settings?.islandLyrics?.hideOnFullscreen === true)
  islandLyricService?.send('island-lyric:settings-update', islandDisplayPreferences(settings))
  syncIslandLyricView()
  if (changed) updateTrayMenu()
}

async function saveIslandEnabled(enabled, preview = false) {
  if (isQuitting) return { success: false, error: '应用正在退出。' }
  const previousOpening = islandOpening
  try {
    await setSettings({ islandLyrics: { enabled } })
    // 已排队的其他设置操作可能先完成，以最新已提交值为准。
    syncIslandLyricSettings(getSettings())
    // 首次启用复用设置广播启动的任务，加载失败不在同一次点击中暗中重试。
    if (enabled && islandLyricEnabled && !await (islandOpening && islandOpening !== previousOpening
      ? islandOpening : openIslandLyricWindow())) {
      return { success: false, error: '灵动岛窗口未能显示，请重试。', notified: true }
    }
    if (enabled && islandLyricEnabled && preview) islandLyricService?.preview()
    return { success: !isQuitting }
  } catch (error) {
    logger.error('island-lyrics', '保存灵动岛开关失败', error)
    return { success: false, error: '灵动岛设置保存失败，请重试。' }
  }
}

async function runIslandTrayAction(action) {
  try {
    const result = await action()
    if (!result.success && !result.notified && !isQuitting) showAppNotice({
      type: 'error', title: '灵动岛歌词', message: result.error || '操作失败，请重试。'
    }, { reveal: true })
  } catch (error) { logger.error('island-lyrics', '灵动岛操作失败', error) }
}

function desktopPlaybackSnapshot() {
  return { playing: isPlaying, time: currentDesktopTime, duration: currentDesktopDuration,
    available: mainWindowReady && currentTrack.title !== '暂无播放' && !isQuitting && !installPreparation }
}

/** Electron 32 在 Windows 上设置可聚焦性时会激活下一扇可见窗口，并改写任务栏登记。
 * 只在锁定或模式变化时调用，先隐藏原生窗口，交给歌词显隐策略决定是否无焦点恢复。 */
function setLyricWindowFocusable(win, focusable) {
  const temporarilyHidden = process.platform === 'win32' && win.isVisible()
  if (temporarilyHidden) win.hide()
  win.setFocusable(focusable)
  if (process.platform === 'win32' && focusable) win.setSkipTaskbar(true)
  return temporarilyHidden
}

/** Apply native visibility, opacity and the single unlock hotspot without changing persisted preferences. */
function updateDesktopLyricPolicy(temporarilyHidden = false) {
  const win = desktopLyricWindow
  const state = win && desktopWindowStates.get(win)
  if (!win || win.isDestroyed() || !state?.loaded || state.closing || isQuitting) return
  const preferences = state.preferences || normalizeDesktopLyrics({})
  const bounds = win.getContentBounds?.() || win.getBounds()
  const desktopDisplay = screen?.getDisplayMatching?.(bounds)
  const mainVisible = Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible?.() !== false && !mainWindow.isMinimized?.())
  const mainDisplay = mainVisible ? screen?.getDisplayMatching?.(mainWindow.getBounds()) : null
  const sameDisplay = Boolean(desktopDisplay && mainDisplay &&
    (desktopDisplay.id != null && mainDisplay.id != null ? desktopDisplay.id === mainDisplay.id :
      sameMonitorBounds(desktopDisplay.bounds || desktopDisplay.workArea, mainDisplay.bounds || mainDisplay.workArea)))
  const observation = desktopForegroundMonitor?.getSnapshot()
  let fullscreenOnDisplay = false
  if (observation?.fullscreen && process.platform === 'win32') {
    // Win32 reports physical monitor pixels. BrowserWindow bounds and cursor positions are DIP.
    const monitorBounds = screen?.screenToDipRect?.(null, observation.bounds)
    fullscreenOnDisplay = sameMonitorBounds(monitorBounds, desktopDisplay?.bounds)
  }
  const forceVisible = state.recoveryUntil > Date.now()
  const policy = evaluateDesktopLyricPolicy({ preferences, playing: isPlaying, bounds,
    cursor: screen?.getCursorScreenPoint?.(), mainVisible, lyricViewVisible: mainLyricViewVisible,
    sameDisplay, fullscreenOnDisplay, forceVisible })
  const previous = state.policy
  state.policy = policy
  if (previous?.alwaysOnTop !== policy.alwaysOnTop) win.setAlwaysOnTop?.(policy.alwaysOnTop)
  if (previous?.opacity !== policy.opacity) win.setOpacity?.(policy.opacity)
  if (previous?.ignoreMouse !== policy.ignoreMouse) win.setIgnoreMouseEvents?.(policy.ignoreMouse, { forward: true })
  if (previous?.hidden !== policy.hidden) {
    win.webContents.send('desktop-lyric:runtime-state', { hidden: policy.hidden })
  }
  if (previous?.hidden !== policy.hidden || (temporarilyHidden && !policy.hidden)) {
    if (policy.hidden) win.hide?.()
    else if (win.showInactive) win.showInactive()
    else win.show()
  }
  // No foreground process is needed while another policy already keeps this window hidden.
  const monitorFullscreen = preferences.hideOnFullscreen === true && process.platform === 'win32' && !forceVisible &&
    !(preferences.autoHidePaused === true && !isPlaying) &&
    !(preferences.hideOnLyricView !== false && mainVisible && mainLyricViewVisible && sameDisplay)
  if (monitorFullscreen && !desktopForegroundMonitor) {
    desktopForegroundMonitor = createWindowsForegroundMonitor({ platform: process.platform,
      scriptPath: path.join(app.getAppPath(), 'electron', 'services', 'windowsForeground.ps1'),
      onChange: () => { void Promise.resolve().then(updateDesktopLyricPolicy) },
      onError: error => {
        logger.warn('desktop-lyrics', '外部全屏检测暂不可用', error)
        sendDesktopLyric('desktop-lyric:error', '无法检测外部全屏窗口，桌面歌词保持显示；重新开启此选项可重试。')
      } })
  }
  void desktopForegroundMonitor?.configure({ enabled: monitorFullscreen, efficientMode: preferences.efficientMode })
    .catch(error => logger.warn('desktop-lyrics', '停止外部全屏检测失败', error))
  const interval = policy.monitorPointer || forceVisible ? (preferences.efficientMode ? 300 : 100) : 0
  if (interval !== desktopPolicyInterval) {
    clearInterval(desktopPolicyTimer)
    desktopPolicyInterval = interval
    desktopPolicyTimer = interval ? setInterval(updateDesktopLyricPolicy, interval) : null
    desktopPolicyTimer?.unref?.()
  }
}

/** Closing or quitting releases only our pointer timer and read-only foreground helper. */
function stopDesktopLyricPolicy() {
  clearInterval(desktopPolicyTimer)
  desktopPolicyTimer = null
  desktopPolicyInterval = 0
  return (desktopForegroundMonitor?.stop() || Promise.resolve())
    .catch(error => logger.warn('desktop-lyrics', '清理外部全屏检测失败', error))
}

/** 每次就绪或重开均重放完整状态，暂停状态同样立即定位。 */
function replayDesktopLyrics() {
  syncDesktopLyricSettings()
  sendDesktopLyric('desktop-lyric:song-update', currentTrack.title === '暂无播放' ? null : currentTrack)
  sendDesktopLyric('desktop-lyric:lyric-update', currentDesktopLyrics)
  // 缓存只用于首帧定位；新的真实音频采样到达前，旧时间不得授权继续插值。
  const timing = { duration: currentDesktopDuration, playbackRate: currentDesktopPlaybackRate,
    advancing: false, discontinuity: true }
  sendDesktopLyric('desktop-lyric:time-update', currentDesktopTime, timing)
  sendDesktopLyric('desktop-lyric:playback-update', { ...desktopPlaybackSnapshot(), ...timing })
  updateDesktopLyricPolicy()
}

/** 就绪与关闭回调绑定创建时窗口；旧窗口不能清除或重新显示新窗口。 */
function createDesktopLyricWindow() {
  if (isQuitting) return null
  if (desktopLyricWindow && !desktopLyricWindow.isDestroyed()) return desktopLyricWindow
  let savedPreferences
  try { savedPreferences = getSettings().desktopLyrics } catch (error) {
    logger.trace('main', '桌面歌词使用默认窗口设置，等待设置就绪', error)
  }
  const saved = lastDesktopBounds ?? savedPreferences?.bounds
  const locked = savedPreferences?.locked === true
  const win = new BrowserWindow({
    ...getDesktopLyricBounds(saved), minWidth: 420, minHeight: 180,
    frame: false, transparent: true, alwaysOnTop: true, skipTaskbar: true,
    // 透明窗口使用界面缩放手柄，避免平台原生 resize 破坏透明背景。
    resizable: false, movable: !locked, minimizable: false, maximizable: false,
    closable: true, focusable: !locked, show: false,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), nodeIntegration: false,
      contextIsolation: true, backgroundThrottling: false }
  })
  desktopLyricWindow = win
  const state = { loaded: false, closing: false, locked, resize: null, resolve: null, timeout: null }
  state.ready = new Promise(resolve => { state.resolve = resolve })
  desktopWindowStates.set(win, state)
  const finish = (success) => { clearTimeout(state.timeout); state.resolve(success) }
  const fail = (error) => {
    if (state.closing) return
    logger.error('main', '桌面歌词窗口加载失败', error)
    finish(false)
    state.closing = true
    if (desktopLyricWindow === win) { desktopLyricWindow = null; desktopLyricEnabled = false; void stopDesktopLyricPolicy(); updateTrayMenu() }
    if (!win.isDestroyed()) win.destroy()
  }
  const fitDisplay = () => {
    if (win !== desktopLyricWindow || win.isDestroyed() || state.closing) return
    win.setBounds(getDesktopLyricBounds(win.getBounds()))
    rememberDesktopLyricBounds(win)
    updateDesktopLyricPolicy()
  }
  for (const event of ['display-removed', 'display-metrics-changed']) screen?.on?.(event, fitDisplay)
  win.on('move', () => { if (state.loaded && !state.closing) { rememberDesktopLyricBounds(win); updateDesktopLyricPolicy() } })
  win.on('resize', () => { if (state.loaded && !state.closing) { rememberDesktopLyricBounds(win); updateDesktopLyricPolicy() } })
  win.on('close', () => {
    if (state.loaded) rememberDesktopLyricBounds(win)
    state.closing = true
    if (desktopLyricWindow === win) void stopDesktopLyricPolicy()
    finish(false)
    void flushDesktopLyricBounds()
  })
  win.on('closed', () => {
    state.closing = true
    finish(false)
    for (const event of ['display-removed', 'display-metrics-changed']) screen?.removeListener?.(event, fitDisplay)
    if (desktopLyricWindow === win) { desktopLyricWindow = null; desktopLyricEnabled = false; void stopDesktopLyricPolicy(); updateTrayMenu() }
  })
  win.on('ready-to-show', () => {
    if (isQuitting || state.closing || win !== desktopLyricWindow || win.isDestroyed()) { finish(false); return }
    state.loaded = true
    replayDesktopLyrics()
    finish(true)
  })
  win.webContents.on?.('render-process-gone', (_event, details) => fail(new Error(`桌面歌词渲染退出: ${details?.reason || 'unknown'}`)))
  state.timeout = setTimeout(() => fail(new Error('桌面歌词加载超时')), 10000)
  state.timeout.unref?.()
  win.loadFile(path.join(__dirname, 'desktopLyric.html')).catch(fail)
  desktopLyricEnabled = true
  updateTrayMenu()
  return win
}

function closeDesktopLyricWindow() {
  const win = desktopLyricWindow
  desktopLyricWindow = null
  desktopLyricEnabled = false
  void stopDesktopLyricPolicy()
  if (win && !win.isDestroyed()) {
    const state = desktopWindowStates.get(win)
    if (state) state.closing = true
    win.close()
  }
  updateTrayMenu()
}

async function showDesktopLyricWindow() {
  try {
    const win = createDesktopLyricWindow()
    if (!win || !await desktopWindowStates.get(win).ready || isQuitting || win !== desktopLyricWindow || win.isDestroyed()) return false
    replayDesktopLyrics()
    return true
  } catch (error) {
    logger.error('main', '打开桌面歌词失败', error)
    return false
  }
}

async function toggleDesktopLyricWindow() {
  if (isQuitting) return false
  if (desktopLyricEnabled) { closeDesktopLyricWindow(); return false }
  return showDesktopLyricWindow()
}

async function resetDesktopLyricPosition() {
  if (isQuitting) return false
  const result = await saveDesktopPreference({ desktopLyrics: { locked: false } })
  if (!result.success) return false
  lastDesktopBounds = getDesktopLyricBounds(null)
  if (!await showDesktopLyricWindow()) return false
  desktopWindowStates.get(desktopLyricWindow).recoveryUntil = Date.now() + 5000
  desktopLyricWindow.setBounds(lastDesktopBounds)
  updateDesktopLyricPolicy()
  rememberDesktopLyricBounds(desktopLyricWindow)
  return flushDesktopLyricBounds()
}

/** 锁定时歌词窗口不能接收点击，托盘操作失败显示主窗口统一通知。 */
async function runDesktopTrayAction(action, message) {
  try {
    const result = await action()
    if (result === true || result?.success === true) return
    showAppNotice({ type: 'error', title: '桌面歌词', message: result?.error || message }, { reveal: true })
  } catch (error) {
    logger.error('main', message, error)
  }
}

/** 窗口按钮只确认已经落盘的偏好，写入失败时重新同步原值并返回可见错误。 */
async function saveDesktopPreference(patch) {
  try {
    const settings = await setSettings(patch)
    syncDesktopLyricSettings(settings)
    return { success: true }
  } catch (error) {
    logger.error('main', '保存桌面歌词偏好失败', error)
    syncDesktopLyricSettings()
    return { success: false, error: '设置保存失败，请重试。' }
  }
}

/** 桌面歌词只接收已提交的白名单显示偏好，创建和重新打开时应用同一快照。 */
function syncDesktopLyricSettings(settings) {
  const generation = ++desktopAppearanceGeneration
  if (!settings) {
    try { settings = getSettings() } catch (error) {
      // 托盘可能在初始化完成前打开歌词，先显示默认值，初始化后再由订阅同步。
      logger.trace('main', '桌面歌词等待设置初始化', error)
    }
  }
  const value = settings?.desktopLyrics || {}
  if (settings) {
    const boundsKey = JSON.stringify(value.bounds || null)
    const ownWrite = activeDesktopBoundsWrite && boundsKey === JSON.stringify(activeDesktopBoundsWrite.bounds)
    const obsoleteWrite = ownWrite && activeDesktopBoundsWrite.revision !== desktopBoundsRevision
    if (!obsoleteWrite && boundsKey !== desktopCommittedBoundsKey) {
      desktopCommittedBoundsKey = boundsKey
      desktopCommittedBounds = value.bounds || null
      // 本地落盘广播只确认写入，不能把正在拖动的窗口拉回旧位置。
      if (!ownWrite) {
        desktopBoundsRevision++
        lastDesktopBounds = value.bounds ? getDesktopLyricBounds(value.bounds) : null
        pendingDesktopBounds = null
        clearTimeout(desktopBoundsTimer)
        desktopBoundsTimer = null
        if (desktopLyricWindow && !desktopLyricWindow.isDestroyed()) {
          const bounds = getDesktopLyricBounds(lastDesktopBounds)
          if (JSON.stringify(desktopLyricWindow.getBounds?.()) !== JSON.stringify(bounds)) desktopLyricWindow.setBounds(bounds)
        }
      }
    }
  }
  if (!desktopLyricWindow || desktopLyricWindow.isDestroyed()) return
  const { bounds: _bounds, ...display } = normalizeDesktopLyrics(value)
  const preferences = { ...display, showTranslation: settings?.playback?.showTranslation !== false }
  const windowState = desktopWindowStates.get(desktopLyricWindow)
  windowState.preferences = preferences
  let temporarilyHidden = false
  if (windowState.locked !== preferences.locked) {
    windowState.locked = preferences.locked
    if (preferences.locked) windowState.resize = null
    desktopLyricWindow.setMovable(!preferences.locked)
    temporarilyHidden = setLyricWindowFocusable(desktopLyricWindow, !preferences.locked)
    updateTrayMenu()
  }
  updateDesktopLyricPolicy(temporarilyHidden)
  const custom = settings?.custom
  const hasDesktopStyles = Array.isArray(custom?.themePackages) && custom.themePackages.some(theme => theme?.id === custom.theme && theme.desktopCss)
  // Ordinary preference/session broadcasts must not briefly remove an active appearance sheet.
  if (custom && !hasDesktopStyles) preferences.appearance = null
  desktopLyricWindow.webContents.send('desktop-lyric:settings-update', preferences)
  // Builtins retain the independent classic/gradient/minimal appearance. A selected package may add desktop rules.
  if (!hasDesktopStyles) return
  const win = desktopLyricWindow
  loadThemeCatalog().then(catalog => {
    if (generation !== desktopAppearanceGeneration || win !== desktopLyricWindow || win.isDestroyed()) return
    const theme = catalog.getThemePackage(custom.theme, custom)
    const appearance = theme?.desktopCss ? { tokens: theme.tokens, css: catalog.compileThemeCss(theme.desktopCss, 'desktop') } : null
    win.webContents.send('desktop-lyric:settings-update', { ...preferences, appearance })
  }).catch(error => {
    logger.warn('main', '桌面歌词主题应用失败，保留默认外观', error)
    if (generation === desktopAppearanceGeneration && win === desktopLyricWindow && !win.isDestroyed()) win.webContents.send('desktop-lyric:settings-update', { ...preferences, appearance: null })
  })
}

/** 广播成功落盘的设置，并同步现有桌面歌词窗口。 */
function subscribeToSettingsUpdates() {
  unsubscribeSettings?.()
  unsubscribeSettings = onSettingsChange((nextSettings) => {
    syncTelemetryConsent(nextSettings)
    void networkProxyService?.configure(nextSettings.software.proxy).catch(error => logger.warn('network-proxy', '应用已保存的代理设置失败', { code: error.code || error.name }))
    BrowserWindow.getAllWindows().forEach((win) => {
      if (!win.isDestroyed() && !trayPanel?.owns(win)) win.webContents.send('settings:updated', nextSettings)
    })
    if (trayDefaultCursor !== (nextSettings.custom?.disableDynamicCursor === true)) {
      trayDefaultCursor = nextSettings.custom?.disableDynamicCursor === true
      trayPanel?.refresh()
    }
    syncDesktopLyricSettings(nextSettings)
    syncIslandLyricSettings(nextSettings)
    syncTaskbarLyricSettings(nextSettings)
    audioVisualizerService?.apply(nextSettings.audioVisualizer)
    updateService?.configure(nextSettings.software.updates)
    playlistCacheService?.configure(nextSettings)
    lyricLibraryService?.configure(nextSettings)
    musicDownloadService?.configure(nextSettings).catch(error => logger.error('music-download', '应用下载设置失败', error))
    audioEffectsIntegration?.configure(nextSettings).catch(error => logger.error('audio-effects', '应用音效设置失败', error))
  })
}

/** Only a saved local opt-in enables the sender. Enabling it in the foreground counts this visit. */
function syncTelemetryConsent(settings) {
  const enabled = settings.software?.telemetryEnabled === true
  if (isQuitting || !telemetryService || telemetryEnabled === enabled) return
  telemetryEnabled = enabled
  void telemetryService.configure(enabled).catch(error => logger.warn('telemetry', '应用本机统计设置失败', { code: error.code || error.name }))
  if (enabled && mainWindowReady && mainWindow?.isFocused()) markTelemetryActivity()
}

function markTelemetryActivity() {
  if (telemetryEnabled && !isQuitting && !startupFailure) {
    void telemetryService.markActive().catch(error => logger.warn('telemetry', '保存活跃报告失败', { code: error.code || error.name }))
  }
}

/** A deliberate tray/Dock/relaunch open may have to wait for a newly created or reloaded renderer. */
function noteMainWindowOpen() {
  countNextRefocus = false
  if (mainWindowReady) markTelemetryActivity()
  else countNextWindowReady = true
}

function initializeTelemetry() {
  const { createTelemetryService } = require('./services/telemetryService')
  const { getTelemetryEnvironment } = require('./services/telemetryEnvironment')
  telemetryService = createTelemetryService({
    directory: path.join(app.getPath('userData'), 'telemetering'),
    environment: () => getTelemetryEnvironment(app), logger
  })
  countNextWindowReady ||= !require('./autoLaunch').wasOpenedAtLogin(app)
  syncTelemetryConsent(getSettings())
}

/** The isolated native host owns plugin code; this integration only exposes fixed main-window capabilities. */
function initializeAudioEffects() {
  const { utilityProcess, MessageChannelMain } = require('electron')
  const { createAudioEffectsIntegration } = require('./services/audioEffectsIntegration')
  audioEffectsIntegration = createAudioEffectsIntegration({ app, ipcMain, protocol, utilityProcess, MessageChannelMain,
    dialog, getMainWindow: () => mainWindow, isMainWindowSender, isQuitting: () => isQuitting,
    canCapturePlayback: identity => playlistCacheService?.canCapturePlayback(identity) === true,
    getSettings, setSettings, logger })
  void audioEffectsIntegration.initialize().catch(error => logger.error('audio-effects', '初始化音频效果失败', error))
}

/** AppImage 的启动环境优先于 DEB/RPM 由打包器写入的格式标记。 */
function getInstalledUpdateFormat() {
  if (!app.isPackaged || process.platform !== 'linux') return null
  const appImage = process.env.APPIMAGE
  if (appImage && path.isAbsolute(appImage) && path.extname(appImage).toLowerCase() === '.appimage') return 'AppImage'
  try {
    const format = readFileSync(path.join(process.resourcesPath, 'package-type'), 'utf8').trim()
    return ['deb', 'rpm'].includes(format) ? format : null
  } catch (error) {
    if (error.code !== 'ENOENT') logger.trace('updates', '读取 Linux 安装格式失败', { code: error.code })
    return null
  }
}

async function runVisualizerTrayAction(action) {
  try { await action() }
  catch (error) {
    logger.warn('audio-visualizer', '托盘可视化操作失败', error)
    showAppNotice({ type: 'error', title: '音频可视化', message: '可视化窗口操作失败。' }, { reveal: true })
  }
}

function initializeAudioVisualizer() {
  const { createAudioVisualizerService } = require('./services/audioVisualizerService')
  audioVisualizerService = createAudioVisualizerService({
    BrowserWindow, screen, platform: process.platform, ozone: app.commandLine.getSwitchValue?.('ozone-platform'),
    preload: path.join(__dirname, 'preload.js'), page: path.join(__dirname, 'audioVisualizer.html'),
    getMainWindow: () => mainWindow, canShow: () => !isQuitting && !installPreparation,
    setSettings, setFocusable: setLyricWindowFocusable, logger, onWindowChange: updateTrayMenu,
    onError: message => showAppNotice({ id: 'audio-visualizer', title: '音频可视化', type: 'error', message })
  })
  ipcMain.handle('audio-visualizer:get-state', event => isMainWindowSender(event) || audioVisualizerService.isSender(event)
    ? audioVisualizerService.state() : null)
  ipcMain.handle('audio-visualizer:set-preferences', (event, value) => isMainWindowSender(event) && !isQuitting
    ? audioVisualizerService.setPreferences(value) : null)
  ipcMain.handle('audio-visualizer:show', event => isMainWindowSender(event) && !isQuitting ? audioVisualizerService.show() : null)
  ipcMain.handle('audio-visualizer:hide', async event => {
    if (isQuitting) return null
    if (isMainWindowSender(event)) return audioVisualizerService.hide()
    if (!audioVisualizerService.isSender(event)) return null
    await runVisualizerTrayAction(() => audioVisualizerService.hide())
    return audioVisualizerService.state()
  })
  ipcMain.handle('audio-visualizer:reset-position', event => isMainWindowSender(event) && !isQuitting
    ? audioVisualizerService.resetPosition() : null)
  ipcMain.on('audio-visualizer:preview', (event, active) => {
    if (isMainWindowSender(event) && !isQuitting) audioVisualizerService.setPreview(active)
  })
  ipcMain.on('audio-visualizer:theme', (event, theme) => {
    if (isMainWindowSender(event) && !isQuitting) {
      audioVisualizerService.setTheme(theme)
      trayPanel?.refresh()
    }
  })
  ipcMain.on('audio-visualizer:frame', (event, frame) => {
    if (isMainWindowSender(event) && !isQuitting) audioVisualizerService.acceptFrame(frame)
  })
  audioVisualizerService.apply(getSettings().audioVisualizer)
  updateTrayMenu()
}

/** Keep device ownership separate from plugin processing and bind it to the main renderer lifecycle. */
function initializeAudioOutput() {
  const { utilityProcess, MessageChannelMain } = require('electron')
  const { createAudioOutputIntegration } = require('./services/audioOutputIntegration')
  audioOutputIntegration = createAudioOutputIntegration({ app, ipcMain, utilityProcess, MessageChannelMain,
    getMainWindow: () => mainWindow, isMainWindowSender, isQuitting: () => isQuitting, logger })
}

function resetAudioOutput() {
  void audioOutputIntegration?.reset().catch(error => logger.warn('audio-output', '释放 Windows 音频设备失败', error))
}

/** 更新进程使用 Chromium 网络栈和系统代理，启动窗口无需等待。 */
function initializeUpdateService() {
  const { utilityProcess } = require('electron')
  let previousStatus = 'idle'
  updateService = createUpdateService({
    utilityProcess,
    workerPath: app.isPackaged
      ? path.join(process.resourcesPath, 'updater', 'updateWorker.cjs')
      : path.join(app.getAppPath(), 'electron', 'services', 'updateWorker.cjs'),
    downloadRoot: path.join(app.getPath('userData'), 'updates'),
    currentVersion: app.getVersion(),
    executable: app.isPackaged && process.platform === 'win32' ? process.execPath : undefined,
    platform: process.platform,
    arch: process.arch,
    preferredFormat: getInstalledUpdateFormat(),
    logger,
    onQuickFailure: (message, exiting) => {
      if (isQuitting) return
      showAppNotice({ type: 'error', title: '更新未完成', message }, { reveal: exiting })
    },
    onState: (state) => {
      if (!isQuitting && mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('updates:state', state)
        if (state.status === 'readyToRestart' && previousStatus !== state.status) {
          showAppNotice({ type: 'success', title: '更新已就绪', message: '可在「更新与备份」立即重启，也可继续听歌，下次退出时更新。' })
        }
      }
      previousStatus = state.status
    }
  })
  updateService.configure(getSettings().software.updates)
}

function initializeNetworkProxy() {
  const { session } = require('electron')
  if (!session?.fromPartition || typeof app.setProxy !== 'function') return
  const { createNetworkProxyService } = require('./services/networkProxy.js')
  const { configureMediaProxy } = require('./services/mediaProxy.cjs')
  mediaProxyModules = { http: require.resolve('http-proxy-agent'), https: require.resolve('https-proxy-agent') }
  networkProxyService = createNetworkProxyService({ app, session, logger, onRoutes(server) {
    mediaProxyServer = server
    configureMediaProxy(server)
    backendService.configureProxy?.(server, mediaProxyModules)
    playlistCacheService?.configureProxy?.(server, mediaProxyModules)
    musicDownloadService?.configureProxy?.(server, mediaProxyModules)
  } })
  const settings = getSettings().software.proxy
  const configure = networkProxyService.configure(settings).catch(error => logger.warn('network-proxy', '初始化代理设置失败', { code: error.code || error.name }))
  if (settings?.mode === 'custom' || settings?.mode === 'direct') return configure
}

/** 持久化与缓存下载在独立 Worker 执行，初始化不等待外网。 */
function initializePlaylistCacheService() {
  playlistCacheService = createPlaylistCacheService({
    workerPath: app.isPackaged
      ? path.join(process.resourcesPath, 'playlist-cache', 'playlistCacheWorker.cjs')
      : path.join(app.getAppPath(), 'electron', 'services', 'playlistCacheWorker.cjs'),
    cacheRoot: getSettings().download.offlineCachePath || path.join(app.getPath('userData'), 'offline-playlists'),
    openPlaybackStream: (leaseId, url, size, identity) => audioEffectsIntegration?.openCacheStream(leaseId, url, size, identity),
    logger,
    onState: (state) => {
      if (!isQuitting && mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('playlist-cache:state', state)
    },
    onAuthExpired: (identity) => {
      if (!isQuitting && mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('playlist-cache:auth-expired', identity)
    },
    onSourceReady: (source) => {
      if (!isQuitting && mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('playlist-cache:source-ready', source)
    }
  })
  playlistCacheService.configureProxy?.(mediaProxyServer, mediaProxyModules)
  playlistCacheService.configure(getSettings())
  protocol?.handle('bk-cache', request => playlistCacheService.handleRequest(request))
}

/** 歌词库使用固定私有目录，按已提交偏好读写并广播用户版本选择。 */
function initializeLyricLibraryService() {
  lyricLibraryService = createLyricLibraryService({
    root: path.join(app.getPath('userData'), 'lyric-library'),
    logger,
    onChanged: (change) => {
      if (!isQuitting && mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('lyric-library:changed', change)
    }
  })
  lyricLibraryService.configure(getSettings())
}

/** Music file exports own a worker; cache leases and selected lyrics remain private to the main process. */
function initializeMusicDownloadService() {
  musicDownloadService = createMusicDownloadService({
    workerPath: app.isPackaged ? path.join(process.resourcesPath, 'music-download', 'musicDownloadWorker.cjs') : path.join(app.getAppPath(), 'electron', 'services', 'musicDownloadWorker.cjs'),
    root: path.join(app.getPath('userData'), 'music-downloads'),
    defaultDownloadPath: getSettings().download.downloadPath || app.getPath('music'),
    logger,
    onState: state => { if (!isQuitting && mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('downloads:state', state) },
    onAuthExpired: identity => {
      const state = playlistCacheService?.getState()
      if (!isQuitting && mainWindow && !mainWindow.isDestroyed() && state?.userId && String(state.userId) === String(identity.userId)) {
        mainWindow.webContents.send('playlist-cache:auth-expired', { userId: state.userId, generation: state.generation })
      }
    },
    getCachedFile: (song, quality) => playlistCacheService?.acquireDownloadSource({ hash: song.hash, quality, source: song.source, sourceUserId: song.sourceUserId }),
    async getDownloadLyrics(song) {
      if (getSettings().playback?.lyricLibrary?.enabled && lyricLibraryService) {
        const record = await lyricLibraryService.read(song.hash)
        const selected = record?.versions?.find(version => version.id === record.selectedVersionId)?.data
        if (selected?.decodeContent) return { content: selected.decodeContent }
      }
      const cached = await playlistCacheService?.readLyrics(song.hash)
      const data = cached?.data || cached
      return data?.decodeContent ? { content: data.decodeContent } : null
    }
  })
  musicDownloadService.configureProxy?.(mediaProxyServer, mediaProxyModules)
  void musicDownloadService.configure(getSettings()).catch(error => logger.error('music-download', '初始化下载设置失败', error))
}

function getDownloadsForSender(event) {
  if (isQuitting || !isMainWindowSender(event)) throw new Error('下载操作只能从应用主窗口发起。')
  if (!musicDownloadService) throw new Error('下载服务尚未就绪，请稍后重试。')
  return musicDownloadService
}
for (const [channel, method] of Object.entries({ 'get-state': 'getState', enqueue: 'enqueue', pause: 'pause', resume: 'resume', cancel: 'cancel', retry: 'retry', 'retry-metadata': 'retryMetadata' })) {
  ipcMain.handle(`downloads:${channel}`, (event, argument) => getDownloadsForSender(event)[method](argument))
}
ipcMain.handle('downloads:reveal', async (event, id) => {
  const service = getDownloadsForSender(event)
  const file = await service.getFile(id)
  if (getDownloadsForSender(event) !== service) return false
  shell.showItemInFolder(file)
  return true
})
ipcMain.handle('downloads:choose-directory', async event => {
  const service = getDownloadsForSender(event)
  if (downloadDirectorySelection) return { canceled: true }
  downloadDirectorySelection = true
  try {
    const selected = await dialog.showOpenDialog(mainWindow, { title: '选择歌曲下载目录', defaultPath: getSettings().download.downloadPath || app.getPath('music'), properties: ['openDirectory', 'createDirectory', 'promptToCreate'] })
    if (selected.canceled || !selected.filePaths?.length || getDownloadsForSender(event) !== service) return { canceled: true }
    return { path: selected.filePaths[0] }
  } finally { downloadDirectorySelection = false }
})

/** 歌词库只接受主窗口顶层请求，文件路径与持久化策略由主进程掌握。 */
function getLyricLibraryForSender(event) {
  if (isQuitting || !isMainWindowSender(event)) throw new Error('歌词管理操作只能从应用主窗口发起。')
  if (!lyricLibraryService) throw new Error('歌词管理尚未就绪，请稍后重试。')
  return lyricLibraryService
}

for (const [channel, method] of Object.entries({ list: 'list', read: 'read', 'save-online': 'saveOnline', 'save-edit': 'saveEdit', select: 'select' })) {
  ipcMain.handle(`lyric-library:${channel}`, (event, argument) => getLyricLibraryForSender(event)[method](argument))
}

/** 离线资源 IPC 只允许主窗口顶层，不接受调用方指定的文件路径。 */
function getPlaylistCacheForSender(event) {
  if (isQuitting || !isMainWindowSender(event)) throw new Error('离线缓存操作只能从应用主窗口发起。')
  if (!playlistCacheService) throw new Error('离线缓存尚未就绪，请稍后重试。')
  return playlistCacheService
}

/** 目录只能来自原生选择框，迁移校验完成后才持久化；重复点击共用忙碌状态。 */
ipcMain.handle('playlist-cache:choose-directory', async (event) => {
  const service = getPlaylistCacheForSender(event)
  if (cacheDirectorySelection) return { error: { code: 'CACHE_MIGRATION_BUSY', message: '正在选择或迁移缓存目录，请稍候。' } }
  cacheDirectorySelection = true
  try {
    const selected = await dialog.showOpenDialog(mainWindow, {
      title: '选择缓存存储位置', buttonLabel: '选择并迁移',
      message: '全部账号的已有缓存将迁移到所选文件夹下的 offline-playlists 专用目录。',
      defaultPath: path.dirname(service.getState().cacheDirectory),
      properties: ['openDirectory', 'createDirectory', 'promptToCreate']
    })
    if (selected.canceled || !selected.filePaths?.length) return { canceled: true }
    if (getPlaylistCacheForSender(event) !== service) return { canceled: true }
    const target = path.join(selected.filePaths[0], 'offline-playlists')
    const state = await service.changeDirectory(target, setOfflineCacheDirectory)
    return { state }
  } catch (error) {
    logger.warn('playlistCache', '迁移缓存目录失败', { name: error?.name, code: error?.code })
    return { error: { code: error?.code || 'CACHE_MIGRATION_FAILED', message: error?.code?.startsWith('CACHE_MIGRATION_') ? error.message : '缓存迁移失败，原缓存已保留，请检查磁盘空间和目录权限后重试。' } }
  } finally {
    cacheDirectorySelection = false
  }
})

for (const [channel, method] of Object.entries({
  'set-session': 'setSession', 'get-state': 'getState', 'read-playlist': 'readPlaylist',
  'touch-playlist': 'touchPlaylist', 'update-playlist': 'updatePlaylist', 'list-songs': 'listSongs', 'remove-song': 'removeSong', 'invalidate-source': 'invalidateSource',
  'put-playlist': 'putPlaylist', 'remove-playlist': 'removePlaylist', 'cache-song': 'cacheSong', 'get-source': 'getSource',
  'release-source': 'releaseSource', 'read-lyrics': 'readLyrics', 'put-lyrics': 'putLyrics',
  'get-artwork': 'getArtwork', 'get-artwork-for-display': 'getArtworkForDisplay', 'cache-artwork': 'cacheArtwork', pause: 'pause', resume: 'resume',
  retry: 'retry', 'retry-network': 'retryNetwork', clear: 'clear'
})) {
  ipcMain.handle(`playlist-cache:${channel}`, (event, argument) => {
    const service = getPlaylistCacheForSender(event)
    if (channel !== 'set-session') return service[method](argument)
    const downloadSession = argument?.userId && argument?.token ? { userid: String(argument.userId), token: String(argument.token) } : null
    const result = service.setSession(argument)
    if (!musicDownloadService) return result
    const downloadResult = musicDownloadService.setSession(downloadSession).catch(error => logger.error('music-download', '切换下载账号失败', error))
    return Promise.all([downloadResult, result]).then(([, state]) => state)
  })
}

/** 更新桥接仅允许主窗口的顶层页面，路径与下载地址不接收渲染输入。 */
function getUpdatesForSender(event) {
  if (isQuitting || !mainWindow || mainWindow.isDestroyed() ||
      event.sender !== mainWindow.webContents || event.senderFrame !== mainWindow.webContents.mainFrame) {
    throw new Error('更新操作只能从应用主窗口发起。')
  }
  if (!updateService) throw new Error('更新服务尚未就绪，请稍后重试。')
  return updateService
}

ipcMain.handle('updates:get-state', (event) => getUpdatesForSender(event).getState())
ipcMain.handle('network-proxy:get-state', event => isMainWindowSender(event) && !isQuitting ? networkProxyService?.getState() ?? null : null)
ipcMain.handle('network-proxy:refresh', async (event, testServer) => {
  if (!isMainWindowSender(event) || isQuitting || !networkProxyService) return null
  return networkProxyService.refresh(testServer === true)
})
ipcMain.handle('updates:check', (event) => getUpdatesForSender(event).check())
ipcMain.handle('updates:download', (event, assetId) => getUpdatesForSender(event).download(assetId))
ipcMain.handle('updates:cancel', (event) => getUpdatesForSender(event).cancel())
let mirrorConfirmation = null
/** Only the exact URL presented in the confirmation can become the active mirror. */
ipcMain.handle('updates:configure-mirror', async (event, request) => {
  try {
    getUpdatesForSender(event)
    if (mirrorConfirmation) return { canceled: true }
    const { normalizeMirrorUrl } = require('./services/updateWorker.cjs')
    const url = normalizeMirrorUrl(request?.url)
    if (!url || typeof request?.enabled !== 'boolean') throw new Error('请填写有效的公开 HTTPS 加速源。')
    const generation = mainWindowDocumentGeneration
    mirrorConfirmation = (async () => {
      if (request.enabled) {
        const { action } = await requestAppDialog(mainWindow, {
          eyebrow: '应用更新', title: '信任此加速源？',
          message: `${url}\n此服务器可提供版本列表和更新包。BetterKuGou 仍会使用 GitHub 的官方信息验证安装包。`,
          actions: [
            { id: 'cancel', label: '取消', variant: 'secondary' },
            { id: 'trust', label: '信任并启用', variant: 'primary' }
          ], defaultAction: 'cancel'
        })
        if (action !== 'trust' || generation !== mainWindowDocumentGeneration) return { canceled: true }
      }
      getUpdatesForSender(event)
      await setUpdateMirror({ url, enabled: request.enabled })
      return { success: true }
    })()
    try { return await mirrorConfirmation } finally { mirrorConfirmation = null }
  } catch (error) {
    return { success: false, error: error.message }
  }
})
ipcMain.handle('updates:reveal', async (event) => {
  try {
    const updates = getUpdatesForSender(event)
    const file = await updates.getDownloadedFile()
    getUpdatesForSender(event)
    shell.showItemInFolder(file.path)
    return { success: true }
  } catch (error) {
    logger.error('updates', '定位更新安装包失败', error)
    return { success: false, error: error.message }
  }
})

/** 仅在用户明确要求退出时交接。托盘驻留、后台清理和外部安装器退出都不重复触发。 */
function handleExitUpdate() {
  if (installPreparation || isQuitting || userRequestedQuit) return true
  const status = updateService?.getState?.().status
  if (status === 'applying') return true
  if (status !== 'readyToRestart' || startupFailure) return false
  updateService.applyUpdate(false)
  return true
}

/** 快速更新的桥接不接收安装路径、命令行、授权标识或重启参数。 */
function quickAction(event, action) {
  try {
    const updates = getUpdatesForSender(event)
    if (!mainWindowReady || installRequest || installPreparation || userRequestedQuit) return { canceled: true }
    if (action === 'restart') updates.applyUpdate(true)
    else if (action === 'defer') updates.deferUpdate()
    else updates.prepareUpdate()
    return { success: true }
  } catch (error) {
    return { success: false, error: error.message }
  }
}

ipcMain.handle('updates:restart', event => quickAction(event, 'restart'))
ipcMain.handle('updates:defer', event => quickAction(event, 'defer'))
ipcMain.handle('updates:install', event => {
  if (updateService?.getState?.().quickUpdate) return quickAction(event, 'prepare')
  return openManualInstaller(event)
})
ipcMain.handle('updates:open-installer', event => openManualInstaller(event))

/** 用户在主窗口确认后重新验证安装包，保持应用运行。 */
async function openManualInstaller(event) {
  let updates
  try {
    updates = getUpdatesForSender(event)
  } catch (error) {
    return { success: false, error: error.message }
  }
  if (installRequest || installPreparation) return { canceled: true }
  installRequest = Promise.resolve().then(async () => {
    const file = await updates.getDownloadedFile()
    if (!['exe', 'dmg', 'deb', 'rpm'].includes(file.format)) {
      throw new Error('请打开所在文件夹，自行处理此更新包。')
    }
    getUpdatesForSender(event)
    const { action } = await requestAppDialog(mainWindow, {
      eyebrow: '应用更新',
      title: '手动安装更新',
      message: `打开 ${file.assetName}？\n后续安装由你确认，BetterKuGou 将保持运行。`,
      actions: [
        { id: 'cancel', label: '取消', variant: 'secondary' },
        { id: 'install', label: '打开安装包', variant: 'primary' }
      ],
      defaultAction: 'cancel'
    })
    if (action !== 'install' || installPreparation) return { canceled: true }
    getUpdatesForSender(event)
    const confirmed = await updates.getDownloadedFile()
    if (confirmed.path !== file.path || confirmed.assetId !== file.assetId || confirmed.version !== file.version
      || confirmed.format !== file.format || confirmed.digest !== file.digest) {
      throw new Error('更新包已改变，请重新确认安装。')
    }
    getUpdatesForSender(event)
    if (!mainWindowReady || installPreparation) return { canceled: true }
    const errorMessage = await shell.openPath(confirmed.path)
    if (errorMessage) throw new Error(errorMessage)
    return { success: true }
  }).catch(error => {
    logger.error('updates', '用户手动打开更新包失败', error)
    return { success: false, error: error.message }
  }).finally(() => { installRequest = null })
  return installRequest
}
// 存储已注册的全局快捷键映射: accelerator -> action
const registeredShortcuts = new Map()
// 内存清理定时器
let memoryCleanupTimer = null
let memoryReportTimer = null

// 创建加载窗口
function createLoadingWindow() {
  loadingWindow = new BrowserWindow({
    icon: getAppTrayIcon(),
    width: 400,
    height: 300,
    frame: false,
    transparent: false,
    resizable: false,
    center: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true
    }
  })

  loadingWindow.loadFile(path.join(__dirname, 'loading.html'), {
    query: { logo: pathToFileURL(getAppTrayIcon()).href }
  }).catch(error => {
    // 启动中退出会主动中止导航，不将其记为启动失败。
    if (!isQuitting) logger.error('main', '加载启动窗口失败', error)
  })

  loadingWindow.on('closed', () => {
    loadingWindow = null
  })

  return loadingWindow
}

// 更新加载进度
function updateLoadingProgress(progress, status, step) {
  if (loadingWindow && !loadingWindow.isDestroyed()) {
    loadingWindow.webContents.send('loading-progress', {
      progress,
      status,
      step
    })
  }
}

// 关闭加载窗口
function closeLoadingWindow() {
  if (loadingWindow && !loadingWindow.isDestroyed()) {
    loadingWindow.close()
    loadingWindow = null
  }
}

// 内存清理函数
function performMemoryCleanup() {
  logger.trace('main', '🧹 执行内存清理...')

  try {
    // 获取清理前的内存使用情况
    const beforeMemory = process.memoryUsage()
    logger.trace('main', '清理前内存使用:', {
      rss: `${(beforeMemory.rss / 1024 / 1024).toFixed(2)} MB`,
      heapUsed: `${(beforeMemory.heapUsed / 1024 / 1024).toFixed(2)} MB`,
      heapTotal: `${(beforeMemory.heapTotal / 1024 / 1024).toFixed(2)} MB`,
      external: `${(beforeMemory.external / 1024 / 1024).toFixed(2)} MB`
    })

    // 主进程垃圾回收
    if (global.gc) {
      global.gc()
      logger.trace('main', '✅ 主进程 GC 已执行')
    } else {
      logger.trace('main', '⚠️ 主进程 GC 不可用 (需要使用 --expose-gc 标志启动)')
    }

    // 清理所有窗口的渲染进程内存
    const allWindows = BrowserWindow.getAllWindows()
    allWindows.forEach((window, index) => {
      if (!window.isDestroyed()) {
        // 清理磁盘缓存失败不影响其余窗口；它不等同于渲染进程垃圾回收。
        window.webContents.session.clearCache().catch(error => {
          logger.warn('main', '清理窗口缓存失败', error)
        })

        // 通知渲染进程执行内存清理
        window.webContents.send('memory-cleanup')

        logger.trace('main', `✅ 窗口 ${index + 1} 内存清理已触发`)
      }
    })

    // 获取清理后的内存使用情况
    if (memoryReportTimer) clearTimeout(memoryReportTimer)
    memoryReportTimer = setTimeout(() => {
      memoryReportTimer = null
      if (isQuitting) return
      const afterMemory = process.memoryUsage()
      const savedMemory = (beforeMemory.heapUsed - afterMemory.heapUsed) / 1024 / 1024

      logger.trace('main', '清理后内存使用:', {
        rss: `${(afterMemory.rss / 1024 / 1024).toFixed(2)} MB`,
        heapUsed: `${(afterMemory.heapUsed / 1024 / 1024).toFixed(2)} MB`,
        heapTotal: `${(afterMemory.heapTotal / 1024 / 1024).toFixed(2)} MB`,
        external: `${(afterMemory.external / 1024 / 1024).toFixed(2)} MB`
      })

      if (savedMemory > 0) {
        logger.trace('main', `💾 释放了约 ${savedMemory.toFixed(2)} MB 内存`)
      }
    }, 1000)

  } catch (error) {
    logger.error('main', '❌ 内存清理失败:', error)
  }
}

// 启动内存清理定时器
function startMemoryCleanup() {
  // 每30分钟执行一次内存清理
  const CLEANUP_INTERVAL = 30 * 60 * 1000 // 30分钟

  logger.trace('main', '🔧 启动内存自动清理功能 (每30分钟)')

  // 清除已存在的定时器
  if (memoryCleanupTimer) {
    clearInterval(memoryCleanupTimer)
  }

  // 设置新的定时器
  memoryCleanupTimer = setInterval(() => {
    performMemoryCleanup()
  }, CLEANUP_INTERVAL)

}

// 停止内存清理定时器
function stopMemoryCleanup() {
  if (memoryReportTimer) clearTimeout(memoryReportTimer)
  memoryReportTimer = null
  if (memoryCleanupTimer) {
    clearInterval(memoryCleanupTimer)
    memoryCleanupTimer = null
    logger.trace('main', '🛑 内存自动清理已停止')
  }
}

/** 复用同一清理任务；完成后才允许 Electron 退出，防止并发退出提前放行。 */
function performApplicationCleanup() {
  if (cleanupPromise) return cleanupPromise
  isQuitting = true
  mainWindowDisplay?.dispose()
  mainWindowDisplay = null
  trayPanel?.dispose()
  trayPanel = null
  cancelAppDialogs(mainWindow, true)
  pendingAppNotices.length = 0
  if (startupFailureTimer) clearTimeout(startupFailureTimer)
  startupFailureTimer = null
  updateTaskbarButtons()
  sendDesktopLyric('desktop-lyric:playback-update', desktopPlaybackSnapshot())
  islandLyricService?.close()
  void closeTaskbarLyricWindow()
  cleanupPromise = Promise.resolve().then(cleanupApplicationResources).finally(async () => {
    try {
      logger.diagnostic?.('main', 'info', 'main', 'app.stop')
      await logger.stopSession?.()
    } catch (error) {
      logger.warn('main', '关闭本机诊断日志失败', error)
    } finally {
      cleanupComplete = true
    }
  })
  return cleanupPromise
}

async function cleanupApplicationResources() {
  unsubscribeSettings?.()
  unsubscribeSettings = null
  networkProxyService?.stop()
  try { await telemetryService?.dispose() }
  catch (error) { logger.warn('telemetry', '退出时保存统计队列失败', error) }
  releaseIslandDisplayNotifications?.()
  releaseIslandDisplayNotifications = null
  releaseTaskbarTheme?.()
  releaseTaskbarTheme = null
  await taskbarClosing
  try { await islandFullscreenMonitor?.stop() }
  catch (error) { logger.error('island-lyrics', '退出时关闭全屏检测失败', error) }
  await islandPositionSave
  if (audioVisualizerService) await audioVisualizerService.dispose()
  logger.trace('main', '🗑️ 开始应用退出清理流程...')

  try {
    // 1. 停止所有定时器和后台任务
    logger.trace('main', '🛑 停止内存清理定时器...')
    stopMemoryCleanup()

    try {
      if (installQuitService) await installQuitService.stop()
    } catch (error) {
      logger.error('installer', '关闭安装退出协作管道失败', error)
    }
    releaseInstallPreparation()

    try { if (audioOutputIntegration) await audioOutputIntegration.stop() }
    catch (error) { logger.warn('audio-output', '退出时关闭 Windows 音频输出失败', error) }

    try {
      await audioEffectsIntegration?.stop()
    } catch (error) {
      logger.error('audio-effects', '结束音频效果失败', error)
    }

    try {
      if (musicDownloadService) await musicDownloadService.stop()
    } catch (error) {
      logger.error('music-download', '停止音乐下载任务失败', error)
    }

    try {
      if (lyricLibraryService) await lyricLibraryService.stop()
    } catch (error) {
      logger.error('lyric-library', '结束歌词保存失败', error)
    }

    try {
      if (playlistCacheService) await playlistCacheService.stop()
    } catch (error) {
      logger.error('playlist-cache', '停止离线缓存任务失败', error)
    }

    try {
      if (updateService) await updateService.stop()
    } catch (error) {
      logger.error('updates', '停止更新任务失败', error)
    }

    // 2. 注销所有全局快捷键
    logger.trace('main', '⌨️ 注销全局快捷键...')
    try {
      globalShortcut.unregisterAll()
      registeredShortcuts.clear()
      logger.trace('main', '✅ 全局快捷键已清理')
    } catch (error) {
      logger.error('main', '❌ 清理全局快捷键失败:', error)
    }

    // 3. 关闭桌面歌词窗口
    logger.trace('main', '🎵 关闭桌面歌词窗口...')
    try {
      closeDesktopLyricWindow()
      await stopDesktopLyricPolicy()
      await flushDesktopLyricBounds()
      logger.trace('main', '✅ 桌面歌词窗口已关闭')
    } catch (error) {
      logger.error('main', '❌ 关闭桌面歌词窗口失败:', error)
    }

    // 4. 关闭加载窗口
    logger.trace('main', '📱 关闭加载窗口...')
    try {
      if (loadingWindow && !loadingWindow.isDestroyed()) {
        loadingWindow.close()
        loadingWindow = null
      }
      logger.trace('main', '✅ 加载窗口已关闭')
    } catch (error) {
      logger.error('main', '❌ 关闭加载窗口失败:', error)
    }

    // 5. 停止后端服务器 (等待完成)
    logger.trace('main', '🌐 停止后端服务器...')
    try {
      await backendService.stop()
      logger.trace('main', '✅ 后端服务器已停止')
    } catch (error) {
      logger.error('main', '❌ 停止后端服务器失败:', error)
    }

    // 6. 销毁系统托盘
    logger.trace('main', '📍 销毁系统托盘...')
    try {
      if (tray) {
        tray.destroy()
        tray = null
      }
      logger.trace('main', '✅ 系统托盘已销毁')
    } catch (error) {
      logger.error('main', '❌ 销毁系统托盘失败:', error)
    }

    // 7. 执行最后的内存清理
    logger.trace('main', '🧹 执行最后的内存清理...')
    try {
      if (global.gc) {
        global.gc()
      }
      logger.trace('main', '✅ 内存清理完成')
    } catch (error) {
      logger.error('main', '❌ 内存清理失败:', error)
    }

    logger.trace('main', '✅ 应用退出清理流程完成')
  } catch (error) {
    logger.error('main', '❌ 应用清理过程中出现错误:', error)
  }
}

/** 关闭选择只对发起窗口生效；记忆偏好先落盘，退出统一走应用清理。 */
async function requestMainWindowClose(window) {
  const canClose = () => mainWindow === window && !window.isDestroyed() && !isQuitting && !userRequestedQuit && !installPreparation
  if (!canClose()) return
  try {
    const software = getSettings().software || {}
    let minimizeToTray = software.minimizeToTray === true
    if (software.promptBeforeClose !== false) {
      const { action, checked } = await requestAppDialog(window, {
        eyebrow: '关闭窗口',
        title: '关闭 BetterKuGou',
        message: '最小化到托盘后，音乐会继续在后台播放。\n可随时在“设置 → 启动与应用”中更改关闭方式。',
        actions: [
          { id: 'cancel', label: '取消', variant: 'secondary' },
          { id: 'tray', label: '最小化到托盘', variant: minimizeToTray ? 'primary' : 'secondary' },
          { id: 'exit', label: '退出程序', variant: 'danger' }
        ],
        defaultAction: minimizeToTray ? 'tray' : 'exit',
        checkboxLabel: '不再提示'
      })
      if (!canClose() || !['tray', 'exit'].includes(action)) return
      minimizeToTray = action === 'tray'
      if (checked) {
        await setSettings({ software: { minimizeToTray, promptBeforeClose: false } })
        if (!canClose()) return
      }
    }
    if (minimizeToTray) {
      window.hide()
      logger.trace('main', '应用已最小化到系统托盘')
    } else {
      if (handleExitUpdate()) return
      userRequestedQuit = true
      app.quit()
    }
  } catch (error) {
    logger.error('main', '处理主窗口关闭或保存关闭偏好失败', error)
    if (!canClose()) return
    try {
      showAppNotice({
        type: 'error', title: '关闭窗口失败',
        message: '未能完成关闭操作，窗口已保留。关闭偏好可能未保存，请再次点击关闭按钮重试，或在“设置 → 启动与应用”中修改。'
      }, { reveal: true })
    } catch (dialogError) {
      logger.error('main', '显示关闭失败提示失败', dialogError)
    }
  }
}

/** 播放时不能依赖 document.hidden。用原生窗口状态暂停视觉更新，恢复绘制时保留原文档和音源。 */
function watchMainWindowDisplay(window) {
  const contents = window.webContents
  let lastVisible = true
  let repaintTimer = null
  const ready = () => mainWindow === window && mainWindowReady && !isQuitting && !userRequestedQuit &&
    !window.isDestroyed() && !contents.isDestroyed?.() && !contents.isCrashed?.()
  const visible = () => window.isVisible?.() !== false && !window.isMinimized?.()

  function cancelRepaint() {
    if (repaintTimer !== null) clearTimeout(repaintTimer)
    repaintTimer = null
  }

  // 等窗口或 GPU 完成切换，将同一次还原、显示和聚焦合并为一次整窗重绘。
  function repaint() {
    if (repaintTimer !== null || !ready() || !visible()) return
    repaintTimer = setTimeout(() => {
      repaintTimer = null
      if (!ready() || !visible()) return
      try {
        contents.invalidate()
      } catch (error) {
        logger.warn('main', '请求主窗口重绘失败', error)
      }
    }, 150)
  }

  function syncVisibility() {
    if (!ready()) return
    const active = visible()
    if (lastVisible !== active) {
      lastVisible = active
      contents.send('window:visibility', active)
    }
    if (active) repaint()
    else cancelRepaint()
  }

  function onChildGone(_event, details) {
    if (details?.type !== 'GPU' || details.reason === 'clean-exit' || isQuitting) return
    logger.diagnostic?.('main', 'warn', 'main', 'gpu.exited', { reason: details.reason, exitCode: details.exitCode })
    repaint()
  }

  const listeners = [
    ...['show', 'hide', 'minimize', 'restore'].map(event => [window, event, syncVisibility]),
    // 部分窗口管理器的 restore 早于可见状态更新，聚焦、唤醒时再核对一次。
    [window, 'focus', syncVisibility], [window, 'responsive', syncVisibility],
    [window, 'moved', repaint], [window, 'resized', repaint],
    [app, 'child-process-gone', onChildGone], [app, 'gpu-info-update', repaint],
    [powerMonitor, 'resume', syncVisibility], [powerMonitor, 'unlock-screen', syncVisibility]
  ]
  for (const [target, event, handler] of listeners) target?.on?.(event, handler)
  return {
    repaint, syncVisibility,
    reset() { cancelRepaint(); lastVisible = true },
    dispose() {
      cancelRepaint()
      for (const [target, event, handler] of listeners) target?.removeListener?.(event, handler)
    }
  }
}

// 创建浏览器窗口
function createWindow() {
  if (isQuitting || (mainWindow && !mainWindow.isDestroyed())) return
  mainWindowReady = false
  mainLyricViewVisible = false
  updateLoadingProgress(75, '正在加载前端界面...', 'frontend')

  mainWindow = new BrowserWindow({
    icon: getAppTrayIcon(),
    width: 1280,
    height: 720,
    minWidth: 1024,
    minHeight: 480,
    frame: false,
    show: false, // 先不显示,等加载完成后再显示
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      // 禁用开发者工具中的某些功能以减少警告
      devTools: isDev
    }
  })

  hasCreatedMainWindow = true
  mainWindow.on('ready-to-show', updateTaskbarButtons)
  mainWindow.on('show', updateTaskbarButtons)
  countNextRefocus = false
  mainWindow.on('focus', () => {
    syncGlobalShortcutFocus(true)
    if (countNextRefocus && mainWindowReady) markTelemetryActivity()
    countNextRefocus = false
  })
  mainWindow.on('blur', () => {
    syncGlobalShortcutFocus(false)
    if (mainWindowReady) countNextRefocus = true
  })
  const window = mainWindow
  mainWindowDisplay = watchMainWindowDisplay(window)
  const syncLyricPolicy = () => { if (mainWindow === window) { updateDesktopLyricPolicy(); syncIslandLyricView() } }
  for (const event of ['show', 'hide', 'minimize', 'restore', 'move', 'resize']) mainWindow.on(event, syncLyricPolicy)
  for (const event of ['show', 'hide', 'minimize', 'restore']) {
    mainWindow.on(event, () => { if (mainWindow === window) audioVisualizerService?.refreshPreview() })
  }
  const resetTaskbarPlayback = () => {
    if (mainWindow !== window) return
    mainWindowDisplay?.reset()
    clearWindowShortcuts()
    mainWindowReady = false
    updateIslandVolume(null)
    trayPanel?.hide()
    cancelAppDialogs(window, true)
    audioEffectsIntegration?.reset()
    audioVisualizerService?.resetSource()
    resetAudioOutput()
    isPlaying = false
    syncPlaybackScheduling()
    mainLyricViewVisible = false
    syncIslandLyricView()
    updateTaskbarButtons()
    sendDesktopLyric('desktop-lyric:playback-update', desktopPlaybackSnapshot())
    updateDesktopLyricPolicy()
  }
  mainWindow.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
    if (mainWindow !== window || !isMainFrame || isInPlace) return
    mainWindowDocumentGeneration += 1
    resetTaskbarPlayback()
  })
  mainWindow.webContents.on('did-navigate', () => {
    if (mainWindow === window) mainWindowDocumentGeneration += 1
  })
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    if (mainWindow !== window) return
    mainWindowDocumentGeneration += 1
    if (!isQuitting) logger.diagnostic?.('main', 'error', 'main', 'renderer.exited', {
      reason: details?.reason, exitCode: details?.exitCode
    })
    resetTaskbarPlayback()
  })
  mainWindow.webContents.on('destroyed', () => cancelAppDialogs(window))

  // 监听窗口最大化/还原事件，通知渲染进程
  mainWindow.on('maximize', () => {
    mainWindow.webContents.send('window-is-maximized')
  })
  mainWindow.on('unmaximize', () => {
    mainWindow.webContents.send('window-is-unmaximized')
  })

  // 加载应用的URL或本地文件
  mainWindow.loadURL(mainWindowUrl).catch(error => {
    if (!isQuitting) logger.error('main', '加载主窗口失败', error)
    if (startupFailure && !isQuitting) { userRequestedQuit = true; app.quit() }
  })

  // 页面加载完成后的处理
  mainWindow.webContents.on('did-finish-load', () => {
    if (isQuitting) return
    updateLoadingProgress(90, '准备就绪', 'login')
  })

  // 在开发环境中打开开发者工具
  if (isDev) {
    mainWindow.webContents.openDevTools()
  }

  // 窗口关闭时的处理
  let closeRequest = null
  mainWindow.on('close', (event) => {
    if (isQuitting || userRequestedQuit) return
    event.preventDefault()
    if (startupFailure) { userRequestedQuit = true; app.quit(); return }
    if (closeRequest) return
    closeRequest = requestMainWindowClose(window).finally(() => { closeRequest = null })
  })

  mainWindow.on('closed', () => {
    if (mainWindow !== window) return
    mainWindowDisplay?.dispose()
    mainWindowDisplay = null
    clearWindowShortcuts()
    cancelAppDialogs(window)
    audioEffectsIntegration?.reset()
    audioVisualizerService?.resetSource()
    resetAudioOutput()
    mainWindow = null
    syncIslandLyricView()
    mainWindowReady = false
    updateIslandVolume(null)
    trayPanel?.hide()
    isPlaying = false
    mainLyricViewVisible = false
    sendDesktopLyric('desktop-lyric:playback-update', desktopPlaybackSnapshot())
    updateDesktopLyricPolicy()
    // 辅助歌词窗口不能阻止“关闭即退出”；macOS 保留关闭主窗口后驻留的行为。
    if (!isQuitting && (startupFailure || (process.platform !== 'darwin' && !getSettings().software?.minimizeToTray))) {
      void performApplicationCleanup().then(() => app.quit()).catch(error => {
        logger.error('main', '主窗口关闭后清理应用失败', error)
      })
    }
  })
}

/** 重复启动和 Dock 激活共用窗口恢复入口，首次启动仍由初始化流程创建主窗口。 */
function restoreMainWindowOnActivate() {
  if (isQuitting || userRequestedQuit || installPreparation) return
  if (!mainWindow || mainWindow.isDestroyed()) {
    if (hasCreatedMainWindow) {
      noteMainWindowOpen()
      createWindow()
      return
    }
  } else if (mainWindow.webContents.isCrashed?.()) {
    countNextWindowReady = true
    if (!mainWindow.webContents.isLoadingMainFrame()) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.webContents.reload()
    }
    return
  }
  const window = mainWindowReady ? mainWindow : loadingWindow
  if (!window || window.isDestroyed()) return
  if (mainWindowReady) noteMainWindowOpen()
  if (window.isMinimized?.()) window.restore()
  window.show()
  window.focus()
  if (window === mainWindow) mainWindowDisplay?.syncVisibility()
}

/** 只有持有应用锁的实例会创建窗口、初始化设置并启动后台服务。 */
async function initializeApplication() {
  if (isQuitting) return
  if (app.isPackaged && process.platform === 'win32' && process.execPath) {
    const { inspectQuickUpdates } = require('./services/quickUpdateService')
    startupUpdate = await inspectQuickUpdates({
      downloadRoot: path.join(app.getPath('userData'), 'updates'),
      currentVersion: app.getVersion(), executable: process.execPath, logger
    })
    if (startupUpdate.waitForInstaller) {
      app.exit(0)
      return
    }
    if (isQuitting) return
  }
  try {
    void logger.startSession?.(path.join(app.getPath('userData'), 'diagnostic-logs'), {
      version: app.getVersion(), platform: process.platform, arch: process.arch
    })
    logger.diagnostic?.('main', 'info', 'main', 'app.start')
  } catch (error) {
    logger.warn('main', '初始化本机诊断日志失败', error)
  }
  app.on('activate', restoreMainWindowOnActivate)
  // 与安装快捷方式使用同一身份，避免任务栏将窗口归入默认 Electron 分组。
  if (process.platform === 'win32') app.setAppUserModelId('com.betterkugou.app')
  // 首先创建加载窗口
  createLoadingWindow()
  updateLoadingProgress(5, '正在初始化...', 'backend')
  // 创建系统托盘
  createTray()

  try {
    await initSettingsStore(app)
    await ensureCacheDirectory()
    updateLoadingProgress(15, '配置加载完成', 'backend')
  } catch (err) {
    logger.error('main', '❌ 初始化设置存储失败:', err)
    showStartupFailure()
    return
  }

  if (isQuitting) return
  subscribeToSettingsUpdates()
  try { await initializeNetworkProxy() }
  catch (error) { logger.warn('network-proxy', '启动代理服务失败', { code: error.code || error.name }) }
  try { initializeTelemetry() }
  catch (error) { logger.warn('telemetry', '初始化本机统计服务失败', error) }
  try {
    initializeAudioEffects()
  } catch (error) {
    logger.error('audio-effects', '初始化音频效果服务失败', error)
  }
  try { initializeAudioOutput() }
  catch (error) { logger.warn('audio-output', '初始化 Windows 音频输出服务失败', error) }
  try { initializeAudioVisualizer() }
  catch (error) { logger.error('audio-visualizer', '初始化音频可视化服务失败', error) }
  syncDesktopLyricSettings(getSettings())
  syncIslandLyricSettings(getSettings())
  syncTaskbarLyricSettings(getSettings())
  try {
    initializeUpdateService()
  } catch (error) {
    // 更新服务失败不能影响正常启动和播放。
    logger.error('updates', '初始化更新服务失败', error)
  }
  try {
    initializePlaylistCacheService()
  } catch (error) {
    logger.error('playlist-cache', '初始化离线缓存失败', error)
  }
  try {
    initializeLyricLibraryService()
  } catch (error) {
    logger.error('lyric-library', '初始化歌词管理失败', error)
  }
  try {
    const { createBackgroundImageService } = require('./services/backgroundImageService')
    const backgroundImages = await createBackgroundImageService(app.getPath('userData'), logger)
    if (isQuitting) return
    protocol.handle('bk-background', backgroundImages.handleRequest)
    ipcMain.handle('background-image:store', (event, bytes) => {
      if (isQuitting || !isMainWindowSender(event)) throw new Error('背景图片只能从应用主窗口更改。')
      return backgroundImages.store(bytes)
    })
    ipcMain.handle('background-image:read-for-sampling', (event, id) => {
      if (isQuitting || !isMainWindowSender(event)) return null
      return backgroundImages.readForSampling(id)
    })
  } catch (error) {
    logger.error('background-image', '初始化背景图片服务失败', error)
  }

  if (isQuitting) return
  // 启动后端服务器
  try {
    initializeMusicDownloadService()
  } catch (error) {
    logger.error('music-download', '初始化音乐下载服务失败', error)
  }
  backendService.start()

  // 与后端并行加载界面；渲染入口只在首批请求前等待实际服务就绪。
  createWindow()
  initializeInstallQuitService()
}

if (ownsAppInstance) {
  app.on('second-instance', (_event, argv) => {
    if (Array.isArray(argv) && require('./autoLaunch').isLoginLaunchCommand(argv)) return
    if (updateService?.reopenDuringUpdate?.()) return
    if (!mainWindowReady && !isQuitting && !installPreparation) countNextWindowReady = true
    restoreMainWindowOnActivate()
  })
  app.whenReady().then(initializeApplication).catch(error => {
    logger.error('main', '应用初始化失败', error)
    userRequestedQuit = true
    app.quit()
  })
}

/** 首屏挂载后才显示窗口，避免依赖固定延时或文档 load 事件猜测 Vue 就绪。 */
ipcMain.on('renderer:ready', (event) => {
  if (isQuitting || mainWindowReady || !isMainWindowSender(event)) return
  mainWindowReady = true
  countNextRefocus = false
  if (startupFailureTimer) clearTimeout(startupFailureTimer)
  startupFailureTimer = null
  mainWindow.show()
  mainWindowDisplay?.syncVisibility()
  pendingAppNotices.splice(0).forEach(notice => mainWindow.webContents.send('app:notice', notice))
  updateTaskbarButtons()
  sendDesktopLyric('desktop-lyric:playback-update', desktopPlaybackSnapshot())
  mainWindow.focus()
  closeLoadingWindow()
  if (startupFailure) { pendingPlayerControls.length = 0; return }
  if (startupUpdate?.notice) {
    showAppNotice(startupUpdate.notice)
    void startupUpdate.complete?.()
    startupUpdate = null
  }
  logger.diagnostic?.('main', 'info', 'main', 'app.ready')
  if (countNextWindowReady) {
    countNextWindowReady = false
    markTelemetryActivity()
  }
  pendingPlayerControls.splice(0).forEach(action => mainWindow.webContents.send('player:control', action))
  startMemoryCleanup()
})

/** The current main document reports only whether its lyric overlay is visible. */
ipcMain.on('player:lyric-view-visible', (event, visible) => {
  if (isQuitting || !isMainWindowSender(event) || typeof visible !== 'boolean') return
  mainLyricViewVisible = visible
  updateDesktopLyricPolicy()
  syncIslandLyricView()
})

/** 业务确认只发给已就绪的主窗口。每个请求独立关联窗口、文档和允许的操作。 */
function requestAppDialog(window, options) {
  if (!mainWindowReady || !window || window !== mainWindow || window.isDestroyed() || isQuitting || userRequestedQuit || installPreparation) {
    return Promise.resolve({ action: null, checked: false })
  }
  const contents = window.webContents
  const frame = contents.mainFrame
  const requestId = randomUUID()
  return new Promise((resolve, reject) => {
    pendingAppDialogs.set(requestId, { window, contents, frame, options, resolve })
    try {
      const minimized = window.isMinimized?.() === true
      if (minimized || window.isVisible?.() === false) countNextRefocus = false
      if (minimized) window.restore()
      if (minimized || window.isVisible?.() === false) {
        window.show()
        window.focus()
      }
      contents.send('app-dialog:request', { ...options, requestId })
    } catch (error) {
      pendingAppDialogs.delete(requestId)
      reject(error)
    }
  })
}

/** 窗口或业务生命周期结束时取消对应确认，并在仍能显示时撤下弹窗。 */
function cancelAppDialogs(window, notify = false) {
  for (const [requestId, request] of pendingAppDialogs) {
    if (request.window !== window) continue
    pendingAppDialogs.delete(requestId)
    request.resolve({ action: null, checked: false })
    const { contents, frame } = request
    if (!notify || window.isDestroyed() || contents.isDestroyed?.() || contents.isCrashed?.()) continue
    try {
      if (contents.mainFrame === frame) contents.send('app-dialog:cancel', requestId)
    } catch (error) {
      logger.warn('main', '发送业务确认取消通知失败', error)
    }
  }
}

ipcMain.on('app-dialog:response', (event, requestId, result) => {
  if (!mainWindowReady || isQuitting || userRequestedQuit || installPreparation || !isMainWindowSender(event)) return
  const request = pendingAppDialogs.get(requestId)
  if (!request || request.window !== mainWindow || request.contents !== event.sender || request.frame !== event.senderFrame) return
  if (!result || typeof result !== 'object' || Array.isArray(result) || Object.keys(result).length !== 2 || typeof result.checked !== 'boolean') return
  const { action, checked } = result
  if (checked && !request.options.checkboxLabel) return
  if (action !== null && !request.options.actions.some(option => option.id === action)) return
  pendingAppDialogs.delete(requestId)
  request.resolve({ action, checked })
})

function isMainWindowSender(event) {
  return Boolean(mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents &&
    event.senderFrame === mainWindow.webContents.mainFrame)
}

/** 仅主窗口顶层可写入有限长度的纯文本，不提供读取剪贴板的能力。 */
ipcMain.handle('clipboard:write-text', (event, text) => {
  if (!isMainWindowSender(event)) throw new Error('不允许此窗口写入剪贴板')
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > 1024 * 1024) {
    throw new Error('剪贴板文本格式或长度不符合要求')
  }
  clipboard.writeText(text)
  return true
})

/** 每次准备只绑定当时的主窗口和顶层 frame，导航与销毁立即失效旧保存请求。 */
function releaseInstallPreparation() {
  if (!installPreparation) return
  for (const [emitter, name, listener] of installPreparation.listeners) {
    emitter.removeListener(name, listener)
  }
  installPreparation = null
  updateTaskbarButtons()
  sendDesktopLyric('desktop-lyric:playback-update', desktopPlaybackSnapshot())
}

function notifyInstallPreparation(payload) {
  if (payload.phase === 'canceled') {
    const preparation = installPreparation
    if (!preparation || preparation.requestId !== payload.requestId) return
    releaseInstallPreparation()
    if (!preparation.window.isDestroyed() && !preparation.contents.isDestroyed?.()) {
      preparation.contents.send('updates:prepare-install', payload)
    }
    return
  }
  if (isQuitting || !mainWindowReady || !mainWindow || mainWindow.isDestroyed()) return false
  releaseInstallPreparation()
  const window = mainWindow
  const contents = window.webContents
  const requestId = payload.requestId
  const cancel = () => installQuitService?.cancel('RENDERER_CHANGED', requestId)
  const navigation = (_event, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) cancel()
  }
  const listeners = [
    [contents, 'did-start-navigation', navigation],
    [contents, 'render-process-gone', cancel],
    [contents, 'destroyed', cancel],
    [window, 'closed', cancel]
  ]
  installPreparation = { requestId, window, contents, frame: contents.mainFrame, listeners }
  trayPanel?.hide()
  cancelAppDialogs(window, true)
  updateTaskbarButtons()
  sendDesktopLyric('desktop-lyric:playback-update', desktopPlaybackSnapshot())
  listeners.forEach(([emitter, name, listener]) => emitter.on(name, listener))
  contents.send('updates:prepare-install', payload)
  return true
}

/** Windows 打包版才开放每 PID 管道；失败不得阻塞窗口、后端或播放器启动。 */
function initializeInstallQuitService() {
  if (process.platform !== 'win32' || !app.isPackaged || isQuitting || installQuitService) return
  try {
    const { createInstallQuitService } = require('./services/installQuitService')
    installQuitService = createInstallQuitService({
      logger,
      authorizeQuickQuit: id => !isQuitting && !userRequestedQuit && !installPreparation &&
        mainWindowReady && updateService?.authorizeQuickQuit?.(id) === true,
      confirmQuickQuit: () => updateService?.confirmQuickQuit?.() === true,
      isApplyingQuickUpdate: () => updateService?.getState?.().status === 'applying',
      onPrepare: notifyInstallPreparation,
      onQuit(quick) {
        if (quick) updateService?.handOffQuickUpdate()
        releaseInstallPreparation()
        userRequestedQuit = true
        app.quit()
      }
    })
    void installQuitService.start().catch(error => {
      logger.error('installer', '启动安装退出协作管道失败，应用继续启动', error)
    })
  } catch (error) {
    logger.error('installer', '初始化安装退出协作服务失败，应用继续启动', error)
  }
}

ipcMain.handle('updates:prepare-install-complete', (event, requestId, result) => {
  const preparation = installPreparation
  if (isQuitting || !isMainWindowSender(event) || !preparation || preparation.requestId !== requestId ||
    event.sender !== preparation.contents || event.senderFrame !== preparation.frame) return { success: false }
  return { success: installQuitService?.complete(requestId, result) === true }
})

ipcMain.handle('backend:ready', (event) => isMainWindowSender(event) ? backendService.waitUntilReady() : false)

// 窗口控制相关 ipcMain 事件
ipcMain.on('window-minimize', () => {
  const win = BrowserWindow.getFocusedWindow()
  if (win) win.minimize()
})
ipcMain.on('window-maximize', () => {
  const win = BrowserWindow.getFocusedWindow()
  if (win && !win.isMaximized()) win.maximize()
})
ipcMain.on('window-unmaximize', () => {
  const win = BrowserWindow.getFocusedWindow()
  if (win && win.isMaximized()) win.unmaximize()
})
ipcMain.on('window-close', (event) => {
  if (isMainWindowSender(event)) mainWindow.close()
})
ipcMain.on('window-toggle-fullscreen', event => {
  if (!isQuitting && !installPreparation && isMainWindowSender(event)) mainWindow.setFullScreen(!mainWindow.isFullScreen())
})

// 设置相关 IPC 事件
ipcMain.on('telemetry:foreground-activity', event => {
  if (mainWindowReady && isMainWindowSender(event) && mainWindow.isFocused()) markTelemetryActivity()
})

function requireTelemetryService(event) {
  if (isQuitting || !isMainWindowSender(event) || !telemetryService) throw new Error('目前无法访问本机使用统计')
  return telemetryService
}
ipcMain.handle('telemetry:get-pending', event => requireTelemetryService(event).getPreview())
ipcMain.handle('telemetry:clear-pending', event => requireTelemetryService(event).clearPending())

ipcMain.handle('settings:get', async () => {
  return getSettings()
})

ipcMain.handle('settings:get-defaults', async () => {
  return getDefaultSettings()
})

ipcMain.handle('settings:get-default-paths', async () => {
  return getDefaultPaths()
})

ipcMain.handle('settings:set', async (_event, payload) => {
  if (!payload || typeof payload !== 'object') {
    throw new Error('Invalid settings payload')
  }
  const updated = await setSettings(payload, { merge: false })
  await ensureCacheDirectory()
  return updated
})

// 局部编辑在主进程事务执行时合并，不能用渲染端的旧整份快照替换其他窗口修改。
ipcMain.handle('settings:patch', async (event, payload, removedPaths = []) => {
  if (!isMainWindowSender(event) || isQuitting) throw new Error('Settings editor is unavailable')
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('Invalid settings patch')
  const updated = await setSettings(payload, { removedPaths, allowTelemetryChange: true })
  await ensureCacheDirectory()
  return updated
})

ipcMain.handle('settings:export', async (_event, targetPath) => {
  if (!targetPath) {
    const { canceled, filePath } = await dialog.showSaveDialog({
      title: '导出设置',
      filters: [{ name: 'JSON', extensions: ['json'] }],
      defaultPath: 'BetterKugouSettings.json'
    })
    if (canceled || !filePath) {
      return { canceled: true }
    }
    await exportSettings(filePath)
    return { canceled: false, path: filePath }
  }
  await exportSettings(targetPath)
  return { canceled: false, path: targetPath }
})

ipcMain.handle('settings:import', async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog({
    title: '导入设置',
    filters: [{ name: 'JSON', extensions: ['json'] }],
    properties: ['openFile']
  })
  if (canceled || !filePaths || filePaths.length === 0) {
    return { canceled: true }
  }
  const imported = await importSettings(filePaths[0])
  await ensureCacheDirectory()
  return { canceled: false, settings: imported }
})

ipcMain.handle('settings:choose-directory', async (_event, options = {}) => {
  const dialogOptions = {
    title: options.title || '选择文件夹',
    defaultPath: options.defaultPath || undefined,
    properties: ['openDirectory', 'createDirectory', 'promptToCreate']
  }
  if (options.message) {
    dialogOptions.message = options.message
  }
  if (options.buttonLabel) {
    dialogOptions.buttonLabel = options.buttonLabel
  }

  const result = await dialog.showOpenDialog(dialogOptions)
  if (result.canceled || !result.filePaths || result.filePaths.length === 0) {
    return { canceled: true }
  }
  return { canceled: false, path: result.filePaths[0] }
})

/** Electron owns these keys only in the background. In the focused main window normal DOM input wins. */
function bindBackgroundShortcut(accelerator) {
  return globalShortcut.register(accelerator, () => {
    const action = registeredShortcuts.get(accelerator)
    if (action && mainWindow && !mainWindow.isDestroyed() && !mainWindow.isFocused() && !isQuitting) {
      mainWindow.webContents.send('shortcut:triggered', action)
    }
  })
}

/** A new renderer registers its own bindings after its settings load. */
function clearWindowShortcuts() {
  for (const accelerator of registeredShortcuts.keys()) globalShortcut.unregister(accelerator)
  registeredShortcuts.clear()
}

function syncGlobalShortcutFocus(focused) {
  if (isQuitting) return
  for (const accelerator of registeredShortcuts.keys()) {
    try {
      if (focused) globalShortcut.unregister(accelerator)
      else if (!globalShortcut.isRegistered(accelerator) && !bindBackgroundShortcut(accelerator)) {
        logger.warn('main', '无法重新注册后台快捷键', accelerator)
      }
    } catch (error) {
      logger.error('main', '切换后台快捷键失败', accelerator, error)
    }
  }
}

/** Probe the OS because isRegistered() only reports accelerators held by this app. */
function canBindShortcut(accelerator) {
  if (globalShortcut.isRegistered(accelerator)) return registeredShortcuts.has(accelerator)
  if (!globalShortcut.register(accelerator, () => {})) return false
  globalShortcut.unregister(accelerator)
  return true
}

ipcMain.handle('shortcut:register', (event, accelerator, action) => {
  if (isQuitting || !isMainWindowSender(event) || !accelerator || typeof accelerator !== 'string') return { success: false }
  try {
    let available
    if (mainWindow.isFocused()) available = canBindShortcut(accelerator)
    else if (globalShortcut.isRegistered(accelerator)) available = registeredShortcuts.has(accelerator)
    else available = bindBackgroundShortcut(accelerator)
    if (available) registeredShortcuts.set(accelerator, action)
    return { success: available }
  } catch (error) {
    logger.error('main', '注册全局快捷键失败', accelerator, error)
    return { success: false, error: error.message }
  }
})

ipcMain.handle('shortcut:unregister', (event, accelerator) => {
  if (!isMainWindowSender(event)) return { success: false }
  if (registeredShortcuts.delete(accelerator)) globalShortcut.unregister(accelerator)
  return { success: true }
})

ipcMain.handle('shortcut:test', (event, accelerator) => {
  if (isQuitting || !isMainWindowSender(event) || !accelerator || typeof accelerator !== 'string') return { canRegister: false }
  try {
    return { canRegister: canBindShortcut(accelerator) }
  } catch (error) {
    logger.warn('main', '测试全局快捷键失败', accelerator, error)
    return { canRegister: false, error: error.message }
  }
})

// 外部链接打开处理器
ipcMain.handle('open-external', async (_event, url) => {
  try {
    logger.trace('main', `🌐 打开外部链接: ${url}`)
    await shell.openExternal(url)
    return { success: true }
  } catch (error) {
    logger.error('main', '❌ 打开外部链接失败:', error)
    return { success: false, error: error.message }
  }
})

// 桌面歌词相关 IPC 事件处理
ipcMain.handle('desktop-lyric:toggle', event => isMainWindowSender(event) ? toggleDesktopLyricWindow() : false)
ipcMain.handle('desktop-lyric:show', event => isMainWindowSender(event) ? showDesktopLyricWindow() : false)
ipcMain.handle('desktop-lyric:hide', event => {
  if (isQuitting || !isMainWindowSender(event)) return false
  closeDesktopLyricWindow()
  return true
})
ipcMain.handle('desktop-lyric:reset-position', event => isMainWindowSender(event) ? resetDesktopLyricPosition() : false)

function isLogSender(event) {
  return !isQuitting && !installPreparation && isMainWindowSender(event) &&
    event.senderFrame?.url?.split('#')[0] === logDocumentUrl
}

ipcMain.handle('logger:init', event => ({ success: isLogSender(event), logLevel: logger.logLevel }))
ipcMain.handle('logger:write', (event, payload) => ({ success: isLogSender(event) && logger.writeRenderer(payload) }))
ipcMain.handle('logger:status', async event => {
  if (!isLogSender(event)) return { hasPrevious: false }
  const generation = mainWindowDocumentGeneration
  const hasPrevious = await logger.previousAvailable()
  return { hasPrevious: generation === mainWindowDocumentGeneration && isLogSender(event) && hasPrevious }
})

/** The current document may export a fixed snapshot to a path selected in its native dialog. */
ipcMain.handle('logger:export', async (event, scope) => {
  if (!isLogSender(event) || !['current', 'previous'].includes(scope)) return { status: 'unavailable' }
  if (logExportInProgress) return { status: 'busy' }
  const window = mainWindow
  const generation = mainWindowDocumentGeneration
  const canPublish = () => mainWindow === window && generation === mainWindowDocumentGeneration && isLogSender(event)
  logExportInProgress = true
  try {
    const snapshot = await logger.snapshot(scope)
    if (!snapshot || !canPublish()) return { status: 'unavailable' }
    const { canceled, filePath } = await dialog.showSaveDialog(window, {
      title: scope === 'current' ? '导出当前日志' : '导出上次日志',
      defaultPath: `BetterKuGou-${scope}-${snapshot.exportedAt.replace(/[:.]/g, '-')}.log`,
      filters: [{ name: '日志文件', extensions: ['log'] }]
    })
    if (canceled || !filePath || !canPublish()) return { status: 'canceled' }
    const saved = await logger.exportSnapshot(filePath, snapshot, canPublish)
    return { status: saved ? 'saved' : 'canceled' }
  } catch (error) {
    logger.diagnostic?.('main', 'error', 'main', 'logs.export-failed', { error })
    return { status: 'failed' }
  } finally {
    logExportInProgress = false
  }
})

// 配置 API 处理
ipcMain.handle('config:get', async () => {
  try {
    const config = getSettings()
    return { success: true, config }
  } catch (error) {
    logger.error('main', '❌ 获取配置失败:', error)
    return { success: false, error: error.message }
  }
})

ipcMain.handle('config:set', async (_event, config) => {
  try {
    if (config && typeof config === 'object') {
      await setSettings(config)
      return { success: true }
    }
    return { success: false, error: '配置格式错误' }
  } catch (error) {
    logger.error('main', '❌ 设置配置失败:', error)
    return { success: false, error: error.message }
  }
})

// 主题 API 处理
let themeCatalogPromise

/** 主题 IPC 与渲染入口共用校验目录，不把损坏包列为可激活主题。 */
function loadThemeCatalog() {
  if (!themeCatalogPromise) {
    themeCatalogPromise = import('../src/themes/themeCatalog.mjs').then(({ createThemeCatalog }) => createThemeCatalog(
      require('../src/themes/default-dark.json'), require('../src/themes/default-light.json')
    ))
  }
  return themeCatalogPromise
}

ipcMain.handle('theme:load-config', async () => {
  try {
    const settings = getSettings()
    const catalog = await loadThemeCatalog()
    return {
      success: true,
      theme: settings?.custom?.theme || 'dark',
      customTheme: settings?.custom?.customTheme || {},
      themePackages: catalog.listThemePackages(settings?.custom).filter(theme => !['dark', 'light'].includes(theme.id))
    }
  } catch (error) {
    logger.error('main', '❌ 加载主题配置失败:', error)
    return { success: false, error: error.message }
  }
})

ipcMain.handle('theme:get-available', async () => {
  try {
    const catalog = await loadThemeCatalog()
    const themes = catalog.listThemePackages(getSettings()?.custom).map(theme => theme.id)
    return {
      success: true,
      themes: [...themes, 'system', 'custom']
    }
  } catch (error) {
    logger.error('main', '❌ 获取可用主题失败:', error)
    return { success: false, error: error.message }
  }
})

ipcMain.handle('theme:set-active', async (_event, themeName) => {
  try {
    const settings = getSettings()
    const selected = themeName === 'auto' ? 'system' : themeName
    const catalog = await loadThemeCatalog()
    const isInstalled = catalog.getThemePackage(selected, settings?.custom)
    if (!['dark', 'light', 'system', 'custom'].includes(selected) && !isInstalled) {
      return { success: false, error: '主题不存在或不可用' }
    }
    await setSettings({ custom: { theme: selected } })
    // 广播主题变更
    const wins = BrowserWindow.getAllWindows().filter(w => !w.isDestroyed())
    wins.forEach(w => w.webContents.send('theme:changed', selected))
    return { success: true }
  } catch (error) {
    logger.error('main', '❌ 设置主题失败:', error)
    return { success: false, error: error.message }
  }
})

// 当所有窗口都关闭时退出应用
app.on('window-all-closed', async () => {
  logger.trace('main', '🪟 所有窗口已关闭')
  if (isQuitting) return
  if (process.platform === 'darwin' && !userRequestedQuit && !isQuitting) return

  // 如果用户主动要求退出，忽略托盘设置直接退出
  if (userRequestedQuit) {
    logger.trace('main', '🚪 用户主动退出，忽略托盘设置')
    await performApplicationCleanup()
    if (process.platform !== 'darwin') {
      app.quit()
    }
    return
  }

  // 检查是否有托盘设置
  const settings = getSettings()
  if (!settings.software?.minimizeToTray) {
    logger.trace('main', '� 未启用托盘模式，执行完整退出流程')
    await performApplicationCleanup()
    if (process.platform !== 'darwin') {
      app.quit()
    }
  } else {
    logger.trace('main', '📍 托盘模式已启用，保持应用运行')
  }
})

// 应用退出前的清理
app.on('before-quit', async (event) => {
  logger.trace('main', '� 应用准备退出，检查清理状态...')

  if (!cleanupComplete) {
    logger.trace('main', '� 阻止默认退出，先执行清理流程')
    event.preventDefault()
    const wasCleaning = Boolean(cleanupPromise)
    await performApplicationCleanup()
    if (!wasCleaning) app.quit()
  } else {
    logger.trace('main', '✅ 清理已完成，允许应用退出')
  }
})

// 应用失去焦点时的处理(可选,用于调试)
app.on('browser-window-blur', () => {
  logger.trace('main', '📴 应用失去焦点 (全局快捷键仍然有效)')
})

app.on('browser-window-focus', () => {
  logger.trace('main', '📳 应用获得焦点')
})

// ============ 播放器相关 IPC (供渲染进程调用) ============
// 歌曲身份独立于标题；显式空歌曲清除所有重开缓存，同歌元数据更新保留进度。
ipcMain.on('player:track-update', (event, payload, instance) => {
  if (isQuitting || !isMainWindowSender(event) || (payload !== null && (typeof payload !== 'object' || !payload))) return
  const next = payload === null ? { title: '暂无播放', artist: '', cover: null, trackId: null } : {
    title: typeof payload.title === 'string' ? payload.title || '未知歌曲' : currentTrack.title,
    artist: typeof payload.artist === 'string' ? payload.artist : currentTrack.artist || '未知歌手',
    cover: typeof payload.cover === 'string' ? payload.cover : null,
    trackId: typeof payload.trackId === 'string' ? payload.trackId : null
  }
  const trackChanged = payload === null || (next.trackId || currentTrack.trackId
    ? next.trackId !== currentTrack.trackId
    : next.title !== currentTrack.title || next.artist !== currentTrack.artist)
  const instanceId = Number.isSafeInteger(instance?.id) && instance.id > 0 ? instance.id : null
  if (trackChanged || (instanceId !== null && instanceId !== currentTrackInstanceId)) {
    // Natural repeats complete a lap. Manual restarts of the same song retain the existing base.
    if (payload !== null && instanceId !== null && instance.natural === true &&
        (currentTrack.trackId || currentTrack.title !== '暂无播放')) islandPreviousTrack = currentTrack
    else if (trackChanged) islandPreviousTrack = null
    currentTrackInstanceId = payload === null ? null : instanceId
  }
  if (trackChanged) { currentDesktopLyrics = []; currentDesktopTime = 0; currentDesktopDuration = 0; currentDesktopPlaybackRate = 1 }
  if (payload === null) {
    isPlaying = false
    syncPlaybackScheduling()
    audioVisualizerService?.clearPlayback()
  }
  currentTrack = next
  if (trackChanged) mainWindowDisplay?.repaint()
  updateTrayMenu()
  updateTaskbarButtons()
  sendDesktopLyric('desktop-lyric:song-update', payload === null ? null : currentTrack)
  if (trackChanged) {
    sendDesktopLyric('desktop-lyric:lyric-update', [])
    sendDesktopLyric('desktop-lyric:time-update', 0, { duration: 0, playbackRate: 1, advancing: false, discontinuity: true })
  }
  sendDesktopLyric('desktop-lyric:playback-update', desktopPlaybackSnapshot())
  updateDesktopLyricPolicy()
})

/** 播放中的音量包络和续播定时器不随窗口隐藏降频；暂停后恢复后台节流。 */
function syncPlaybackScheduling() {
  const contents = mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : null
  if (!contents || contents.isDestroyed?.()) return
  try {
    contents.setBackgroundThrottling?.(!isPlaying)
  } catch (error) {
    logger.warn('main', '同步播放器后台定时器策略失败', error)
  }
}

// 更新播放状态: playing | paused
ipcMain.on('player:playback-state', (event, state) => {
  if (isQuitting || !isMainWindowSender(event) || !['playing', 'paused'].includes(state)) return
  isPlaying = state === 'playing'
  syncPlaybackScheduling()
  updateTrayMenu()
  updateTaskbarButtons()
  sendDesktopLyric('desktop-lyric:playback-update', desktopPlaybackSnapshot())
  updateDesktopLyricPolicy()
})

/** 单独转发播放器的原始百分比与静音状态，连续调节时不重置歌词插值时钟。 */
function updateIslandVolume(state) {
  currentVolume = state
  islandLyricService?.send('island-lyric:volume-update', state)
}

ipcMain.on('player:volume-update', (event, volume, isMuted) => {
  if (isQuitting || !isMainWindowSender(event) || !Number.isFinite(volume) ||
      volume < 0 || volume > 100 || typeof isMuted !== 'boolean') return
  updateIslandVolume({ volume, isMuted })
})

// 接收并转发歌词数据
ipcMain.on('player:lyric-update', (event, lyrics, trackId) => {
  if (isQuitting || !isMainWindowSender(event) || !Array.isArray(lyrics) ||
      (trackId !== undefined && trackId !== currentTrack.trackId)) return
  currentDesktopLyrics = lyrics
  sendDesktopLyric('desktop-lyric:lyric-update', lyrics)
})

// 只转发当前音源的音频时间与动画授权；主进程不推算播放位置。
ipcMain.on('player:time-update', (event, time, meta) => {
  if (isQuitting || !isMainWindowSender(event) || !Number.isFinite(time) || time < 0 ||
      (meta?.trackId !== undefined && meta.trackId !== currentTrack.trackId)) return
  if (isPlaying && currentTrack.trackId && meta?.trackId === currentTrack.trackId &&
      meta.advancing === true && !meta.discontinuity && time > currentDesktopTime) {
    markTelemetryActivity()
  }
  currentDesktopTime = time
  if (Number.isFinite(meta?.duration) && meta.duration >= 0) currentDesktopDuration = meta.duration
  currentDesktopPlaybackRate = Number.isFinite(meta?.playbackRate) && meta.playbackRate > 0 ? meta.playbackRate : 1
  trayPanel?.time(currentDesktopTime, currentDesktopDuration)
  sendDesktopLyric('desktop-lyric:time-update', time, { duration: currentDesktopDuration,
    playbackRate: currentDesktopPlaybackRate, advancing: meta?.advancing === true, discontinuity: meta?.discontinuity === true })
})

// 桌面歌词窗口内部事件处理
function isDesktopLyricSender(event) {
  return Boolean(!isQuitting && desktopLyricWindow && !desktopLyricWindow.isDestroyed() &&
    event.sender === desktopLyricWindow.webContents && event.senderFrame === desktopLyricWindow.webContents.mainFrame)
}

ipcMain.on('desktop-lyric:close', event => { if (isDesktopLyricSender(event)) closeDesktopLyricWindow() })
ipcMain.handle('taskbar-lyric:show', event => isMainWindowSender(event)
  ? saveTaskbarEnabled(true, true) : { success: false, error: '无效的窗口请求。' })
ipcMain.handle('taskbar-lyric:hide', event => isMainWindowSender(event)
  ? saveTaskbarEnabled(false) : { success: false, error: '无效的窗口请求。' })
ipcMain.handle('taskbar-lyric:reset-position', event => isMainWindowSender(event)
  ? resetTaskbarLyricPosition() : { success: false, error: '无效的窗口请求。' })
ipcMain.handle('taskbar-lyric:get-capabilities', event => ({
  supported: !isQuitting && isMainWindowSender(event) && process.platform === 'win32',
  embedding: !isQuitting && isMainWindowSender(event) && process.platform === 'win32'
}))
ipcMain.handle('taskbar-lyric:get-displays', event => {
  if (!isMainWindowSender(event) || isQuitting) return []
  watchIslandDisplays()
  return islandDisplays()
})
ipcMain.handle('taskbar-lyric:get-state', event => {
  if (!isMainWindowSender(event) || isQuitting) return { supported: false }
  return taskbarLyricService?.getState() || { supported: process.platform === 'win32', visible: false, embedded: false, status: 'disabled' }
})
ipcMain.handle('taskbar-lyric:close', event => taskbarLyricService?.isSender(event)
  ? saveTaskbarEnabled(false) : { success: false, error: '无效的窗口请求。' })
ipcMain.handle('taskbar-lyric:control', (event, action) => {
  if (isQuitting || !taskbarLyricService?.isSender(event) || !desktopPlaybackSnapshot().available || !['prev', 'toggle', 'next'].includes(action)) {
    return { success: false, error: '播放器尚未就绪，请先播放歌曲。' }
  }
  broadcastPlayerControl(action === 'toggle' ? (isPlaying ? 'pause' : 'play') : action)
  return { success: true }
})
ipcMain.on('taskbar-lyric:ready', event => { if (!isQuitting && taskbarLyricService?.isSender(event)) replayTaskbarLyrics() })
ipcMain.on('taskbar-lyric:resize', (event, size) => {
  if (!isQuitting && taskbarLyricService?.isSender(event) && Number.isFinite(size?.width) && size.width > 0) {
    taskbarLyricService.setContentSize({ width: Math.min(8192, size.width), height: Math.max(20, Math.min(200, Number(size.height) || 48)) })
  }
})
ipcMain.handle('island-lyric:show', event => isMainWindowSender(event)
  ? saveIslandEnabled(true, true) : { success: false, error: '无效的窗口请求。' })
ipcMain.handle('island-lyric:get-displays', event => {
  if (!isMainWindowSender(event) || isQuitting) return []
  watchIslandDisplays()
  return islandDisplays()
})
ipcMain.handle('island-lyric:get-capabilities', event => ({ fullscreenDetection: isMainWindowSender(event) && process.platform === 'win32' }))
ipcMain.on('island-lyric:main-lyrics', (event, visible) => {
  if (!isMainWindowSender(event) || typeof visible !== 'boolean') return
  mainLyricViewVisible = visible
  updateDesktopLyricPolicy()
  syncIslandLyricView()
})
ipcMain.handle('island-lyric:begin-drag', event => islandLyricService?.isSender(event) ? islandLyricService.beginDrag() : { success: false })
ipcMain.on('island-lyric:drag', event => { if (islandLyricService?.isSender(event)) islandLyricService.drag() })
ipcMain.handle('island-lyric:end-drag', event => islandLyricService?.isSender(event) ? islandLyricService.endDrag() : { success: false })
ipcMain.handle('island-lyric:close', event => islandLyricService?.isSender(event)
  ? saveIslandEnabled(false) : { success: false, error: '无效的窗口请求。' })
ipcMain.on('island-lyric:open-main', event => {
  if (islandLyricService?.canOpenMainWindow(event)) restoreMainWindowOnActivate()
})
ipcMain.on('island-lyric:raise', event => {
  if (islandLyricService?.isSender(event)) islandLyricService.requestRaise()
})
ipcMain.handle('island-lyric:control', (event, action, volume) => {
  if (!islandLyricService?.isSender(event) || !desktopPlaybackSnapshot().available) {
    return { success: false, error: '播放器尚未就绪，请先播放歌曲。' }
  }
  if (action === 'set-volume' || action === 'toggle-mute') {
    if (!currentVolume || !mainWindow || mainWindow.isDestroyed()) return { success: false, error: '播放器音量尚未就绪。' }
    if (action === 'set-volume') {
      if (!Number.isInteger(volume) || volume < 0 || volume > 100) return { success: false, error: '请输入 0–100 之间的整数' }
      mainWindow.webContents.send('player:control', action, volume)
    } else mainWindow.webContents.send('player:control', action)
    return { success: true }
  }
  if (!['prev', 'toggle', 'next'].includes(action)) return { success: false, error: '无效的播放操作' }
  broadcastPlayerControl(action === 'toggle' ? (isPlaying ? 'pause' : 'play') : action)
  return { success: true }
})
ipcMain.handle('island-lyric:set-translation', (event, show) => {
  if (!islandLyricService?.isSender(event) || typeof show !== 'boolean') return { success: false, error: '无效的翻译设置。' }
  return saveDesktopPreference({ playback: { showTranslation: show } })
})
ipcMain.on('island-lyric:set-interactive', (event, interactive) => {
  if (islandLyricService?.isSender(event) && typeof interactive === 'boolean') islandLyricService.setInteractive(interactive)
})
for (const [channel, field, values] of [
  ['size-changed', 'fontSize', ['small', 'medium', 'large']],
  ['theme-changed', 'theme', ['classic', 'gradient', 'minimal']],
  ['set-locked', 'locked', [true, false]]
]) {
  ipcMain.handle(`desktop-lyric:${channel}`, (event, value) => {
    if (!isDesktopLyricSender(event) || !values.includes(value)) return { success: false, error: '无效的歌词设置操作。' }
    return saveDesktopPreference({ desktopLyrics: { [field]: value } })
  })
}
ipcMain.handle('desktop-lyric:set-translation', (event, value) => {
  if (!isDesktopLyricSender(event) || typeof value !== 'boolean') return { success: false, error: '无效的翻译设置。' }
  return saveDesktopPreference({ playback: { showTranslation: value } })
})
ipcMain.handle('desktop-lyric:control', (event, action) => {
  if (!isDesktopLyricSender(event) || !desktopPlaybackSnapshot().available || !['prev', 'toggle', 'next'].includes(action)) {
    return { success: false, error: '播放器尚未就绪，请先播放歌曲。' }
  }
  broadcastPlayerControl(action === 'toggle' ? (isPlaying ? 'pause' : 'play') : action)
  return { success: true }
})

/** 自定义缩放只使用主进程的真实鼠标坐标，锁定与窗口更换会取消操作。 */
ipcMain.handle('desktop-lyric:begin-resize', event => {
  if (!isDesktopLyricSender(event)) return { success: false }
  const state = desktopWindowStates.get(desktopLyricWindow)
  if (state.locked || !screen?.getCursorScreenPoint) return { success: false }
  state.resize = { point: screen.getCursorScreenPoint(), bounds: desktopLyricWindow.getBounds() }
  return { success: true }
})
ipcMain.on('desktop-lyric:resize', event => {
  if (!isDesktopLyricSender(event)) return
  const state = desktopWindowStates.get(desktopLyricWindow)
  if (state.locked || !state.resize) return
  const { point, bounds } = state.resize
  const cursor = screen.getCursorScreenPoint()
  desktopLyricWindow.setBounds(getDesktopLyricBounds({ ...bounds,
    width: bounds.width + cursor.x - point.x, height: bounds.height + cursor.y - point.y }))
})
ipcMain.on('desktop-lyric:end-resize', event => {
  if (!isDesktopLyricSender(event)) return
  desktopWindowStates.get(desktopLyricWindow).resize = null
  rememberDesktopLyricBounds(desktopLyricWindow)
})
ipcMain.handle('desktop-lyric:resize-by', (event, delta) => {
  if (!isDesktopLyricSender(event) || desktopWindowStates.get(desktopLyricWindow).locked ||
      !delta || !['width', 'height'].every(key => Number.isFinite(delta[key]) && Math.abs(delta[key]) <= 100)) return { success: false }
  const bounds = desktopLyricWindow.getBounds()
  desktopLyricWindow.setBounds(getDesktopLyricBounds({ ...bounds, width: bounds.width + delta.width, height: bounds.height + delta.height }))
  rememberDesktopLyricBounds(desktopLyricWindow)
  return { success: true }
})
