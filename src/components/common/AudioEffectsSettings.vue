<template>
  <section class="audio-effects" aria-labelledby="audio-effects-heading">
    <header class="effects-heading">
      <div>
        <h3 id="audio-effects-heading" tabindex="-1" data-settings-search="效果链 · 启用音效、排序、旁路">效果链 <span class="effects-count">{{ state.chain.length }} / 64</span></h3>
        <div class="effects-status" :class="{ 'is-running': processing, 'is-error': state.error }" role="status" :aria-busy="Boolean(pending || loading)">
          <span class="status-dot" aria-hidden="true"></span><span>{{ statusLabel }}</span>
          <span v-if="processing && Number.isFinite(state.latencyMs)">插件延迟 {{ formatNumber(state.latencyMs) }} ms</span>
          <span v-if="processing">约 {{ bridgeLatencyMs }} ms 音频缓冲</span>
        </div>
      </div>
      <button v-if="uncommitted" ref="retryButton" type="button" :disabled="locked" @click="runAction('retrySave')">重试保存</button>
      <label class="setting-switch"><input id="audio-effects-enabled" type="checkbox" aria-label="启用音频效果" :checked="state.enabled" :disabled="locked" @change="setEnabled(requestedToggle($event.target, state.enabled))"><span class="slider" aria-hidden="true"></span></label>
    </header>
    <p v-if="!available" class="effects-note">VST3 插件仅在桌面客户端中可用。</p>
    <AppNotice :message="active && state.readError ? '未能载入部分音效数据：' + errorText(state.readError) : ''" type="warning" title="音频效果" />
    <AppNotice :message="actionError || (state.error && !state.configPending ? errorText(state.error) : '')" type="error" title="音频效果" :actions="[{ label: '重试', run: retryAction, disabled: !available || loading || Boolean(pending) }]" />
    <AppNotice :message="state.saveError ? '效果设置尚未保存：' + errorText(state.saveError) : ''" type="error" title="音频效果" :actions="[{ label: '重试保存', run: () => runAction('retrySave'), disabled: locked }]" />
    <AppNotice :message="state.pendingChanges && !pending && !state.error ? '修改尚未应用，正在使用上次成功的效果链。' : ''" type="warning" title="音频效果" />

    <fieldset :disabled="locked && pending !== 'scan'" class="effects-controls">
      <legend class="sr-only">音频效果设置</legend>
      <div class="effects-chain-wrap">
        <p class="effects-note">{{ state.chain.length ? '按从上到下的顺序处理，可拖动或使用箭头排序。' : '从下方效果器库添加第一个效果。' }}</p>
        <TransitionGroup name="effect-row" tag="ol" class="effects-chain" @before-leave="disableLeaving" @before-enter="enableEntering">
          <li v-for="(item, index) in state.chain" :key="item.instanceId" class="effect-card" :class="{ 'is-bypassed': item.bypassed, 'is-unavailable': item.missing || item.error, 'is-drag-target': dropTarget === item.instanceId }" :draggable="!locked" @dragstart="startDrag($event, item.instanceId)" @dragend="endDrag" @dragover.prevent="hoverDrag(item.instanceId)" @drop.prevent="dropAt(item.instanceId)">
            <div class="effect-title"><span class="effect-order" aria-hidden="true">{{ String(index + 1).padStart(2, '0') }}</span><div><strong>{{ item.name || pluginName(item.pluginId) }}</strong><AppNotice :message="item.missing ? '插件未找到，请检查安装位置并重新扫描。' : item.error ? errorText(item.error) : ''" type="error" :title="item.name || pluginName(item.pluginId)" /><p>{{ instanceStatus(item) }}<template v-if="!item.builtin && !item.missing"><span v-if="!hasEditor(item)"> · 无独立界面</span><span v-else-if="!appliedEnabled && !state.running"> · 启用音效后可打开插件界面</span></template></p></div></div>
            <div class="effect-actions">
              <button type="button" :aria-label="`上移 ${item.name || pluginName(item.pluginId)}`" :disabled="locked || index === 0" @click="move(item.instanceId, index - 1)">↑</button>
              <button type="button" :aria-label="`下移 ${item.name || pluginName(item.pluginId)}`" :disabled="locked || index === state.chain.length - 1" @click="move(item.instanceId, index + 1)">↓</button>
              <label><input type="checkbox" :checked="item.bypassed" @change="bypass(item.instanceId, requestedToggle($event.target, item.bypassed))" :disabled="locked">旁路</label>
              <button v-if="item.builtin" type="button" :disabled="locked || Boolean(builtinEditorBusy && builtinInstance?.instanceId !== item.instanceId)" :aria-expanded="builtinInstance?.instanceId === item.instanceId" :aria-controls="builtinInstance?.instanceId === item.instanceId ? 'builtin-effect-editor' : undefined" @click="editBuiltin(item.instanceId, $event)">编辑参数</button>
              <template v-else>
                <button type="button" :disabled="locked || (!item.editorOpen && (item.missing || !canOpenEditor(item)))" @click="toggleEditor(item)">{{ item.editorOpen ? '关闭界面' : '打开界面' }}</button>
                <label><input type="checkbox" :checked="item.alwaysOnTop" :disabled="locked || item.missing || !canOpenEditor(item)" @change="openEditor(item.instanceId, requestedToggle($event.target, item.alwaysOnTop))">窗口置顶</label>
              </template>
              <button type="button" class="effect-remove" :disabled="locked || (builtinEditorBusy && builtinEditorId === item.instanceId)" :aria-label="`移除 ${item.name || pluginName(item.pluginId)}`" @click="remove(item.instanceId)">移除</button>
            </div>
          </li>
        </TransitionGroup>
        <BuiltinEffectEditor v-if="builtinInstance && builtinPlugin" :key="builtinInstance.instanceId" ref="builtinEditor"
          :instance="builtinInstance" :plugin="builtinPlugin" :active="active" :audio-active="processing && isApplied(builtinInstance)"
          :sample-rate="state.sampleRate" :save-parameters="writeBuiltinParameters" @busy="builtinEditorBusy = $event" @close="closeBuiltinEditor" />
      </div>

      <section class="effects-section" aria-labelledby="effects-plugins-heading">
        <div class="section-heading">
          <h3 id="effects-plugins-heading" tabindex="-1" data-settings-search="效果器库 · 内置效果器、均衡器 EQ、混响 Reverb、延迟 Delay">效果器库</h3>
          <input id="effects-plugin-search" :disabled="locked" class="plugin-search" type="search" aria-label="搜索插件名称或厂商" placeholder="搜索效果器或厂商" :value="query" @input="query = $event.target.value">
        </div>
        <ul v-if="builtinPlugins.length" class="builtin-plugin-list">
          <li v-for="plugin in builtinPlugins" :key="plugin.id">
            <button type="button" class="builtin-add" :aria-label="`添加 ${plugin.name}`" :disabled="locked || state.chain.length >= 64" @click="add(plugin.id)">
              <svg viewBox="0 0 32 24" aria-hidden="true"><path :d="builtinIcons[plugin.builtin]" /></svg>
              <span><strong>{{ plugin.name }}</strong><small>{{ builtinDescriptions[plugin.builtin] }}</small></span>
              <svg class="add-symbol" viewBox="0 0 16 16" aria-hidden="true"><path d="M2 8h12M8 2v12" /></svg>
            </button>
          </li>
        </ul>
        <AnimatedDetails class="settings-disclosure" :open="Boolean(query.trim())">
          <template #summary><span data-settings-search="第三方 VST3 · 插件库、扫描插件、添加插件目录">第三方 VST3 <span class="effects-count">{{ externalPlugins.length }}</span></span></template>
          <div class="scan-actions"><button type="button" :disabled="locked || state.scanning" @click="runAction('scan')">{{ state.scanning ? '正在扫描…' : '扫描插件' }}</button><button type="button" :disabled="locked || state.scanning" @click="runAction('chooseDirectory')">添加插件目录</button></div>
          <button v-if="state.scanning" type="button" class="cancel-scan" :disabled="!available || cancelPending" @click="cancelScan">{{ cancelPending ? '正在取消…' : '取消扫描' }}</button>
          <ul v-if="state.searchPaths.length" class="effects-paths"><li v-for="directory in state.searchPaths" :key="directory">{{ directory }}</li></ul>
          <Transition name="effects-feedback"><div v-if="state.scanning" class="effects-scan" role="status"><progress :value="scanPercent ?? undefined" max="100" aria-label="插件扫描进度"></progress><span>{{ scanLabel }}</span></div></Transition>
          <ul class="plugin-list">
            <li v-for="plugin in externalPlugins" :key="plugin.id"><div><strong>{{ plugin.name }}</strong><p>{{ [plugin.vendor, plugin.category, plugin.version].filter(Boolean).join(' · ') }}</p></div><button type="button" :aria-label="`添加 ${plugin.name}`" :disabled="locked || state.chain.length >= 64" @click="add(plugin.id)">添加</button></li>
          </ul>
          <p v-if="!externalPlugins.length" class="effects-empty">{{ query.trim() ? '没有匹配的第三方插件。' : state.scanning ? '正在查找可用的 VST3 效果插件…' : state.scanErrors?.length ? '扫描未找到可用的第三方插件。' : '暂未发现第三方插件，请先扫描。' }}</p>
        </AnimatedDetails>
        <AppNotice :message="scanError" type="warning" title="插件扫描" />
      </section>

      <section class="effects-section effects-buffer" aria-labelledby="effects-buffer-heading">
        <div><h3 id="effects-buffer-heading" tabindex="-1" data-settings-search="音频缓冲 · 播放延迟">音频缓冲</h3><p id="effects-buffer-note">有杂音或处理超时时可调高。缓冲越大，声音响应越慢，歌词会跟随实际播放时间。</p></div>
        <AnimatedSelect id="effects-buffer" class="setting-select" label="音频缓冲" aria-describedby="effects-buffer-note" :model-value="state.bufferMs ?? 128" :options="bufferOptions" :disabled="locked" :busy="pending === 'setBufferMs'" @update:model-value="setBufferMs" />
      </section>

      <section class="effects-section" aria-labelledby="effects-tempo-heading">
        <div class="section-heading"><div><h3 id="effects-tempo-heading" tabindex="-1" data-settings-search="当前歌曲速度 · 自动 BPM、手动 BPM">当前歌曲速度</h3><p>向同步延迟、调制等插件提供 BPM；不会改变歌曲播放速度。</p></div><strong class="tempo-value">{{ knownTempo == null ? '—' : formatNumber(knownTempo) }} <small>BPM</small></strong></div>
        <p class="effects-note" role="status">{{ tempoLabel }}</p>
        <form class="tempo-controls" @submit.prevent="applyTempo">
          <label class="sr-only" for="effects-tempo">手动 BPM（20–400）</label><input id="effects-tempo" type="number" min="20" max="400" step="0.01" placeholder="手动 BPM" :value="tempoDraft" :disabled="locked || !state.tempo.trackId" @input="editTempo($event.target.value)">
          <button type="submit" :disabled="locked || !state.tempo.trackId">应用</button>
          <button type="button" :disabled="locked || !validTempo(knownTempo * 2) || !state.tempo.trackId" @click="scaleTempo(2)">×2</button>
          <button type="button" :disabled="locked || !validTempo(knownTempo / 2) || !state.tempo.trackId" @click="scaleTempo(0.5)">÷2</button>
          <button type="button" :disabled="locked || !state.tempo.trackId || state.tempo.manualBpm == null" @click="restoreTempo">恢复自动</button>
        </form>
        <AppNotice :message="tempoError" type="error" title="歌曲速度" />
      </section>
    </fieldset>
    <AppNotice :message="message" :revision="messageVersion" type="success" title="音频效果" />
  </section>
</template>

<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { logger } from '../../utils/logger.js'
import AnimatedDetails from './AnimatedDetails.vue'
import AnimatedSelect from './AnimatedSelect.vue'
import BuiltinEffectEditor from './BuiltinEffectEditor.vue'

const props = defineProps({ beforeAction: { type: Function, default: async () => true }, active: { type: Boolean, default: true } })
const api = window.electronAPI?.audioEffects
const available = Boolean(api?.getStatus && api?.onStatus)
const state = ref({ revision: -1, supported: available, enabled: false, bufferMs: 128, running: false, scanning: false,
  scanProgress: null, plugins: [], chain: [], searchPaths: [], latencyMs: null, error: null, saveError: null,
  tempo: { trackId: null, bpm: null, automaticBpm: null, manualBpm: null, status: 'idle' } })
const query = ref('')
const pending = ref('')
const cancelPending = ref(false)
const loading = ref(available)
const actionError = ref('')
const message = ref('')
const messageVersion = ref(0)
const tempoDraft = ref('')
const tempoError = ref('')
const dropTarget = ref(null)
const builtinEditor = ref(null)
const builtinEditorId = ref('')
const builtinEditorBusy = ref(false)
const builtinInstance = computed(() => state.value.chain.find(item => item.instanceId === builtinEditorId.value && item.builtin))
const builtinPlugin = computed(() => state.value.plugins.find(plugin => plugin.id === builtinInstance.value?.pluginId))
const builtinDescriptions = { eq: '调整频段与增益', reverb: '塑造空间与余音', delay: '控制回声与节奏' }
const builtinIcons = {
  eq: 'M3 10v4m5-9v14m5-11v8m5-14v20m5-15v10m5-7v4',
  reverb: 'M2 7 15 2l14 5v10l-14 5-13-5zM2 7l13 5 14-5M15 12v10',
  delay: 'M2 9v6m3-11v16m3-13v10m5-8v6m3-9v12m3-9v6m5-4v2m3-5v8m3-5v2'
}
const retryButton = ref(null)
let builtinTrigger = null
let dragging = null
let tempoDirty = false
let disposed = false
let unsubscribe = null
let failedAction = null
let actionVersion = 0
let readingStatus = false
const locked = computed(() => !available || state.value.supported === false || loading.value || Boolean(pending.value))
const uncommitted = computed(() => Boolean(state.value.saveError && (state.value.configPending || state.value.savePending)))
const appliedEnabled = computed(() => (state.value.appliedEnabled ?? state.value.enabled) === true)
const appliedChain = computed(() => state.value.appliedChain ?? state.value.chain)
const activeChain = computed(() => appliedChain.value.filter(item => !item.bypassed && !item.missing && !item.error))
const processing = computed(() => appliedEnabled.value && state.value.running && !state.value.error && activeChain.value.length > 0)
const scanError = computed(() => {
  if (!props.active || state.value.scanning || !state.value.scanErrors?.length) return ''
  return state.value.scanErrors.map(item => `${item.name} · ${errorText(item.error)}`).join('，')
})
function hasEditor(item) { return state.value.plugins.find(plugin => plugin.id === item.pluginId)?.hasEditor !== false }
function canOpenEditor(item) {
  return (item.editorOpen || appliedEnabled.value || state.value.running) &&
    (!state.value.configPending || appliedChain.value.some(entry => entry.instanceId === item.instanceId)) &&
    hasEditor(item)
}
function isApplied(item) { return activeChain.value.some(entry => entry.instanceId === item.instanceId && entry.pluginId === item.pluginId) }
function instanceStatus(item) {
  if (item.missing || item.error) return '暂不可用'
  const applied = appliedChain.value.find(entry => entry.instanceId === item.instanceId && entry.pluginId === item.pluginId)
  if (!applied || applied.bypassed !== item.bypassed) return '等待应用'
  if (item.bypassed) return '已旁路'
  return processing.value ? '参与处理' : '未处理'
}
const bufferOptions = [
  { value: 64, label: '64 ms · 低延迟' },
  { value: 128, label: '128 ms · 推荐' },
  { value: 256, label: '256 ms · 更稳妥' },
  { value: 512, label: '512 ms · 大缓冲' }
]
const setBufferMs = value => runAction('setBufferMs', [value], () => bufferOptions.some(option => option.value === value))
const bridgeLatencyMs = computed(() => {
  const sampleRate = Number.isFinite(state.value.sampleRate) && state.value.sampleRate > 0 ? state.value.sampleRate : 48000
  const bufferMs = state.value.appliedBufferMs ?? state.value.bufferMs ?? 128
  return formatNumber(Math.ceil(sampleRate * bufferMs / 1000 / 128) * 128 / sampleRate * 1000)
})
const filteredPlugins = computed(() => {
  const search = query.value.trim().toLocaleLowerCase()
  return state.value.plugins.filter(plugin => !search || `${plugin.name} ${plugin.vendor || ''} ${plugin.category || ''} ${plugin.builtin || ''} ${builtinDescriptions[plugin.builtin] || ''}`.toLocaleLowerCase().includes(search))
})
const builtinPlugins = computed(() => filteredPlugins.value.filter(plugin => plugin.builtin))
const externalPlugins = computed(() => filteredPlugins.value.filter(plugin => !plugin.builtin))
const statusLabel = computed(() => loading.value ? '正在读取效果设置…' : !available ? '请在桌面客户端中使用'
  : state.value.supported === false ? '当前环境没有可用的音效组件' : state.value.error ? '音效异常，已回退原声'
    : !appliedEnabled.value ? '音频效果已关闭' : !appliedChain.value.length ? '效果链为空，原声播放'
      : !activeChain.value.length ? (appliedChain.value.every(item => item.bypassed) ? '全部旁路，原声播放' : '无可用效果，原声播放')
        : state.value.running ? '效果链已就绪' : '音频效果已启用，等待音频')
const scanPercent = computed(() => {
  const progress = state.value.scanProgress
  if (Number.isFinite(progress?.percent)) return Math.max(0, Math.min(100, progress.percent))
  return Number.isFinite(progress?.completed) && progress.total > 0 ? Math.min(100, progress.completed / progress.total * 100) : null
})
const scanLabel = computed(() => {
  const progress = state.value.scanProgress
  return Number.isFinite(progress?.completed) && Number.isFinite(progress?.total)
    ? `已检查 ${progress.completed} / ${progress.total}` : '正在检查插件…'
})
const tempoLabel = computed(() => {
  const tempo = state.value.tempo
  if (!tempo.trackId) return '播放歌曲后显示速度。'
  if (Number.isFinite(tempo.manualBpm)) return '正在使用这首歌曲的手动速度。'
  if (Number.isFinite(tempo.automaticBpm)) return `自动分析：${formatNumber(tempo.automaticBpm)} BPM`
  if (!appliedEnabled.value) return '尚未获得可靠速度。启用音频效果后自动分析，未识别前同步效果暂按 120 BPM。'
  if (state.value.running && !state.value.error && ['analyzing', 'pending', 'loading'].includes(tempo.status)) return '正在分析歌曲速度，同步效果暂按 120 BPM。'
  return '尚未获得可靠速度，同步效果暂按 120 BPM；可手动输入。'
})
const knownTempo = computed(() => state.value.tempo.trackId &&
  (Number.isFinite(state.value.tempo.manualBpm) || Number.isFinite(state.value.tempo.automaticBpm)) &&
  validTempo(state.value.tempo.bpm) ? state.value.tempo.bpm : null)
function formatNumber(value) { return Math.round(value * 100) / 100 }
function errorText(error) { return typeof error === 'string' ? error : error?.message || '操作未完成，请重试。' }
function validTempo(value) { return typeof value === 'number' && Number.isFinite(value) && value >= 20 && value <= 400 }
function pluginName(id) { return state.value.plugins.find(plugin => plugin.id === id)?.name || '未找到的插件' }
function hasInstance(id) { return state.value.chain.some(item => item.instanceId === id) }
function disableLeaving(element) { element.inert = true; element.setAttribute('aria-hidden', 'true') }
function enableEntering(element) { element.inert = false; element.removeAttribute('aria-hidden') }

/** Events and command replies share one service revision; late reads cannot restore removed instances or old tracks. */
function acceptState(next) {
  if (disposed || !next || !Number.isInteger(next.revision) || next.revision < state.value.revision) return false
  const changedTrack = next.tempo?.trackId !== state.value.tempo.trackId
  state.value = { ...next, chain: Array.isArray(next.chain) ? next.chain : [], plugins: Array.isArray(next.plugins) ? next.plugins : [],
    searchPaths: Array.isArray(next.searchPaths) ? next.searchPaths : [], tempo: next.tempo || { trackId: null, bpm: null, automaticBpm: null, manualBpm: null, status: 'idle' } }
  if (changedTrack) { tempoDirty = false; tempoError.value = '' }
  if (!tempoDirty) tempoDraft.value = Number.isFinite(state.value.tempo.manualBpm) ? String(state.value.tempo.manualBpm) : ''
  if (!hasInstance(dragging)) endDrag()
  return true
}

/** Serialize mutations after the parent save and recheck their target after every asynchronous boundary. */
let actionTask = null
function runAction(...args) {
  if (locked.value) return Promise.resolve(false)
  actionTask = performAction(...args)
  return actionTask
}

async function performAction(method, args = [], guard = () => true, success = '') {
  if (disposed || locked.value || typeof api?.[method] !== 'function' || !guard()) return false
  const version = ++actionVersion
  pending.value = method
  actionError.value = ''
  message.value = ''
  failedAction = null
  try {
    if (await props.beforeAction() === false) throw new Error('请先重试保存其他设置。')
    if (disposed || !guard()) return false
    const result = await api[method](...args)
    if (disposed || version !== actionVersion) return false
    if (result == null) return false
    acceptState(result)
    if (success && guard() && !result.error && !result.saveError) { message.value = success; messageVersion.value++ }
    return true
  } catch (error) {
    if (!disposed && version === actionVersion) {
      // The service may have created the instance before persistence or native setup failed.
      // Retrying that transaction must not append a second instance.
      if (method === 'addPlugin') {
        try { acceptState(await api.getStatus()) }
        catch (readError) {
          logger.warn('AudioEffectsSettings', '核对已添加的效果失败', { code: readError?.code })
          actionError.value = '无法确认添加结果，请重试读取效果链。'
          failedAction = readStatus
          return false
        }
      }
      if (disposed || version !== actionVersion) return false
      if (!state.value.configPending && !(state.value.error && state.value.pendingChanges) && guard()) {
        actionError.value = errorText(error)
        failedAction = () => runAction(method, args, guard, success)
      }
      logger.warn('AudioEffectsSettings', '音频效果操作失败', { method, name: error?.name, code: error?.code })
    }
    return false
  } finally {
    if (!disposed && version === actionVersion) pending.value = ''
  }
}
/** Reflect the service snapshot while the parent save or IPC request can still reject the change. */
function requestedToggle(input, confirmed) {
  const requested = input.checked
  input.checked = Boolean(confirmed)
  return requested
}

const setEnabled = value => runAction('setEnabled', [value])
function add(id) {
  const previous = new Set(state.value.chain.map(item => item.instanceId))
  return runAction('addPlugin', [id], () => state.value.chain.length < 64 && state.value.plugins.some(plugin => plugin.id === id) &&
    !state.value.chain.some(item => item.pluginId === id && !previous.has(item.instanceId)))
}
const remove = id => runAction('removePlugin', [id], () => hasInstance(id))
const bypass = (id, bypassed) => runAction('setBypass', [{ instanceId: id, bypassed }], () => hasInstance(id))
const move = (id, index) => runAction('movePlugin', [{ instanceId: id, index }], () => hasInstance(id) && index >= 0 && index < state.value.chain.length)
const openEditor = (id, alwaysOnTop) => runAction('openEditor', [{ instanceId: id, alwaysOnTop }], () => hasInstance(id))
const toggleEditor = item => item.editorOpen ? runAction('closeEditor', [item.instanceId], () => hasInstance(item.instanceId)) : openEditor(item.instanceId, Boolean(item.alwaysOnTop))

async function editBuiltin(instanceId, event) {
  if (builtinEditorBusy.value && builtinEditorId.value !== instanceId) return
  builtinTrigger = event.currentTarget
  builtinEditorId.value = instanceId
  await nextTick()
  builtinEditor.value?.focus()
}

function closeBuiltinEditor(restoreFocus = true) {
  builtinEditorId.value = ''
  builtinEditorBusy.value = false
  const trigger = builtinTrigger
  builtinTrigger = null
  if (restoreFocus && props.active && trigger?.isConnected) trigger.focus()
}

/** The editor serializes preview and final writes. Only durable writes wait for the settings save barrier. */
async function writeBuiltinParameters(instanceId, parameters, preview) {
  const instance = state.value.chain.find(item => item.instanceId === instanceId && item.builtin)
  if ((disposed && preview) || !instance) return
  if (!preview && await props.beforeAction() === false) {
    if (!disposed && hasInstance(instanceId) && instance.parameters) {
      const saved = JSON.parse(JSON.stringify(instance.parameters))
      await api.setBuiltinParameters({ instanceId, parameters: saved, preview: true }).catch(failure => {
        logger.warn('AudioEffectsSettings', '恢复上次保存的内置参数失败', { name: failure?.name, code: failure?.code })
      })
    }
    throw new Error('请先重试保存其他设置。')
  }
  if (!hasInstance(instanceId)) return
  const result = await api.setBuiltinParameters({ instanceId, parameters, preview })
  if (preview || disposed) return
  acceptState(result)
  return state.value.chain.find(item => item.instanceId === instanceId)?.parameters
}

watch(builtinInstance, instance => { if (!instance && builtinEditorId.value) closeBuiltinEditor(false) })

function startDrag(event, id) {
  if (locked.value || !hasInstance(id)) { event.preventDefault(); return }
  dragging = id
  if (event.dataTransfer) { event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', id) }
}
function hoverDrag(id) { if (dragging && !locked.value) dropTarget.value = id }
function endDrag() { dragging = null; dropTarget.value = null }
function dropAt(id) {
  const source = dragging
  endDrag()
  if (!source || source === id) return false
  return move(source, state.value.chain.findIndex(item => item.instanceId === id))
}
function editTempo(value) { tempoDraft.value = value; tempoDirty = true; tempoError.value = '' }
async function submitTempo(value) {
  const trackId = state.value.tempo.trackId
  if (!trackId) return false
  const accepted = await runAction('setTempoOverride', [{ trackId, bpm: value }], () => state.value.tempo.trackId === trackId, value == null ? '已恢复自动速度。' : '已更新这首歌曲的速度。')
  if (accepted && !disposed && state.value.tempo.trackId === trackId) {
    tempoDirty = false
    tempoDraft.value = Number.isFinite(state.value.tempo.manualBpm) ? String(state.value.tempo.manualBpm) : ''
    tempoError.value = ''
  }
  return accepted
}
function applyTempo() {
  const value = tempoDraft.value.trim() === '' ? NaN : Number(tempoDraft.value)
  if (!validTempo(value)) { tempoError.value = '请输入 20–400 之间的 BPM。'; return false }
  return submitTempo(value)
}
function scaleTempo(multiplier) {
  const value = knownTempo.value * multiplier
  return validTempo(value) ? submitTempo(formatNumber(value)) : false
}
const restoreTempo = () => submitTempo(null)

/** Cancellation remains available while a scanner request is still in flight. */
async function cancelScan() {
  if (disposed || !available || !state.value.scanning || cancelPending.value) return false
  cancelPending.value = true
  actionError.value = ''
  try {
    const result = await api.cancelScan()
    if (disposed) return false
    acceptState(result)
    if (pending.value === 'scan') { actionVersion++; pending.value = '' }
    actionError.value = ''
    failedAction = null
    return true
  } catch (error) {
    if (!disposed) { actionError.value = errorText(error); failedAction = cancelScan }
    logger.warn('AudioEffectsSettings', '取消插件扫描失败', { name: error?.name, code: error?.code })
    return false
  } finally { if (!disposed) cancelPending.value = false }
}
async function readStatus() {
  if (disposed || !available || readingStatus) return false
  readingStatus = true
  loading.value = true
  actionError.value = ''
  try {
    if (!unsubscribe) unsubscribe = api.onStatus(acceptState)
    acceptState(await api.getStatus())
    if (!disposed) failedAction = null
    return !disposed
  } catch (error) {
    if (!disposed) { actionError.value = errorText(error); failedAction = readStatus }
    logger.warn('AudioEffectsSettings', '读取音频效果状态失败', { name: error?.name, code: error?.code })
    return false
  } finally { readingStatus = false; if (!disposed) loading.value = false }
}
function retryAction() {
  if (state.value.configPending) return runAction('retrySave')
  return failedAction ? failedAction() : runAction('retry')
}
/** An editor save waits for ordinary preferences, never for the page leave guard itself. */
async function flushPending() {
  while (!disposed && pending.value && actionTask) await actionTask
  if (await builtinEditor.value?.flushPending?.() === false) return false
  return !uncommitted.value
}

function focusPending() {
  if (retryButton.value) retryButton.value.focus()
  else builtinEditor.value?.focus()
}
defineExpose({ flushPending, focusPending })
onMounted(readStatus)
onBeforeUnmount(() => { disposed = true; actionVersion++; endDrag(); unsubscribe?.(); unsubscribe = null })
</script>

<style scoped>
.audio-effects { container: audio-effects / inline-size; color: var(--color-text); min-width: 0; }
.audio-effects p, .effects-status, .builtin-add small, .effects-paths { color: var(--color-text-secondary); font-size: calc(var(--font-size-xs) - 1px); line-height: 1.75; overflow-wrap: anywhere; }
.audio-effects p { margin: 4px 0 0; }
.effects-heading, .section-heading, .effect-title, .effect-actions, .plugin-list li, .effects-status, .effects-buffer { display: flex; align-items: center; gap: 12px; }
.effects-heading, .section-heading, .plugin-list li, .effects-buffer { justify-content: space-between; }
.effects-heading { padding-top: 16px; }
.effects-heading > div, .effect-title > div, .plugin-list li > div { min-width: 0; }
.effects-heading > div { flex: 1; }
h3 { font-size: var(--font-size-sm); font-weight: 600; margin: 0; }
.effects-status { margin-top: 8px; gap: 4px 10px; flex-wrap: wrap; font-variant-numeric: tabular-nums; }
.status-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--color-text-tertiary); transition: background-color var(--ui-motion-normal); }
.is-running .status-dot { background: var(--color-primary); }
.is-error .status-dot { background: var(--color-error); }
.effects-controls { border: 0; padding: 0; margin: 0; min-width: 0; }
.effects-section { padding: 22px 0; border-top: 1px solid var(--color-border); }
.effects-buffer { gap: var(--spacing-lg); }
.effects-buffer :deep(.setting-select) { flex: none; }
.section-heading { margin-bottom: 12px; }
.effects-count { white-space: nowrap; font-size: calc(var(--font-size-xs) - 1px); color: var(--color-text-secondary); font-weight: 400; margin-left: 6px; font-variant-numeric: tabular-nums; }
.effects-chain, .plugin-list, .effects-paths { padding: 0; margin: 0; list-style: none; }
.effects-chain-wrap { padding-bottom: 20px; }
.effects-chain { position: relative; display: grid; gap: 8px; }
.effects-chain:not(:empty) { margin-top: 13px; }
.effect-card { display: flex; align-items: center; flex-wrap: wrap; gap: 10px; padding: 12px 14px; border: 1px solid var(--color-border); border-radius: var(--radius-lg); background: var(--color-background-light); transition: opacity var(--ui-motion-normal), border-color var(--ui-motion-normal), background-color var(--ui-motion-normal); }
.effect-card.is-bypassed { background: transparent; }
.effect-card.is-unavailable { border-color: color-mix(in srgb, var(--color-error) 45%, var(--color-border)); }
.effect-card.is-drag-target { border-color: var(--color-primary); background: color-mix(in srgb, var(--color-primary) 7%, var(--color-background-light)); }
.effect-title { flex: 1 1 145px; min-width: 0; }
.effect-title p { margin: 0; }
.effect-order { color: var(--color-text-secondary); font-size: var(--font-size-xs); font-variant-numeric: tabular-nums; }
.effect-title strong, .plugin-list strong, .builtin-add strong { font-size: calc(var(--font-size-sm) - 1px); font-weight: 550; overflow-wrap: anywhere; }
.effect-actions, .scan-actions, .tempo-controls { display: flex; flex-wrap: wrap; align-items: center; gap: 7px; }
.effect-actions label { display: flex; gap: 5px; align-items: center; font-size: var(--font-size-xs); padding: 5px; }
.audio-effects button:where(:not(.builtin-add)), .audio-effects input:where([type=number], [type=search]) { font: inherit; font-size: var(--font-size-xs); border: 1px solid var(--color-border); border-radius: var(--radius-md); padding: 8px 12px; color: var(--color-text); background: var(--color-background-light); }
.audio-effects button:not(.builtin-add) { cursor: pointer; border-radius: var(--radius-full); }
.audio-effects button:is(:hover:not(:disabled), [aria-expanded="true"]) { border-color: var(--color-primary); color: var(--color-primary); }
.audio-effects button:disabled { opacity: .45; cursor: default; }
.audio-effects input { accent-color: var(--color-primary); }
.audio-effects input[type=checkbox] { cursor: pointer; }
.effect-actions button { padding: 6px 10px; background: transparent; }
.audio-effects .effect-remove { margin-left: auto; border-color: transparent; color: var(--color-text-secondary); }
.audio-effects .effect-remove:hover:not(:disabled) { color: var(--color-error); border-color: var(--color-error); }
.audio-effects .plugin-search { width: min(220px, 52%); min-width: 0; }
.builtin-plugin-list { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; list-style: none; padding: 0; margin: 0; }
.builtin-add { display: grid; align-items: center; grid-template-columns: minmax(0, 1fr) auto; width: 100%; height: 100%; gap: 8px; text-align: left; padding: 14px 16px; color: var(--color-text); background: var(--color-background-light); border: 1px solid var(--color-border); border-radius: var(--radius-lg); cursor: pointer; }
.builtin-add svg { width: 30px; height: 24px; fill: none; stroke: var(--color-primary); stroke-width: 1.7; stroke-linecap: round; stroke-linejoin: round; }
.builtin-add .add-symbol { width: 15px; height: 15px; grid-area: 1 / 2; stroke: var(--color-text-secondary); transition: transform var(--ui-motion-normal), stroke var(--ui-motion-normal); }
.builtin-add:hover:enabled { background: color-mix(in srgb, var(--color-primary) 6%, var(--color-background-light)); }
.builtin-add:hover:enabled .add-symbol { stroke: var(--color-primary); transform: scale(1.12); }
.builtin-add span { grid-column: 1 / -1; }
.builtin-add small { display: block; margin-top: 3px; }
.plugin-list { max-height: 340px; overflow-y: auto; scrollbar-gutter: stable; }
.plugin-list li { padding: 12px 0; border-bottom: 1px solid var(--color-border); animation: effect-appear var(--ui-motion-normal) ease; }
.plugin-list button { flex: 0 0 auto; }
.effects-paths, .tempo-controls, .cancel-scan { margin-top: 12px; }
.effects-scan { margin-top: 16px; display: grid; gap: 8px; font-size: var(--font-size-xs); color: var(--color-text-secondary); }
.effects-scan progress { width: 100%; height: 5px; accent-color: var(--color-primary); }
.tempo-value { white-space: nowrap; font-size: var(--font-size-xl); font-weight: 550; font-variant-numeric: tabular-nums; }
.tempo-value small { font-size: var(--font-size-xs); color: var(--color-text-secondary); }
.tempo-controls input { width: 110px; }
.audio-effects .effects-empty { padding-top: 10px; }
.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
.effect-row-enter-active, .effect-row-leave-active, .effect-row-move { transition: transform .2s ease, opacity .2s ease; }
.effect-row-enter-from, .effect-row-leave-to { opacity: 0; transform: translateY(8px); } .effect-row-leave-active { position: absolute; width: 100%; box-sizing: border-box; }
.effects-feedback-enter-active, .effects-feedback-leave-active { transition: opacity .18s ease, transform .18s ease; }
.effects-feedback-enter-from, .effects-feedback-leave-to { opacity: 0; transform: translateY(5px); }
@keyframes effect-appear { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: none; } }
@container audio-effects (max-width: 480px) {
  .builtin-plugin-list { grid-template-columns: 1fr; gap: 7px; }
  .builtin-add { grid-template-columns: auto 1fr auto; padding: 10px 12px; gap: 14px; }
  .builtin-add span, .builtin-add .add-symbol { grid-area: auto; }
  .effect-card { padding: 12px; }
  .effect-actions { width: 100%; gap: 5px; }
  .effect-actions button { padding: 7px 9px; }
  .effects-buffer { flex-wrap: wrap; gap: 10px; }
}
</style>
