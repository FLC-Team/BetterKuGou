// 最先导入日志系统
import { logger } from './utils/logger.js'

import { createApp, h } from 'vue'
import './styles/index.css'
import App from './App.vue'
import { initSettings } from './stores/settingsStore.js'
import NotificationRoot from './components/common/NotificationRoot.vue'
import AppNotice from './components/common/AppNotice.vue'

const errorNames = new Set(['Error', 'TypeError', 'ReferenceError', 'SyntaxError', 'RangeError',
	'URIError', 'EvalError', 'AggregateError', 'DOMException', 'AbortError', 'InvalidStateError', 'QuotaExceededError'])
const lastErrorReport = new Map()
const errorListeners = window.electronAPI?.writeLog ? new AbortController() : null

/** 三类异常分别限频。只保留已知类型，去掉堆栈首行的异常正文后交由日志模块筛选应用内位置。 */
function reportRendererError(event, thrown) {
	if (!errorListeners || errorListeners.signal.aborted) return
	const now = performance.now()
	if (now - (lastErrorReport.get(event) ?? -Infinity) < 10000) return
	lastErrorReport.set(event, now)
	const error = new Error()
	error.stack = ''
	try {
		const name = thrown?.name
		if (errorNames.has(name)) error.name = name
		const stack = thrown?.stack
		if (typeof stack === 'string' && window.location?.href) {
			error.stack = stack.slice(0, 8000).replace(/^[^\n]*/, error.name)
		}
	} catch {
		// 任意拒绝值的属性访问也可能抛错，此时只记录类别。
	}
	logger.diagnostic('error', 'main', event, { error })
}

if (errorListeners) {
	const { signal } = errorListeners
	window.addEventListener('error', event => reportRendererError('window.error', event.error), { signal })
	window.addEventListener('unhandledrejection', event => reportRendererError('promise.rejected', event.reason), { signal })
}

async function readStartupFailure() {
	try { return await window.electronAPI?.getStartupFailure?.() ?? null }
	catch (error) {
		logger.warn('main', '读取启动状态失败，继续初始化', error)
		return null
	}
}

async function bootstrap() {
	let startupFailure = null
	try {
		startupFailure = await readStartupFailure()
		if (startupFailure) return
		// 设置读取与本地服务启动并行；App 挂载后的首批 API 请求不会抢在监听之前。
		const [settingsResult, backendResult] = await Promise.allSettled([
			initSettings(),
			window.electronAPI?.waitForBackend?.()
		])
		if (settingsResult.status === 'rejected') logger.error('main', '初始化设置失败', settingsResult.reason)
		if (backendResult.status === 'rejected' || backendResult.value === false) {
			// 端口持续冲突会在后端等待结束时才确定，先获取最终启动状态再挂载业务页面。
			startupFailure = await readStartupFailure()
			if (!startupFailure) logger.warn('main', '本地服务未就绪，仍打开界面以便重试', backendResult.reason)
		}
	} catch (err) {
		logger.error('main', '初始化设置失败', err)
	} finally {
		const app = createApp({
			// 保持 Vue 原有错误传播与开发环境提示，不因局部异常重载播放器。
			errorCaptured(error) { reportRendererError('vue.error', error) },
			unmounted() { errorListeners?.abort() },
			render: () => h(NotificationRoot, { startupFailure }, { default: () => h(App) })
		})
		app.component('AppNotice', AppNotice)
		app.mount('#app')
	}
}

void bootstrap()
