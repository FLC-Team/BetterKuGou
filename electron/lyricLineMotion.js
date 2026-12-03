/** Animate the live rows in one clipped area, retaining only temporary copies of departing rows. */
window.createLyricLineMotion = function createLyricLineMotion(stage, current, secondary) {
  const running = new Set()
  const retiring = new Set()
  const timing = { duration: 320, easing: 'cubic-bezier(.25, .65, .3, 1)' }

  function stop() {
    running.forEach(animation => animation.cancel())
    running.clear()
    retiring.forEach(row => row.remove())
    retiring.clear()
    stage.classList.remove('lyric-motion')
  }

  function animate(row, frames) {
    const animation = row.animate(frames, timing)
    running.add(animation)
    animation.onfinish = () => {
      if (!running.delete(animation)) return
      if (retiring.delete(row)) row.remove()
      if (!running.size) stage.classList.remove('lyric-motion')
    }
  }

  function measure(row) {
    const rect = row.getBoundingClientRect()
    const style = window.getComputedStyle?.(row)
    const scale = parseFloat(style?.scale) || 1
    const text = row.firstElementChild
    const fontSize = text && parseFloat(window.getComputedStyle?.(text)?.fontSize)
    return { rect, scale, fontSize, textLeft: text?.getBoundingClientRect().left, opacity: style?.opacity ?? '1', filter: style?.filter ?? 'none' }
  }

  function snapshot(row, position) {
    const copy = row.cloneNode(true)
    copy.removeAttribute('id')
    copy.firstElementChild.removeAttribute('id')
    copy.setAttribute('aria-hidden', 'true')
    copy.classList.add('lyric-retiring')
    return { copy, ...position }
  }

  function leave(snapshot, canvas, distance, zoom, alignment, blur) {
    const { copy, rect, scale, opacity, filter } = snapshot
    const width = rect.width / zoom
    const height = rect.height / zoom
    Object.assign(copy.style, {
      position: 'absolute', gridArea: 'auto', right: 'auto', bottom: 'auto', margin: '0', pointerEvents: 'none',
      left: `${(rect.left - canvas.left) / zoom - (width / scale - width) * alignment}px`,
      top: `${(rect.top - canvas.top) / zoom - (height / scale - height) / 2}px`,
      width: `${width / scale}px`, height: `${height / scale}px`
    })
    stage.appendChild(copy)
    retiring.add(copy)
    animate(copy, [
      { translate: '0 0', scale, opacity, ...(blur ? { filter } : {}) },
      { translate: `0 ${distance}px`, scale, opacity: 0, ...(blur ? { filter: blur(3) } : {}) }
    ])
  }

  /** Read the old visual positions before changing text, then animate from those positions to the new layout. */
  function prepare({ showSecondary, promote, zoom = 1, alignment = 0, blur }) {
    if (!current.animate) return null
    const fromCurrent = measure(current)
    const fromSecondary = showSecondary && secondary.textContent ? measure(secondary) : null
    const preview = promote ? fromSecondary : null
    const departing = [snapshot(current, fromCurrent)]
    if (fromSecondary && !preview) departing.push(snapshot(secondary, fromSecondary))
    stop()

    return () => {
      const canvas = stage.getBoundingClientRect()
      const toCurrent = measure(current)
      const toSecondary = showSecondary ? measure(secondary) : null
      const bottom = Math.max(canvas.bottom, toSecondary?.rect.bottom ?? 0)
      const enterDistance = (bottom - toCurrent.rect.top) / zoom + 2
      const exitDistance = (canvas.top - Math.max(...departing.map(row => row.rect.bottom))) / zoom - 2
      stage.classList.add('lyric-motion')
      departing.forEach(row => leave(row, canvas, exitDistance, zoom, alignment, blur))

      const target = toCurrent.rect
      const y = preview ? (preview.rect.top - target.top + (preview.rect.height - target.height) / 2) / zoom : enterDistance
      const scale = preview ? (preview.fontSize && toCurrent.fontSize
        ? preview.fontSize * preview.scale / toCurrent.fontSize
        : preview.rect.height / target.height) : 1
      // Centered text can overflow and start at the viewport's left edge. Match the text's actual origin.
      const originX = target.left + target.width * alignment
      const x = preview ? (preview.textLeft - originX - (toCurrent.textLeft - originX) * scale) / zoom : 0
      animate(current, [
        { translate: `${x}px ${y}px`, scale, opacity: preview?.opacity ?? 0, ...(blur ? { filter: blur(3) } : {}) },
        { translate: '0 0', scale: 1, opacity: 1, ...(blur ? { filter: blur(0) } : {}) }
      ])
      if (toSecondary && secondary.textContent) {
        const distance = preview ? (bottom - toSecondary.rect.top) / zoom + 2 : enterDistance
        animate(secondary, [
          { translate: `0 ${distance}px`, opacity: 0, ...(blur ? { filter: blur(3) } : {}) },
          { translate: '0 0', opacity: 1, ...(blur ? { filter: blur(0) } : {}) }
        ])
      }
    }
  }

  return { prepare, stop }
}
