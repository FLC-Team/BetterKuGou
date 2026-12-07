const BACKGROUND_LIMIT = 2
const FAILURE_COOLDOWN_MS = 5000
const MAX_RETRY_AFTER_SECONDS = 120
const networkErrors = new Set(['ECONNABORTED', 'ETIMEDOUT', 'ERR_NETWORK'])

const queue = []
let backgroundActive = 0
let accountScope = null
const publicScope = { jobs: new Map(), cooldowns: new Map() }

const cancelled = () => Object.assign(new Error('音乐请求已取消'), { code: 'ERR_CANCELED' })

/** Cancel work tied to the old account, including jobs still waiting for a slot. */
export function resetAccountMusicReads() {
  const oldScope = accountScope
  accountScope = null
  oldScope?.controller.abort()
}

function getAccountScope() {
  const token = localStorage.getItem('kugou_token')
  const userId = localStorage.getItem('kugou_userid')
  if (!accountScope || accountScope.identity.token !== token || accountScope.identity.userId !== userId) {
    resetAccountMusicReads()
    accountScope = { identity: { token, userId }, controller: new AbortController(), jobs: new Map(), cooldowns: new Map(), daily: null }
  }
  return accountScope
}

function rememberFailure(job, error) {
  if (job.signal?.aborted) return
  const status = error?.response?.status
  if (status !== 429 && ![502, 503, 504].includes(status) && !networkErrors.has(error?.code)) return
  const retryAfter = Number(error.response?.headers?.['retry-after'])
  const delay = status === 429 && Number.isFinite(retryAfter) && retryAfter > 0
    ? Math.min(retryAfter, MAX_RETRY_AFTER_SECONDS) * 1000 : FAILURE_COOLDOWN_MS
  const cooldowns = job.scope.cooldowns
  cooldowns.set(job.route, Math.max(cooldowns.get(job.route) || 0, Date.now() + delay))
}

function requireAvailable(scope, route) {
  const retryAt = scope.cooldowns.get(route)
  if (retryAt > Date.now()) {
    const seconds = Math.ceil((retryAt - Date.now()) / 1000)
    throw Object.assign(new Error(`请求暂缓，请 ${seconds} 秒后重试`), { code: 'BK_READ_COOLDOWN', retryAt })
  }
  scope.cooldowns.delete(route)
}

function drain() {
  while (backgroundActive < BACKGROUND_LIMIT && queue.length) startJob(queue.shift(), true)
}

function finishJob(job, background) {
  if (job.key && job.scope.jobs.get(job.key) === job) job.scope.jobs.delete(job.key)
  if (background) backgroundActive--
  drain()
}

/** Start an interactive job immediately. Queued background reads count from dispatch through completion. */
function startJob(job, background) {
  job.signal?.removeEventListener('abort', job.cancel)
  if (background) backgroundActive++
  Promise.resolve().then(() => {
    if (job.signal?.aborted || (job.day && job.day !== new Date().toDateString()) || job.shouldStart?.() === false) throw cancelled()
    requireAvailable(job.scope, job.route)
    return job.request(job.signal, job.scope.identity)
  }).then(result => {
    if (job.signal?.aborted || (job.scope.identity && getAccountScope() !== job.scope)) throw cancelled()
    if (job.day && job.day === new Date().toDateString() && result?.status === 1 && result.data) {
      job.scope.daily = { day: job.day, result }
    }
    return result
  }).then(result => {
    finishJob(job, background)
    job.resolve(result)
  }, error => {
    rememberFailure(job, error)
    finishJob(job, background)
    job.reject(error)
  })
}

function promote(job) {
  const index = queue.indexOf(job)
  if (index < 0) return
  queue.splice(index, 1)
  startJob(job, false)
}

/** A direct directory action can reuse and advance the App's queued directory read. */
export function prioritizeAccountMusicRead(key) {
  const job = getAccountScope().jobs.get(key)
  if (job) promote(job)
}

/** Share only explicitly keyed reads. The daily recommendation snapshot is scoped to this account and local day. */
export function scheduleMusicRead(route, request, { priority = 'interactive', key, publicRead = false, day, shouldStart } = {}) {
  const scope = publicRead ? publicScope : getAccountScope()
  if (day && scope.daily?.day === day) return Promise.resolve(scope.daily.result)
  const existing = key && scope.jobs.get(key)
  if (existing) {
    if (priority === 'interactive') promote(existing)
    return existing.promise
  }
  try { requireAvailable(scope, route) } catch (error) { return Promise.reject(error) }
  const job = { route, request, scope, key, day, shouldStart, signal: scope.controller?.signal }
  job.promise = new Promise((resolve, reject) => {
    job.resolve = resolve
    job.reject = reject
  })
  if (key) scope.jobs.set(key, job)
  if (priority === 'background') {
    job.cancel = () => {
      const index = queue.indexOf(job)
      if (index >= 0) queue.splice(index, 1)
      if (key && scope.jobs.get(key) === job) scope.jobs.delete(key)
      job.reject(cancelled())
    }
    job.signal?.addEventListener('abort', job.cancel, { once: true })
    queue.push(job)
    drain()
  } else {
    startJob(job, false)
  }
  return job.promise
}
