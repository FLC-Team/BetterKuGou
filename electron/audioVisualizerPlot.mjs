const FLOOR = -96
const LEFT = 34
const RIGHT = 18
const LABELS = { level: '电平', spectrum: '频谱', stereo: '立体声散点' }
const clamp = (n, min, max) => Math.max(min, Math.min(max, n))
const signed = (n, precision) => (n > 0 ? '+' : '') + n.toFixed(precision)

export function visualizerModeLabel(mode) { return LABELS[mode] || LABELS.spectrum }

/** Muted output can still arrive as valid frames. Never report a spectral maximum or phase for silence. */
export function hasVisualizerSignal(frame) {
  if (!frame || frame.idle) return false
  if (frame.mode === 'level') return frame.peak.some(value => value > FLOOR)
  if (frame.mode === 'stereo') return frame.points.some(value => value !== 0)
  return frame.bands.some(value => value > FLOOR)
}

export function spectrumBandAt(x, width, count) {
  const span = width - LEFT - RIGHT
  if (span <= 0 || x < LEFT || x > width - RIGHT) return null
  return Math.min(count - 1, Math.floor((x - LEFT) * count / span))
}

/** Read the measured amplitude and logarithmic band center, independently of display gain and animation. */
export function readSpectrumBand({ bands, maximumHz = 20000 }, probe) {
  const count = bands.length
  const index = probe ?? bands.indexOf(Math.max(...bands))
  const frequency = Math.round(20 * (maximumHz / 20) ** ((index + 0.5) / count))
  return { index, count, frequency, level: bands[index] <= FLOOR ? '≤−96' : signed(bands[index], 1) }
}

function line(ctx, x, y, endX, endY) {
  ctx.beginPath()
  ctx.moveTo(x, y)
  ctx.lineTo(endX, endY)
  ctx.stroke()
}

function circle(ctx, x, y, radius, fill = false) {
  ctx.beginPath()
  ctx.arc(x, y, radius, 0, Math.PI * 2)
  if (fill) ctx.fill()
  else ctx.stroke()
}

function font(colors, size, weight = 400) {
  return weight + ' ' + size + 'px ' + (colors.fontFamily || 'system-ui, sans-serif')
}

/** Segment the RMS bar, leaving a lighter span up to the sampled peak. Reserve the last columns for readouts. */
function drawLevel(ctx, width, height, frame, colors) {
  const compact = width < 440
  const column = compact ? 46 : 72
  const left = compact ? 19 : 31
  const right = width - column * 2 - 8
  const x = db => left + clamp((db + 60) / 60, 0, 1) * (right - left)
  const tableX = index => right + 8 + (index + .5) * column
  const mid = height / 2
  const bar = Math.min(34, height * .145)
  const spacing = Math.min(70, height * .27)
  const start = mid - spacing / 2 - bar / 2
  const end = mid + spacing / 2 + bar / 2
  const gradient = ctx.createLinearGradient(left, 0, right, 0)
  gradient.addColorStop(0, colors.accent)
  gradient.addColorStop(.82, colors.trace)
  gradient.addColorStop(1, colors.error)
  ctx.fillStyle = colors.muted
  ctx.textAlign = 'center'
  ctx.fillText('RMS', tableX(0), start - 20)
  ctx.fillText('PEAK', tableX(1), start - 20)
  ctx.fillText('dBFS', (tableX(0) + tableX(1)) / 2, end + 20)
  const ticks = right - left < 240 ? [-60, -48, -36, -24, -12, 0] : [-60, -48, -36, -24, -18, -12, -6, 0]
  for (let db = -60; db <= 0; db += 3) {
    const major = ticks.includes(db)
    ctx.strokeStyle = major ? colors.muted : colors.grid
    const pos = Math.round(x(db)) + .5
    line(ctx, pos, start - 5, pos, start - (major ? 10 : 7))
    line(ctx, pos, end + 5, pos, end + (major ? 10 : 7))
    if (major) {
      ctx.fillText(db, pos, start - 20)
      ctx.fillText(db, pos, end + 20)
    }
  }
  for (let i = 0; i < 2; i++) {
    const y = start + i * spacing
    const peak = frame?.peak[i] ?? FLOOR
    const rms = frame?.rms[i] ?? FLOOR
    ctx.font = font(colors, compact ? 12 : 15, 600)
    ctx.fillStyle = colors.text
    ctx.fillText(i ? 'R' : 'L', left / 2 - 2, y + bar / 2)
    ctx.save()
    ctx.beginPath()
    const step = (right - left) / Math.max(1, Math.floor((right - left) / (compact ? 4 : 6)))
    for (let pos = left; pos < right - 1; pos += step) ctx.rect(pos, y, step - 1, bar)
    ctx.clip()
    ctx.fillStyle = colors.grid
    ctx.fillRect(left, y, right - left, bar)
    ctx.fillStyle = gradient
    ctx.globalAlpha = .32
    ctx.fillRect(left, y, x(peak) - left, bar)
    ctx.globalAlpha = 1
    ctx.fillRect(left, y, x(rms) - left, bar)
    ctx.restore()
    if (peak >= -60) {
      ctx.fillStyle = peak >= 0 ? colors.error : colors.text
      ctx.fillRect(x(peak) - 1, y - 3, 2, bar + 6)
    }
    for (const [columnIndex, value] of [rms, peak].entries()) {
      ctx.fillStyle = value >= 0 ? colors.error : value <= FLOOR ? colors.muted : colors.text
      ctx.fillText(value <= FLOOR ? '—' : signed(value, 1), tableX(columnIndex), y + bar / 2)
    }
  }
}

/** Draw decade subdivisions, removing overlapping labels before removing any guides. */
function drawGrid(ctx, width, height, colors, maximumHz, gain) {
  const top = 9
  const bottom = height - 23
  const span = width - LEFT - RIGHT
  const x = hz => LEFT + Math.log(hz / 20) / Math.log(maximumHz / 20) * span
  // The floor stays pinned even when boosting quiet material.
  const ceiling = -gain
  const y = db => bottom - clamp((db - FLOOR) / (ceiling - FLOOR), 0, 1) * (bottom - top)
  ctx.textAlign = 'right'
  ctx.fillStyle = colors.muted
  ctx.strokeStyle = colors.grid
  const interval = (bottom - top) / (ceiling - FLOOR) >= 1.75 ? 12 : 24
  for (let db = FLOOR; db <= ceiling; db += 12) {
    const pos = Math.round(y(db)) + .5
    if (pos < top + 14) continue
    const major = db % interval === 0
    ctx.globalAlpha = major ? .85 : .45
    line(ctx, LEFT, pos, width - RIGHT, pos)
    ctx.globalAlpha = 1
    if (major) ctx.fillText(db, LEFT - 7, pos)
  }
  line(ctx, LEFT, top + .5, width - RIGHT, top + .5)
  ctx.fillText(signed(ceiling, 0), LEFT - 7, top)
  ctx.textAlign = 'center'
  let last = -Infinity
  for (let decade = 10; decade < maximumHz; decade *= 10) {
    for (let n = 1; n < 10; n++) {
      const hz = n * decade
      if (hz < 20 || hz > maximumHz) continue
      const pos = Math.round(x(hz)) + .5
      const major = n === 1 || n === 2 || n === 5
      ctx.globalAlpha = major ? .8 : .32
      line(ctx, pos, top, pos, bottom)
      ctx.globalAlpha = 1
      if (!major) continue
      const label = hz >= 1000 ? hz / 1000 + 'k' : String(hz)
      const half = ctx.measureText(label).width / 2
      if (pos - half < last + 7 || (hz < maximumHz && width - RIGHT - pos < half + 18)) continue
      ctx.fillText(label, pos, bottom + 15)
      last = pos + half
    }
  }
  return { top, bottom, span, y }
}

/** Reuse the static, high-DPI grid while drawing intermediate frames between analyser samples. */
function spectrumGrid(ctx, width, height, colors, maximumHz, gain, motion) {
  if (!motion || typeof OffscreenCanvas === 'undefined') return drawGrid(ctx, width, height, colors, maximumHz, gain)
  const { width: w, height: h } = ctx.canvas
  const cached = motion.grid
  const resize = !cached || cached.image.width !== w || cached.image.height !== h
  if (resize || cached.width !== width || cached.height !== height || cached.colors !== colors || cached.gain !== gain) {
    const image = resize ? new OffscreenCanvas(w, h) : cached.image
    const layer = image.getContext('2d')
    if (!layer) return drawGrid(ctx, width, height, colors, maximumHz, gain)
    layer.setTransform(ctx.getTransform())
    layer.clearRect(0, 0, width, height)
    layer.font = ctx.font
    layer.textBaseline = ctx.textBaseline
    const geometry = drawGrid(layer, width, height, colors, maximumHz, gain)
    motion.grid = { image, geometry, colors, gain, width, height }
  }
  ctx.drawImage(motion.grid.image, 0, 0, width, height)
  return motion.grid.geometry
}

function relativeAmplitude(neighbor, center) {
  return 10 ** (clamp((neighbor ?? center) - center, -24, 18) / 20)
}

/** Smooth neighboring bands in amplitude space. Limit the spread of isolated transients to nearby bands. */
function smoothBands(values, output, smoothing, spacing) {
  const mix = Math.min(1, smoothing * clamp(1 + 2 / spacing, 1.2, 1.6))
  for (let i = 0; i < values.length; i++) {
    const center = values[i]
    // Binomial weights [1,4,6,4,1]. A sharp, isolated peak loses at most 3 dB on the display.
    const near = relativeAmplitude(values[i - 1], center) + relativeAmplitude(values[i + 1], center)
    const far = relativeAmplitude(values[i - 2], center) + relativeAmplitude(values[i + 2], center)
    const mean = (far + 4 * near + 6) / 16
    output[i] = center + mix * Math.max(-3, 20 * Math.log10(mean))
  }
}

/** A continuous cubic through each bin center. Set tangent to zero at extrema to avoid inventing peaks. */
function trace(ctx, values, step, y) {
  let current = y(values[0])
  let previous = current
  let x = LEFT + step / 2
  ctx.beginPath()
  ctx.moveTo(LEFT, current)
  ctx.lineTo(x, current)
  let slope = 0
  for (let i = 1; i < values.length; i++) {
    current = y(values[i])
    const after = i + 1 < values.length ? y(values[i + 1]) : current
    const a = current - previous
    const b = after - current
    const nextSlope = a * b > 0 ? 2 * a * b / (a + b) : 0
    ctx.bezierCurveTo(x + step / 3, previous + slope / 3, x + 2 * step / 3, current - nextSlope / 3, x + step, current)
    previous = current
    slope = nextSlope
    x += step
  }
  ctx.lineTo(x + step / 2, current)
}

function drawSpectrum(ctx, width, height, frame, colors, gain, motion, { probe, smoothing = .65 }) {
  const { top, bottom, span, y } = spectrumGrid(ctx, width, height, colors, frame?.maximumHz ?? 20000, gain, motion)
  if (!frame) return
  const step = span / frame.bands.length
  const fill = ctx.createLinearGradient(0, top, 0, bottom)
  fill.addColorStop(0, colors.accent)
  fill.addColorStop(1, 'color-mix(in srgb, ' + colors.accent + ' 4%, transparent)')
  if (motion.peaks) {
    smoothBands(motion.peaks, motion.curve, smoothing, step)
    trace(ctx, motion.curve, step, y)
    ctx.strokeStyle = colors.trace
    ctx.globalAlpha = .75
    ctx.lineWidth = 1.2
    ctx.setLineDash([5, 4])
    ctx.stroke()
    ctx.setLineDash([])
  }
  smoothBands(motion.values, motion.curve, smoothing, step)
  trace(ctx, motion.curve, step, y)
  ctx.globalAlpha = 1
  ctx.strokeStyle = colors.trace
  ctx.lineWidth = 2
  ctx.stroke()
  ctx.lineTo(width - RIGHT, bottom)
  ctx.lineTo(LEFT, bottom)
  ctx.closePath()
  ctx.globalAlpha = .45
  ctx.fillStyle = fill
  ctx.fill()
  ctx.globalAlpha = 1
  if (probe == null) return
  const px = LEFT + step * (probe + .5)
  const py = y(frame.bands[probe])
  ctx.lineWidth = 1
  ctx.strokeStyle = colors.text
  ctx.globalAlpha = .5
  ctx.setLineDash([3, 3])
  line(ctx, px, top, px, bottom)
  line(ctx, LEFT, py, width - RIGHT, py)
  ctx.setLineDash([])
  ctx.fillStyle = colors.trace
  circle(ctx, px, py, 8, true)
  ctx.globalAlpha = 1
  circle(ctx, px, py, 4, true)
  circle(ctx, px, py, 4)
}

/** A vectorscope with positive L on the upper left and a signed correlation meter. */
function drawStereo(ctx, width, height, frame, colors) {
  const stacked = width < 400 && height > 185
  const cx = stacked ? width / 2 : width * .26
  const cy = stacked ? (height - 67) / 2 : height / 2
  const radius = Math.min(cx, cy) - 15
  ctx.strokeStyle = colors.grid
  ctx.fillStyle = colors.muted
  ctx.textAlign = 'center'
  for (let i = 1; i <= 4; i++) {
    ctx.setLineDash(i % 2 ? [2, 4] : [])
    circle(ctx, cx, cy, radius * i / 4)
  }
  for (let i = 0; i < 4; i++) {
    const dx = Math.cos(i * Math.PI / 4)
    const dy = Math.sin(i * Math.PI / 4)
    line(ctx, cx - dx * radius, cy - dy * radius, cx + dx * radius, cy + dy * radius)
    ctx.fillText(['S', 'R', 'M', 'L'][i], cx + dx * (radius + 10), cy - dy * (radius + 10))
  }
  if (frame) {
    ctx.fillStyle = colors.trace
    ctx.globalAlpha = .76
    for (let i = 0; i < frame.points.length; i += 2) {
      circle(ctx, cx - radius * frame.points[i], cy - radius * frame.points[i + 1], radius > 80 ? 2 : 1.5, true)
    }
    ctx.globalAlpha = 1
  }
  const center = stacked ? cx : width * .75
  const half = Math.min(155, (stacked ? width / 2 : width / 4) - 16)
  const barY = stacked ? height - 29 : cy + 22
  const correlation = frame?.correlation
  ctx.fillStyle = colors.muted
  if (stacked) ctx.textAlign = 'left'
  ctx.fillText('相位相关度', stacked ? center - half : center, stacked ? barY - 22 : cy - 43)
  ctx.textAlign = 'center'
  for (let i = -1; i <= 1; i++) ctx.fillText(signed(i, 0), center + i * half, barY + 19)
  ctx.fillStyle = colors.grid
  ctx.fillRect(center - half, barY - 3, half * 2, 6)
  ctx.fillStyle = colors.muted
  ctx.fillRect(center - .5, barY - 6, 1, 12)
  const color = correlation < 0 ? colors.error : colors.trace
  if (frame) {
    ctx.fillStyle = color
    ctx.fillRect(center, barY - 3, half * correlation, 6)
    circle(ctx, center + half * correlation, barY, 5, true)
  }
  ctx.fillStyle = frame ? color : colors.muted
  if (stacked) ctx.textAlign = 'right'
  ctx.font = font(colors, stacked ? 18 : clamp(width / 15, 22, 36), 600)
  ctx.fillText(frame ? signed(correlation, 2) : '—', stacked ? center + half : center, stacked ? barY - 22 : cy - 10)
}

/** Track the envelope in elapsed milliseconds, independently of audio IPC rate and display refresh rate. */
function advanceSpectrum(motion, target, now, options, reduced) {
  const elapsed = Math.max(0, now - motion.time)
  motion.time = now
  const snap = options.frozen || reduced || elapsed > 250
  const smoothing = options.smoothing ?? .65
  const attack = snap ? 1 : 1 - Math.exp(-elapsed / (10 + smoothing * 22))
  const release = snap ? 1 : 1 - Math.exp(-elapsed / (30 + smoothing * 95))
  let moving = false
  for (let i = 0; i < target.length; i++) {
    const delta = target[i] - motion.values[i]
    if (snap || Math.abs(delta) < .08) motion.values[i] = target[i]
    else {
      motion.values[i] += delta * (delta > 0 ? attack : release)
      moving = true
    }
    if (!motion.peaks) continue
    if (target[i] >= motion.peaks[i]) {
      motion.peaks[i] = target[i]
      motion.until[i] = now + 600
    } else if (!options.frozen && now > motion.until[i]) {
      motion.peaks[i] = Math.max(motion.values[i], target[i], motion.peaks[i] - .024 * Math.min(elapsed, now - motion.until[i]))
    }
  }
  return moving
}

/** Coalesce data, pointer and resize updates. Only run intermediate frames while the spectrum is moving. */
export function createAudioVisualizerPlot(canvas, readColors) {
  const ctx = canvas.getContext('2d')
  if (!ctx) return { render() {}, suspend() {}, dispose() {} }
  const reduced = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')
  let mode = 'spectrum'
  let frame = null
  let sensitivity = 0
  let options = {}
  let motion = null
  let palette
  let lastColors
  let animation = 0
  let active = false
  function paint(now) {
    animation = 0
    const width = canvas.clientWidth
    const height = canvas.clientHeight
    if (!active || width < 160 || height < 100) return
    const density = Math.min(3, globalThis.devicePixelRatio || 1)
    const pixelWidth = Math.round(width * density)
    const pixelHeight = Math.round(height * density)
    if (canvas.width !== pixelWidth) canvas.width = pixelWidth
    if (canvas.height !== pixelHeight) canvas.height = pixelHeight
    ctx.setTransform(density, 0, 0, density, 0, 0)
    ctx.clearRect(0, 0, width, height)
    ctx.lineWidth = 1
    const colors = readColors()
    if (colors !== lastColors) {
      // Resolve the accent against theme text to retain definition on dark and light surfaces.
      ctx.fillStyle = 'color-mix(in srgb, ' + colors.accent + ' 76%, ' + colors.text + ')'
      palette = { ...colors, trace: ctx.fillStyle }
      lastColors = colors
    }
    ctx.font = font(colors, 11)
    ctx.textBaseline = 'middle'
    if (mode === 'level') drawLevel(ctx, width, height, frame, palette)
    else if (mode === 'stereo') drawStereo(ctx, width, height, frame, palette)
    else {
      if (frame && advanceSpectrum(motion, frame.bands, now, options, reduced?.matches)) schedule()
      drawSpectrum(ctx, width, height, frame, palette, sensitivity, motion, options)
    }
  }
  function schedule() { if (active && !animation) animation = requestAnimationFrame(paint) }
  function suspend() {
    active = false
    frame = motion = null
    if (animation) cancelAnimationFrame(animation)
    animation = 0
  }
  const observer = new ResizeObserver(schedule)
  observer.observe(canvas)
  return {
    render(nextMode, nextFrame, gain = 0, nextOptions = {}) {
      active = true
      mode = nextMode
      sensitivity = gain
      options = nextOptions
      frame = hasVisualizerSignal(nextFrame) ? nextFrame : null
      if (mode === 'spectrum' && frame) {
        if (!motion || motion.maximumHz !== frame.maximumHz || motion.values.length !== frame.bands.length) {
          motion = { values: frame.bands.slice(), curve: new Float64Array(frame.bands.length), time: 0, maximumHz: frame.maximumHz }
        }
        if (options.hold && !motion.peaks) {
          motion.peaks = frame.bands.slice()
          motion.until = new Float64Array(frame.bands.length)
        } else if (!options.hold) motion.peaks = null
      } else motion = null
      schedule()
    },
    suspend,
    dispose() { observer.disconnect(); suspend() }
  }
}
