const defaultLogger = require('../logger')

const INITIAL_CHECK_DELAY = 10_000
const CHECK_INTERVAL = 24 * 60 * 60 * 1000
const STOP_TIMEOUT = 2000

function copy(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value))
}

function updateError(error, fallback = 'UPDATE_FAILED') {
  return { code: error?.code || fallback, message: error?.message || '更新操作失败，请重试。' }
}

/** Only presentation metadata crosses the renderer bridge; URLs and local paths stay private. */
function publicRelease(release) {
  if (!release) return null
  return {
    id: release.id,
    version: release.version,
    tag: release.tag,
    name: release.name,
    notes: release.notes,
    publishedAt: release.publishedAt,
    defaultAssetId: release.defaultAssetId ?? null,
    assets: (release.assets || []).map(asset => ({
      id: asset.id, name: asset.name, size: asset.size, format: asset.format, arch: asset.arch
    }))
  }
}

function publicDownload(file) {
  return file ? { name: file.assetName, version: file.version, format: file.format, arch: file.arch } : null
}

/** Own one background worker and committed update preferences without performing installation. */

function createUpdateService({
  workerPath,
  downloadRoot,
  currentVersion,
  platform = process.platform,
  arch = process.arch,
  preferredFormat = null,
  executable,
  runInstaller,
  onQuickFailure = () => {},
  onState = () => {},
  logger = defaultLogger,
  utilityProcess
}) {
  const installedFormat = platform === 'linux' && ['AppImage', 'deb', 'rpm'].includes(preferredFormat) ? preferredFormat : null
  let preferences = { autoCheck: true, autoDownload: false, channel: 'stable' }
  let configured = false
  let worker = null
  let task = null
  let nextId = 0
  let checkTimer = null
  let stopped = false
  let stopPromise = null
  let candidate = null
  let downloadedFile = null
  let quickGeneration = 0
  const preparing = new Set()
  const quick = platform === 'win32' && executable
    ? require('./quickUpdateService').createQuickUpdateService({
      downloadRoot, currentVersion, executable, logger, publish, verify: verifyDownloadedFile, run: runInstaller
    }) : null
  const cancelledVersions = new Set()
  let state = {
    revision: 0,
    status: 'idle',
    currentVersion,
    target: { platform, arch, installedFormat },
    channel: 'stable',
    release: null,
    selectedAssetId: null,
    progress: null,
    downloaded: null,
    source: null,
    checkedAt: null,
    error: null,
    message: '尚未检查更新'
  }

  function getState() {
    return copy({ ...state, quickUpdate: Boolean(quick && downloadedFile?.quickUpdate && downloadedFile.format === 'exe') })
  }

  // 失败后清理缓存仍需时间，此时也不能让后台检查抢先改写版本和状态。
  function inQuickUpdate() {
    return ['preparing', 'readyToRestart', 'applying'].includes(state.status)
  }

  function publish(patch) {
    if (stopped) return getState()
    state = { ...state, ...patch, revision: state.revision + 1 }
    try { onState(getState()) } catch (error) {
      logger.error('updateService', '更新状态通知失败', error)
    }
    return getState()
  }

  function clearCheckTimer() {
    if (checkTimer) clearTimeout(checkTimer)
    checkTimer = null
  }

  function scheduleCheck(delay) {
    clearCheckTimer()
    if (!preferences.autoCheck || stopped) return
    checkTimer = setTimeout(() => {
      checkTimer = null
      if (stopped || !preferences.autoCheck) return
      startCheck('automatic')
      scheduleCheck(CHECK_INTERVAL)
    }, delay)
    checkTimer.unref?.()
  }

  function failTask(error, fallback) {
    const previous = task
    task = null
    const normalized = updateError(error, fallback)
    if (previous?.action === 'verify') downloadedFile = null
    if (!inQuickUpdate()) publish({
      status: 'error', progress: null, source: null, error: normalized,
      downloaded: downloadedFile ? state.downloaded : null,
      message: normalized.message
    })
    previous?.reject?.(Object.assign(new Error(normalized.message), { code: normalized.code }))
    logger.warn('updateService', '更新任务失败', { action: previous?.action, ...normalized })
  }

  /** Launch the updater on demand and ignore messages from a superseded process. */
  function ensureWorker() {
    if (worker) return worker
    const instance = utilityProcess.fork(workerPath, [downloadRoot], { serviceName: 'BetterKuGou Updater' })
    worker = instance
    instance.on('message', message => {
      if (worker === instance && !stopped) handleMessage(message)
    })
    instance.on('error', error => {
      if (worker !== instance || stopped) return
      worker = null
      failTask(error, 'UPDATE_WORKER_FAILED')
      try { instance.kill() } catch (terminationError) {
        logger.warn('updateService', '结束异常更新进程失败', terminationError)
      }
    })
    instance.on('exit', code => {
      if (worker !== instance || stopped) return
      worker = null
      failTask({ code: 'UPDATE_WORKER_EXIT', message: `更新进程已退出（${code}），请重试。` })
    })
    return instance
  }

  function sendTask(action, payload, origin, callbacks = {}) {
    const pending = { id: ++nextId, action, origin, ...callbacks }
    task = pending
    try {
      ensureWorker().postMessage({ id: pending.id, action, ...payload })
    } catch (error) {
      failTask(error, 'UPDATE_WORKER_FAILED')
    }
    return pending
  }

  /** Invalidate immediately; the worker serializes the next command after cancelled IO closes. */
  function invalidateTask() {
    const previous = task
    task = null
    if (!previous) return
    previous.reject?.(Object.assign(new Error('更新操作已取消'), { code: 'CANCELLED' }))
    if (worker) {
      try { worker.postMessage({ id: ++nextId, action: 'cancel', targetId: previous.id }) } catch (error) {
        logger.warn('updateService', '取消更新任务失败', error)
      }
    }
  }

  function canAutoDownload() {
    const asset = candidate?.assets?.find(item => item.id === candidate.defaultAssetId)
    return preferences.autoDownload && asset && (platform !== 'linux' || asset.format === installedFormat)
      && !cancelledVersions.has(candidate.version) && !downloadedFile && !task && !stopped
  }

  function handleMessage(message) {
    if (!message || !task || message.id !== task.id) return
    if (message.type === 'progress' && task.action === 'download') {
      const progress = message.progress || {}
      const source = ['github', 'proxy', 'custom-mirror'].includes(progress.source) ? progress.source : null
      publish({
        progress: {
          received: Number.isFinite(progress.received) ? progress.received : 0,
          total: Number.isFinite(progress.total) ? progress.total : 0,
          percent: Number.isFinite(progress.percent) ? Math.max(0, Math.min(100, progress.percent)) : null,
          source
        },
        source
      })
      return
    }
    if (message.type === 'error') {
      failTask(message.error)
      return
    }
    if (message.type !== 'result') return
    const completed = task
    task = null
    const result = message.result || {}
    if (completed.action === 'check') {
      candidate = result.release || null
      if (downloadedFile && (candidate?.id !== downloadedFile.releaseId || candidate?.version !== downloadedFile.version
        || !candidate.assets?.some(asset => asset.id === downloadedFile.assetId && asset.name === downloadedFile.assetName
          && asset.size === downloadedFile.size && asset.format === downloadedFile.format && asset.arch === downloadedFile.arch))) {
        downloadedFile = null
      }
      const selectedAssetId = downloadedFile?.assetId ?? candidate?.defaultAssetId ?? null
      publish({
        status: downloadedFile ? 'downloaded' : candidate ? 'available' : 'upToDate',
        release: publicRelease(candidate), selectedAssetId, progress: null,
        downloaded: publicDownload(downloadedFile),
        source: result.source || null, checkedAt: result.checkedAt || null, error: null,
        message: downloadedFile ? '更新包已下载，请手动安装。'
          : candidate ? selectedAssetId == null ? `发现新版本 ${candidate.version}，暂无适合当前系统的安装包。` : `发现新版本 ${candidate.version}`
            : result.hasReleases ? '当前已是所选渠道的最新版本。' : '所选渠道暂无已发布版本。'
      })
      if (canAutoDownload()) startDownload(candidate.defaultAssetId, 'automatic')
    } else if (completed.action === 'download') {
      downloadedFile = copy(result)
      publish({
        status: 'downloaded', selectedAssetId: result.assetId, progress: null,
        downloaded: publicDownload(downloadedFile),
        source: result.source || state.source, error: null,
        message: '更新包已下载，请手动安装。'
      })
    } else if (completed.action === 'verify') {
      downloadedFile = copy(result)
      if (!inQuickUpdate()) publish({ status: 'downloaded', error: null, message: '更新包已验证。' })
      completed.resolve(copy(downloadedFile))
    }
  }

  function startCheck(origin) {
    if (stopped || task || inQuickUpdate()) return getState()
    publish({ status: 'checking', source: null, progress: null, error: null, message: '正在检查更新…' })
    sendTask('check', { currentVersion, channel: preferences.channel, platform, arch, preferredFormat: installedFormat, ...(preferences.mirror && { mirror: preferences.mirror }) }, origin)
    return getState()
  }

  function startDownload(assetId, origin) {
    if (stopped || task || inQuickUpdate()) return getState()
    const chosenId = assetId ?? state.selectedAssetId ?? candidate?.defaultAssetId
    const asset = (typeof chosenId === 'string' || typeof chosenId === 'number')
      ? candidate?.assets?.find(item => String(item.id) === String(chosenId)) : null
    if (!candidate || !asset) {
      return publish({
        status: 'error', error: { code: 'UPDATE_NO_ASSET', message: '请选择当前系统可用的更新包。' },
        message: '请选择当前系统可用的更新包。'
      })
    }
    if (downloadedFile?.version === candidate.version && downloadedFile.assetId === asset.id) return getState()
    downloadedFile = null
    publish({
      status: 'downloading', selectedAssetId: asset.id, downloaded: null,
      source: null, progress: { received: 0, total: asset.size || 0, percent: null, source: null },
      error: null, message: '正在下载更新包…'
    })
    sendTask('download', { release: copy(candidate), asset: copy(asset), ...(preferences.mirror && { mirror: preferences.mirror }) }, origin)
    return getState()
  }

  /** Apply only persisted preferences; unrelated settings broadcasts keep the existing schedule. */
  function configure(options = {}) {
    if (stopped || quick?.confirmed()) return getState()
    const mirrorUrl = options.mirror?.enabled === true && typeof options.mirror.url === 'string' ? options.mirror.url : ''
    const next = {
      autoCheck: typeof options.autoCheck === 'boolean' ? options.autoCheck : true,
      autoDownload: typeof options.autoDownload === 'boolean' ? options.autoDownload : false,
      channel: options.channel === 'beta' ? 'beta' : 'stable',
      mirror: mirrorUrl ? { url: mirrorUrl, enabled: true } : null
    }
    const first = !configured
    const channelChanged = preferences.channel !== next.channel
    const mirrorChanged = (preferences.mirror?.url || '') !== mirrorUrl
    const autoCheckChanged = preferences.autoCheck !== next.autoCheck
    const disabledAutoDownload = preferences.autoDownload && !next.autoDownload
    const enabledAutoDownload = !preferences.autoDownload && next.autoDownload
    preferences = next
    configured = true
    if (channelChanged || mirrorChanged) {
      quickGeneration++
      void quick?.cancel()
      invalidateTask()
      candidate = null
      downloadedFile = null
      publish({
        status: 'idle', deferred: false, channel: next.channel, release: null, selectedAssetId: null,
        downloaded: null, progress: null, error: null, source: null, checkedAt: null,
        message: channelChanged ? '已切换更新渠道' : '已更新加速源设置'
      })
      if (!first && (channelChanged || next.autoCheck)) startCheck('configuration')
      scheduleCheck(first ? INITIAL_CHECK_DELAY : CHECK_INTERVAL)
    } else {
      if (autoCheckChanged && !next.autoCheck && task?.action === 'check' && task.origin === 'automatic') {
        invalidateTask()
        publish({
          status: downloadedFile ? 'downloaded' : candidate ? 'available' : 'idle',
          progress: null, error: null, message: '已关闭自动检查，可手动检查更新。'
        })
      }
      if (disabledAutoDownload && task?.action === 'download' && task.origin === 'automatic') {
        invalidateTask()
        publish({ status: 'available', progress: null, error: null, message: '已关闭自动下载，可手动下载更新包。' })
      }
      if (first || autoCheckChanged) scheduleCheck(INITIAL_CHECK_DELAY)
      if (enabledAutoDownload && canAutoDownload()) startDownload(candidate.defaultAssetId, 'automatic')
    }
    return getState()
  }

  function cancel() {
    if (stopped || state.status === 'applying' || state.status === 'readyToRestart') return getState()
    if (state.status === 'preparing') {
      quickGeneration++
      void quick.cancel()
    }
    else if (!task) return getState()
    if (task?.action === 'download' && candidate) cancelledVersions.add(candidate.version)
    invalidateTask()
    return publish({
      status: downloadedFile ? 'downloaded' : candidate ? 'available' : 'idle',
      progress: null, error: null, message: '已取消更新操作，可稍后手动重试。'
    })
  }

  /** Revalidate the private file in the worker before main opens or reveals it. */
  function verifyDownloadedFile() {
    if (stopped) return Promise.reject(Object.assign(new Error('更新服务已停止'), { code: 'UPDATE_STOPPED' }))
    if (!downloadedFile) return Promise.reject(Object.assign(new Error('请先下载更新包。'), { code: 'UPDATE_NOT_DOWNLOADED' }))
    if (task?.action === 'verify') return task.promise
    if (task?.action === 'download') return Promise.reject(Object.assign(new Error('更新包正在下载。'), { code: 'UPDATE_BUSY' }))
    if (task) invalidateTask()
    let resolveFile
    let rejectFile
    const promise = new Promise((resolve, reject) => { resolveFile = resolve; rejectFile = reject })
    sendTask('verify', { file: copy(downloadedFile) }, 'manual', { resolve: resolveFile, reject: rejectFile, promise })
    return promise
  }

  /** 快速流程拥有当前资产时，禁止定位或手动安装触发另一轮校验。 */
  function getDownloadedFile() {
    if (inQuickUpdate()) return Promise.reject(new Error('快速更新正在进行。'))
    return verifyDownloadedFile()
  }

  function quickFailed(error, generation, exiting = false) {
    if (stopped || generation !== quickGeneration || error.code === 'CANCELLED') return
    const message = error.path || error.syscall ? '无法读写更新缓存，请检查磁盘空间和目录权限。' : error.message
    logger.warn('updateService', '快速更新未完成', { code: error.code, phase: state.status })
    publish({ status: downloadedFile ? 'downloaded' : 'error', downloaded: downloadedFile ? state.downloaded : null,
      deferred: false, error: null, message })
    onQuickFailure(message, exiting)
  }

  /** 立即返回，让渲染层可在独立安装器解包期间取消或离开设置。 */
  function prepareUpdate() {
    if (stopped || task || state.status !== 'downloaded' || !getState().quickUpdate) throw new Error('更新包尚未准备好。')
    const generation = ++quickGeneration
    const pending = quick.prepare(downloadedFile, preferences.channel)
      .catch(error => quickFailed(error, generation))
      .finally(() => preparing.delete(pending))
    preparing.add(pending)
  }

  function deferUpdate() {
    if (stopped || state.status !== 'readyToRestart') throw new Error('更新尚未就绪。')
    publish({ deferred: true, message: '下次退出时完成更新。' })
  }

  function applyUpdate(restart) {
    if (stopped || !quick || state.status !== 'readyToRestart') throw new Error('更新尚未就绪。')
    const generation = ++quickGeneration
    void quick.apply(restart).catch(error => quickFailed(error, generation, !restart))
  }

  /** 已取消的安装器若迟迟不退出，下次启动仍可识别并清理其独立缓存。 */
  async function waitForCleanup(discard) {
    let timer
    try {
      await Promise.race([
        Promise.all([discard, ...preparing]),
        new Promise(resolve => {
          timer = setTimeout(() => {
            logger.warn('updateService', '退出时等待解包缓存清理超时')
            resolve()
          }, STOP_TIMEOUT)
        })
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  /** Cancel work and await process exit, bounding both graceful and forced shutdown. */
  function stop() {
    if (stopPromise) return stopPromise
    stopped = true
    clearCheckTimer()
    const discard = quick?.stop()
    const previous = task
    task = null
    previous?.reject?.(Object.assign(new Error('更新服务已停止'), { code: 'UPDATE_STOPPED' }))
    const cleanup = preparing.size || discard ? waitForCleanup(discard) : null
    const instance = worker
    if (!instance) {
      stopPromise = Promise.resolve(cleanup)
      return stopPromise
    }
    stopPromise = new Promise(resolve => {
      let timeout
      let finished = false
      const finish = () => {
        if (finished) return
        finished = true
        if (timeout) clearTimeout(timeout)
        instance.removeListener('exit', finish)
        if (worker === instance) worker = null
        resolve()
      }
      const terminate = () => {
        try {
          if (!instance.kill()) finish()
          else if (!finished) timeout = setTimeout(finish, STOP_TIMEOUT)
        } catch (error) {
          logger.warn('updateService', '强制结束更新进程失败', error)
          finish()
        }
      }
      instance.once('exit', finish)
      timeout = setTimeout(terminate, STOP_TIMEOUT)
      try { instance.postMessage({ id: ++nextId, action: 'stop' }) } catch (error) {
        logger.warn('updateService', '通知更新进程停止失败', error)
        terminate()
      }
    })
    if (cleanup) stopPromise = Promise.all([stopPromise, cleanup]).then(() => {})
    return stopPromise
  }

  return {
    configure, getState, check: () => startCheck('manual'),
    download: assetId => startDownload(assetId, 'manual'), cancel, getDownloadedFile, stop,
    prepareUpdate, deferUpdate, applyUpdate,
    authorizeQuickQuit: id => quick?.authorize(id) === true,
    confirmQuickQuit: () => quick?.confirm() === true,
    handOffQuickUpdate: () => quick?.handedOff(),
    reopenDuringUpdate: () => quick?.requestReopen() === true
  }
}

module.exports = { createUpdateService, INITIAL_CHECK_DELAY, CHECK_INTERVAL, STOP_TIMEOUT }
