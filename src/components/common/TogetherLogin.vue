<template>
  <button type="button" class="together-login" aria-haspopup="dialog" :disabled="disabled" @click="authorize">概念版扫码授权</button>
  <AppNotice :message="notice" :type="noticeType" title="一起听" />
  <Teleport to="body">
    <dialog ref="surface" class="app-dialog together-qr" aria-labelledby="together-login-title" data-bk-theme-safety
      @cancel.prevent="close" @keydown.stop @keydown.tab.prevent>
      <h2 id="together-login-title">授权一起听</h2>
      <p>请用酷狗概念版登录同一账号后扫码。授权仅在本次使用期间有效。</p>
      <div class="qr-image">
        <img v-if="image" :src="image" alt="一起听授权二维码" draggable="false" />
        <span v-else class="qr-spinner" aria-hidden="true"></span>
      </div>
      <p role="status">{{ !image ? '正在生成二维码…' : scanned ? '请在手机上确认授权' : '等待扫码' }}</p>
      <button type="button" class="together-login" autofocus @click="close">取消</button>
    </dialog>
  </Teleport>
</template>

<script setup>
import { ref, onBeforeUnmount, onDeactivated } from 'vue'
import { startTogetherLogin } from '../../api/listenTogether.js'

const props = defineProps({ disabled: Boolean })
const emit = defineEmits(['authorized'])
const surface = ref(null)
const image = ref('')
const scanned = ref(false)
const notice = ref('')
const noticeType = ref('info')
let pending
let timer
let deadline

/** 同步结束轮询，防止离开大厅后迟到的扫码结果改变授权状态。 */
function close() {
  clearTimeout(timer)
  clearTimeout(deadline)
  pending?.abort()
  pending = null
  surface.value?.close()
  image.value = ''
  scanned.value = false
}

function finish(message, type) {
  close()
  noticeType.value = type
  notice.value = message
}

/** 扫码查询串行进行，关闭、超时或失活都中止当前请求。 */
async function authorize() {
  if (pending || props.disabled) return
  notice.value = ''
  pending = new AbortController()
  const { signal } = pending
  const expired = () => finish('二维码已过期，请重新扫码授权', 'warning')
  const failed = error => {
    if (signal.aborted) return
    if (error?.code === 'ERR_CANCELED') close()
    else finish(error?.message || '授权失败，请重新扫码', 'error')
  }
  try {
    surface.value.showModal()
    deadline = setTimeout(expired, 180000)
    const qr = await startTogetherLogin({ signal })
    if (signal.aborted) return
    image.value = qr.image
    const poll = async () => {
      try {
        const state = await qr.poll()
        if (signal.aborted) return
        if (state === 'expired') return expired()
        if (state === 'authorized') {
          finish('已授权一起听', 'success')
          emit('authorized')
          return
        }
        scanned.value = state === 'scanned'
        timer = setTimeout(poll, 2000)
      } catch (error) { failed(error) }
    }
    timer = setTimeout(poll, 2000)
  } catch (error) { failed(error) }
}

onBeforeUnmount(close)
onDeactivated(close)
</script>

<style scoped>
.together-login {
  min-height: 36px;
  padding: 8px 16px;
  border-radius: 50px;
  border: 1px solid var(--color-border);
  background: transparent;
  color: var(--color-text);
  font-size: var(--font-size-xs);
  white-space: nowrap;
  transition: color var(--transition-fast), border-color var(--transition-fast);
}
.together-login:hover, .together-login:focus-visible { color: var(--color-primary); border-color: currentColor; }
.together-qr {
  width: min(354px, calc(100vw - 32px));
  max-height: calc(100dvh - 32px);
  margin: auto;
  padding: 28px;
  border: 1px solid var(--color-border);
  border-radius: 22px;
  background: var(--color-background-light);
  color: var(--color-text);
  text-align: center;
  box-shadow: 0 26px 90px #0005;
  -webkit-app-region: no-drag;
}
.together-qr::backdrop { background: #0006; backdrop-filter: blur(6px); }
.together-qr h2 { font-size: var(--font-size-lg); }
.together-qr p { color: var(--color-text-secondary); font-size: var(--font-size-xs); line-height: 1.7; margin: 12px 0 16px; }
.qr-image { width: min(100%, 200px); aspect-ratio: 1; margin: auto; display: grid; place-items: center; }
.qr-image img { width: 100%; border-radius: var(--radius-md); image-rendering: pixelated; }
.qr-spinner { width: 24px; height: 24px; border: 2px solid var(--color-primary); border-right-color: transparent; border-radius: 50%; }
@media (prefers-reduced-motion: no-preference) {
  .together-qr { opacity: 0; translate: 0 8px; transition: opacity .18s, translate .18s, display .18s allow-discrete, overlay .18s allow-discrete; }
  .together-qr[open] { opacity: 1; translate: 0; }
  @starting-style { .together-qr[open] { opacity: 0; translate: 0 8px; } }
  .qr-spinner { animation: together-spin .8s linear infinite; }
}
@keyframes together-spin { to { transform: rotate(1turn); } }
</style>
