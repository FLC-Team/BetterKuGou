const holdDelay = 500
const movementTolerance = 8

/** The title doubles as the keyboard hold target. Other row controls keep their own actions. */
function isSongSelectionTarget(target) {
  return !target.closest('button:not(.song-name), a, input, select, textarea, .action-buttons')
}

/** In selection mode a row click toggles once, including on its title; dedicated controls stay independent. */
export function toggleSongOnRowClick(event, toggle) {
  if (!isSongSelectionTarget(event.target)) return
  event.preventDefault()
  event.stopPropagation()
  if (event.type === 'click' && event.detail <= 1) toggle()
}

/** Track one primary pointer or Space press until release, even if the pointer leaves the list. */
export function holdSongToSelect(event, onHold) {
  const row = event.currentTarget
  const keyboard = event.type === 'keydown'
  if (!isSongSelectionTarget(event.target) ||
      (keyboard ? event.key !== ' ' || event.repeat : event.button !== 0 || !event.isPrimary)) return

  const view = row.ownerDocument.defaultView
  const listeners = new AbortController()
  const capture = { capture: true, signal: listeners.signal }
  let held = false
  let timer = setTimeout(() => {
    if (!row.isConnected) return cancel()
    held = true
    onHold(row)
  }, holdDelay)

  function cancel() {
    clearTimeout(timer)
    listeners.abort()
  }
  function cancelPending() {
    if (!held) cancel()
  }
  function consume(next) {
    next.preventDefault()
    next.stopPropagation()
  }
  function release(next) {
    if (keyboard ? next.key !== ' ' : next.pointerId !== event.pointerId) return
    if (!held) return cancel()
    if (keyboard) consume(next)
    // Touch compatibility clicks can arrive after pointerup. A fresh press ends suppression immediately.
    timer = setTimeout(cancel, 600)
  }

  view.addEventListener('blur', cancel, { signal: listeners.signal })
  view.addEventListener('scroll', cancelPending, capture)
  view.addEventListener('pointerdown', cancel, capture)
  view.addEventListener('keydown', next => {
    if (keyboard && next.key === ' ' && next.repeat) {
      if (held) consume(next)
    } else cancel()
  }, capture)
  view.addEventListener('click', next => { if (held) consume(next) }, capture)

  if (keyboard) {
    view.addEventListener('keyup', release, capture)
    row.addEventListener('focusout', cancelPending, capture)
  } else {
    view.addEventListener('pointerup', release, capture)
    view.addEventListener('pointercancel', cancel, capture)
    view.addEventListener('pointermove', next => {
      if (next.pointerId === event.pointerId &&
          Math.hypot(next.clientX - event.clientX, next.clientY - event.clientY) > movementTolerance) cancelPending()
    }, capture)
    row.addEventListener('pointerleave', cancelPending, { signal: listeners.signal })
    if (event.pointerType === 'touch') {
      row.addEventListener('contextmenu', consume, capture)
    }
  }
  return cancel
}
