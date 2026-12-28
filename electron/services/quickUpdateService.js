const fs = require('node:fs/promises')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { randomUUID } = require('node:crypto')
const { compareVersions, parseVersion } = require('./updateWorker.cjs')

const directoryPattern = /^bk-quick-([0-9a-f]{32})$/
const recordName = 'pending.json'
const applicationId = 'BetterKuGou.QuickUpdate.1'

async function ordinaryDirectory(directory) {
  const info = await fs.lstat(directory)
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('更新目录不可用，请检查更新缓存。')
}

/** 安装器若因互斥锁提前返回，不允许将空目录标为就绪。 */
async function checkPayload(directory, executable) {
  const payload = path.join(directory, 'payload')
  await ordinaryDirectory(directory)
  await ordinaryDirectory(payload)
  // Electron 把 app.asar 映射为虚拟目录，真正的文件摘要由安装器按原始字节核验。
  const resources = path.join(payload, 'resources')
  await ordinaryDirectory(resources)
  const info = await fs.lstat(path.join(payload, path.basename(executable)))
  if (!info.isFile() || info.isSymbolicLink() || !info.size || !(await fs.readdir(resources)).includes('app.asar')) throw installerError(12)
}

/** 仅处理专用目录下本次创建的解包缓存，不递归删除外层目录或安装目录。 */
async function discard(directory, logger) {
  if (!directoryPattern.test(path.basename(directory))) return
  try {
    await ordinaryDirectory(path.dirname(directory))
    await ordinaryDirectory(directory)
    const payload = path.join(directory, 'payload')
    const info = await fs.lstat(payload).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (info?.isDirectory() && !info.isSymbolicLink()) {
      await fs.rm(payload, { recursive: true, maxRetries: 3, retryDelay: 100 })
    }
    for (const name of ['reopen', recordName + '.part', recordName]) {
      await fs.unlink(path.join(directory, name)).catch(error => {
        if (error.code !== 'ENOENT') throw error
      })
    }
    await fs.rmdir(directory)
  } catch (error) {
    if (error.code !== 'ENOENT') logger.warn('quickUpdate', '清理暂存更新失败', { code: error.code })
  }
}

/** 待生效记录只用于恢复提示和清理。绝不从磁盘记录取得要启动的程序或授权退出。 */
async function saveRecord(directory, record) {
  await ordinaryDirectory(directory)
  const file = path.join(directory, recordName)
  await fs.writeFile(file + '.part', JSON.stringify(record), { flag: 'wx' })
  await fs.rename(file + '.part', file)
}

function isRunning(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

async function reopen(directory) {
  await ordinaryDirectory(directory)
  await fs.writeFile(path.join(directory, 'reopen'), '', { flag: 'wx' }).catch(error => {
    if (error.code !== 'EEXIST') throw error
  })
}

/** 替换完成到登记结束之间仍可能回滚，不能让新进程先占用目标文件。 */
async function registrationPending(executable) {
  const workspace = path.dirname(executable) + '.BetterKuGou-install'
  try {
    await fs.access(path.join(workspace, 'transaction.json'))
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
  try {
    await fs.access(path.join(workspace, 'committed.json'))
    return false
  } catch (error) {
    if (error.code === 'ENOENT') return true
    throw error
  }
}

/** 在后端和窗口创建前判断是否正切换目录。新版真正就绪后才展示成功消息。 */
async function inspectQuickUpdates({ downloadRoot, currentVersion, executable, logger }) {
  let notice = null
  try {
    await ordinaryDirectory(downloadRoot)
    const entries = await fs.readdir(downloadRoot, { withFileTypes: true })
    for (const entry of entries) {
      const match = directoryPattern.exec(entry.name)
      if (!entry.isDirectory() || !match) continue
      const directory = path.join(downloadRoot, entry.name)
      try {
        const file = path.join(directory, recordName)
        const info = await fs.lstat(file)
        if (!info.isFile() || info.isSymbolicLink() || info.size > 4096) continue
        const record = JSON.parse(await fs.readFile(file, 'utf8'))
        if (record?.product !== applicationId || record.id !== match[1] || record.executable !== executable ||
            !parseVersion(record.from) || !parseVersion(record.to) || compareVersions(record.to, record.from) <= 0) continue
        const pending = record.phase === 'applying' && record.to === currentVersion && await registrationPending(executable)
        if (record.phase === 'applying' && (record.from === currentVersion || pending) &&
            Math.abs(Date.now() - info.mtimeMs) < 180000 && isRunning(record.installerPid)) {
          await reopen(directory)
          return { waitForInstaller: true }
        }
        // 新版启动失败时保留记录，下次进入正常主窗口才消费。
        if (record.phase === 'applying' && record.to === currentVersion) {
          if (pending) return { notice: { type: 'warning', title: '更新登记未完成', message: '请重新运行安装包以完成修复。' } }
          notice = { type: 'success', title: '更新完成', message: '已更新至 v' + currentVersion }
          return { notice, complete: () => discard(directory, logger) }
        }
        if (record.phase === 'applying' && record.from === currentVersion && !notice) {
          notice = { type: 'warning', title: '更新尚未完成', message: '仍在使用原版本，可在「更新与备份」中重新检查并安装。' }
        }
        void discard(directory, logger)
      } catch (error) {
        logger.warn('quickUpdate', '读取待更新记录失败', { code: error.code })
      }
    }
  } catch (error) {
    if (error.code !== 'ENOENT') logger.warn('quickUpdate', '检查更新缓存失败', { code: error.code })
  }
  return { notice }
}

function installerError(code) {
  const message = {
    10: '安装包不支持当前更新请求，请尝试手动安装。',
    11: '安装位置或版本不符合快速更新条件，请使用手动安装。',
    12: '新版文件解包或校验失败，请检查可用空间并重试。',
    1223: '已取消安装授权或备份，当前版本保持不变。'
  }[code] || '未能完成快速更新，请检查安装权限、磁盘空间和播放进度保存状态后重试。'
  return Object.assign(new Error(message), { code: 'QUICK_INSTALL_' + code })
}

/** 只启动 Worker 已复核的固定安装包。准备进程可取消，应用进程必须独立于客户端存活。 */
function launchInstaller(run, file, id, applying, restart) {
  const args = [(applying ? '/BKApply=' : '/BKPrepare=') + id, '/BKPid=' + process.pid]
  if (applying && restart) args.push('/BKRestart=1')
  const child = run(file.path, args, {
    cwd: path.dirname(file.path), stdio: 'ignore', windowsHide: !applying, detached: applying, shell: false
  })
  const completion = new Promise((resolve, reject) => {
    child.once('error', error => reject(installerError(error.code)))
    child.once('exit', code => code === 0 ? resolve() : reject(installerError(code)))
  })
  if (applying) child.unref()
  return { child, completion }
}

/** 将后台解包与退出后的文件替换分离。只有本次进程内的任务可以授权安装器请求保存。 */
function createQuickUpdateService({ downloadRoot, currentVersion, executable, verify, publish, logger, run = spawn }) {
  let active = null
  let disposed = false

  async function verified(session) {
    const file = await verify()
    if (active !== session || disposed) return null
    if (!file.quickUpdate || file.format !== 'exe' || path.dirname(file.path) !== downloadRoot ||
        file.version !== session.record.to || file.assetId !== session.record.assetId || file.digest !== session.record.digest ||
        compareVersions(file.version, currentVersion) <= 0) throw new Error('更新包已更改，请重新检查更新。')
    await ordinaryDirectory(downloadRoot)
    return active === session && !disposed ? file : null
  }

  async function prepare(file, channel) {
    if (disposed || active || !file?.quickUpdate) return
    const id = randomUUID().replace(/-/g, '')
    const directory = path.join(downloadRoot, 'bk-quick-' + id)
    const record = { product: applicationId, id, executable, from: currentVersion, to: file.version,
      channel, assetId: file.assetId, digest: file.digest, phase: 'preparing' }
    const session = { directory, record, owned: false }
    active = session
    publish({ status: 'preparing', error: null, deferred: false, message: '正在校验更新包…' })
    try {
      const installer = await verified(session)
      if (!installer) return
      await fs.mkdir(directory)
      session.owned = true
      await saveRecord(directory, record)
      await fs.mkdir(path.join(directory, 'payload'))
      if (active !== session) return
      publish({ message: '正在准备新版…' })
      const { child, completion } = launchInstaller(run, installer, id, false, false)
      session.child = child
      await completion
      session.child = null
      if (active !== session) return
      await checkPayload(directory, executable)
      if (active !== session) return
      record.phase = 'ready'
      await saveRecord(directory, record)
      if (active !== session) return
      publish({ status: 'readyToRestart', message: '更新已就绪，重启后生效。' })
    } catch (error) {
      if (active !== session) return
      active = null
      throw error
    } finally {
      if (active !== session && session.owned) await discard(directory, logger)
    }
  }

  /** 先让独立安装器验证缓存与安装身份，再由经过授权的管道请求完成最终保存。 */
  async function apply(restart) {
    const session = active
    if (disposed || session?.record.phase !== 'ready') throw new Error('更新尚未准备好。')
    const { record, directory } = session
    record.phase = 'applying'
    publish({ status: 'applying', error: null, message: '正在复核新版文件，准备应用更新…' })
    try {
      const installer = await verified(session)
      if (!installer) return
      await checkPayload(directory, executable)
      if (active !== session) return
      const { child, completion } = launchInstaller(run, installer, record.id, true, restart)
      session.child = child
      record.installerPid = child.pid
      await Promise.all([saveRecord(directory, record).then(() => { session.authorized = true }), completion])
      // 退出交接完成后本进程将结束。安装器提前退出（例如已有其他安装器）不可视为成功。
      if (!session.handedOff) throw installerError(0)
    } catch (error) {
      if (active !== session || session.handedOff) return
      session.authorized = false
      active = null
      await discard(directory, logger)
      throw error
    }
  }

  function cancel() {
    const session = active
    if (!session || session.handedOff) return
    active = null
    if (session.record.phase === 'preparing') {
      if (session.child && session.child.exitCode == null) {
        try { session.child.kill() } catch (error) {
          logger.warn('quickUpdate', '停止解包进程失败', { code: error.code })
        }
      }
      // prepare 的 finally 在进程真正退出后清理。
    } else if (session.owned) {
      return discard(session.directory, logger)
    }
  }

  return {
    prepare, apply, cancel,
    busy: () => Boolean(active),
    confirmed: () => Boolean(active?.confirmed),
    authorize(id) {
      if (disposed || !active?.authorized || active.record.id !== id || active.record.phase !== 'applying') return false
      active.authorized = false
      active.accepted = true
      return true
    },
    confirm() {
      if (disposed || !active?.accepted || active.confirmed) return false
      active.confirmed = true
      return true
    },
    handedOff() { if (active?.confirmed) active.handedOff = true },
    requestReopen() {
      if (active?.record.phase !== 'applying') return false
      void reopen(active.directory).catch(error => logger.warn('quickUpdate', '记录重新打开请求失败', { code: error.code }))
      return true
    },
    stop() { disposed = true; return cancel() }
  }
}

module.exports = { createQuickUpdateService, inspectQuickUpdates }
