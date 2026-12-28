const logger = require('../logger')
const fs = require('fs')
const http = require('http')
const path = require('path')
const { spawn } = require('child_process')
const { app, utilityProcess } = require('electron')

const BACKEND_PORT = 6500
const STARTUP_TIMEOUT = 10_000
const HEALTH_RETRY_DELAY = 100
const STOP_TIMEOUT = 5000

/** 只转交当前 API 子进程的固定路由和类型化诊断字段，不转发请求、凭证或设备标识。 */
function recordBackendDiagnostic(message) {
  const { level, route, status, code, elapsedMs } = message
  if (typeof route !== 'string' || route.length > 96 || !/^\/[a-z][a-z0-9_-]*(?:\/[a-z][a-z0-9_-]*)*$/.test(route)) return
  if (message.event === 'auth.check') {
    const { source, deviceChanged, result } = message
    if (!Number.isSafeInteger(code) || code < 0 || code > 99_999_999 || typeof deviceChanged !== 'boolean' ||
        !['renderer', 'preload', 'cache', 'download'].includes(source) ||
        !['pending', 'valid', 'expired', 'unknown', 'challenge'].includes(result)) return
    logger.diagnostic('backend', result === 'valid' ? 'info' : 'warn', 'kugou-api', 'auth.check',
      { route, code, source, deviceChanged, result })
    return
  }
  if (message.event != null && message.event !== 'request.failed') return
  if (!['warn', 'error'].includes(level) || !Number.isInteger(status) || status < 400 || status > 599 ||
      !Number.isSafeInteger(elapsedMs) || elapsedMs < 0 || elapsedMs > 3_600_000) return

  const fields = { route, status, elapsedMs }
  if ((Number.isSafeInteger(code) && Math.abs(code) <= 99_999_999) ||
      (typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,47}$/.test(code))) fields.code = code
  logger.diagnostic('backend', level, 'kugou-api', 'request.failed', fields)
}

/** 管理单个本地 API 进程，启动、健康检查和停止共享同一生命周期。 */
function createBackendService({
  isDev,
  developmentRoot,
  resourcesPath,
  onProgress = () => {},
  onStatus = () => {},
  isQuitting = () => false
}) {
  let backendProcess = null
  let listeningProcess = null
  let startupTimer = null
  let healthTimer = null
  let healthRequest = null
  let stopPromise = null
  let readinessPromise = Promise.resolve(false)
  let resolveReadiness = null
  let lastStartupError = null
  let proxyServer = null
  let proxyModules = null

  function resolveBackend() {
    const directory = isDev
      ? path.join(developmentRoot, 'KuGouMusicApi')
      : path.join(resourcesPath, 'backend')

    return {
      directory,
      entry: path.join(directory, 'app.js')
    }
  }

  function cancelHealthCheck() {
    if (healthTimer) clearTimeout(healthTimer)
    healthTimer = null
    if (healthRequest) {
      const request = healthRequest
      healthRequest = null
      request.destroy()
    }
  }

  function clearTimers() {
    if (startupTimer) clearTimeout(startupTimer)
    startupTimer = null
    cancelHealthCheck()
  }

  /** 同一次启动共享结果；终止时解除等待并释放探测，避免渲染入口悬挂。 */
  function completeReadiness(ready) {
    const resolve = resolveReadiness
    resolveReadiness = null
    clearTimers()
    if (resolve) resolve(ready)
    else readinessPromise = Promise.resolve(ready)
  }

  function waitUntilReady() {
    return backendProcess && !stopPromise ? readinessPromise : Promise.resolve(false)
  }

  /** 只有当前子进程确认已绑定端口后才探测 HTTP，避免将旧监听者误判为就绪。 */
  function checkHealth() {
    if (!backendProcess || listeningProcess !== backendProcess || stopPromise) return
    const processToCheck = backendProcess
    cancelHealthCheck()
    logger.trace('backendService', '🔍 测试后端连接...')

    let request = null
    const handleFailure = (error) => {
      if (backendProcess !== processToCheck || stopPromise || (request && healthRequest !== request)) return
      healthRequest = null
      request?.destroy()
      if (resolveReadiness) {
        lastStartupError = error
        healthTimer = setTimeout(() => {
          healthTimer = null
          if (backendProcess === processToCheck && !stopPromise) checkHealth()
        }, HEALTH_RETRY_DELAY)
      } else {
        completeReadiness(false)
        logger.error('backendService', '❌ 后端连接测试失败:', error)
        onStatus({ status: 'disconnected', error: error.message })
      }
    }

    try {
      request = http.request({
        hostname: 'localhost',
        port: BACKEND_PORT,
        path: '/',
        method: 'GET',
        timeout: 5000
      }, (response) => {
        response.resume()
        if (healthRequest !== request || backendProcess !== processToCheck || stopPromise) return
        if (typeof response.statusCode !== 'number' || response.statusCode < 200 || response.statusCode >= 300) {
          handleFailure(new Error(`Backend HTTP ${response.statusCode}`))
          return
        }
        if (resolveReadiness) logger.diagnostic('backend', 'info', 'kugou-api', 'backend.started', { status: response.statusCode })
        completeReadiness(true)
        logger.trace('backendService', '✅ 后端连接测试成功，状态码:', response.statusCode)
        onProgress(70, '后端服务就绪', 'backend')
        onStatus({ status: 'connected', port: BACKEND_PORT })
      })
      healthRequest = request

      request.on('error', handleFailure)

      request.on('timeout', () => {
        request.destroy(new Error('Backend health check timed out'))
      })
      request.once('close', () => {
        if (healthRequest === request) healthRequest = null
      })

      request.end()
    } catch (error) {
      handleFailure(error)
    }
  }

  function start() {
    if (stopPromise) return backendProcess
    if (backendProcess) return backendProcess
    clearTimers()
    lastStartupError = null
    readinessPromise = new Promise(resolve => { resolveReadiness = resolve })

    onProgress(10, '正在启动后端服务...', 'backend')
    const { directory, entry } = resolveBackend()

    logger.trace('backendService', '🚀 启动后端服务器...')
    logger.trace('backendService', '🔧 环境:', isDev ? '开发环境' : '生产环境')

    if (!fs.existsSync(entry) || !fs.existsSync(directory)) {
      const error = new Error(`后端文件不存在: ${entry}`)
      logger.diagnostic('backend', 'error', 'kugou-api', 'backend.startup-failed', { code: 'ENOENT' })
      onProgress(30, '后端启动失败', 'backend')
      onStatus({ status: 'error', error: error.message })
      completeReadiness(false)
      return null
    }

    const env = { ...process.env, PORT: String(BACKEND_PORT), HOST: 'localhost', BK_BACKEND_PARENT_PID: String(process.pid) }
    if (proxyServer !== null) env.BK_BACKEND_PROXY = proxyServer
    if (proxyModules) {
      env.BK_HTTP_PROXY_AGENT = proxyModules.http
      env.BK_HTTPS_PROXY_AGENT = proxyModules.https
    }
    let launchedProcess
    try {
      // 服务在 app 就绪前构造，启动时再解析当前应用的数据目录。
      const userData = app?.getPath?.('userData')
      if (userData) env.BK_DEVICE_FILE = path.join(userData, 'kugou-device.json')
      else delete env.BK_DEVICE_FILE
      launchedProcess = utilityProcess.fork(path.resolve(entry), [], {
        stdio: 'pipe',
        cwd: directory,
        env,
        serviceName: 'BetterKuGou API'
      })
    } catch (error) {
      logger.diagnostic('backend', 'error', 'kugou-api', 'backend.startup-failed', { code: error.code || 'BACKEND_PROCESS_START_FAILED', error })
      onProgress(30, '后端启动失败', 'backend')
      onStatus({ status: 'error', error: error.message })
      completeReadiness(false)
      return null
    }
    backendProcess = launchedProcess
    let waitingForPort = false
    const reportPortConflict = () => {
      logger.diagnostic('backend', 'warn', 'kugou-api', 'backend.port-conflict', { code: 'EADDRINUSE' })
      completeReadiness(false)
      onProgress(30, '后端端口仍被占用', 'backend')
      onStatus({ status: 'error', code: 'EADDRINUSE', port: BACKEND_PORT, error: `Backend port ${BACKEND_PORT} is still in use` })
    }

    // 持续排空管道，仅接收显式诊断消息中的字段。
    launchedProcess.stdout.on('data', () => {})
    launchedProcess.stderr.on('data', () => {})

    launchedProcess.on('message', message => {
      if (backendProcess !== launchedProcess || stopPromise) return
      if (message?.type === 'backend:diagnostic') {
        recordBackendDiagnostic(message)
        return
      }
      if (!resolveReadiness) return
      if (message === 'backend:listening' && listeningProcess !== launchedProcess) {
        listeningProcess = launchedProcess
        onProgress(40, '后端服务已启动', 'backend')
        onStatus({ status: 'running', port: BACKEND_PORT })
        checkHealth()
      } else if (message === 'backend:waiting-for-port') {
        waitingForPort = true
      } else if (message === 'backend:port-in-use') {
        reportPortConflict()
      }
    })

    launchedProcess.on('error', (error) => {
      if (backendProcess !== launchedProcess || stopPromise) return
      logger.diagnostic('backend', 'error', 'kugou-api', 'backend.startup-failed', { code: error.code || 'BACKEND_PROCESS_START_FAILED', error })
      completeReadiness(false)
      onStatus({ status: 'error', error: error.message })
    })

    launchedProcess.once('exit', (code) => {
      if (listeningProcess === launchedProcess) listeningProcess = null
      if (backendProcess === launchedProcess) {
        const level = code !== 0 && !stopPromise && !isQuitting() ? 'error' : 'info'
        logger.diagnostic('backend', level, 'kugou-api', 'backend.exited', { exitCode: code })
        backendProcess = null
        completeReadiness(false)
        onStatus({ status: 'disconnected', port: BACKEND_PORT, exitCode: code })
      }
    })

    startupTimer = setTimeout(() => {
      startupTimer = null
      if (backendProcess !== launchedProcess || stopPromise) return
      if (waitingForPort && listeningProcess !== launchedProcess) {
        reportPortConflict()
        return
      }
      const error = new Error('Backend startup timed out', { cause: lastStartupError })
      completeReadiness(false)
      logger.diagnostic('backend', 'error', 'kugou-api', 'backend.startup-failed', { code: 'ETIMEDOUT', error })
      onProgress(30, '后端启动超时', 'backend')
      onStatus({ status: 'error', error: error.message })
    }, STARTUP_TIMEOUT)
    return launchedProcess
  }

  /** 复用正在执行的停止任务，并在退出或失败时释放定时器与监听器。 */
  function stop() {
    if (stopPromise) return stopPromise
    completeReadiness(false)
    const processToStop = backendProcess
    if (!processToStop) {
      logger.trace('backendService', '🔄 后端服务器未运行，跳过关闭')
      return Promise.resolve()
    }

    logger.trace('backendService', '🛑 正在关闭后端服务器...')
    let resolveStop
    let rejectStop
    stopPromise = new Promise((resolve, reject) => {
      resolveStop = resolve
      rejectStop = reject
    })
    const pendingStop = stopPromise
    const pid = processToStop.pid
    let stopTimer = null
    let settled = false
    const finish = (error) => {
      if (settled) return
      settled = true
      if (stopTimer) clearTimeout(stopTimer)
      processToStop.removeListener('exit', handleExit)
      if (!error && backendProcess === processToStop) {
        backendProcess = null
        listeningProcess = null
        onStatus({ status: 'disconnected', port: BACKEND_PORT })
      }
      stopPromise = null
      if (error) rejectStop(error)
      else resolveStop()
    }
    const handleExit = () => finish()
    processToStop.once('exit', handleExit)

    stopTimer = setTimeout(() => {
      stopTimer = null
      if (settled) return
      logger.warn('backendService', '⚠️ 后端进程未及时退出，强制清理进程树')
      if (process.platform === 'win32' && pid) {
        try {
          const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
            stdio: 'ignore',
            windowsHide: true
          })
          killer.once('close', (code) => finish(code === 0 ? null : new Error(`taskkill exited with code ${code}`)))
          killer.once('error', finish)
        } catch (error) {
          finish(error)
        }
      } else {
        try {
          if (!pid) throw new Error('Backend PID is unavailable for forced shutdown')
          process.kill(pid, 'SIGKILL')
          finish()
        } catch (error) {
          // ESRCH 表示进程已经退出；其延迟退出事件仍不能影响之后的新实例。
          finish(error.code === 'ESRCH' ? null : error)
        }
      }
    }, STOP_TIMEOUT)
    try {
      processToStop.kill()
    } catch (error) {
      logger.error('backendService', '❌ 关闭后端进程失败，将尝试强制清理:', error)
    }
    return pendingStop
  }

  return {
    start,
    configureProxy(server, modules) {
      proxyServer = server
      proxyModules = modules
      if (!stopPromise) backendProcess?.postMessage?.({ type: 'networkProxy', server, modules })
    },
    stop,
    checkHealth,
    waitUntilReady,
    isRunning: () => Boolean(backendProcess)
  }
}

module.exports = {
  BACKEND_PORT,
  createBackendService
}
