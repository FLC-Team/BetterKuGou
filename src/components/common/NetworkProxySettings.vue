<template>
  <div class="network-proxy-settings">
    <fieldset class="proxy-modes" :disabled="!bridge || Boolean(operation)">
      <legend data-settings-search="连接方式">连接方式</legend>
      <div class="proxy-mode-grid">
        <label v-for="option in modeOptions" :key="option.value" class="proxy-mode" :for="'network-proxy-' + option.value" :data-settings-search="option.label">
          <input :id="'network-proxy-' + option.value" type="radio" name="network-proxy-mode" :value="option.value"
            :checked="mode === option.value" :aria-labelledby="'network-proxy-' + option.value + '-label'"
            :aria-describedby="'network-proxy-' + option.value + '-help'" @change="selectMode(option.value)">
          <strong :id="'network-proxy-' + option.value + '-label'">{{ option.label }}</strong>
          <span :id="'network-proxy-' + option.value + '-help'">{{ option.description }}</span>
        </label>
      </div>
    </fieldset>
    <p v-if="!bridge" class="proxy-help">请在 BetterKuGou 桌面客户端修改代理设置。</p>
    <form v-if="mode === 'custom' && bridge" class="proxy-server" novalidate @submit.prevent="saveServer">
      <label for="network-proxy-server">代理服务器</label>
      <div class="proxy-server-controls">
        <input id="network-proxy-server" ref="serverInput" v-model.trim="server" type="url" maxlength="512"
          placeholder="http://127.0.0.1:7890" :disabled="Boolean(operation)" :aria-invalid="Boolean(serverError)"
          :aria-describedby="serverError ? 'network-proxy-server-error' : 'network-proxy-server-help'"
          autocomplete="off" spellcheck="false" @input="serverError = ''">
        <button class="proxy-button proxy-button--primary" type="submit" :disabled="!needsServerApply || Boolean(operation)">
          {{ operation === 'apply' ? '应用中…' : routeError?.action === 'apply' ? '重试应用' : '应用代理' }}
        </button>
      </div>
      <p v-if="serverError" id="network-proxy-server-error" class="proxy-error" role="status">{{ serverError }}</p>
      <p v-else id="network-proxy-server-help" class="proxy-help">支持 HTTP 或 HTTPS，填写地址和端口后应用。</p>
    </form>
    <section v-if="bridge" class="proxy-status" aria-labelledby="network-proxy-status-heading">
      <div class="proxy-status-heading">
        <h3 id="network-proxy-status-heading">当前线路</h3>
        <button class="proxy-button" type="button" :disabled="Boolean(operation) || (mode === 'custom' && needsServerApply)"
          @click="runAction(retryModeApply ? 'apply' : 'detect')">
          {{ operation === 'detect' ? '检测中…' : retryModeApply ? '重试应用' : mode === 'custom' ? '测试代理连接' : '检测线路' }}
        </button>
      </div>
      <div aria-live="polite" :aria-busy="Boolean(operation)">
        <dl v-if="state" class="proxy-route-grid">
          <div v-for="route in routeItems" :key="route.key" class="proxy-route">
            <dt>{{ route.label }}</dt>
            <dd>
              <strong>{{ routeLabel(state[route.key]) }}</strong>
              <span v-if="exitRegion(route.key)">出口 {{ exitRegion(route.key) }}</span>
            </dd>
          </div>
        </dl>
        <p v-if="operation" class="proxy-help proxy-feedback">{{ operation === 'apply' ? '正在应用代理设置…' : '正在检测线路…' }}</p>
        <p v-else-if="routeError" class="proxy-error proxy-feedback">{{ routeError.message }}</p>
        <p v-else-if="!state" class="proxy-help proxy-feedback">等待读取线路状态…</p>
        <p v-else-if="state.proxyConnection === 'unknown'" class="proxy-error proxy-feedback">代理未能访问出口检测服务。请检查地址和连接。</p>
        <p v-else-if="state.proxyConnection === 'reachable'" class="proxy-help proxy-feedback">代理可以访问出口检测服务。</p>
        <p v-else-if="checkedRoutes" class="proxy-help proxy-feedback">线路状态已更新。</p>
      </div>
    </section>
  </div>
</template>

<script setup>
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'

const props = defineProps({
  modelValue: { type: Object, default: () => ({ mode: 'auto', server: '' }) },
  active: { type: Boolean, default: true },
  beforeAction: { type: Function, required: true }
})
const emit = defineEmits(['update:modelValue'])
const bridge = window.electronAPI?.networkProxy
const modeOptions = [
  { value: 'auto', label: '自动判断', description: '根据出口地区分别为酷狗和应用更新选路。' },
  { value: 'direct', label: '直接连接', description: '酷狗和应用更新均使用直连。' },
  { value: 'system', label: '跟随系统代理', description: '使用操作系统的代理配置。' },
  { value: 'custom', label: '自定义代理', description: '使用指定的 HTTP 或 HTTPS 代理服务器。' }
]
const routeItems = [{ key: 'music', label: '酷狗服务与媒体' }, { key: 'updates', label: '应用更新' }]
const regionNames = new Intl.DisplayNames('zh-CN', { type: 'region', fallback: 'none' })
const mode = ref(props.modelValue.mode)
const server = ref(props.modelValue.server)
const serverInput = ref(null)
const state = ref(null)
const serverError = ref('')
const routeError = ref(null)
const operation = ref('')
const checkedRoutes = ref(false)
const needsServerApply = computed(() => props.modelValue.mode !== 'custom' ||
  server.value !== props.modelValue.server || routeError.value?.action === 'apply')
const retryModeApply = computed(() => mode.value !== 'custom' && routeError.value?.action === 'apply')
let requestId = 0

watch([() => props.modelValue.mode, () => props.modelValue.server], ([savedMode, savedServer]) => {
  mode.value = savedMode
  server.value = savedServer
  serverError.value = ''
  checkedRoutes.value = false
})

function routeLabel(value) {
  return { direct: '直连', system: '系统代理', custom: '自定义代理' }[value] || '待检测'
}

function exitRegion(key) {
  const route = state.value[key]
  const code = route === 'direct' ? state.value.directCountry : route === 'custom' ? state.value.proxyCountry :
    key === 'music' ? state.value.musicProxyCountry : state.value.updatesProxyCountry
  if (!/^[A-Z]{2}$/.test(code || '')) return ''
  return code === 'CN' ? '中国大陆' : regionNames.of(code) || code
}

/** Defer a custom address until the user applies it. The other choices use the parent save queue. */
async function selectMode(value) {
  const retry = routeError.value?.action === 'apply'
  mode.value = value
  serverError.value = ''
  routeError.value = null
  if (value === 'custom') return
  if (value === props.modelValue.mode && !retry) return
  emit('update:modelValue', { ...props.modelValue, mode: value })
  await nextTick()
  await runAction('apply')
}

async function saveServer() {
  if (!needsServerApply.value || operation.value) return
  try {
    const address = server.value.trim()
    const url = new URL(address)
    if (!/^https?:\/\//i.test(address) || /[\s\\?#]/u.test(address) || url.username || url.password || url.pathname !== '/') throw new Error()
    server.value = url.origin
  } catch {
    serverError.value = '请输入有效的代理地址，例如 http://127.0.0.1:7890。'
    serverInput.value?.focus()
    return
  }
  serverError.value = ''
  emit('update:modelValue', { mode: 'custom', server: server.value })
  await nextTick()
  await runAction('apply')
}

/** Electron IPC may only preserve the error message. Never display raw proxy errors. */
function routeErrorMessage(error, fallback) {
  const unsupported = '当前系统代理线路不支持酷狗服务与媒体，请启用 HTTP/HTTPS 代理，或选择直连、自定义代理。'
  return error?.code === 'UNSUPPORTED_MUSIC_PROXY' || error?.message?.endsWith(unsupported) ? unsupported : fallback
}

async function runAction(action) {
  if (!bridge || operation.value) return
  const request = ++requestId
  operation.value = action
  routeError.value = null
  try {
    if (!await props.beforeAction()) {
      if (request === requestId) routeError.value = { action: 'apply', message: '代理设置保存失败，可以重试。' }
      return
    }
    if (request !== requestId) return
    const next = await bridge.refresh(action === 'detect')
    if (!next) throw new Error('代理服务尚未就绪。')
    if (request === requestId) {
      state.value = next
      checkedRoutes.value = action === 'detect'
    }
  } catch (error) {
    if (request === requestId) {
      const fallback = action === 'apply' ? '未能应用代理设置，请重试。' : '线路检测失败，请重试。'
      routeError.value = { action, message: routeErrorMessage(error, fallback) }
    }
  } finally {
    if (request === requestId) operation.value = ''
  }
}

/** Settings keeps hidden panels mounted. Read a fresh snapshot whenever this panel opens. */
watch(() => props.active, async active => {
  if (!active || !bridge || operation.value) return
  const request = ++requestId
  try {
    const next = await bridge.getState()
    if (request !== requestId || !props.active) return
    if (!next) throw new Error('代理服务尚未就绪。')
    state.value = next
    if (routeError.value?.action === 'read') routeError.value = null
  } catch (error) {
    if (request === requestId && props.active && !routeError.value) {
      routeError.value = { action: 'read', message: routeErrorMessage(error, '暂时无法读取线路状态。') }
    }
  }
}, { immediate: true })
onBeforeUnmount(() => { requestId++ })
</script>

<style scoped>
.network-proxy-settings { container-type: inline-size; display: grid; gap: 24px; padding-top: 19px; min-width: 0; }
.proxy-modes { display: grid; min-width: 0; border: 0; }
.proxy-modes legend, .proxy-server > label, .proxy-status h3 { font-size: var(--font-size-sm); font-weight: 600; }
.proxy-mode-grid, .proxy-route-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
.proxy-mode-grid { margin-top: 10px; }
.proxy-mode {
  display: grid; grid-template-columns: auto minmax(0, 1fr); align-content: start; align-items: center;
  gap: 3px 10px; min-width: 0; padding: 13px 14px; cursor: pointer;
  border: 1px solid var(--color-border); border-radius: var(--radius-md); background: var(--color-background-light);
}
.proxy-mode input { width: 16px; height: 16px; accent-color: var(--color-primary); cursor: inherit; }
.proxy-mode strong, .proxy-route dd strong { font-size: var(--font-size-sm); font-weight: 550; }
.proxy-mode span { grid-column: 2; }
.proxy-mode span, .proxy-route dt, .proxy-route dd span, .proxy-help, .proxy-error {
  font-size: var(--font-size-xs); line-height: 1.6; color: var(--color-text-secondary); overflow-wrap: anywhere;
}
.proxy-mode:has(input:checked) { border-color: var(--color-primary); background: color-mix(in srgb, var(--color-primary) 7%, var(--color-background-light)); }
.proxy-mode:hover:not(:has(input:disabled)) { border-color: var(--color-primary); }
.proxy-mode:has(input:focus-visible), .proxy-button:focus-visible, .proxy-server input:focus-visible {
  outline: 2px solid var(--color-primary); outline-offset: 2px;
}
.proxy-mode:has(input:disabled), .proxy-button:disabled { cursor: default; opacity: .56; }
.proxy-server, .proxy-status {
  min-width: 0; padding: 15px; border: 1px solid var(--color-border); border-radius: var(--radius-md); background: var(--color-background-light);
}
.proxy-server { display: grid; gap: 8px; }
.proxy-server-controls { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 8px; }
.proxy-server input {
  min-width: 0; width: 100%; padding: 8px 11px; border: 1px solid var(--color-border); border-radius: var(--radius-sm);
  background: var(--color-background); color: var(--color-text); font-size: var(--font-size-xs);
}
.proxy-server input[aria-invalid='true'] { border-color: var(--color-error); }
.proxy-button {
  min-height: 36px; padding: 7px 14px; border: 1px solid var(--color-border); border-radius: var(--radius-sm);
  background: var(--color-background-lighter); color: var(--color-text); font-size: var(--font-size-xs);
}
.proxy-button:hover:not(:disabled) { border-color: var(--color-primary); }
.proxy-button--primary { background: var(--color-primary-fill, var(--color-primary)); color: var(--color-on-primary); border-color: transparent; }
.proxy-status-heading { display: flex; flex-wrap: wrap; gap: 8px 12px; justify-content: space-between; align-items: center; margin-bottom: 12px; }
.proxy-route { min-width: 0; padding: 10px 12px; border-radius: var(--radius-sm); background: var(--color-background); }
.proxy-route dd { display: flex; align-items: baseline; gap: 2px 8px; flex-wrap: wrap; margin-top: 3px; }
.proxy-status .proxy-feedback { margin-top: 10px; }
.proxy-error { color: var(--color-error); }
@container (max-width: 430px) {
  .proxy-mode-grid, .proxy-route-grid { grid-template-columns: minmax(0, 1fr); }
}
@container (max-width: 300px) {
  .proxy-server-controls { grid-template-columns: minmax(0, 1fr); }
  .proxy-server-controls .proxy-button { justify-self: start; }
}
</style>
