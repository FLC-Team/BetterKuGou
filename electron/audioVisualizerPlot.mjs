const METER_MARKS = [-60, -48, -36, -24, -12, 0]
const SPECTRUM_MARKS = [20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000]
const SPECTRUM_DB = [-96, -72, -48, -24, 0]
const LABELS = { level: '电平', spectrum: '频谱', stereo: '立体声散点' }

export function visualizerModeLabel(mode) { return LABELS[mode] || LABELS.spectrum }

function gridLine(context, x, y, endX, endY) {
  context.beginPath()
  context.moveTo(x, y)
  context.lineTo(endX, endY)
  context.stroke()
}

function drawLevel(context, width, height, frame, colors) {
  const left = 30
  const right = width - 32
  const top = Math.max(22, height * 0.24)
  const rowHeight = Math.min(26, height * 0.18)
  const rowGap = 15
  const x = value => left + Math.max(0, Math.min(1, (value + 60) / 60)) * (right - left)
  context.textAlign = 'center'
  for (const db of METER_MARKS) {
    context.strokeStyle = colors.grid
    gridLine(context, x(db), top - 8, x(db), top + rowHeight * 2 + rowGap + 5)
    context.fillStyle = colors.muted
    context.fillText(db, x(db), top + rowHeight * 2 + rowGap + 20)
  }
  context.textAlign = 'right'
  context.fillText('dBFS', width - 5, top + rowHeight * 2 + rowGap + 36)
  for (let channel = 0; channel < 2; channel++) {
    const y = top + channel * (rowHeight + rowGap)
    const peak = frame?.peak?.[channel] ?? -96
    const rms = frame?.rms?.[channel] ?? -96
    context.fillStyle = colors.muted
    context.fillText(channel ? 'R' : 'L', left - 10, y + rowHeight / 2 + 4)
    context.fillStyle = colors.grid
    context.fillRect(left, y, right - left, rowHeight)
    context.fillStyle = colors.accent
    context.fillRect(left, y, x(rms) - left, rowHeight)
    if (peak > -60) {
      context.fillStyle = peak >= 0 ? colors.error : colors.text
      context.fillRect(x(peak) - 1, y - 3, 2, rowHeight + 6)
    }
  }
}

function drawSpectrum(context, width, height, frame, colors, sensitivity) {
  const left = 36
  const right = width - 16
  const top = 12
  const bottom = height - 26
  const maximum = frame?.maximumHz ?? 20000
  const x = hz => left + Math.log(hz / 20) / Math.log(maximum / 20) * (right - left)
  const y = db => bottom - Math.max(0, Math.min(1, (db + 96) / 96)) * (bottom - top)
  context.strokeStyle = colors.grid
  context.fillStyle = colors.muted
  context.textAlign = 'right'
  for (const db of SPECTRUM_DB) {
    gridLine(context, left, y(db), right, y(db))
    context.fillText(db, left - 6, y(db) + 4)
  }
  context.textAlign = 'center'
  for (const hz of SPECTRUM_MARKS) {
    if (hz > maximum || (width < 410 && [50, 200, 5000].includes(hz))) continue
    gridLine(context, x(hz), top, x(hz), bottom)
    context.fillText(hz >= 1000 ? `${hz / 1000}k` : hz, x(hz), height - 7)
  }

  const bands = frame?.bands
  if (!bands) return
  function trace() {
    for (let index = 0; index < bands.length; index++) {
      const frequency = left + (index + 0.5) / bands.length * (right - left)
      const level = y(bands[index] > -96 ? bands[index] + sensitivity : -96)
      if (index === 0) context.moveTo(frequency, level)
      else context.lineTo(frequency, level)
    }
  }
  const gradient = context.createLinearGradient(0, top, 0, bottom)
  gradient.addColorStop(0, colors.accent)
  gradient.addColorStop(1, 'transparent')
  context.beginPath()
  trace()
  context.lineTo(right, bottom)
  context.lineTo(left, bottom)
  context.closePath()
  context.globalAlpha = 0.28
  context.fillStyle = gradient
  context.fill()
  context.globalAlpha = 1
  context.beginPath()
  trace()
  context.strokeStyle = colors.accent
  context.lineWidth = 1.7
  context.stroke()
}

function drawStereo(context, width, height, frame, colors) {
  const size = Math.min(width * 0.72, height - 42)
  const cx = width / 2
  const cy = size / 2 + 7
  const radius = size / 2
  context.strokeStyle = colors.grid
  for (const multiplier of [0.5, 1]) {
    context.beginPath()
    context.arc(cx, cy, radius * multiplier, 0, Math.PI * 2)
    context.stroke()
  }
  gridLine(context, cx - radius, cy, cx + radius, cy)
  gridLine(context, cx, cy - radius, cx, cy + radius)
  context.fillStyle = colors.muted
  context.textAlign = 'center'
  context.fillText('−1', cx - radius, height - 7)
  context.fillText('0', cx, height - 7)
  context.fillText('+1', cx + radius, height - 7)
  const points = frame?.points
  if (!points) return
  context.fillStyle = colors.accent
  for (let index = 0; index < points.length; index += 2) {
    context.beginPath()
    context.arc(cx + radius * points[index], cy - radius * points[index + 1], 1.65, 0, Math.PI * 2)
    context.fill()
  }
  const scaleY = height - 22
  context.strokeStyle = colors.grid
  gridLine(context, cx - radius, scaleY, cx + radius, scaleY)
  context.fillRect(cx + radius * frame.correlation - 2, scaleY - 4, 4, 8)
}

/** Draw only the latest display frame and track canvas size and pixel density separately. */
export function createAudioVisualizerPlot(canvas, readColors) {
  const context = canvas.getContext('2d')
  if (!context) return { render() {}, dispose() {} }
  let mode = 'spectrum'
  let frame = null
  let sensitivity = 0
  let animation = 0
  function paint() {
    animation = 0
    const width = Math.floor(canvas.clientWidth)
    const height = Math.floor(canvas.clientHeight)
    if (width < 100 || height < 90) return
    const density = Math.min(3, globalThis.devicePixelRatio || 1)
    const pixelWidth = Math.floor(width * density)
    const pixelHeight = Math.floor(height * density)
    if (canvas.width !== pixelWidth) canvas.width = pixelWidth
    if (canvas.height !== pixelHeight) canvas.height = pixelHeight
    context.setTransform(density, 0, 0, density, 0, 0)
    context.clearRect(0, 0, width, height)
    context.lineWidth = 1
    const colors = readColors()
    context.font = '11px ' + (colors.fontFamily || 'system-ui, sans-serif')
    const draw = mode === 'level' ? drawLevel : mode === 'stereo' ? drawStereo : drawSpectrum
    draw(context, width, height, frame?.idle ? null : frame, colors, sensitivity)
  }
  function schedule() { if (!animation) animation = requestAnimationFrame(paint) }
  const observer = new ResizeObserver(schedule)
  observer.observe(canvas)
  schedule()
  return {
    render(nextMode, nextFrame, gain = 0) { mode = nextMode; frame = nextFrame; sensitivity = gain; schedule() },
    dispose() { observer.disconnect(); if (animation) cancelAnimationFrame(animation) }
  }
}
