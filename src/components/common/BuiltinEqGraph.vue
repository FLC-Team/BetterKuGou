<template>
  <figure class="eq-figure" aria-label="均衡曲线和输入输出实时频谱">
    <div ref="chart" class="eq-chart">
      <canvas ref="canvas" aria-hidden="true"></canvas>
      <div ref="plot" class="eq-plot" role="group" aria-label="均衡频段节点">
        <button v-for="(band, index) in bands" :key="band.id" type="button" class="band-node"
          :class="{ selected: band.id === selectedId, disabled: !band.enabled }" :style="nodePosition(band, index)"
          :aria-pressed="band.id === selectedId" :aria-label="`频段 ${index + 1}，${band.frequency} Hz`"
          @click="emit('select', band.id)" @pointerdown="startDrag($event, band)">{{ index + 1 }}</button>
      </div>
    </div>
    <figcaption class="eq-legend">
      <span class="legend-response">均衡曲线</span>
      <span ref="beforeLegend" class="legend-before">输入频谱</span><span ref="afterLegend" class="legend-after">输出频谱</span>
      <span v-if="!spectrum" class="spectrum-waiting">等待音频信号</span>
    </figcaption>
  </figure>
</template>

<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { equalizerResponse } from './builtinEqResponse.mjs'

const props = defineProps({
  bands: { type: Array, required: true }, outputGain: { type: Number, required: true }, selectedId: String,
  sampleRate: { type: Number, default: 48000 }, active: { type: Boolean, default: true }, spectrum: Object,
  bandColors: { type: Array, default: () => [] }
})
const emit = defineEmits(['select', 'drag'])
const chart = ref(null)
const plot = ref(null)
const beforeLegend = ref(null)
const afterLegend = ref(null)
const canvas = ref(null)
const minimumHz = 10
const displayedGain = 24
const frequencyRanges = [
  [10, 60, '次低频'], [60, 250, '低频'], [250, 500, '低中频'], [500, 2000, '中频'],
  [2000, 6000, '高中频'], [6000, 12000, '高频'], [12000, 24000, '超高频']
]
const sampleRate = computed(() => props.spectrum?.sampleRate || props.sampleRate || 48000)
const maximumHz = computed(() => Math.min(24000, sampleRate.value * 0.475))
const clamp = (number, low, high) => Math.min(high, Math.max(low, number))
const frequencyX = value => Math.log(clamp(value, minimumHz, maximumHz.value) / minimumHz) / Math.log(maximumHz.value / minimumHz)
const frequencyAt = position => minimumHz * (maximumHz.value / minimumHz) ** position
const gainY = value => (displayedGain - clamp(value, -displayedGain, displayedGain)) / (2 * displayedGain)
const isCut = band => band.type === 'lowCut' || band.type === 'highCut'
const nodePosition = (band, index) => ({
  left: `${100 * frequencyX(band.frequency)}%`, top: `${100 * gainY(isCut(band) ? 0 : band.gain)}%`,
  '--band-accent': props.bandColors[index]
})
const response = computed(() => equalizerResponse(props.bands, sampleRate.value, props.outputGain))
let resizeObserver
let themeObserver
let animationFrame = null
let drag = null

function startDrag(event, band) {
  if (!props.active || drag || event.button !== 0) return
  emit('select', band.id)
  const listeners = new AbortController()
  drag = { pointer: event.pointerId, id: band.id, isCut: isCut(band), x: event.clientX, y: event.clientY, latest: null, listeners }
  const options = { signal: listeners.signal, capture: true, passive: true }
  // Keep the gesture live when Chromium retargets movement from the node to the plot.
  window.addEventListener('pointermove', moveDrag, options)
  window.addEventListener('pointerup', finishDrag, options)
  window.addEventListener('pointercancel', finishDrag, options)
  window.addEventListener('blur', () => finishDrag(), { signal: listeners.signal })
  event.currentTarget.setPointerCapture(event.pointerId)
}

function moveDrag(event) {
  if (!drag || drag.pointer !== event.pointerId || !props.active) return
  if (!drag.latest && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 3) return
  const bounds = plot.value.getBoundingClientRect()
  const x = clamp((event.clientX - bounds.left) / bounds.width, 0, 1)
  const y = clamp((event.clientY - bounds.top) / bounds.height, 0, 1)
  drag.latest = {
    id: drag.id,
    frequency: Math.round(frequencyAt(x)),
    gain: drag.isCut ? undefined : Math.round((1 - 2 * y) * displayedGain * 10) / 10
  }
  emit('drag', { ...drag.latest, preview: true })
}

function finishDrag(event) {
  if (!drag || (event && drag.pointer !== event.pointerId)) return
  const latest = drag.latest
  drag.listeners.abort()
  drag = null
  if (latest) emit('drag', { ...latest, preview: false })
}

function drawSpectrum(ctx, frame, color, width, height) {
  if (!frame?.levels?.length || frame.frequencies.length !== frame.levels.length) return
  ctx.beginPath()
  let started = false
  let lastX = 0
  for (let index = 0; index < frame.levels.length; index++) {
    const frequency = frame.frequencies[index]
    if (frequency < minimumHz || frequency > maximumHz.value) continue
    const x = width * frequencyX(frequency)
    const y = height * (1 - (clamp(frame.levels[index], -100, 0) + 100) / 100)
    if (!started) { ctx.moveTo(x, height); started = true }
    ctx.lineTo(x, y)
    lastX = x
  }
  if (!started) return
  ctx.strokeStyle = color
  ctx.lineWidth = 1.2
  ctx.stroke()
  ctx.lineTo(lastX, height)
  ctx.closePath()
  ctx.save()
  ctx.globalAlpha = 0.13
  ctx.fillStyle = color
  ctx.fill()
  ctx.restore()
}

function drawFrequencyRanges(ctx, width, text, tint) {
  ctx.textAlign = 'center'
  ctx.save()
  frequencyRanges.forEach(([start, end, label], index) => {
    if (start >= maximumHz.value) return
    const left = width * frequencyX(start)
    const span = width * frequencyX(end) - left
    const gap = 2
    if (span <= gap) return
    ctx.globalAlpha = index % 2 === 0 ? 0.11 : 0.06
    ctx.fillStyle = tint
    ctx.fillRect(left + gap / 2, -27, span - gap, 17)
    if (ctx.measureText(label).width + 8 > span) return
    ctx.globalAlpha = 1
    ctx.fillStyle = text
    ctx.fillText(label, left + span / 2, -18)
  })
  ctx.restore()
}

/** Space minor guides logarithmically and thin their density before frequency labels overlap. */
function drawFrequencyGrid(ctx, width, height, text, grid) {
  let lastGuide = -Infinity
  let lastLabel = -Infinity
  ctx.textAlign = 'center'
  ctx.strokeStyle = grid
  ctx.fillStyle = text
  for (let decade = 10; decade < maximumHz.value; decade *= 10) {
    for (let multiple = 1; multiple <= 9; multiple++) {
      const frequency = decade * multiple
      if (frequency > maximumHz.value) break
      const major = multiple === 1 || multiple === 2 || multiple === 5
      const x = width * frequencyX(frequency)
      if (major || x - lastGuide >= 5) {
        ctx.globalAlpha = major ? 0.34 : 0.13
        ctx.beginPath()
        ctx.moveTo(x, 0)
        ctx.lineTo(x, height)
        ctx.stroke()
        lastGuide = x
      }
      if (!major) continue
      const label = frequency >= 1000 ? `${frequency / 1000}k` : String(frequency)
      const halfLabel = ctx.measureText(label).width / 2
      if (x - halfLabel < lastLabel + 7) continue
      ctx.globalAlpha = 1
      ctx.fillText(label, x, height + 15)
      lastLabel = x + halfLabel
    }
  }
  ctx.globalAlpha = 1
  ctx.textAlign = 'left'
  ctx.fillText('Hz', width + 6, height + 15)
}

function drawGainGrid(ctx, width, height, { grid, text, strong }) {
  ctx.fillStyle = text
  ctx.strokeStyle = grid
  ctx.textAlign = 'right'
  ctx.fillText('dB', -7, -18)
  for (let gain = -24; gain <= 24; gain += 6) {
    const y = height * gainY(gain)
    if (gain !== 0) {
      ctx.globalAlpha = gain % 12 === 0 ? 0.32 : 0.13
      ctx.beginPath()
      ctx.moveTo(0, y)
      ctx.lineTo(width, y)
      ctx.stroke()
      ctx.globalAlpha = 1
    }
    if (gain % 12 === 0) {
      ctx.fillStyle = gain === 0 ? strong : text
      ctx.fillText(gain > 0 ? `+${gain}` : String(gain), -7, y)
    }
  }

  ctx.fillStyle = text
  ctx.textAlign = 'left'
  ctx.fillText('dBFS', width + 6, -18)
  for (const level of [0, -25, -50, -75, -100]) {
    ctx.fillText(String(level), width + 6, -height * level / 100)
  }
}

/** Draw the configured response separately from input/output energy so each keeps its correct scale. */
function draw() {
  animationFrame = null
  const area = chart.value
  const layer = canvas.value
  const graph = plot.value
  const ctx = layer?.getContext('2d')
  if (!ctx || !area || !graph || !props.active) return
  const { clientWidth, clientHeight } = area
  const width = graph.clientWidth
  const height = graph.clientHeight
  if (!width || !height) return
  const ratio = Math.min(2, window.devicePixelRatio || 1)
  const pixelWidth = Math.round(clientWidth * ratio)
  const pixelHeight = Math.round(clientHeight * ratio)
  if (layer.width !== pixelWidth) layer.width = pixelWidth
  if (layer.height !== pixelHeight) layer.height = pixelHeight
  const style = getComputedStyle(area)
  // Read computed properties so CSS variables and color-mix() resolve in the current theme.
  const text = style.color
  const strong = getComputedStyle(graph).color
  const accent = getComputedStyle(layer).color
  const before = getComputedStyle(beforeLegend.value, '::before').backgroundColor
  const after = getComputedStyle(afterLegend.value, '::before').backgroundColor
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0)
  ctx.clearRect(0, 0, clientWidth, clientHeight)
  ctx.translate(graph.offsetLeft, graph.offsetTop)
  ctx.font = `${style.fontSize} ${style.fontFamily}`
  ctx.textBaseline = 'middle'
  ctx.lineWidth = 1
  drawFrequencyRanges(ctx, width, text, accent)
  drawFrequencyGrid(ctx, width, height, text, strong)
  drawGainGrid(ctx, width, height, { grid: strong, text, strong })
  if (props.spectrum) {
    const { frequencies } = props.spectrum
    if (frequencies?.length) {
      drawSpectrum(ctx, { frequencies, levels: props.spectrum.before }, before, width, height)
      drawSpectrum(ctx, { frequencies, levels: props.spectrum.after }, after, width, height)
    }
  }

  ctx.beginPath()
  ctx.strokeStyle = text
  ctx.lineWidth = 1
  ctx.moveTo(0, height / 2)
  ctx.lineTo(width, height / 2)
  ctx.stroke()

  ctx.beginPath()
  ctx.strokeStyle = accent
  ctx.lineWidth = 1.8
  response.value.forEach(({ x, db }, index) => {
    if (index === 0) ctx.moveTo(width * x, gainY(db) * height)
    else ctx.lineTo(width * x, gainY(db) * height)
  })
  ctx.stroke()
}

function queueDraw() {
  if (props.active && animationFrame === null) animationFrame = requestAnimationFrame(draw)
}

watch([response, () => props.spectrum], queueDraw)
watch(() => props.active, active => {
  if (active) queueDraw()
  else {
    finishDrag()
    if (animationFrame !== null) cancelAnimationFrame(animationFrame)
    animationFrame = null
  }
})
onMounted(() => {
  if (typeof ResizeObserver === 'function') {
    resizeObserver = new ResizeObserver(queueDraw)
    resizeObserver.observe(chart.value)
  }
  if (typeof MutationObserver === 'function') {
    themeObserver = new MutationObserver(queueDraw)
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'class', 'data-theme'] })
  }
  queueDraw()
})
onBeforeUnmount(() => {
  finishDrag()
  resizeObserver?.disconnect()
  themeObserver?.disconnect()
  if (animationFrame !== null) cancelAnimationFrame(animationFrame)
})
</script>

<style scoped>
.eq-figure { --spectrum-before: var(--color-text-secondary); --spectrum-after: color-mix(in srgb, var(--color-primary) 62%, var(--color-success)); margin: 0; min-width: 0; container-type: inline-size; }
.eq-chart { color: var(--color-text-secondary); font-size: calc(var(--font-size-xs) - 2px); position: relative; height: clamp(230px, 40vh, 340px); border: 1px solid var(--color-border); border-radius: var(--radius-md); background: var(--color-background); }
.eq-chart canvas { color: var(--color-primary); display: block; position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; }
.eq-plot { color: var(--color-text); position: absolute; inset: 35px 40px 29px 34px; }
.eq-chart .band-node { --node-color: var(--band-accent, var(--color-primary)); position: absolute; translate: -50% -50%; width: 25px; height: 25px; padding: 0; border-radius: 50%; border: 1px solid var(--node-color); background: color-mix(in srgb, var(--color-background-light) 90%, var(--node-color)); color: var(--color-text); font: 600 calc(var(--font-size-xs) - 1px)/1 var(--font-family); cursor: grab; touch-action: none; user-select: none; }
.eq-chart .band-node:active { cursor: grabbing; }
.eq-chart .band-node:focus-visible { outline: 2px solid var(--node-color); outline-offset: 2px; z-index: 2; }
.eq-chart .band-node.disabled { border-style: dashed; opacity: .72; }
.eq-chart .band-node.selected { z-index: 1; box-shadow: 0 0 0 3px color-mix(in srgb, var(--node-color) 30%, transparent); }
.eq-legend { display: flex; flex-wrap: wrap; gap: 5px 12px; padding: 8px 0 0; color: var(--color-text-secondary); font-size: calc(var(--font-size-xs) - 1px); }
.eq-legend span:not(.spectrum-waiting) { display: inline-flex; align-items: center; gap: 5px; }
.eq-legend span:not(.spectrum-waiting)::before { content: ''; display: inline-block; width: 13px; height: 2px; background: var(--key-color); }
.legend-response { --key-color: var(--color-primary); } .legend-before { --key-color: var(--spectrum-before); } .legend-after { --key-color: var(--spectrum-after); }
.spectrum-waiting { margin-left: auto; }
@container (max-width: 340px) { .eq-plot { inset-inline: 30px 35px; } .eq-chart .band-node { width: 22px; height: 22px; } }
</style>
