const { contextBridge, ipcRenderer } = require('electron')

/** 托盘页面只接收展示快照和时间，不能读取设置、调用应用桥接或指定 IPC 频道。 */
function subscribe(channel, callback) {
  const listener = (_event, ...args) => callback(...args)
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}

contextBridge.exposeInMainWorld('trayPanel', {
  onState: callback => subscribe('tray-panel:state', callback),
  onTime: callback => subscribe('tray-panel:time', callback),
  action: name => {
    if (typeof name === 'string') ipcRenderer.send('tray-panel:action', name)
  }
})
