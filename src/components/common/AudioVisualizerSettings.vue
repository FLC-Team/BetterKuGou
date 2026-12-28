<template>
  <section class="visualizer-settings" aria-labelledby="audio-visualizer-heading">
    <header class="visualizer-heading">
      <div>
        <h3 id="audio-visualizer-heading" tabindex="-1" data-settings-search="音频可视化 · 电平、实时频谱、立体声散点、悬浮窗、峰值、RMS、相位相关度">音频可视化</h3>
        <p class="visualizer-note">监测主音量和静音调整后的输出，关闭音效时也可使用。</p>
      </div>
      <div class="visualizer-actions">
        <button v-if="errorMessage" ref="retryButton" type="button" class="visualizer-button" :disabled="pending || !active" @click="retry">
          {{ retryLabel }}
        </button>
        <button v-if="capabilities.floating" type="button" class="visualizer-button" :disabled="locked || !!draft" @click="run(state.visible ? 'hide' : 'show')">
          <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M16 9V4H3v11h5"/><rect x="10" y="10" width="8" height="6" rx="1.2"/></svg>
          {{ state.visible ? '关闭悬浮窗' : '打开悬浮窗' }}
        </button>
      </div>
    </header>
    <p v-if="!api" class="visualizer-note">请在桌面客户端中使用。</p>
    <template v-else>
      <div class="visualizer-preview">
        <div class="visualizer-strip">
          <fieldset class="visualizer-modes" :disabled="locked">
            <legend class="visualizer-sr-only">显示模式</legend>
            <label v-for="(icon, mode) in modes" :key="mode" :class="{ selected: preferences.mode === mode }">
              <input class="visualizer-sr-only" type="radio" name="audio-visualizer-mode" :value="mode" :checked="preferences.mode === mode" @change="update({ mode })">
              <svg viewBox="0 0 20 20" aria-hidden="true"><path :d="icon"/></svg>
              {{ visualizerModeLabel(mode) }}
            </label>
          </fieldset>
          <div class="visualizer-actions">
            <span class="signal-status" :class="{ live: hasSignal, frozen }">{{ frozen ? '已定格' : hasSignal ? '实时' : '等待信号' }}</span>
            <button type="button" class="visualizer-freeze" :aria-pressed="frozen" :disabled="!hasSignal"
              :title="frozen ? '恢复实时预览' : '仅定格此处画面，播放和悬浮窗继续运行'" @click="toggleFreeze">
              <svg viewBox="0 0 20 20" aria-hidden="true"><path :d="frozen ? 'M6 4l10 6-10 6Z' : 'M7 5v10M13 5v10'"/></svg>
              {{ frozen ? '继续' : '定格' }}
            </button>
          </div>
        </div>
        <div class="visualizer-display" :data-mode="preferences.mode">
          <div v-if="isSpectrum" class="spectrum-info">
            <div class="band-readout">
              <span>{{ probe == null ? '最强频带' : '光标频带' }}</span>
              <strong>{{ reading?.frequency ?? '—' }}</strong> Hz
              <strong>{{ reading?.level ?? '—' }}</strong> dB
            </div>
            <button type="button" class="spectrum-hold" :aria-pressed="hold" title="在预览中显示短时峰值轨迹" @click="toggleHold">
              <span aria-hidden="true"></span>峰值保持
            </button>
          </div>
          <canvas ref="canvas" :role="inspectable ? 'slider' : 'img'" :tabindex="inspectable ? 0 : undefined"
            :aria-label="inspectable ? '频谱频带，左右方向键查看，Esc 返回最强频带' : visualizerModeLabel(preferences.mode) + '预览'"
            :aria-valuemin="inspectable ? 1 : undefined" :aria-valuemax="reading?.count"
            :aria-valuenow="reading ? reading.index + 1 : undefined" :aria-valuetext="reading && reading.frequency + ' Hz，' + reading.level + ' dB'"
            @pointermove="inspectPointer" @pointerdown="inspectPointer" @pointerleave="clearProbe" @keydown="inspectKey" @blur="clearProbe"></canvas>
          <p class="visualizer-note" :key="preferences.mode">{{ modeNotes[preferences.mode] }}</p>
        </div>
        <div class="spectrum-fold" :inert="!isSpectrum">
          <div>
            <div class="visualizer-controls spectrum-controls">
              <div v-for="control in spectrumControls" :key="control.key" class="visualizer-range">
                <label :for="'visualizer-' + control.key">{{ control.name }}</label>
                <output>{{ control.format(preferences[control.key]) }}</output>
                <AnimatedSlider :id="'visualizer-' + control.key" :model-value="preferences[control.key]" :disabled="locked || !isSpectrum"
                  :min="control.min" :max="control.max" :step="control.step" :aria-valuetext="control.format(preferences[control.key])"
                  @update:model-value="edit({ [control.key]: $event })" @change="saveDraft" />
              </div>
            </div>
          </div>
        </div>
      </div>
      <AnimatedDetails v-if="capabilities.floating" class="settings-disclosure">
        <template #summary><span data-settings-search="悬浮窗 · 背景不透明度、窗口尺寸、置顶、鼠标穿透、重置位置">悬浮窗设置</span></template>
        <div class="visualizer-controls">
          <div class="visualizer-range">
            <label for="visualizer-opacity">背景不透明度</label>
            <output>{{ percent(preferences.opacity) }}</output>
            <AnimatedSlider id="visualizer-opacity" :min="0" :max="1" :step="0.01" :model-value="preferences.opacity" :disabled="locked"
              :aria-valuetext="percent(preferences.opacity)" @update:model-value="edit({ opacity: $event })" @change="saveDraft" />
          </div>
          <div class="visualizer-option">
            <label for="visualizer-size">窗口尺寸</label>
            <AnimatedSelect id="visualizer-size" class="setting-select" label="窗口尺寸" :model-value="preferences.size" :options="sizes"
              :disabled="locked" @update:model-value="update({ size: $event })" />
          </div>
          <div v-for="option in windowToggles" :key="option.key" class="visualizer-option">
            <label :for="'visualizer-' + option.key">{{ option.name }}</label>
            <label class="setting-switch">
              <input :id="'visualizer-' + option.key" type="checkbox" :checked="preferences[option.key]" :disabled="locked"
                @change="update({ [option.key]: $event.target.checked })"><span class="slider"></span>
            </label>
          </div>
        </div>
        <div class="visualizer-footer">
          <p class="visualizer-note">开启穿透后，可在此处或系统托盘解锁窗口。</p>
          <button type="button" class="visualizer-button" :disabled="locked || !!draft" @click="run('resetPosition')">重置位置</button>
        </div>
      </AnimatedDetails>
      <p v-else-if="state.revision >= 0" class="visualizer-note">当前桌面会话支持应用内预览。独立悬浮窗需要支持穿透和定位的桌面环境。</p>
    </template>
    <AppNotice :message="active ? errorMessage : ''" type="error" title="音频可视化" :actions="[{ label: retryLabel, run: retry, disabled: pending }]" />
  </section>
</template>

<script setup>
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { createAudioVisualizerPlot, hasVisualizerSignal, readSpectrumBand, spectrumBandAt, visualizerModeLabel } from '../../../electron/audioVisualizerPlot.mjs'
import { logger } from '../../utils/logger.js'
import AnimatedDetails from './AnimatedDetails.vue'
import AnimatedSelect from './AnimatedSelect.vue'
import AnimatedSlider from './AnimatedSlider.vue'
import AppNotice from './AppNotice.vue'

const props = defineProps({ active: Boolean })
const api = window.electronAPI?.audioVisualizer
const modes = {
  spectrum: 'M2 15l3-5 2 2 3-9 3 11 2-6 3 7M2 17h16',
  level: 'M3 6h8m3-2v4M3 14h11m3-2v4',
  stereo: 'M10 2v16M2 10h16M4 4l12 12M4 16 16 4M14 10a4 4 0 1 1-8 0 4 4 0 0 1 8 0'
}
const modeNotes = {
  spectrum: '移动光标或用方向键查看各频带的原始幅度。',
  level: '实色条表示均方根电平（RMS），竖线标出采样峰值（Peak）。',
  stereo: '纵轴显示同相分量，横轴显示反相分量。相关度越接近 +1，左右声道越相似。'
}
const percent = value => `${Math.round(value * 100)}%`
const spectrumControls = [
  { key: 'sensitivity', name: '频谱灵敏度', min: -24, max: 24, step: 1, format: value => `${value > 0 ? '+' : ''}${value} dB` },
  { key: 'smoothing', name: '频谱平滑度', min: 0, max: 0.95, step: 0.01, format: percent }
]
const sizes = [{ value: 'compact', label: '紧凑' }, { value: 'normal', label: '标准' }, { value: 'wide', label: '宽屏' }]
const windowToggles = [{ key: 'alwaysOnTop', name: '窗口置顶' }, { key: 'clickThrough', name: '鼠标穿透' }]
const state = shallowRef({ revision: -1, preferences: { mode: 'spectrum', opacity: .72, smoothing: .65, sensitivity: 0, size: 'normal', alwaysOnTop: true }, capabilities: {} })
const draft = shallowRef(null)
const preferences = computed(() => ({ ...state.value.preferences, ...draft.value }))
const capabilities = computed(() => state.value.capabilities)
const isSpectrum = computed(() => preferences.value.mode === 'spectrum')
const hasSignal = ref(false)
const heldFrame = shallowRef(null)
const frozen = computed(() => heldFrame.value != null)
const hold = ref(true)
const probe = ref(null)
const reading = shallowRef(null)
const inspectable = computed(() => reading.value != null)
const canvas = ref(null)
const retryButton = ref(null)
const pending = ref(false)
const errorMessage = ref('')
const retryLabel = computed(() => draft.value ? '重试保存' : '重试')
const locked = computed(() => pending.value || !props.active || state.value.revision < 0)
let plot
let offState
let offFrame
let observer
let themeObserver
let palette
let onScreen = false
let disposed = false
let lastFrame = null
let lastReadTime = -Infinity
let readTimer
let failedAction = null
let activeTask = null

/** 画布逐帧绘制，文字读数限频更新。定格和手动选点立即显示对应帧。 */
function repaint(immediate = true) {
  if (!props.active || !onScreen || disposed) return
  const { mode, sensitivity } = preferences.value
  const source = heldFrame.value ?? lastFrame
  const frame = source?.mode === mode && hasVisualizerSignal(source) ? source : null
  hasSignal.value = !!frame
  if (!frame || !isSpectrum.value) {
    clearTimeout(readTimer)
    readTimer = null
    probe.value = null
    reading.value = null
  } else if (immediate || !reading.value || performance.now() - lastReadTime >= 100) {
    clearTimeout(readTimer)
    readTimer = null
    lastReadTime = performance.now()
    reading.value = readSpectrumBand(frame, probe.value)
  } else if (readTimer == null) {
    readTimer = setTimeout(repaint, 100 - (performance.now() - lastReadTime))
  }
  plot?.render(mode, frame, sensitivity, {
    probe: probe.value, hold: hold.value, frozen: frozen.value, smoothing: preferences.value.smoothing
  })
}

function resetPreview() {
  clearTimeout(readTimer)
  readTimer = null
  heldFrame.value = lastFrame = null
  reading.value = probe.value = null
  hasSignal.value = false
  plot?.suspend()
}

/** 只锁定页面快照，继续接收最新帧，恢复时直接追上播放进度。 */
function toggleFreeze() {
  heldFrame.value = frozen.value ? null : lastFrame
  repaint()
}

function toggleHold() {
  hold.value = !hold.value
  repaint()
}

function clearProbe() {
  if (probe.value == null) return
  probe.value = null
  repaint()
}

function inspectPointer(event) {
  if (!inspectable.value) return
  const { left, width } = canvas.value.getBoundingClientRect()
  const band = spectrumBandAt(event.clientX - left, width, reading.value.count)
  if (probe.value === band) return
  probe.value = band
  repaint()
}

function inspectKey(event) {
  if (!inspectable.value) return
  const { index, count } = reading.value
  const positions = { ArrowLeft: index - 1, ArrowDown: index - 1, ArrowRight: index + 1, ArrowUp: index + 1, Home: 0, End: count - 1 }
  if (event.key === 'Escape') return clearProbe()
  if (!Object.hasOwn(positions, event.key)) return
  event.preventDefault()
  probe.value = Math.max(0, Math.min(count - 1, positions[event.key]))
  repaint()
}

function acceptState(value) {
  if (disposed || !Number.isSafeInteger(value?.revision) || value.revision <= state.value.revision) return
  const previous = state.value
  state.value = value
  // 窗口移动、主题和显示偏好写入也会推进版本。只有连续的纯显示变更可沿用画面，
  // 清空播放时偏好不变，必须立即释放旧帧和定格快照。
  const displayChange = value.revision === previous.revision + 1 && value.previewActive !== false &&
    previous.preferences.mode === value.preferences.mode &&
    (JSON.stringify(previous.preferences) !== JSON.stringify(value.preferences) ||
      JSON.stringify(previous.theme) !== JSON.stringify(value.theme) || previous.visible !== value.visible)
  if (!displayChange) resetPreview()
  repaint()
}

/** Keep only the edited fields across status broadcasts and retry the exact failed operation. */
function run(action, argument) {
  if (!api || disposed || pending.value) return activeTask
  pending.value = true
  errorMessage.value = ''
  activeTask = Promise.resolve().then(async () => {
    try {
      const result = await api[action](argument)
      if (!Number.isSafeInteger(result?.revision)) throw new Error('可视化服务未返回设置')
      acceptState(result)
      if (action === 'setPreferences' && draft.value === argument) draft.value = null
      failedAction = null
      repaint()
      return true
    } catch (error) {
      failedAction = action
      errorMessage.value = action === 'getState' ? '无法读取音频可视化设置。'
        : action === 'setPreferences' ? '修改尚未保存，可重试保存。' : '悬浮窗操作未完成，请重试。'
      logger.warn('AudioVisualizerSettings', '可视化操作失败', { action, name: error?.name, code: error?.code })
      return false
    } finally { pending.value = false }
  })
  return activeTask
}

function edit(patch) {
  if (locked.value) return
  if (patch.mode && patch.mode !== preferences.value.mode) resetPreview()
  draft.value = { ...draft.value, ...patch }
  repaint()
}
function saveDraft() {
  if (draft.value && !pending.value) return run('setPreferences', draft.value)
}
function update(patch) { edit(patch); return saveDraft() }
function retry() { return draft.value ? saveDraft() : run(failedAction || 'getState') }

async function flushPending() {
  if (pending.value) await activeTask
  if (!draft.value) return true
  if (failedAction === 'setPreferences') return false
  return saveDraft()
}

function syncPreview() {
  const enabled = props.active && onScreen && !disposed
  if (!enabled) resetPreview()
  palette = null
  api?.setPreviewActive(enabled)
  repaint()
}

onMounted(() => {
  if (!api) return
  plot = createAudioVisualizerPlot(canvas.value, () => {
    if (palette) return palette
    const style = getComputedStyle(canvas.value)
    const color = token => style.getPropertyValue('--color-' + token).trim()
    palette = { text: style.color, muted: color('text-secondary'), grid: color('border'), accent: color('primary'),
      error: color('error'), fontFamily: style.fontFamily }
    return palette
  })
  offState = api.onState(acceptState)
  offFrame = api.onFrame(frame => {
    if (props.active && onScreen && frame.revision === state.value.revision && frame.mode === preferences.value.mode) {
      lastFrame = frame
      if (!frozen.value) repaint(false)
    }
  })
  void run('getState')
  themeObserver = new MutationObserver(() => { palette = null; repaint() })
  themeObserver.observe(document.documentElement, { attributeFilter: ['style', 'class', 'data-theme'] })
  observer = new IntersectionObserver(([entry]) => {
    if (disposed) return
    onScreen = entry?.isIntersecting === true
    syncPreview()
  })
  observer.observe(canvas.value)
})

watch(() => props.active, syncPreview)
onBeforeUnmount(() => {
  disposed = true
  clearTimeout(readTimer)
  api?.setPreviewActive(false)
  offState?.()
  offFrame?.()
  observer?.disconnect()
  themeObserver?.disconnect()
  plot?.dispose()
})
defineExpose({ flushPending, focusPending: () => retryButton.value?.focus() })
</script>

<style scoped>
.visualizer-settings {
  --monitor-accent: color-mix(in srgb, var(--color-primary) 78%, var(--color-text));
  --monitor-padding: clamp(12px, 2.5cqi, 22px);
  container: visualizer / inline-size;
  padding-block: 22px 6px;
  border-top: 1px solid var(--color-border);
  color: var(--color-text);
  font-size: var(--font-size-xs);
}
.visualizer-heading, .visualizer-strip, .visualizer-option, .visualizer-footer { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 12px; }
.visualizer-heading h3 { margin: 0; font-size: var(--font-size-sm); font-weight: 600; }
.visualizer-note { margin: 5px 0 0; color: var(--color-text-secondary); font-size: calc(var(--font-size-xs) - 1px); line-height: 1.75; }
.visualizer-actions, .visualizer-button, .visualizer-modes label, .signal-status, .visualizer-freeze, .spectrum-hold {
  display: inline-flex; align-items: center; justify-content: center; gap: 7px; white-space: nowrap;
}
.visualizer-actions { flex-wrap: wrap; gap: 12px; }
.visualizer-settings svg { width: 16px; height: 16px; stroke: currentColor; fill: none; stroke-width: 1.65; stroke-linecap: round; stroke-linejoin: round; }
.visualizer-button, .visualizer-freeze { padding: 8px 14px; color: var(--color-text); border: 1px solid var(--color-border); border-radius: var(--radius-full); font: inherit; cursor: pointer; }
.visualizer-button:enabled:hover, .visualizer-freeze:enabled:hover, .visualizer-freeze[aria-pressed="true"] {
  border-color: var(--color-primary); color: var(--monitor-accent); background: color-mix(in srgb, var(--color-primary) 8%, transparent);
}
.visualizer-button:disabled, .visualizer-freeze:disabled { opacity: .45; cursor: default; }
.visualizer-preview { margin-top: 16px; border-radius: var(--radius-lg); background: var(--color-background-light); border: 1px solid var(--color-border); }
.visualizer-strip { border-bottom: 1px solid var(--color-border); padding-inline: var(--monitor-padding); gap: 0 12px; }
.visualizer-modes { display: flex; gap: clamp(12px, 3.5cqi, 28px); min-width: 0; border: 0; margin: 0; padding: 0; }
.visualizer-modes label {
  position: relative; padding-block: 15px; cursor: pointer; color: var(--color-text-secondary); font-weight: 550;
  transition: color var(--ui-motion-fast), scale var(--ui-motion-fast);
}
.visualizer-modes label::after {
  content: ''; position: absolute; inset: auto 0 -1px; height: 2px; background: var(--color-primary); border-radius: 2px;
  transform: scaleX(0); transition: transform var(--ui-motion-normal) var(--ui-motion-ease);
}
.visualizer-modes svg { width: 18px; height: 18px; }
.visualizer-modes label:is(:hover, .selected) { color: var(--monitor-accent); }
.visualizer-modes label.selected::after { transform: scaleX(1); }
.visualizer-modes label:active { scale: .96; }
.visualizer-modes label:has(:focus-visible), canvas:focus-visible { outline: 2px solid var(--color-primary); outline-offset: 2px; border-radius: var(--radius-sm); }
.signal-status { color: var(--color-text-secondary); font-size: calc(var(--font-size-xs) - 1px); }
.signal-status::before { content: ''; width: 6px; height: 6px; background: var(--color-text-tertiary); border-radius: 50%; transition: background var(--ui-motion-normal), box-shadow var(--ui-motion-normal); }
.signal-status.live::before { background: var(--color-success); box-shadow: 0 0 0 3px color-mix(in srgb, var(--color-success) 13%, transparent); }
.signal-status.frozen::before { background: var(--color-warning); box-shadow: 0 0 0 3px color-mix(in srgb, var(--color-warning) 13%, transparent); }
.visualizer-freeze { padding: 4px 10px 4px 7px; gap: 3px; border-radius: var(--radius-md); }
.visualizer-freeze svg { stroke-width: 2.3; }
.visualizer-display {
  padding: 12px var(--monitor-padding);
  background: linear-gradient(180deg, color-mix(in srgb, var(--color-primary) 3%, transparent), transparent);
}
.visualizer-display .visualizer-note { margin-top: 10px; animation: visualizer-in var(--ui-motion-normal) ease; }
.spectrum-info, .band-readout { display: flex; align-items: center; flex-wrap: wrap; color: var(--color-text-secondary); }
.spectrum-info { justify-content: space-between; gap: 4px 12px; margin-bottom: 10px; }
.band-readout { gap: 4px; font-size: calc(var(--font-size-xs) - 1px); }
.band-readout strong { min-width: 5.5ch; text-align: end; color: var(--color-text); font-size: var(--font-size-base); font-weight: 600; font-variant-numeric: tabular-nums; }
.band-readout strong + strong { min-width: 6.5ch; }
.spectrum-hold { padding: 5px 0; color: var(--color-text-secondary); font-size: calc(var(--font-size-xs) - 1px); }
.spectrum-hold span { width: 18px; border-top: 2px dashed currentColor; }
.spectrum-hold[aria-pressed="true"] { color: var(--monitor-accent); }
.spectrum-hold[aria-pressed="false"] span { opacity: .4; }
.spectrum-hold:hover { color: var(--color-text); }
canvas { color: var(--color-text); width: 100%; height: clamp(218px, 34cqi, 310px); display: block; }
canvas[role="slider"] { cursor: crosshair; }
.visualizer-display[data-mode="spectrum"] canvas { height: clamp(180px, 34cqi - 38px, 272px); }
.visualizer-display[data-mode="spectrum"] :is(canvas, .spectrum-info) { animation: visualizer-in .22s ease-out; }
.visualizer-display[data-mode="stereo"] canvas { animation: visualizer-scope-in .22s ease-out; }
.visualizer-display[data-mode="level"] canvas { animation: visualizer-level-in .22s ease-out; }
@keyframes visualizer-in { from { opacity: 0; transform: translateY(3px); } }
@keyframes visualizer-scope-in { from { opacity: 0; transform: scale(.985); } }
@keyframes visualizer-level-in { from { opacity: 0; transform: translateX(-4px); } }
.visualizer-controls { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 240px), 1fr)); align-items: center; gap: 18px 30px; margin-top: 18px; }
.spectrum-fold { display: grid; grid-template-rows: 1fr; transition: grid-template-rows .24s var(--ui-motion-ease), opacity .18s ease; }
.spectrum-fold[inert] { grid-template-rows: 0fr; opacity: 0; }
.spectrum-fold > div { min-height: 0; overflow: hidden; }
.spectrum-controls { padding: 14px var(--monitor-padding) 8px; border-top: 1px solid var(--color-border); margin: 0; gap: 9px 36px; }
.visualizer-range { display: grid; grid-template-columns: 1fr auto; align-items: center; gap: 5px; }
.visualizer-range :deep(.bk-slider) { grid-column: 1 / -1; }
.visualizer-range output { color: var(--color-text-secondary); font-variant-numeric: tabular-nums; }
.spectrum-controls output { font-weight: 600; color: var(--monitor-accent); }
.visualizer-footer { border-top: 1px solid var(--color-border); margin-top: 16px; padding-top: 14px; }
.visualizer-sr-only { position: absolute; width: 1px; height: 1px; padding: 0; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
@container visualizer (max-width: 455px) {
  .visualizer-strip { padding-block: 4px 9px; gap: 8px; }
  .visualizer-modes, .visualizer-strip .visualizer-actions { width: 100%; justify-content: space-between; }
  .visualizer-modes label { padding-block: 10px; gap: 4px; }
  .visualizer-heading { gap: 8px; }
  .visualizer-display { padding-top: 10px; }
  .spectrum-info { gap: 3px 6px; }
  .band-readout strong { font-size: var(--font-size-sm); }
  .spectrum-hold { gap: 4px; }
}
@container visualizer (max-width: 275px) {
  .visualizer-modes svg { display: none; }
  .visualizer-modes { flex-wrap: wrap; }
}
</style>
