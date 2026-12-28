const volumeDragThreshold = 5
const volumeSpeedSmoothingMs = 40

/** 按事件间隔平滑纵向速度，反向时立即切换速度，避免快速拖到边界后难以微调。 */
function volumeDragDelta(press, distance, timeStamp) {
  const elapsed = timeStamp - press.lastTime
  press.lastTime = timeStamp
  if (!Number.isFinite(elapsed) || elapsed <= 0) {
    // 缺少有效时间间隔时沿用固定灵敏度，不把同一时刻的事件当作高速移动。
    press.velocity = 0
    return distance * 0.5
  }
  // 速度单位为 px/ms。100 px/s 以下每 5px 调 1%，900 px/s 以上每 1px 调 1%。
  const velocity = Math.max(-0.9, Math.min(0.9, distance / elapsed))
  const weight = velocity * press.velocity > 0 ? 1 - Math.exp(-elapsed / volumeSpeedSmoothingMs) : 1
  press.velocity += (velocity - press.velocity) * weight
  return distance * Math.max(0.2, 0.1 + Math.abs(press.velocity))
}

export function volumeIconLevel(volume, muted) {
  return muted || volume === 0 ? 0 : volume <= 30 ? 1 : volume <= 60 ? 2 : 3
}

/** 空草稿与真正的 0% 区分处理，确认前不改音量。 */
export function parseVolumeInput(draft) {
  const value = Number(draft)
  return String(draft).trim() && Number.isInteger(value) && value >= 0 && value <= 100 ? value : null
}

/** 底栏、全屏与浮动灵动岛共用指针捕获和变速调节，抑制拖动后的鼠标点击。 */
export function createVolumeGesture({ getVolume, onChange, onDragStart, onEnd }) {
  let press = null
  let suppressClick = false

  function begin(event) {
    if (event.pointerType !== 'mouse' || event.button !== 0 || !event.isPrimary) return
    cancel()
    suppressClick = false
    press = { id: event.pointerId, button: event.currentTarget, y: event.clientY,
      dragging: false, lastTime: event.timeStamp, velocity: 0 }
    window.addEventListener('blur', cancel)
    window.addEventListener('pointermove', move, true)
    window.addEventListener('pointerup', finish, true)
    window.addEventListener('pointercancel', finish, true)
    press.button.addEventListener('lostpointercapture', finish)
  }

  /** 首次跨过阈值时从最新音量起算，以后累计小数，避免跨窗口回传延迟改变拖动幅度。 */
  function move(event) {
    if (!press || press.id !== event.pointerId) return
    if ((event.buttons & 1) === 0) return cancel()
    const distance = press.y - event.clientY
    if (!press.dragging) {
      if (Math.abs(distance) < volumeDragThreshold) return
      if (!press.button.isConnected) return cancel()
      try { press.button.setPointerCapture(press.id) } catch (error) {
        if (error?.name !== 'NotFoundError') throw error
        return cancel()
      }
      press.dragging = true
      press.level = getVolume()
      press.lastValue = Math.round(press.level)
      suppressClick = true
      onDragStart()
    }
    press.y = event.clientY
    const delta = volumeDragDelta(press, distance, event.timeStamp)
    press.level = Math.max(0, Math.min(100, press.level + delta))
    const value = Math.round(press.level)
    if (value === press.lastValue) return
    press.lastValue = value
    onChange(value)
  }

  function finish(event) { if (press?.id === event.pointerId) cancel() }

  function cancel() {
    if (!press) return
    const { button, id } = press
    press = null
    window.removeEventListener('blur', cancel)
    window.removeEventListener('pointermove', move, true)
    window.removeEventListener('pointerup', finish, true)
    window.removeEventListener('pointercancel', finish, true)
    button.removeEventListener('lostpointercapture', finish)
    if (button.hasPointerCapture(id)) button.releasePointerCapture(id)
    onEnd()
  }

  function shouldToggle(event) {
    if (!suppressClick || !event.detail || (event.pointerType && event.pointerType !== 'mouse')) return true
    suppressClick = false
    return false
  }

  return { begin, cancel, shouldToggle, get active() { return Boolean(press) } }
}
