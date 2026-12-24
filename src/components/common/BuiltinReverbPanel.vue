<template>
  <div class="reverb-panel">
    <div class="reverb-console">
      <figure class="reverb-room">
        <figcaption class="reverb-room-title">空间示意</figcaption>
        <div class="reverb-room-plot"><canvas ref="roomCanvas" aria-hidden="true"></canvas></div>
        <div class="reverb-room-legend">
          <span class="legend-reflection">早期反射</span><span class="legend-tail">混响尾音</span>
        </div>
      </figure>

      <div class="reverb-knobs">
        <fieldset v-for="group in knobGroups" :key="group.label" class="reverb-fieldset">
          <legend>{{ group.label }}</legend>
          <div class="reverb-knob-grid">
            <div v-for="control in group.controls" :key="control.key" class="reverb-knob-cell">
              <span class="reverb-label" :title="control.name">{{ control.label }}</span>
              <div class="reverb-knob" role="slider" :tabindex="active ? 0 : -1" :aria-label="control.name" :aria-disabled="!active"
                :aria-valuemin="control.min" :aria-valuemax="control.max" :aria-valuenow="getValue(control)"
                :aria-valuetext="displayValue(control)" :style="knobStyle(control)"
                :class="{ 'is-adjusting': adjusting === control.key }"
                @pointerdown="startKnob($event, control)" @lostpointercapture="finishKnob"
                @keydown="adjustKnob($event, control)">
                <span class="reverb-knob-dial" aria-hidden="true"><span></span></span>
              </div>
              <label class="reverb-number">
                <input type="number" :disabled="!active" :aria-label="`${control.name}数值`" :min="control.min" :max="control.max" :step="control.step"
                  :value="getValue(control)" @change="changeNumber($event, control)"
                  @keydown.enter.stop="$event.target.blur()" @keydown.esc.stop="cancelNumber($event, control)">
                <span aria-hidden="true">{{ control.unit }}</span>
              </label>
            </div>
          </div>
        </fieldset>
      </div>

      <fieldset class="reverb-fieldset reverb-mix">
        <legend>混合</legend>
        <div class="reverb-faders">
          <div v-for="control in faders" :key="control.key" class="reverb-fader-cell">
            <span class="reverb-label" :title="control.name">{{ control.label }}</span>
            <input class="reverb-fader" type="range" :disabled="!active" :aria-label="control.name" aria-orientation="vertical"
              :aria-valuetext="displayValue(control)" :min="control.min" :max="control.max" :step="control.step"
              :value="getValue(control)" :style="faderStyle(control)" @input="previewFader($event, control)"
              @change="commitFader" @pointercancel="commitFader" @blur="commitFader">
            <label class="reverb-number">
              <input type="number" :disabled="!active" :aria-label="`${control.name}数值`" :min="control.min" :max="control.max" :step="control.step"
                :value="getValue(control)" @change="changeNumber($event, control)"
                @keydown.enter.stop="$event.target.blur()" @keydown.esc.stop="cancelNumber($event, control)">
              <span aria-hidden="true">{{ control.unit }}</span>
            </label>
          </div>
        </div>
      </fieldset>
    </div>
  </div>
</template>

<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { drawReverbRoom } from './builtinReverbRoom.js'

const props = defineProps({
  parameters: { type: Object, required: true },
  definitions: { type: Object, required: true },
  active: { type: Boolean, default: true }
})
const emit = defineEmits(['edit', 'commit'])

const controls = {
  size: ['大小', '%', '空间大小'],
  preDelay: ['预延迟', 'ms'],
  lateDelay: ['后期延迟', 'ms', '后期混响延迟'],
  diffusion: ['散射', '%', '散射度'],
  decay: ['衰减', 's'],
  lowCut: ['低切', 'Hz'],
  highCut: ['高切', 'Hz'],
  damping: ['阻尼', '%', '高频阻尼'],
  bassMultiplier: ['低音', '×', '低频衰减倍率'],
  crossover: ['交叉', 'Hz', '交叉频率'],
  modDepth: ['深度', '%', '调制深度'],
  modRate: ['速度', 'Hz', '调制速度'],
  dry: ['干音', '%'],
  early: ['早反射', '%', '早期反射'],
  wet: ['湿音', '%']
}
const getControls = keys => keys.flatMap(key => {
  const definition = props.definitions[key]
  if (!definition) return []
  const [label, unit, name = label] = controls[key]
  return [{ key, label, unit, name, ...definition }]
})
const knobGroups = computed(() => [
  { label: '空间与时间', controls: getControls(['size', 'preDelay', 'lateDelay', 'diffusion', 'decay']) },
  { label: '频率', controls: getControls(['lowCut', 'highCut', 'damping', 'bassMultiplier', 'crossover']) },
  { label: '调制', controls: getControls(['modDepth', 'modRate']) }
])
const faders = computed(() => getControls(['dry', 'early', 'wet']))
const clamp = (value, min, max) => Math.min(max, Math.max(min, value))
const getValue = control => props.parameters[control.key] ?? control.initial
const getFraction = (control, value = getValue(control)) => {
  if (control.unit === 'Hz' && control.key !== 'modRate') return Math.log(value / control.min) / Math.log(control.max / control.min)
  return (value - control.min) / (control.max - control.min)
}
const displayValue = control => `${getValue(control)} ${control.unit}`
const knobStyle = control => {
  const turn = clamp(getFraction(control), 0, 1) * 270
  return { '--knob-fill': `${turn}deg`, '--knob-angle': `${turn - 135}deg` }
}
const faderStyle = control => ({ '--fader-fill': `${100 * getFraction(control)}%` })
const adjusting = ref('')
let gesture
let faderPending = false

function stepValue(control, value) {
  const { min, max, step } = control
  const precision = String(step).split('.')[1]?.length ?? 0
  return Number(clamp(min + Math.round((value - min) / step) * step, min, max).toFixed(precision))
}

function editValue(control, value, preview) {
  emit('edit', { key: control.key, value, preview })
}

/** Dragging uses the full knob sweep, with a logarithmic scale for bandwidth controls. */
function startKnob(event, control) {
  if (!props.active || gesture || event.button !== 0 || !event.isPrimary) return
  const target = event.currentTarget
  const listeners = new AbortController()
  const listenerOptions = { signal: listeners.signal, capture: true, passive: true }
  target.focus({ preventScroll: true })
  gesture = {
    control, target, listeners, pointerId: event.pointerId, initialX: event.clientX, initialY: event.clientY,
    initialFraction: getFraction(control), value: getValue(control), fine: event.shiftKey, changed: false
  }
  // Chromium can retarget a captured touch or mouse move to an ancestor during a resize.
  window.addEventListener('pointermove', moveKnob, listenerOptions)
  window.addEventListener('pointerup', finishKnob, listenerOptions)
  window.addEventListener('pointercancel', finishKnob, listenerOptions)
  target.setPointerCapture(event.pointerId)
  adjusting.value = control.key
}

function moveKnob(event) {
  if (!props.active || gesture?.pointerId !== event.pointerId) return
  const { control, initialX, initialY, initialFraction, fine } = gesture
  const distance = (initialY - event.clientY) + (event.clientX - initialX) * 0.48
  const fraction = clamp(initialFraction + distance / (fine ? 720 : 180), 0, 1)
  const { min, max } = control
  const raw = control.unit === 'Hz' && control.key !== 'modRate'
    ? min * (max / min) ** fraction : min + (max - min) * fraction
  const value = stepValue(control, raw)
  if (value === gesture.value) return
  gesture.value = value
  gesture.changed = true
  editValue(control, value, true)
}

function finishKnob(event) {
  if (!gesture || (event && event.pointerId !== gesture.pointerId)) return
  const { target, listeners, pointerId, changed } = gesture
  gesture = null
  adjusting.value = ''
  listeners.abort()
  if (target.hasPointerCapture(pointerId)) target.releasePointerCapture(pointerId)
  if (changed) emit('commit')
}

function adjustKnob(event, control) {
  if (!props.active) return
  const current = getValue(control)
  const page = Math.max(control.step, (control.max - control.min) * 0.1)
  const next = {
    ArrowUp: current + control.step, ArrowRight: current + control.step,
    ArrowDown: current - control.step, ArrowLeft: current - control.step,
    PageUp: current + page, PageDown: current - page, Home: control.min, End: control.max
  }[event.key]
  if (next === undefined) return
  event.preventDefault()
  event.stopPropagation()
  const value = stepValue(control, next)
  if (value !== current) editValue(control, value, false)
}

function changeNumber(event, control) {
  const value = Number.isFinite(event.target.valueAsNumber)
    ? clamp(event.target.valueAsNumber, control.min, control.max) : getValue(control)
  event.target.value = value
  if (value !== getValue(control)) editValue(control, value, false)
}

function cancelNumber(event, control) {
  event.target.value = getValue(control)
  event.target.blur()
}

function previewFader(event, control) {
  const value = event.target.valueAsNumber
  if (!Number.isFinite(value) || value === getValue(control)) return
  faderPending = true
  editValue(control, value, true)
}

function commitFader() {
  if (!faderPending) return
  faderPending = false
  emit('commit')
}

const roomCanvas = ref(null)
const roomTarget = computed(() => {
  const fields = getControls(['size', 'diffusion', 'decay', 'preDelay', 'lateDelay', 'damping', 'early', 'wet'])
  return Object.fromEntries(fields.map(control => {
    const value = control.key === 'decay'
      ? Math.log1p(getValue(control)) / Math.log1p(control.max) : getFraction(control)
    return [control.key, clamp(value, 0, 1)]
  }))
})
let frame = null
let lastFrame = null
let lastRoom = null
let motionPreference
let sizeObserver
let themeObserver

function scheduleRoom() {
  if (props.active && roomCanvas.value && frame === null) frame = requestAnimationFrame(paintRoom)
}

function paintRoom(timestamp) {
  frame = null
  const canvas = roomCanvas.value
  if (!props.active || !canvas) return
  const { width, height } = canvas.getBoundingClientRect()
  if (!width || !height) return
  const context = canvas.getContext('2d')
  if (!context) return
  const target = roomTarget.value
  const delta = clamp(timestamp - (lastFrame ?? timestamp), 16, 85)
  const progress = !lastRoom || motionPreference?.matches ? 1 : 1 - Math.exp(-delta / 44)
  let moving = false
  lastRoom = Object.fromEntries(Object.entries(target).map(([key, value]) => {
    const previous = lastRoom?.[key] ?? value
    if (Math.abs(previous - value) < 0.003) return [key, value]
    moving = progress < 1
    return [key, previous + (value - previous) * progress]
  }))
  lastFrame = timestamp
  const ratio = Math.min(window.devicePixelRatio || 1, 3)
  const pixelWidth = Math.round(width * ratio)
  const pixelHeight = Math.round(height * ratio)
  if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
    canvas.width = pixelWidth
    canvas.height = pixelHeight
  }
  const palette = getComputedStyle(canvas)
  context.setTransform(ratio, 0, 0, ratio, 0, 0)
  drawReverbRoom(context, width, height, lastRoom, { accent: palette.color, grid: palette.borderTopColor })
  if (moving) scheduleRoom()
}

function settleGestures() {
  finishKnob()
  commitFader()
}

watch(roomTarget, scheduleRoom)
watch(() => props.active, active => {
  if (active) {
    lastFrame = null
    scheduleRoom()
  } else {
    settleGestures()
    if (frame !== null) cancelAnimationFrame(frame)
    frame = null
  }
})
onMounted(() => {
  motionPreference = window.matchMedia('(prefers-reduced-motion: reduce)')
  motionPreference.addEventListener('change', scheduleRoom)
  sizeObserver = new ResizeObserver(scheduleRoom)
  sizeObserver.observe(roomCanvas.value)
  themeObserver = new MutationObserver(scheduleRoom)
  themeObserver.observe(document.documentElement, { attributeFilter: ['class', 'style', 'data-theme'] })
  window.addEventListener('blur', settleGestures)
  scheduleRoom()
})

onBeforeUnmount(() => {
  gesture?.listeners.abort()
  window.removeEventListener('blur', settleGestures)
  motionPreference?.removeEventListener('change', scheduleRoom)
  sizeObserver?.disconnect()
  themeObserver?.disconnect()
  if (frame !== null) cancelAnimationFrame(frame)
})
</script>

<style scoped>
.reverb-panel {
  container: reverb-panel / inline-size;
  --reverb-accent: var(--color-primary);
  --reverb-surface: color-mix(in srgb, var(--color-background) 95%, var(--color-primary));
  --reverb-rail: color-mix(in srgb, var(--color-text-secondary) 30%, transparent);
  min-width: 0;
}
.reverb-console { display: grid; grid-template-columns: minmax(190px, 1fr) minmax(320px, 1.5fr) minmax(152px, .65fr); align-items: stretch; gap: 12px; }
.reverb-room {
  display: grid;
  grid-template-rows: auto minmax(140px, 1fr) auto;
  min-width: 0;
  margin: 0;
  padding: 12px 10px;
  overflow: hidden;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  background: radial-gradient(ellipse at 53% 48%, color-mix(in srgb, var(--reverb-accent) 12%, var(--reverb-surface)), var(--color-background));
}
.reverb-room-title { padding-inline: 2px; color: var(--color-text); font-size: var(--font-size-xs); font-weight: 550; }
.reverb-room-plot {
  position: relative;
  min-width: 0;
  margin-block: 5px;
  background: radial-gradient(circle, color-mix(in srgb, var(--reverb-accent) 22%, transparent) .65px, transparent 1.15px) 50% 50% / 12px 12px;
  mask-image: radial-gradient(ellipse, #000 20%, #000d 65%, transparent 100%);
}
.reverb-room-plot canvas {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  color: color-mix(in srgb, var(--reverb-accent) 84%, var(--color-text));
  border-color: color-mix(in srgb, var(--reverb-accent) 67%, var(--color-text));
}
.reverb-room-legend { display: flex; justify-content: space-between; flex-wrap: wrap; gap: 5px 9px; padding-inline: 2px; font-size: calc(var(--font-size-xs) - 1px); color: var(--color-text-secondary); }
.reverb-room-legend span { display: inline-flex; align-items: center; gap: 4px; white-space: nowrap; }
.reverb-room-legend span::before { content: ''; display: block; color: var(--reverb-accent); }
.legend-reflection::before { width: 10px; border-top: 2px dashed currentColor; }
.legend-tail::before { width: 5px; height: 5px; background: currentColor; border-radius: 50%; }
.reverb-knobs { display: grid; align-content: start; gap: 16px; min-width: 0; }
.reverb-fieldset { min-inline-size: 0; margin: 0; padding: 8px 0 0; border: 0; border-top: 1px solid var(--color-border); }
.reverb-fieldset legend { padding-inline-end: 10px; color: var(--color-text); font-size: var(--font-size-xs); font-weight: 550; }
.reverb-knob-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(54px, 1fr)); gap: 8px 6px; }
.reverb-knob-cell, .reverb-fader-cell { display: grid; grid-template-columns: minmax(0, 1fr); justify-items: center; align-content: start; min-width: 0; }
.reverb-label { color: var(--color-text-secondary); font-size: calc(var(--font-size-xs) - 1px); line-height: 15px; text-align: center; }
.reverb-knob {
  position: relative;
  display: grid;
  place-items: center;
  width: 42px;
  height: 42px;
  border-radius: 50%;
  cursor: ns-resize;
  touch-action: none;
  user-select: none;
  transition: scale var(--ui-motion-fast, 130ms) ease;
}
.reverb-knob::before {
  position: absolute;
  inset: 2px;
  content: '';
  background: conic-gradient(from 225deg, var(--reverb-accent) 0 var(--knob-fill), var(--reverb-rail) var(--knob-fill) 270deg, transparent 270deg);
  border-radius: 50%;
  mask-image: radial-gradient(transparent 60%, #000 63% 69%, transparent 72%);
}
.reverb-knob-dial {
  display: grid;
  justify-items: center;
  box-sizing: border-box;
  width: 27px;
  height: 27px;
  padding-top: 3px;
  border: 1px solid color-mix(in srgb, var(--reverb-rail) 74%, var(--color-border));
  border-radius: 50%;
  background: linear-gradient(var(--color-background-light), var(--reverb-surface));
  transform: rotate(var(--knob-angle));
  transition: transform var(--ui-motion-fast, 130ms) ease, border-color var(--ui-motion-fast, 130ms) ease;
}
.reverb-knob-dial span { width: 2px; height: 7px; border-radius: 1px; background: var(--reverb-accent); }
.reverb-knob:is(:hover, :focus-visible) .reverb-knob-dial { border-color: var(--reverb-accent); }
.reverb-knob.is-adjusting { scale: .93; cursor: grabbing; }
.reverb-knob.is-adjusting .reverb-knob-dial { transition: none; }
.reverb-number { display: grid; justify-items: center; grid-template-rows: auto auto; gap: 3px; width: 100%; min-width: 0; color: var(--color-text-secondary); font-size: calc(var(--font-size-xs) - 2px); text-align: center; }
.reverb-number input {
  box-sizing: border-box;
  width: min(100%, 56px);
  min-width: 0;
  height: 26px;
  margin: 0;
  padding: 2px 1px;
  appearance: textfield;
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  background: var(--color-background);
  color: var(--color-text);
  font: inherit;
  font-size: var(--font-size-xs);
  font-variant-numeric: tabular-nums;
  text-align: center;
  transition: border-color var(--ui-motion-fast), scale var(--ui-motion-fast);
}
.reverb-number input::-webkit-inner-spin-button, .reverb-number input::-webkit-outer-spin-button { appearance: none; margin: 0; }
.reverb-number input:hover { border-color: var(--color-border); }
.reverb-panel :is(input, [role="slider"]):focus-visible { outline: 2px solid var(--reverb-accent); outline-offset: 1px; }
.reverb-mix { padding-inline: 4px; }
.reverb-mix .reverb-number input { background: var(--color-background); padding-inline: 0; }
.reverb-faders { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 4px; align-items: start; }
.reverb-fader {
  display: block;
  inline-size: clamp(160px, 38cqi, 275px);
  block-size: min(100%, 32px);
  margin: 6px 0 7px;
  padding: 0;
  appearance: none;
  writing-mode: vertical-lr;
  direction: rtl;
  background: transparent;
  border: 0;
  border-radius: 5px;
  cursor: ns-resize;
  touch-action: none;
}
.reverb-fader::-webkit-slider-runnable-track { width: 4px; height: 100%; margin-inline: auto; border-radius: 4px; background: linear-gradient(to top, var(--reverb-accent) var(--fader-fill), var(--reverb-rail) var(--fader-fill)); }
.reverb-fader::-webkit-slider-thumb {
  width: 13px;
  height: 8px;
  margin-left: -4.5px;
  appearance: none;
  border: 1px solid color-mix(in srgb, var(--reverb-accent) 72%, var(--color-text));
  border-radius: 3px;
  background: var(--reverb-accent);
  transition: scale var(--ui-motion-fast, 130ms) ease;
}
.reverb-fader:is(:hover, :focus-visible)::-webkit-slider-thumb { scale: 1.18; }
.reverb-fader:active::-webkit-slider-thumb { scale: .93; }
@container reverb-panel (max-width: 716px) {
  .reverb-console { grid-template-columns: minmax(0, 1fr) minmax(142px, .36fr); gap: 10px; }
  .reverb-room { grid-column: 1 / -1; grid-template-rows: auto 155px auto; }
}
@container reverb-panel (max-width: 470px) {
  .reverb-console { grid-template-columns: minmax(0, 1fr); }
  .reverb-room { grid-template-rows: auto 145px auto; }
  .reverb-fader { inline-size: 100px; block-size: 38px; }
}
@media (prefers-reduced-motion: reduce) {
  .reverb-knob, .reverb-knob-dial, .reverb-number input, .reverb-fader::-webkit-slider-thumb { transition: none; }
}
@media (forced-colors: active) {
  .reverb-panel { --reverb-accent: Highlight; --reverb-rail: GrayText; }
  .reverb-fader::-webkit-slider-runnable-track, .reverb-fader::-webkit-slider-thumb, .reverb-knob::before { forced-color-adjust: none; }
}
</style>
