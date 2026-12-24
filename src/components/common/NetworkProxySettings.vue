<template>
  <div class="network-proxy-settings">
    <div class="setting-item">
      <div class="setting-info"><label class="setting-label" for="network-proxy-mode">连接方式</label><p class="setting-desc" id="network-proxy-mode-desc">自动模式检测出口是否在中国大陆，为酷狗和应用更新分别选择线路。</p></div>
      <AnimatedSelect id="network-proxy-mode" class="setting-select" :model-value="mode" label="连接方式" :options="modeOptions" :disabled="!bridge || refreshing" aria-describedby="network-proxy-mode-desc" @update:model-value="selectMode" />
    </div>
    <form v-if="mode === 'custom'" class="setting-item setting-item--column" @submit.prevent="saveServer">
      <label class="setting-label" for="network-proxy-server">代理服务器</label>
      <input id="network-proxy-server" v-model.trim="server" type="url" maxlength="512" placeholder="http://127.0.0.1:7890" :disabled="refreshing" aria-describedby="network-proxy-server-desc" spellcheck="false">
      <p class="setting-desc" id="network-proxy-server-desc">支持 HTTP 和 HTTPS 代理服务器地址。</p>
      <button class="outline-btn" type="submit" :disabled="!server || refreshing">保存代理服务器</button>
    </form>
    <div v-if="bridge" class="setting-item">
      <div class="setting-info">
        <p v-if="state" class="setting-desc" aria-live="polite">酷狗服务与媒体 {{ routeLabel(state.music) }} · 应用更新 {{ routeLabel(state.updates) }}<template v-if="state.directCountry || state.proxyCountry"> · 出口地区 {{ countryLabel(state) }}</template></p>
        <p v-if="state?.proxyConnection === 'unknown'" class="setting-desc" aria-live="polite">代理服务器未能访问出口检测服务，请检查地址与连接。</p>
        <p v-if="error" class="setting-desc" aria-live="polite">{{ error }}</p>
      </div>
      <button class="outline-btn" type="button" :disabled="refreshing || (mode === 'custom' && (modelValue.mode !== 'custom' || server !== modelValue.server))" @click="refresh(true)">{{ refreshing ? '检测中…' : '重新检测' }}</button>
    </div>
  </div>
</template>

<script setup>
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import AnimatedSelect from './AnimatedSelect.vue'

const props = defineProps({
  modelValue: { type: Object, default: () => ({ mode: 'auto', server: '' }) },
  beforeAction: { type: Function, required: true }
})
const emit = defineEmits(['update:modelValue'])
const bridge = window.electronAPI?.networkProxy
const modeOptions = [{ value: 'auto', label: '自动判断' }, { value: 'direct', label: '不使用代理' },
  { value: 'system', label: '使用系统代理' }, { value: 'custom', label: '使用自定义代理' }]
const mode = ref(props.modelValue.mode)
const server = ref(props.modelValue.server)
const state = ref(null)
const error = ref('')
const refreshing = ref(false)
let disposed = false
let statusGeneration = 0

watch(() => props.modelValue, value => {
  mode.value = value.mode
  server.value = value.server
})

function routeLabel(value) {
  return { direct: '直连', system: '遵循系统', custom: '自定义代理' }[value] || '待检测'
}

function countryLabel(value) {
  const label = code => code === 'CN' ? '中国大陆' : code || '未知'
  return `直连 ${label(value.directCountry)}、代理 ${label(value.proxyCountry)}`
}

function selectMode(value) {
  error.value = ''
  mode.value = value
  if (value === 'custom') return
  emit('update:modelValue', { ...props.modelValue, mode: value })
  void nextTick(refresh)
}

function saveServer() {
  try {
    const url = new URL(server.value)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error()
    server.value = url.origin
    emit('update:modelValue', { mode: 'custom', server: url.origin })
    void nextTick(refresh)
  } catch { error.value = '请输入 HTTP 或 HTTPS 代理服务器地址，例如 http://127.0.0.1:7890。' }
}

async function refresh(testServer = false) {
  if (!bridge || refreshing.value || disposed) return
  const generation = ++statusGeneration
  refreshing.value = true
  error.value = ''
  try {
    if (!await props.beforeAction()) throw new Error('保存代理设置失败，请重试。')
    const next = await bridge.refresh(testServer)
    if (!next) throw new Error('代理服务尚未就绪。')
    if (!disposed && generation === statusGeneration) state.value = next
  } catch (problem) {
    if (!disposed && generation === statusGeneration) error.value = problem.message || '检测代理线路失败，请重试。'
  } finally { if (!disposed && generation === statusGeneration) refreshing.value = false }
}

onMounted(async () => {
  const generation = statusGeneration
  try {
    const next = await bridge?.getState()
    if (!disposed && generation === statusGeneration) state.value = next
  } catch (problem) { if (!disposed) error.value = problem.message }
})
onBeforeUnmount(() => { disposed = true })
</script>

<style scoped>
input[type='url'] {
  width: min(100%, 390px);
  padding: .55rem .7rem;
  border: 1px solid var(--color-border);
  border-radius: .45rem;
  background: var(--color-background-light);
  color: var(--color-text);
  font: inherit;
}
</style>
