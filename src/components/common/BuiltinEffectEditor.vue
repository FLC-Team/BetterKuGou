<template>
  <section id="builtin-effect-editor" class="builtin-editor" aria-labelledby="builtin-effect-title">
    <header class="editor-header">
      <div><h5 id="builtin-effect-title" ref="heading" tabindex="-1">{{ plugin.name }}</h5><p v-if="editorDescription">{{ editorDescription }}</p></div>
      <div class="editor-actions">
        <button v-if="error" ref="retryButton" type="button" :disabled="sending" @click="retrySave">重试保存</button>
        <button class="editor-done" type="button" @click="close">完成</button>
      </div>
    </header>

    <div class="preset-bar">
      <div v-if="presetOptions.length" class="preset-control">预设
        <AnimatedSelect label="预设" :model-value="selectedPreset" :options="presetChoices" @update:model-value="applyPreset" />
      </div>
      <button v-if="plugin.defaultParameters" type="button" @click="applyParameters(plugin.defaultParameters)">恢复默认</button>
    </div>

    <template v-if="isEqualizer">
      <div class="eq-suite">
        <div class="eq-workspace">
          <BuiltinEqGraph :bands="draft.bands" :band-colors="bandColors" :output-gain="draft.outputGain" :selected-id="selectedBand?.id"
            :sample-rate="sampleRate" :active="editorVisible" :spectrum="spectrum" @select="selectedBandId = $event" @drag="moveBand" />
          <BuiltinEqFaders v-if="draft.bands.length" :bands="draft.bands" :band-colors="bandColors"
            :gain="plugin.bandDefinitions.gain" :selected-id="selectedBand?.id" @select="selectedBandId = $event"
            @gain="moveFader" @commit="queueWrite(false)" />
        </div>
      </div>
      <div class="band-toolbar">
        <div v-if="draft.bands.length" class="preset-control">频段
          <AnimatedSelect label="频段" :model-value="selectedBand?.id" :options="bandChoices" @update:model-value="selectedBandId = $event" />
        </div>
        <button type="button" :disabled="draft.bands.length >= 20" @click="addBand">添加频段</button>
      </div>
      <div v-if="selectedBand" class="band-editor">
        <div class="band-toolbar">
          <div class="preset-control">滤波类型
            <AnimatedSelect label="滤波类型" :model-value="selectedBand.type" :options="filterChoices" @update:model-value="changeBand('type', $event)" />
          </div>
          <label class="band-switch"><input type="checkbox" :checked="selectedBand.enabled" @change="changeBand('enabled', $event.target.checked)">启用频段</label>
          <button class="remove-band" type="button" @click="removeBand">移除频段</button>
        </div>
        <div class="parameter-grid">
          <label v-for="parameter in bandParameters" :key="parameter.key" class="parameter-number">
            <span>{{ parameter.label }}</span>
            <span class="number-with-unit"><input type="number" :min="parameter.min" :max="parameter.max" :step="parameter.step"
              :value="selectedBand[parameter.key]" @change="changeBandNumber(parameter, $event)"><span>{{ parameter.unit }}</span></span>
          </label>
          <div v-if="selectedIsCut" class="parameter-number">斜率
            <AnimatedSelect label="斜率" :model-value="selectedBand.slope" :options="slopeChoices" @update:model-value="changeBand('slope', $event)" />
          </div>
        </div>
      </div>
      <p v-else class="empty-bands">添加频段后，可拖动图中的节点或输入精确参数。</p>
    </template>

    <BuiltinReverbPanel v-if="isReverb" :parameters="draft" :definitions="plugin.parameterDefinitions" :active="editorVisible"
      @edit="editParameter" @commit="queueWrite(false)" />

    <fieldset v-for="group in parameterGroups" :key="group.label" class="parameter-group">
      <legend>{{ group.label }}</legend>
      <div class="parameter-grid">
        <div v-for="parameter in group.controls" :key="parameter.key" class="slider-control">
          <label :for="`builtin-range-${parameter.key}`">{{ parameter.label }}</label>
          <label class="number-with-unit">
            <input :aria-label="`${parameter.label}数值`" type="number" :min="parameter.min" :max="parameter.max" :step="parameter.step"
              :value="draft[parameter.key]" @change="changeNumber(parameter, $event)"><span>{{ parameter.unit }}</span>
          </label>
          <AnimatedSlider :id="`builtin-range-${parameter.key}`" :model-value="draft[parameter.key]" :min="parameter.min"
            :max="parameter.max" :step="parameter.step" :aria-valuetext="`${draft[parameter.key]} ${parameter.unit}`"
            @update:model-value="changeParameter(parameter.key, $event, true)" @change="queueWrite(false)" />
        </div>
      </div>
    </fieldset>
    <p v-if="limitedFrequency" class="frequency-note">当前采样率下，超过 {{ frequencyLimit }} Hz 的频率按 {{ frequencyLimit }} Hz 处理。已保存的频率保持不变。</p>
    <AppNotice :message="error" type="error" :title="plugin.name" :actions="[{ label: '重试保存', run: retrySave, disabled: sending }]" />
  </section>
</template>

<script setup>
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import AnimatedSelect from './AnimatedSelect.vue'
import AnimatedSlider from './AnimatedSlider.vue'
import BuiltinEqFaders from './BuiltinEqFaders.vue'
import BuiltinEqGraph from './BuiltinEqGraph.vue'
import BuiltinReverbPanel from './BuiltinReverbPanel.vue'
import { logger } from '../../utils/logger.js'

const props = defineProps({
  instance: { type: Object, required: true },
  plugin: { type: Object, required: true },
  active: { type: Boolean, default: true },
  audioActive: Boolean,
  sampleRate: { type: Number, default: 48000 },
  saveParameters: { type: Function, required: true }
})
const emit = defineEmits(['busy', 'close'])
const api = window.electronAPI?.audioEffects
const heading = ref(null)
const isEqualizer = computed(() => props.instance.builtin === 'eq')
const isReverb = computed(() => props.instance.builtin === 'reverb')
const descriptions = { eq: '拖动节点或推子调节，也可在下方输入精确参数。', reverb: '拖动旋钮调整空间，推子控制干音、早期反射与湿音。', delay: '用时间、反馈和调制塑造回声。' }
const editorDescription = computed(() => descriptions[props.instance.builtin])
const filterTypes = { bell: '钟形', lowShelf: '低架', highShelf: '高架', lowCut: '低切', highCut: '高切' }
const filterChoices = Object.entries(filterTypes).map(([value, label]) => ({ value, label }))
const slopeChoices = [12, 24, 36, 48].map(value => ({ value, label: `${value} dB/oct` }))
const labels = {
  outputGain: ['输出增益', 'dB'], frequency: ['频率', 'Hz'], gain: ['增益', 'dB'], q: ['Q 值', ''],
  lowCut: ['低切', 'Hz'], highCut: ['高切', 'Hz'], modDepth: ['调制深度', '%'], modRate: ['调制速度', 'Hz'],
  dry: ['干音', '%'], wet: ['湿音', '%'],
  time: ['延迟时间', 'ms'], feedback: ['反馈量', '%'], reverb: ['混响量', '%']
}
const groups = {
  eq: [{ label: '输出', keys: ['outputGain'] }],
  delay: [
    { label: '回声', keys: ['time', 'feedback', 'reverb'] },
    { label: '滤波与调制', keys: ['lowCut', 'highCut', 'modDepth', 'modRate'] },
    { label: '混合', keys: ['dry', 'wet'] }
  ]
}
const copy = parameters => JSON.parse(JSON.stringify(parameters))
const currentParameters = () => props.instance.parameters ?? props.plugin.defaultParameters ?? (isEqualizer.value ? { bands: [], outputGain: 0 } : {})
const draft = ref(copy(currentParameters()))
const selectedBandId = ref('')
const selectedBand = computed(() => draft.value.bands?.find(band => band.id === selectedBandId.value) ?? draft.value.bands?.[0])
const bandHues = [193, 238, 265, 297, 337, 18, 43, 78, 113, 151]
const bandColors = computed(() => (draft.value.bands ?? []).map((_band, index) => {
  const hue = bandHues[index % bandHues.length]
  return `color-mix(in srgb, hsl(${hue} 70% ${index < bandHues.length ? 55 : 40}%) 72%, var(--color-primary))`
}))
const selectedIsCut = computed(() => /Cut$/.test(selectedBand.value?.type ?? ''))
const presetOptions = computed(() => props.plugin.presets ?? [])
const presetChoices = computed(() => [{ value: '', label: '自定义', disabled: true },
  ...presetOptions.value.map(preset => ({ value: preset.id, label: preset.name }))])
const bandChoices = computed(() => draft.value.bands.map((band, index) => ({
  value: band.id, label: `${index + 1} · ${filterTypes[band.type]} · ${band.frequency} Hz`
})))
const frequencyLimit = computed(() => Math.min(24000, (props.sampleRate || 48000) * 0.475))
const limitedFrequency = computed(() => isEqualizer.value
  ? draft.value.bands.some(band => band.enabled && band.frequency > frequencyLimit.value)
  : ['lowCut', 'highCut', 'crossover'].some(key => draft.value[key] > frequencyLimit.value))
const describeControls = (keys, definitions) => keys.filter(key => definitions?.[key]).map(key => {
  const [label, unit] = labels[key]
  return { key, label, unit, ...definitions[key] }
})
const parameterGroups = computed(() => (groups[props.instance.builtin] ?? []).map(group => ({
  label: group.label, controls: describeControls(group.keys, props.plugin.parameterDefinitions)
})).filter(group => group.controls.length))
const bandParameters = computed(() => describeControls(selectedIsCut.value ? ['frequency'] : ['frequency', 'gain', 'q'], props.plugin.bandDefinitions))
const selectedPreset = computed(() => presetOptions.value.find(preset => {
  const parameters = preset.parameters
  return Object.keys(parameters).every(key => JSON.stringify(parameters[key]) === JSON.stringify(draft.value[key]))
})?.id ?? '')
const retryButton = ref(null)
const dirty = ref(false)
const sending = ref(false)
const error = ref('')
const spectrum = shallowRef(null)
const pageVisible = ref(typeof document === 'undefined' || !document.hidden)
const editorVisible = computed(() => props.active && pageVisible.value)
let editVersion = 0
let finalVersion = -1
let previewWrite = null
let finalWrite = null
let disposed = false
let closing = false
let writeTask = null

watch([dirty, sending], values => emit('busy', values.some(Boolean)))
watch(() => props.instance.parameters, () => { if (!dirty.value && !sending.value) draft.value = copy(currentParameters()) })

/** Serialize writes so that an old preview cannot apply after the corresponding final change. */
async function sendWrites() {
  if (sending.value) return
  sending.value = true
  try {
    while (finalWrite || (!disposed && previewWrite)) {
      const write = finalWrite || previewWrite
      if (write.preview) previewWrite = null
      else finalWrite = null
      try {
        const applied = await props.saveParameters(props.instance.instanceId, write.parameters, write.preview)
        if (!disposed && !write.preview && write.version === editVersion) {
          if (applied) draft.value = copy(applied)
          dirty.value = false
          error.value = ''
        }
      } catch (failure) {
        // A preview is transient. The final write reports any persistent failure.
        if (write.preview) continue
        logger.warn('BuiltinEffectEditor', '更新内置音效参数失败', { instanceId: props.instance.instanceId, name: failure?.name, code: failure?.code })
        if (!disposed && write.version === editVersion) error.value = failure?.message || '音效参数尚未保存。'
      }
    }
  } finally {
    if (!disposed) {
      sending.value = false
      if (closing && !dirty.value) emit('close')
    }
  }
}

function queueWrite(preview) {
  if (disposed || !dirty.value) return
  const write = { parameters: copy(draft.value), version: editVersion, preview }
  if (preview) previewWrite = write
  else { finalVersion = editVersion; finalWrite = write; previewWrite = null }
  if (!sending.value) writeTask = sendWrites()
  return writeTask
}

function updateDraft(parameters, preview) {
  closing = false
  draft.value = parameters
  error.value = ''
  dirty.value = true
  editVersion++
  queueWrite(preview)
}

function applyParameters(parameters) {
  selectedBandId.value = ''
  updateDraft(copy(parameters), false)
}

function applyPreset(id) {
  const preset = presetOptions.value.find(item => item.id === id)
  if (preset) applyParameters(preset.parameters)
}

function changeParameter(key, value, preview) {
  updateDraft({ ...draft.value, [key]: value }, preview)
}

function editParameter({ key, value, preview }) { changeParameter(key, value, preview) }

function readNumber(event, parameter, previous) {
  const input = event.target
  const value = Number.isFinite(input.valueAsNumber) ? Math.min(parameter.max, Math.max(parameter.min, input.valueAsNumber)) : previous
  input.value = value
  return value
}

function changeNumber(parameter, event) {
  const value = readNumber(event, parameter, draft.value[parameter.key])
  changeParameter(parameter.key, value, false)
}

function updateBand(id, properties, preview) {
  updateDraft({ ...draft.value, bands: draft.value.bands.map(band => band.id === id ? { ...band, ...properties } : band) }, preview)
}

function changeBand(key, value) { updateBand(selectedBand.value.id, { [key]: value }, false) }

function changeBandNumber(parameter, event) {
  const value = readNumber(event, parameter, selectedBand.value[parameter.key])
  changeBand(parameter.key, value)
}

function addBand() {
  if (draft.value.bands.length >= 20) return
  const id = globalThis.crypto.randomUUID()
  const initialValues = Object.fromEntries(Object.entries(props.plugin.bandDefinitions).map(([key, definition]) => [key, definition.initial]))
  const band = { id, type: 'bell', ...initialValues, slope: 12, enabled: true }
  updateDraft({ ...draft.value, bands: [...draft.value.bands, band] }, false)
  selectedBandId.value = id
}

function removeBand() {
  updateDraft({ ...draft.value, bands: draft.value.bands.filter(band => band.id !== selectedBand.value.id) }, false)
  selectedBandId.value = ''
}

function moveBand({ id, frequency, gain, preview }) {
  updateBand(id, { frequency, ...(gain === undefined ? {} : { gain }) }, preview)
}

function moveFader({ id, value }) {
  selectedBandId.value = id
  updateBand(id, { gain: value }, true)
}

function close() {
  if (!dirty.value) { emit('close'); return }
  closing = true
  if (!sending.value || finalVersion !== editVersion) queueWrite(false)
}

function retrySave() { return queueWrite(false) }

/** Finish the most recent gesture before replacing settings. A failed write owns its draft until retry. */
async function flushPending() {
  while (!disposed && (dirty.value || sending.value)) {
    if (error.value && !sending.value) return false
    if (dirty.value && finalVersion !== editVersion) queueWrite(false)
    if (!sending.value) return !dirty.value
    await writeTask
  }
  return true
}
function focus() { (retryButton.value || heading.value)?.focus?.() }

/** Only the visible EQ owns a spectrum subscription. Ignore frames from earlier opens and audio generations. */
watch(() => isEqualizer.value && editorVisible.value && props.audioActive && !props.instance.bypassed, (enabled, _old, onCleanup) => {
  if (!enabled || !api?.setBuiltinSpectrum || !api?.onBuiltinSpectrum) return
  let current = true
  let subscriptionId = null
  let generation = -1
  const instanceId = props.instance.instanceId
  const unsubscribe = api.onBuiltinSpectrum(frame => {
    if (!current || subscriptionId === null || frame.subscriptionId !== subscriptionId || frame.instanceId !== instanceId || frame.generation < generation) return
    generation = frame.generation
    spectrum.value = frame
  })
  const warn = failure => logger.warn('BuiltinEffectEditor', '更新内置均衡器频谱订阅失败', { instanceId, name: failure?.name, code: failure?.code })
  void api.setBuiltinSpectrum(instanceId).then(response => {
    if (current) subscriptionId = response?.subscriptionId ?? null
  }).catch(warn)
  onCleanup(() => {
    current = false
    spectrum.value = null
    unsubscribe?.()
    void api.setBuiltinSpectrum(null).catch(warn)
  })
}, { immediate: true })

function updateVisibility() { pageVisible.value = !document.hidden }
onMounted(() => { if (typeof document !== 'undefined') document.addEventListener('visibilitychange', updateVisibility) })
onBeforeUnmount(() => {
  if (dirty.value && !error.value && finalVersion !== editVersion) queueWrite(false)
  disposed = true
  previewWrite = null
  if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', updateVisibility)
})
defineExpose({ focus, flushPending })
</script>

<style scoped>
.builtin-editor { display: grid; gap: var(--spacing-md); min-width: 0; margin-top: 12px; padding: clamp(12px, 2.5cqi, 22px); border-radius: var(--radius-lg); border: 1px solid var(--color-border); background: var(--color-background-light); font-size: var(--font-size-xs); animation: editor-in var(--ui-motion-normal) var(--ui-motion-ease); }
.editor-header { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.editor-header h5 { font-size: var(--font-size-base); font-weight: 600; margin: 0; scroll-margin-block: var(--spacing-md); }
.editor-header h5:focus { outline: 0; }
.editor-header p, .empty-bands, .frequency-note { color: var(--color-text-secondary); font-size: var(--font-size-xs); line-height: 1.6; margin: 5px 0 0; }
.editor-actions, .preset-bar, .band-toolbar, .band-switch { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 12px; }
.editor-actions { flex-shrink: 0; }
.preset-control { display: flex; align-items: center; gap: 8px; min-width: 0; }
.preset-control :deep(.animated-select-trigger), .parameter-number :deep(.animated-select-trigger) { min-width: 0; padding: 7px 10px; min-height: 32px; font-size: inherit; border-radius: var(--radius-md); background: var(--color-background); }
.builtin-editor button:where(:not(.animated-select-trigger)), .builtin-editor input[type=number] { font: inherit; color: var(--color-text); background: var(--color-background); border: 1px solid var(--color-border); border-radius: var(--radius-md); min-height: 32px; padding: 5px 10px; box-sizing: border-box; }
.builtin-editor button { cursor: pointer; border-radius: var(--radius-full); }
.builtin-editor button:hover:enabled { border-color: var(--color-primary); color: var(--color-primary); }
.builtin-editor .editor-done { color: var(--color-on-primary); background: var(--color-primary-fill); border: 0; padding-inline: 16px; }
.builtin-editor .editor-done:hover:enabled { color: var(--color-on-primary); background: var(--color-primary-fill-hover); }
.builtin-editor button:disabled { opacity: .5; cursor: default; }
.eq-suite { container: builtin-eq / inline-size; min-width: 0; }
.eq-workspace { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; }
@container builtin-eq (min-width: 730px) {
  .eq-workspace:has(.eq-faders) { grid-template-columns: minmax(0, 1fr) minmax(282px, 34%); }
}
.band-editor { display: grid; gap: 12px; padding-block: 14px 0; border-top: 1px solid var(--color-border); }
.band-switch { gap: 6px; accent-color: var(--color-primary); }
.remove-band { margin-left: auto; }
.parameter-group { margin: 0; padding: 12px 0 0; border: 0; border-top: 1px solid var(--color-border); min-inline-size: 0; }
.parameter-group legend { padding: 0 10px 0 0; font-size: var(--font-size-sm); font-weight: 550; }
.parameter-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 132px), 1fr)); gap: 12px 16px; }
.parameter-group .parameter-grid { grid-template-columns: repeat(auto-fit, minmax(min(100%, 220px), 1fr)); }
.parameter-number { display: grid; align-content: start; gap: 6px; }
.number-with-unit { display: inline-flex; align-items: center; gap: 5px; color: var(--color-text-secondary); white-space: nowrap; font-variant-numeric: tabular-nums; }
.number-with-unit input { width: 6.2em; }
.slider-control { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 5px 12px; }
.slider-control > label:first-child { grid-column: 1 / -1; }
.slider-control .number-with-unit { grid-column: 2; grid-row: 2; }
.slider-control .bk-slider { grid-column: 1; grid-row: 2; }
.slider-control .number-with-unit input { width: 5.5em; padding-inline: 6px 0; }
@container audio-effects (max-width: 470px) {
  .editor-header { flex-wrap: wrap; }
  .preset-control { flex-wrap: wrap; }
}
@keyframes editor-in { from { opacity: 0; translate: 0 6px; } }
</style>
