const path = require('node:path')
const EXIT_MS = 120

/** Electron 的光标与工作区均为 DIP，保留副屏的负坐标，避开四边任务栏。 */
function panelBounds(screen, icon) {
  // 键盘打开托盘菜单时鼠标可能停在另一块屏幕上。
  const point = icon?.width > 0 && icon?.height > 0
    ? { x: Math.round(icon.x + icon.width / 2), y: Math.round(icon.y + icon.height / 2) }
    : screen.getCursorScreenPoint()
  const area = screen.getDisplayNearestPoint(point).workArea
  const width = 320
  const height = 256
  if (area.width < width || area.height < height) return null
  const x = Math.max(area.x, Math.min(point.x - width / 2, area.x + area.width - width))
  const y = point.y - height >= area.y ? point.y - height : point.y
  return { x, y: Math.max(area.y, Math.min(y, area.y + area.height - height)), width, height }
}

/** 右键时按需加载。只在显示期间转发状态，短时间内再次打开复用同一渲染进程。 */
function createTrayPanelService({ BrowserWindow, screen, ipcMain, directory, snapshot, onAction, onFailure, logger }) {
  let panel = null
  let visible = false
  let ready = false
  let disposed = false
  let timer = null
  let motion = false
  let closing = null

  function destroy() {
    clearTimeout(timer)
    clearTimeout(closing)
    closing = null
    motion = false
    const win = panel
    panel = null
    visible = false
    ready = false
    if (win && !win.isDestroyed()) win.destroy()
  }

  /** 恢复主窗口、安装或重载时直接收起，包括仍在退场中的面板。 */
  function hide() {
    if (!panel) return
    if (!ready) return destroy()
    if (!visible && !closing) return
    visible = false
    panel.webContents.send('tray-panel:state', null, false)
    panel.hide()
    cancelExit()
    timer = setTimeout(destroy, 30000)
    timer.unref?.()
  }

  function cancelExit() {
    if (!closing) return
    clearTimeout(closing)
    closing = null
    panel.setIgnoreMouseEvents(false)
  }

  /** 失焦或 Esc 后立即停止交互和推送，给最后一帧留出绘制时间，不依赖渲染进程回执。 */
  function dismiss() {
    if (!motion) return hide()
    visible = false
    panel.setIgnoreMouseEvents(true)
    panel.webContents.send('tray-panel:state', null, false, EXIT_MS)
    closing = setTimeout(hide, EXIT_MS + 30)
  }

  async function action(event, name) {
    if (!panel || panel.isDestroyed() || event.sender !== panel.webContents ||
        event.senderFrame !== panel.webContents.mainFrame || typeof name !== 'string') return
    if (name === 'motion-off' && closing) return hide()
    if (!visible) return
    if (name === 'motion-on' || name === 'motion-off') {
      motion = name === 'motion-on'
      return
    }
    if (name === 'dismiss') return dismiss()
    try {
      await onAction(name)
    } catch (error) {
      logger.error('tray', '执行托盘面板操作失败', error)
    }
  }
  ipcMain.on('tray-panel:action', action)

  function fail(win, error) {
    if (disposed || win !== panel) return
    const requested = visible || !ready
    logger.warn('tray', '无法显示托盘面板，改用系统菜单', error)
    destroy()
    if (requested) onFailure()
  }

  async function open(icon) {
    if (disposed) return
    let win = panel
    try {
      const bounds = panelBounds(screen, icon)
      if (!bounds) { destroy(); onFailure(); return }
      if (!win) {
        win = panel = new BrowserWindow({
          ...bounds, frame: false, transparent: true, hasShadow: false, show: false, alwaysOnTop: true,
          skipTaskbar: true, resizable: false, movable: false, minimizable: false, maximizable: false,
          fullscreenable: false, webPreferences: {
            preload: path.join(directory, 'trayPreload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true
          }
        })
        win.on('blur', () => { if (panel === win && visible) dismiss() })
        win.on('closed', () => { if (panel === win) destroy() })
        win.webContents.on('will-navigate', event => event.preventDefault())
        win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
        win.webContents.on('preload-error', (_event, _preload, error) => fail(win, error))
        win.webContents.on('render-process-gone', (_, details) => fail(win, new Error(details.reason)))
        timer = setTimeout(() => fail(win, new Error('托盘面板加载超时')), 3000)
        await win.loadFile(path.join(directory, 'trayPanel.html'))
        if (panel !== win) return
        ready = true
      } else {
        win.setBounds(bounds)
        if (!ready) return
      }
      clearTimeout(timer)
      cancelExit()
      motion = false
      visible = true
      win.webContents.send('tray-panel:state', snapshot(), true)
      win.show()
      win.focus()
    } catch (error) {
      fail(win, error)
    }
  }

  return {
    open, hide,
    owns: win => win === panel,
    refresh() { if (visible) panel.webContents.send('tray-panel:state', snapshot(), false) },
    time(time, duration) { if (visible) panel.webContents.send('tray-panel:time', time, duration) },
    dispose() {
      disposed = true
      ipcMain.removeListener('tray-panel:action', action)
      destroy()
    }
  }
}

module.exports = { createTrayPanelService }
