<script setup>
import { nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { FueConfigProvider, FueMessageProvider, zhCN } from '@fue/ui'
import fueStyles from '@fue/ui/style.css?inline'
import AppNotice from './AppNotice.vue'
import NotificationEvents from './NotificationEvents.vue'

defineProps({ startupFailure: { type: Object, default: null } })
const target = ref(null)
let host
let readyFrame
let disposed = false
let previousFocus
let noticeDrag = null
const closeSelector = '.fue-alert:not(.fue-alert-leave-active) .fue-alert__close:enabled'
const quitAfterStartupFailure = () => window.electronAPI?.quitAfterStartupFailure?.()
const startupLogsApi = window.electronAPI?.logs
const startupLogExportRevision = ref(0)
const startupFailureActions = [
  ...(typeof startupLogsApi?.export === 'function' ? [{ label: '导出当前日志', run: exportStartupLogs }] : []),
  { label: '退出程序', run: quitAfterStartupFailure }
]

/** 启动失败时复用主进程导出，失败后由 AppNotice 保留原操作供重试。 */
async function exportStartupLogs() {
  let status = 'failed'
  try {
    status = (await startupLogsApi.export('current'))?.status
  } catch {
    // IPC 失败也使用下面的统一提示，不把系统错误详情展示在启动界面。
  }
  if (disposed || status === 'canceled') return
  if (status === 'saved') {
    startupLogExportRevision.value++
    return
  }
  if (status === 'busy') throw new Error('已有日志导出正在进行。')
  if (status === 'unavailable') throw new Error('当前日志不可用。')
  throw new Error('日志导出失败，请重试。')
}

/** F8 进入最新通知，全屏业务确认期间优先保留弹窗焦点。 */
function focusNotifications(event) {
  if (event.key !== 'F8' || event.ctrlKey || event.altKey || event.metaKey) return
  if (event.target?.closest?.('dialog.app-dialog[open]')) return
  const notification = [...(host?.shadowRoot?.querySelectorAll('.fue-alert:not(.fue-alert-leave-active)') || [])].at(-1)
  if (!notification) return
  event.preventDefault()
  event.stopImmediatePropagation()
  if (document.activeElement !== host) previousFocus = document.activeElement
  notification.tabIndex = -1
  const item = notification.closest('.fue-message-item')
  const list = item?.parentElement
  // Use layout offsets so the horizontal enter transform cannot scroll the clipped X axis.
  if (list) {
    if (item.offsetTop < list.scrollTop) list.scrollTop = item.offsetTop
    else if (item.offsetTop + item.offsetHeight > list.scrollTop + list.clientHeight) list.scrollTop = item.offsetTop + item.offsetHeight - list.clientHeight
    list.scrollLeft = 0
  }
  notification.focus({ preventScroll: true })
}
/** An evicted library message skips close guards; disable its controls throughout the leave animation. */
function protectLeavingNotice(event) {
  if (!event.composedPath().some(node => node?.classList?.contains('fue-alert-leave-active') || node?.classList?.contains('fue-message-leave-active'))) return
  event.preventDefault()
  event.stopImmediatePropagation()
}

/** 在 Shadow DOM 内捕获气泡本身，保留 Fue 的悬停计时和按钮点击。 */
function startNoticeDrag(event) {
  // Electron 转发的鼠标事件可能没有 pointerType，触控和笔仍沿用原行为。
  if (noticeDrag || event.button !== 0 || (event.pointerType && event.pointerType !== 'mouse')) return
  const origin = event.composedPath()[0]
  if (origin.closest('button, a, input, select, textarea')) return
  const item = origin.closest('.fue-message-item:not(.fue-message-leave-active)')
  const close = item?.querySelector(closeSelector)
  if (!close) return

  event.preventDefault()
  item.setPointerCapture(event.pointerId)
  const listeners = new AbortController()
  // 最大化时从卡片右端起拖，也能在光标碰到屏幕边缘前达到阈值。
  const roomToRight = window.innerWidth - event.clientX
  noticeDrag = {
    item, close, listeners, pointerId: event.pointerId, startX: event.clientX, startY: event.clientY,
    threshold: Math.min(80, item.offsetWidth / 4, roomToRight * 0.8)
  }
  item.dataset.dragging = ''
  const options = { signal: listeners.signal }
  window.addEventListener('pointermove', moveNoticeDrag, options)
  window.addEventListener('pointerup', finishNoticeDrag, options)
  window.addEventListener('pointercancel', finishNoticeDrag, options)
  window.addEventListener('lostpointercapture', finishNoticeDrag, options)
  window.addEventListener('blur', finishNoticeDrag, options)
}

function moveNoticeDrag(event) {
  if (event.pointerId !== noticeDrag?.pointerId) return
  const { item, startX } = noticeDrag
  // 独立位移让进度条一起跟手，不覆盖 Fue 堆叠动画的 transform。
  item.style.translate = `${Math.max(0, event.clientX - startX)}px`
}

/** 只有向右拖够距离并松手才触发原关闭按钮，失焦、取消或通知替换时复位。 */
function finishNoticeDrag(event) {
  if (!noticeDrag || (event?.pointerId != null && event.pointerId !== noticeDrag.pointerId)) return
  const { item, close, listeners, pointerId, startX, startY, threshold } = noticeDrag
  noticeDrag = null
  listeners.abort()
  if (item.hasPointerCapture(pointerId)) item.releasePointerCapture(pointerId)
  const dx = event?.clientX - startX
  const dismiss = event?.type === 'pointerup' && dx >= threshold && dx > Math.abs(event.clientY - startY) &&
    item.isConnected && item.querySelector(closeSelector) === close
  delete item.dataset.dragging
  item.style.translate = dismiss ? 'calc(100% + 16px)' : ''
  if (dismiss) close.click()
}

function isolateNotificationKeys(event) {
  event.stopPropagation()
  if (event.key !== 'Escape') return
  event.preventDefault()
  const notice = event.composedPath().find(node => node?.classList?.contains('fue-alert'))
  // Use the library's guarded close control; required notices have no close control.
  notice?.querySelector('.fue-alert__close')?.click()
  if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true })
}
const themeOverrides = {
  common: {
    colorPrimary: 'var(--color-primary, #63e6be)', colorText: 'var(--color-text, #f2f3f7)',
    colorMuted: 'var(--color-text-secondary, #9299a8)', colorBorder: 'var(--color-border, #2b303b)',
    colorSurface: 'var(--color-background-light, #15171d)', colorSurfaceSoft: 'var(--color-background-lighter, #1e2129)',
    colorDanger: 'var(--color-error, #ff6b74)', colorSuccess: 'var(--color-success, #63e6be)',
    colorWarning: 'var(--color-warning, #f4bf75)', fontFamily: 'var(--font-family, system-ui, sans-serif)',
    shadow: 'var(--shadow-lg, 0 12px 40px #0003)'
  }
}
/** Isolate Fue's real styles from advanced theme CSS so errors and recovery always remain reachable. */
onMounted(async () => {
  host = document.createElement('div')
  host.setAttribute('data-bk-theme-safety', '')
  host.setAttribute('data-bk-notifications', '')
  host.style.cssText = 'all:initial!important;position:fixed!important;inset:0!important;z-index:2147483647!important;display:block!important;visibility:visible!important;opacity:1!important;pointer-events:none!important;transform:none!important;overflow:clip!important;'
  const shadow = host.attachShadow({ mode: 'open' })
  const style = document.createElement('style')
  // Retain Fue Message/Alert transitions and countdown. Clip their horizontal travel and
  // keep long stacks scrollable without displaying a native scrollbar during removal.
  style.textContent = fueStyles + `
    .notification-config .fue-message-list{right:20px;bottom:110px;width:min(380px,calc(100vw - 32px));max-height:calc(100dvh - 150px);overflow-x:hidden;overflow-y:auto;scrollbar-width:none;padding:4px;box-sizing:border-box}
    .fue-message-list::-webkit-scrollbar{display:none}
    .fue-message-item{flex-shrink:0;-webkit-app-region:no-drag}
    .fue-alert--closable{cursor:grab}
    .fue-message-item[data-dragging] .fue-alert{cursor:grabbing}
    @media(prefers-reduced-motion:no-preference){:where(.fue-message-item:not([data-dragging])){transition:translate .2s cubic-bezier(.2,.8,.25,1)}}
    .bk-notice-actions{display:flex;flex-wrap:wrap;gap:8px;margin-top:10px}
    .fue-alert .bk-notice-actions button{width:auto;height:auto;font-size:12px}
    .fue-alert-leave-active,.fue-message-leave-active{pointer-events:none}
    :host-context(html[data-bk-default-cursor]) *, :host-context(html[data-bk-default-cursor]) *::before, :host-context(html[data-bk-default-cursor]) *::after{cursor:default!important}
    .fue-alert:focus-visible{outline:2px solid var(--fue-color-primary,#63e6be);outline-offset:-2px}
    @media(max-height:400px){.notification-config .fue-message-list{bottom:16px;max-height:calc(100dvh - 56px)}}`
  const container = document.createElement('div')
  container.setAttribute('aria-label', '消息通知')
  shadow.append(style, container)
  document.body.append(host)
  host.addEventListener('keydown', isolateNotificationKeys)
  host.addEventListener('keydown', protectLeavingNotice, true)
  host.addEventListener('click', protectLeavingNotice, true)
  host.addEventListener('pointerdown', startNoticeDrag)
  document.addEventListener('keydown', focusNotifications, true)
  target.value = container
  await nextTick()
  if (!disposed) readyFrame = requestAnimationFrame(() => window.electronAPI?.notifyReady?.())
})
onBeforeUnmount(() => {
  disposed = true
  finishNoticeDrag()
  cancelAnimationFrame(readyFrame)
  document.removeEventListener('keydown', focusNotifications, true)
  host?.removeEventListener('keydown', isolateNotificationKeys)
  host?.removeEventListener('keydown', protectLeavingNotice, true)
  host?.removeEventListener('click', protectLeavingNotice, true)
  host?.removeEventListener('pointerdown', startNoticeDrag)
  host?.remove()
})
</script>

<template>
  <Teleport v-if="target" :to="target">
  <FueConfigProvider class="notification-config" :locale="zhCN" :theme-overrides="themeOverrides">
    <FueMessageProvider :to="false" :max="20">
      <NotificationEvents />
      <template v-if="startupFailure">
        <AppNotice :message="startupFailure.message" :title="startupFailure.title || '启动失败'" type="error" :closable="false" :actions="startupFailureActions" />
        <AppNotice :message="startupLogExportRevision ? '日志已导出。' : ''" :revision="startupLogExportRevision" type="success" />
      </template>
      <Teleport v-else to="#app"><slot /></Teleport>
    </FueMessageProvider>
  </FueConfigProvider>
  </Teleport>
</template>

<style scoped>
.notification-config { display: contents; color: inherit; font: inherit; }
</style>
