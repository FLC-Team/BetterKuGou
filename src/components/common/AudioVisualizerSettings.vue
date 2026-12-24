<template>
  <section class="visualizer-settings" aria-labelledby="audio-visualizer-heading">
    <header class="visualizer-heading">
      <div>
        <h3 id="audio-visualizer-heading" tabindex="-1" data-settings-search="音频可视化 · 电平、实时频谱、立体声散点、悬浮窗">音频可视化</h3>
        <p class="visualizer-note">显示音量和静音调整后的信号，关闭音效时也可使用。</p>
      </div>
      <button v-if="capabilities.floating" type="button" class="visualizer-button" :disabled="locked || !!draft" @click="run(state.visible ? 'hide' : 'show')">
        {{ state.visible ? '关闭悬浮窗' : '打开悬浮窗' }}
      </button>
    </header>
    <p v-if="!api" class="visualizer-note">请在桌面客户端中使用。</p>
    <template v-else>
      <div class="visualizer-strip">
        <fieldset class="visualizer-modes" :disabled="locked">
          <legend class="visualizer-sr-only">显示模式</legend>
          <label v-for="mode in modes" :key="mode" :class="{ selected: preferences.mode === mode }">
            <input class="visualizer-sr-only" type="radio" name="audio-visualizer-mode" :checked="preferences.mode === mode" @change="update({ mode })">
            {{ visualizerModeLabel(mode) }}
          </label>
        </fieldset>
        <button v-if="errorMessage" ref="retryButton" type="button" class="visualizer-button" :disabled="pending || !active" @click="retry">
          {{ retryLabel }}
        </button>
      </div>
      <div class="visualizer-preview">
        <canvas ref="canvas" role="img" :aria-label="`${visualizerModeLabel(preferences.mode)}预览`"></canvas>
      </div>
      <p class="visualizer-note">{{ modeNotes[preferences.mode] }}</p>
      <div v-if="preferences.mode === 'spectrum'" class="visualizer-controls">
        <div v-for="control in spectrumControls" :key="control.key" class="visualizer-range">
          <label :for="'visualizer-' + control.key">{{ control.name }}</label>
          <output>{{ control.format(preferences[control.key]) }}</output>
          <AnimatedSlider :id="'visualizer-' + control.key" :model-value="preferences[control.key]" :disabled="locked"
            :min="control.min" :max="control.max" :step="control.step" :aria-valuetext="control.format(preferences[control.key])"
            @update:model-value="edit({ [control.key]: $event })" @change="saveDraft" />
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
import { createAudioVisualizerPlot, visualizerModeLabel } from '../../../electron/audioVisualizerPlot.mjs'
import { logger } from '../../utils/logger.js'
import AnimatedDetails from './AnimatedDetails.vue'
import AnimatedSelect from './AnimatedSelect.vue'
import AnimatedSlider from './AnimatedSlider.vue'
import AppNotice from './AppNotice.vue'

const props = defineProps({ active: Boolean })
const api = window.electronAPI?.audioVisualizer
const modes = ['level', 'spectrum', 'stereo']
const modeNotes = { level: '色条表示平均电平，刻线标出峰值。', spectrum: '横轴为频率，纵轴为电平。', stereo: '纵向为同相，横向为反相。底部刻度表示左右声道相关度。' }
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
let onScreen = false
let disposed = false
let lastFrame = null
let failedAction = null
let activeTask = null

function repaint() {
  if (!props.active || !onScreen || disposed) return
  const { mode, sensitivity } = preferences.value
  plot?.render(mode, lastFrame?.mode === mode ? lastFrame : null, sensitivity)
}

function acceptState(value) {
  if (disposed || !Number.isSafeInteger(value?.revision) || value.revision <= state.value.revision) return
  state.value = value
  lastFrame = null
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
  if (!enabled) lastFrame = null
  api?.setPreviewActive(enabled)
  repaint()
}

onMounted(() => {
  if (!api) return
  plot = createAudioVisualizerPlot(canvas.value, () => {
    const style = getComputedStyle(canvas.value)
    const color = token => style.getPropertyValue('--color-' + token).trim()
    return { text: style.color, muted: color('text-secondary'), grid: color('border'), accent: color('primary'),
      error: color('error'), fontFamily: style.fontFamily }
  })
  offState = api.onState(acceptState)
  offFrame = api.onFrame(frame => {
    if (props.active && onScreen && frame.revision === state.value.revision) {
      lastFrame = frame
      repaint()
    }
  })
  void run('getState')
  themeObserver = new MutationObserver(repaint)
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
.visualizer-settings { container: visualizer / inline-size; padding-block: 22px 6px; border-top: 1px solid var(--color-border); color: var(--color-text); font-size: var(--font-size-xs); }
.visualizer-heading, .visualizer-strip, .visualizer-option, .visualizer-footer { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 12px; }
.visualizer-heading h3 { margin: 0; font-size: var(--font-size-sm); font-weight: 600; }
.visualizer-note { margin: 5px 0 0; color: var(--color-text-secondary); font-size: calc(var(--font-size-xs) - 1px); line-height: 1.75; }
.visualizer-button { padding: 8px 15px; color: var(--color-text); border: 1px solid var(--color-border); border-radius: var(--radius-full); font: inherit; cursor: pointer; }
.visualizer-button:enabled:hover { border-color: var(--color-primary); color: var(--color-primary); }
.visualizer-button:disabled { opacity: .45; cursor: default; }
.visualizer-strip { margin: 18px 0 12px; }
.visualizer-modes { display: inline-flex; flex-wrap: wrap; gap: 4px; border: 0; margin: 0; padding: 4px; background: var(--color-background-light); border-radius: var(--radius-full); }
.visualizer-modes label { position: relative; padding: 7px 15px; border-radius: var(--radius-full); cursor: pointer; color: var(--color-text-secondary); transition: color var(--ui-motion-fast), background-color var(--ui-motion-normal), scale var(--ui-motion-fast); }
.visualizer-modes label:hover { color: var(--color-text); }
.visualizer-modes label.selected { background: var(--color-primary-fill); color: var(--color-on-primary); }
.visualizer-modes label:active { scale: .96; }
.visualizer-modes label:has(:focus-visible) { outline: 2px solid var(--color-primary); outline-offset: 3px; }
.visualizer-preview { padding: 10px 8px; border-radius: var(--radius-lg); background: var(--color-background-light); border: 1px solid var(--color-border); }
canvas { color: var(--color-text); width: 100%; height: clamp(180px, 32cqi, 265px); display: block; }
.visualizer-controls { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 240px), 1fr)); align-items: center; gap: 18px 30px; margin-top: 18px; }
.visualizer-range { display: grid; grid-template-columns: 1fr auto; align-items: center; gap: 5px; }
.visualizer-range :deep(.bk-slider) { grid-column: 1 / -1; }
.visualizer-range output { color: var(--color-text-secondary); font-variant-numeric: tabular-nums; }
.visualizer-footer { border-top: 1px solid var(--color-border); margin-top: 16px; padding-top: 14px; }
.visualizer-sr-only { position: absolute; width: 1px; height: 1px; padding: 0; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
@container visualizer (max-width: 370px) {
  .visualizer-modes label { padding: 7px 10px; }
}
</style>
