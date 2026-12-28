const fs = require('node:fs')
const fsp = require('node:fs/promises')
const path = require('node:path')
const crypto = require('node:crypto')
const http = require('node:http')
const https = require('node:https')
const dns = require('node:dns')
const net = require('node:net')
const { Readable } = require('node:stream')
const { parentPort, workerData, isMainThread } = require('node:worker_threads')
const { configureMediaProxy, mediaRequestRoute } = require('./mediaProxy.cjs')

const API_BASE = 'http://localhost:6500'
const CACHE_LIMITS = [2048, 4096, 6144, 8192, 10240, -1]
const ACCESS_FLUSH_MS = 5000
const QUALITY = new Set(['128', '320', 'flac', 'high'])
const SECRET_FIELD = /(?:token|cookie|accesskey|password|authorization|secret|signature)|^(?:url|play_url|playurl|audio_url|sign)$/i
const LYRIC_FIELDS = new Set(['status', 'content', 'decodeContent', 'language', 'trans', 'translation', 'lang', 'multilang', 'lyric_translation', 'lyricTranslation', 'translationData', 'contenttype', 'charset', 'fmt', 'data'])
const MIME = { mp3: 'audio/mpeg', flac: 'audio/flac', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4', ape: 'audio/ape', jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif' }

function digest(value) { return crypto.createHash('sha256').update(value).digest('hex') }
function copy(value) { return value == null ? value : JSON.parse(JSON.stringify(value)) }
function cacheError(code, message) { return Object.assign(new Error(message), { code }) }
function normalizeHash(value) { return typeof value === 'string' && /^[a-z\d_-]{1,128}$/i.test(value) && !['__proto__', 'constructor', 'prototype'].includes(value.toLowerCase()) ? value.toLowerCase() : null }
function normalizeQuality(value) { return QUALITY.has(value) ? value : '128' }
function qualityRank(quality) { return ['128', '320', 'flac', 'high'].indexOf(quality) }
function encodedQualityRank(record) {
  if (['flac', 'ape', 'wav'].includes(record.extname)) return qualityRank('flac')
  const bitrate = Number(record.bitrate)
  if (!(bitrate > 0)) return -1
  return qualityRank(Math.round(bitrate > 1000 ? bitrate / 1000 : bitrate) >= 320 ? '320' : '128')
}
function songHash(song) { return normalizeHash(song?.hash ?? song?.Hash ?? song?.FileHash ?? song?.filehash) }
function isCloud(song) { return song?.source === 'cloud' }
function songIdentity(song) { return `${isCloud(song) ? `cloud:${String(song.sourceUserId || '')}:` : 'catalog:'}${songHash(song)}` }
function songKey(song, quality) { return `${isCloud(song) ? 'cloud:' : ''}${songHash(song)}:${isCloud(song) ? 'original' : normalizeQuality(quality)}` }

/** Retain public song metadata without persisting transient playback URLs or credentials. */
function publicData(value, depth = 0, maxString = 100_000) {
  if (depth > 10) return null
  if (value == null || typeof value === 'boolean' || typeof value === 'number') return value
  if (typeof value === 'string') {
    if (/^https?:\/\//i.test(value)) {
      try {
        const url = new URL(value)
        if (url.username || url.password || [...url.searchParams.keys()].some(key => SECRET_FIELD.test(key))) return ''
      } catch { return '' }
    }
    return value.slice(0, maxString)
  }
  if (Array.isArray(value)) return value.slice(0, 20_000).map(item => publicData(item, depth + 1, maxString))
  if (typeof value !== 'object') return null
  const result = {}
  for (const [key, item] of Object.entries(value)) {
    if (['__proto__', 'constructor', 'prototype'].includes(key) || SECRET_FIELD.test(key)) continue
    result[key] = publicData(item, depth + 1, maxString)
  }
  return result
}

function privateAddress(address) {
  if (net.isIP(address) === 4) {
    const [a, b] = address.split('.').map(Number)
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)
  }
  if (net.isIP(address) === 6) {
    const normalized = address.toLowerCase()
    if (normalized.startsWith('::ffff:')) return privateAddress(normalized.slice(7))
    return normalized === '::' || normalized === '::1' || /^f[cd]/.test(normalized) || /^fe[89ab]/.test(normalized)
  }
  return true
}

/** Cover downloads are limited to the public image hosts already supplied by KuGou. */
function allowedArtworkUrl(raw) {
  try {
    const url = new URL(raw)
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && ![...url.searchParams.keys()].some(key => SECRET_FIELD.test(key)) && (!url.port || ['80', '443'].includes(url.port)) &&
      (url.hostname === 'kgimg.com' || url.hostname.endsWith('.kgimg.com') || ['imge.kugou.com', 'imgessl.kugou.com', 'img.kugou.com', 'singerimg.kugou.com'].includes(url.hostname))
  } catch { return false }
}

/** Sniff actual file bytes rather than accepting a JSON/HTML error or trusting an extension. */
function detectFormat(buffer, artwork = false) {
  if (artwork) {
    if (buffer.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'jpg'
    if (buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'png'
    if (buffer.subarray(0, 6).toString() === 'GIF87a' || buffer.subarray(0, 6).toString() === 'GIF89a') return 'gif'
    if (buffer.subarray(0, 4).toString() === 'RIFF' && buffer.subarray(8, 12).toString() === 'WEBP') return 'webp'
    return null
  }
  if (buffer.subarray(0, 4).toString() === 'fLaC') return 'flac'
  if (buffer.subarray(0, 4).toString() === 'OggS') return 'ogg'
  if (buffer.subarray(0, 4).toString() === 'MAC ') return 'ape'
  if (buffer.subarray(0, 4).toString() === 'RIFF' && buffer.subarray(8, 12).toString() === 'WAVE') return 'wav'
  if (buffer.subarray(4, 8).toString() === 'ftyp') return 'm4a'
  if (buffer.subarray(0, 3).toString() === 'ID3') return 'mp3'
  for (let i = 0; i < Math.min(buffer.length - 3, 4096); i++) {
    if (buffer[i] === 0xff && (buffer[i + 1] & 0xe0) === 0xe0 && (buffer[i + 1] & 6) !== 0 && (buffer[i + 2] & 0xf0) !== 0xf0 && (buffer[i + 2] & 0x0c) !== 0x0c) return 'mp3'
  }
  return null
}

function isPreview(response) {
  return [response, response?.data].some(value => value && (
    ['is_free_part', 'isFreePart', 'IsFreePart', 'is_try', 'isTry', 'is_trial', 'isTrial', 'trial', 'preview', 'is_preview'].some(key => value[key] === true || Number(value[key]) === 1) ||
    (Number(value.try_end) > Number(value.try_begin) && Number(value.try_end) > 0) ||
    (typeof value.free_part === 'object' && value.free_part !== null
      ? Number(value.free_part.end) > 0
      : value.free_part === true || Number(value.free_part) === 1)
  ))
}

/** Fixed local API requests may use credentials; media and image requests never receive them. */
function requestStream(rawUrl, { signal, localApi = false, artwork = false, allowLocalTestUrls = false, redirects = 0 } = {}) {
  return new Promise((resolve, reject) => {
    let url
    try { url = new URL(rawUrl) } catch { reject(cacheError('INVALID_URL', '缓存来源无效')); return }
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || redirects > 5) { reject(cacheError('INVALID_URL', '缓存来源无效')); return }
    const loopbackTest = allowLocalTestUrls && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    if (artwork && !loopbackTest && !allowedArtworkUrl(rawUrl)) { reject(cacheError('INVALID_URL', '封面来源不受支持')); return }
    if (!localApi && !loopbackTest && (net.isIP(url.hostname) || (url.port && !['80', '443'].includes(url.port)))) { reject(cacheError('INVALID_URL', '缓存来源无效')); return }
    const options = { signal, headers: { 'User-Agent': 'BetterKuGou/OfflineCache', 'Accept-Encoding': 'identity' } }
    if (!localApi && !loopbackTest) {
      options.lookup = (hostname, lookupOptions, callback) => {
        dns.lookup(hostname, { ...lookupOptions, all: true }, (error, addresses) => {
          if (error) { callback(error); return }
          const valid = addresses.filter(item => !privateAddress(item.address))
          if (!valid.length || valid.length !== addresses.length) { callback(cacheError('INVALID_URL', '缓存来源地址无效')); return }
          if (lookupOptions?.all) callback(null, valid)
          else callback(null, valid[0].address, valid[0].family)
        })
      }
    }
    mediaRequestRoute(url, options, localApi || loopbackTest).then(route => {
      const req = (url.protocol === 'https:' ? https : http).get(route.url, route.options, response => {
        if ([301, 302, 303, 307, 308].includes(response.statusCode)) {
          response.resume()
          if (localApi || !response.headers.location) { reject(cacheError('INVALID_REDIRECT', '缓存来源重定向无效')); return }
          let target
          try { target = new URL(response.headers.location, url) } catch { reject(cacheError('INVALID_REDIRECT', '缓存来源重定向无效')); return }
          requestStream(target.href, { signal, artwork, allowLocalTestUrls, redirects: redirects + 1 }).then(resolve, reject)
          return
        }
        // The local API intentionally returns business errors (including 20017) as HTTP 502.
        if (response.statusCode !== 200 && !localApi) {
          response.resume()
          reject(cacheError(response.statusCode === 401 || response.statusCode === 403 ? 'PERMISSION' : 'NETWORK', '暂时无法下载缓存'))
          return
        }
        response.on('error', () => {})
        resolve(response)
      })
      req.setTimeout(15_000, () => req.destroy(cacheError('NETWORK', '缓存请求超时')))
      req.on('error', reject)
    }, reject).catch(reject)
  }).catch(error => {
    if (error.name === 'AbortError') throw cacheError('CANCELLED', '缓存任务已停止')
    if (['INVALID_URL', 'INVALID_REDIRECT', 'PERMISSION', 'NETWORK', 'CANCELLED'].includes(error.code)) throw error
    throw cacheError('NETWORK', '缓存网络请求失败')
  })
}

/** All disk state and downloads live in one Worker; the main process only holds opaque leases. */
function createCacheEngine({ cacheRoot, apiBase = API_BASE, allowLocalTestUrls = false, limitBytesOverride, retryBaseDelayMs = 1000, taglibPath, openPlaybackStream, onState = () => {}, onAuthExpired = () => {}, onSourceReady = () => {} }) {
  let root = path.resolve(cacheRoot)
  const accounts = new Map()
  const unreadableAccounts = new Set()
  const unmeasuredAccounts = new Set()
  const indexDigests = new Map()
  const fileSizes = new Map()
  const removedPlaylists = new Map()
  const removingSongs = new Set()
  const active = new Map()
  const playbackLeases = new WeakMap()
  const upgrades = new Map()
  const leases = new Map()
  const deferredDeletes = new Map()
  const verifiedFiles = new WeakMap()
  const verifiedLyrics = new WeakMap()
  const pendingAccess = new Map()
  const evicting = new Set()
  let session = null
  let authPaused = false
  let current = null
  let generation = 0
  let revision = 0
  let enabled = true
  let configured = false
  let concurrency = 3
  let qualityPreference = '128'
  let limitBytes = limitBytesOverride ?? 2 * 1024 ** 3
  let usedBytes = 0
  let stopped = false
  let schedulerTimer = null
  let accessTimer = null
  let accessRevision = 0
  let trimPending = false
  let lastUsageReport = 0
  let capacityChain = Promise.resolve()
  let diskChain = Promise.resolve()
  let migration = null
  let migrationWarning = null
  const retiredDirectories = []

  function filePath(account, name) {
    if (!/^[a-f\d]{64}$/.test(account) || !/^[a-f\d]{64}(?:\.[a-z\d]{1,16}){1,2}$/.test(name)) throw cacheError('INVALID_PATH', '缓存文件索引无效')
    return path.join(root, account, name)
  }
  function emptyIndex(account) { return { version: 1, account, playlists: [], songs: {}, lyrics: {}, artworks: {}, paused: false, suppressed: false } }
  function indexPath(index) { return path.join(root, index.account, 'index.json') }
  function withDisk(operation) { const result = diskChain.then(operation); diskChain = result.catch(() => {}); return result }
  function withCapacity(operation) { const result = capacityChain.then(operation); capacityChain = result.catch(() => {}); return result }

  /** Maintain the quota from successful file operations; enumerate only when opening a cache directory. */
  function accountFileSize(filename, size) {
    const key = path.relative(root, filename)
    usedBytes += size - (fileSizes.get(key) || 0)
    if (size) fileSizes.set(key, size)
    else fileSizes.delete(key)
  }

  async function discardFile(filename) {
    await fsp.rm(filename, { force: true })
    accountFileSize(filename, 0)
  }

  async function measureDirectory(directory = root) {
    let entries
    try { entries = await fsp.readdir(directory, { withFileTypes: true }) } catch (error) { if (error.code === 'ENOENT') return; throw error }
    for (const entry of entries) {
      const target = path.join(directory, entry.name)
      if (entry.isDirectory() && directory === root && /^[a-f\d]{64}$/.test(entry.name)) await measureAccount(entry.name)
      else if (entry.isDirectory()) await measureDirectory(target)
      else if (entry.isFile()) {
        if (!fileSizes.has(path.relative(root, target))) {
          try { accountFileSize(target, (await fsp.stat(target)).size) } catch (error) { if (error.code !== 'ENOENT') throw error }
        }
      }
    }
  }

  /** A locked account can have unknown size. Keep healthy reads available while quota admissions wait. */
  async function measureAccount(account) {
    if (unmeasuredAccounts.has(account)) {
      for (const key of fileSizes.keys()) if (key.startsWith(account + path.sep)) accountFileSize(path.join(root, key), 0)
    }
    try {
      await measureDirectory(path.join(root, account))
      unmeasuredAccounts.delete(account)
    } catch (error) {
      unmeasuredAccounts.add(account)
      console.warn('[playlistCacheWorker] 账号目录暂时无法计量', { code: error.code })
    }
  }

  async function writeIndex(index) {
    const access = pendingAccess.get(index)
    const serialized = JSON.stringify(index)
    const target = indexPath(index)
    await fsp.mkdir(path.dirname(target), { recursive: true })
    const temp = `${target}.${crypto.randomBytes(6).toString('hex')}.tmp`
    try {
      await fsp.writeFile(temp, serialized, { mode: 0o600 })
      // Windows scanners may briefly hold the old index; retry without unlinking the valid copy.
      for (let attempt = 0; ; attempt++) {
        try { await fsp.rename(temp, target); break } catch (error) {
          if (!['EPERM', 'EBUSY', 'EACCES'].includes(error.code) || attempt >= 3) throw error
          await new Promise(resolve => setTimeout(resolve, 25 * (attempt + 1)))
        }
      }
      accountFileSize(target, Buffer.byteLength(serialized))
      indexDigests.set(index.account, digest(serialized))
      if (pendingAccess.get(index) === access) pendingAccess.delete(index)
    } finally { await fsp.rm(temp, { force: true }).catch(() => {}) }
  }

  function reservedBytes() { return [...active.values()].reduce((sum, item) => sum + Math.max(0, (item.reserved || 0) - (item.written || 0)), 0) }
  function indexWriteBudget(indices) {
    let bytes = 0
    for (const index of indices) bytes = Math.max(bytes, Buffer.byteLength(JSON.stringify(index)))
    return bytes
  }

  // Called only under capacityChain. Metadata's temporary atomic-write copy counts too.
  async function ensureSpace(extra, canEvict = true, protect = null) {
    const changed = new Set()
    if (limitBytes >= 0 && unmeasuredAccounts.size) {
      if (!canEvict) return null
      throw Object.assign(cacheError('SPACE', '部分缓存目录无法读取，暂无法核实剩余配额。'), { changed })
    }
    if (limitBytes < 0 || usedBytes + reservedBytes() + extra <= limitBytes) return changed
    if (!canEvict) return null
    const candidates = []
    for (const index of accounts.values()) {
      for (const record of Object.values(index.songs)) {
        if (record.file && !isLeased(index.account, record.file) && ![...active.values()].some(item => item.record === record || item.previous === record)) candidates.push({ index, record, kind: 'song' })
      }
      for (const record of Object.values(index.artworks)) if (record.file && !isLeased(index.account, record.file) && ![...active.values()].some(item => item.record === record)) candidates.push({ index, record, kind: 'artwork' })
      for (const [key, record] of Object.entries(index.lyrics)) if (record.file && record !== protect) candidates.push({ index, record, key, kind: 'lyric' })
    }
    candidates.sort((a, b) => (a.record.lastUsed || 0) - (b.record.lastUsed || 0))
    let required = usedBytes + reservedBytes() + extra - limitBytes
    let recoverable = 0
    const selected = []
    for (const candidate of candidates) {
      const size = fileSizes.get(path.join(candidate.index.account, candidate.record.file)) || 0
      if (!size) continue
      const indexSize = fileSizes.get(path.join(candidate.index.account, 'index.json')) || 0
      required = Math.max(required, usedBytes + reservedBytes() + indexSize - limitBytes)
      selected.push(candidate)
      recoverable += size
      if (recoverable >= required) break
    }
    if (recoverable < required) throw Object.assign(cacheError('SPACE', '缓存空间不足'), { changed })
    for (const candidate of selected) evicting.add(candidate.record)
    try {
      for (const candidate of selected) {
        await removeRecord(candidate.index, candidate.record, candidate.kind, candidate.key)
        changed.add(candidate.index)
      }
    } catch (error) { error.changed = changed; throw error }
    finally { for (const candidate of selected) evicting.delete(candidate.record) }
    if (usedBytes + reservedBytes() + extra > limitBytes) throw Object.assign(cacheError('SPACE', '缓存空间不足'), { changed })
    return changed
  }

  async function persist(index, allowEviction = Boolean(index)) {
    return withCapacity(async () => {
      const indices = index ? new Set([index]) : new Set(pendingAccess.keys())
      if (!indices.size) return
      // Account for the full new index before it is written, including large playlist snapshots.
      let changed
      try { changed = await ensureSpace(indexWriteBudget(indices), allowEviction) } catch (error) {
        if (error.changed?.size) await withDisk(async () => { for (const item of error.changed) if (item !== index) await writeIndex(item) })
        throw error
      }
      if (!changed) return
      for (const item of indices) changed.add(item)
      return withDisk(async () => {
        for (const item of changed) await writeIndex(item)
      })
    })
  }

  /** A removal must publish its smaller index before deleting files, without evicting a different account. */
  function commitRemoval(index) {
    return withCapacity(() => withDisk(() => writeIndex(index)))
  }

  async function flushAccess() {
    try { await persist() } catch (error) {
      console.warn('[playlistCacheWorker] 无法保存缓存最近访问记录', { name: error?.name, code: error?.code })
    }
  }

  /** Keep LRU current in memory and coalesce access-only index writes across leases and playlist visits. */
  function touchIndex(index) {
    pendingAccess.set(index, ++accessRevision)
    if (accessTimer) return
    accessTimer = setTimeout(() => {
      accessTimer = null
      if (!migration && !stopped) void flushAccess()
    }, ACCESS_FLUSH_MS)
    accessTimer.unref?.()
  }

  /** A directory whose index cannot be understood stays read-only until it can be reopened safely. */
  async function loadAccount(account) {
    const directory = path.join(root, account)
    const children = await fsp.readdir(directory, { withFileTypes: true })
    let index
    let serialized
    try {
      serialized = await fsp.readFile(path.join(directory, 'index.json'), 'utf8')
      index = JSON.parse(serialized)
    } catch (error) {
      if (error.code !== 'ENOENT' || children.length) throw error
      index = emptyIndex(account)
    }
    if (!index || index.version !== 1 || index.account !== account || !Array.isArray(index.playlists) ||
        [index.songs, index.lyrics, index.artworks].some(value => !value || typeof value !== 'object' || Array.isArray(value))) {
      throw cacheError('CACHE_INDEX_UNAVAILABLE', '缓存索引格式无法识别，已保留原文件。')
    }
    index.playlists = index.playlists.filter(item => item && typeof item === 'object' && item.id != null && Array.isArray(item.songs))
      .map(item => ({ ...publicData(item), id: String(item.id), songs: publicData(item.songs.filter(song => song && typeof song === 'object')), name: String(item.name || '歌单'), isFavorite: item.isFavorite === true }))
    for (const [key, record] of Object.entries(index.songs)) {
      if (!record || typeof record !== 'object' || !normalizeHash(record.hash) || !record.song || typeof record.song !== 'object' ||
          (isCloud(record.song) ? record.quality !== 'original' || !record.song.sourceUserId || digest(String(record.song.sourceUserId)) !== index.account : !QUALITY.has(record.quality)) ||
          key !== songKey(record.song, record.quality)) { delete index.songs[key]; continue }
      if (record.status === 'evicted' && !record.file) { delete index.songs[key]; continue }
      record.kind = 'song'
      record.key = key
      record.song = publicData(record.song)
      if (record.detail) record.detail = publicData(record.detail)
      if (record.file) {
        try { filePath(account, record.file) } catch { delete index.songs[key] }
      }
    }
    for (const [key, record] of Object.entries(index.artworks)) {
      if (!record || typeof record !== 'object' || !/^[a-f\d]{64}$/.test(key) || typeof record.url !== 'string' || digest(record.url) !== key) { delete index.artworks[key]; continue }
      record.kind = 'artwork'
      record.key = key
      if (record.file) { try { filePath(account, record.file) } catch { delete index.artworks[key] } }
    }
    for (const [hash, lyric] of Object.entries(index.lyrics)) {
      if (!normalizeHash(hash) || !lyric || typeof lyric !== 'object' ||
          (lyric.file && !/^[a-f\d]{64}\.lyric$/.test(lyric.file))) delete index.lyrics[hash]
    }
    for (const record of [...Object.values(index.songs), ...Object.values(index.artworks)]) {
      if (['downloading', 'queued', 'waiting-network'].includes(record.status)) { record.status = 'queued'; record.attempts = 0; record.nextAttempt = 0 }
      if (record.status === 'complete') {
        let valid = false
        try {
          if (record.file) {
            const target = filePath(account, record.file)
            const { size } = await fsp.stat(target)
            accountFileSize(target, size)
            valid = size === record.size
          }
        } catch (error) { if (error.code !== 'ENOENT') throw error }
        if (!valid) {
          if (record.kind === 'artwork') delete index.artworks[record.key]
          else delete index.songs[record.key]
        }
      }
    }
    // Interrupted files are never published and are removed before resuming the original request.
    for (const child of children) {
      if (child.isFile() && /^(?:[a-f\d]{64}\.[a-f\d]{16}\.part|(?:index\.json|[a-f\d]{64}\.lyric)\.[a-f\d]{12}\.tmp)$/.test(child.name)) await discardFile(path.join(directory, child.name))
    }
    accounts.set(account, index)
    if (serialized == null) indexDigests.delete(account)
    else indexDigests.set(account, digest(serialized))
  }

  async function tryLoadAccount(account) {
    try {
      await loadAccount(account)
      unreadableAccounts.delete(account)
    } catch (error) {
      unreadableAccounts.add(account)
      console.warn('[playlistCacheWorker] 无法读取缓存索引，保留该目录中的全部文件', { name: error.name, code: error.code })
    }
  }

  const ready = (async () => {
    await fsp.mkdir(root, { recursive: true })
    for (const entry of await fsp.readdir(root, { withFileTypes: true })) {
      if (entry.isDirectory() && /^[a-f\d]{64}$/.test(entry.name)) await tryLoadAccount(entry.name)
    }
    await measureDirectory()
  })()

  function snapshot() {
    return {
      revision: ++revision, generation, userId: session?.userId ?? null, enabled, usedBytes, limitBytes, usageIncomplete: unmeasuredAccounts.size > 0,
      cacheDirectory: root,
      migration: migration ? { phase: migration.phase, copiedBytes: migration.copiedBytes, verifiedBytes: migration.verifiedBytes, totalBytes: migration.totalBytes, targetDirectory: migration.targetRoot } : null,
      migrationWarning, ...(session && !current ? { error: { code: 'CACHE_INDEX_UNAVAILABLE', message: '缓存索引暂时无法读取，已有文件已保留。请检查目录权限后重试。' } } : {}),
      cachedSongCount: new Set(Object.values(current?.songs || {}).filter(record => record.status === 'complete' && record.file).map(record => songIdentity(record.song))).size,
      playlists: (current?.playlists || []).map(playlist => {
        const allHashes = playlist.songs.map(songHash)
        const identities = new Set(playlist.songs.map(songIdentity))
        const matching = Object.values(current.songs).filter(record => identities.has(songIdentity(record.song)))
        const hashes = [...new Set(matching.filter(record => record.status === 'complete' && record.file).map(record => record.hash))]
        const cachedIdentities = new Set(matching.filter(record => record.status === 'complete' && record.file).map(record => songIdentity(record.song)))
        const statuses = matching.map(record => record.status)
        const status = !enabled || current.paused || authPaused || playlist.paused ? 'paused'
          : statuses.includes('downloading') || statuses.includes('queued') ? 'caching'
            : statuses.includes('space') ? 'space'
              : statuses.includes('waiting-network') ? 'waiting-network'
                : statuses.includes('failed') ? 'failed' : 'idle'
        return { id: playlist.id, name: playlist.name, isFavorite: playlist.isFavorite, total: allHashes.length, cached: playlist.songs.filter(song => cachedIdentities.has(songIdentity(song))).length, hashes, status, error: matching.find(record => record.error)?.error || null }
      })
    }
  }
  function publish() { if (!stopped) onState(snapshot()) }
  function isCurrent(task) { return !stopped && task.generation === generation && task.account === current?.account && active.get(task.id) === task }
  function isLeased(account, file) { return [...leases.values()].some(lease => lease.account === account && lease.file === file) }
  function selectedPlaylist(id) { return id == null ? current?.playlists.find(item => item.isFavorite) : current?.playlists.find(item => String(item.id) === String(id)) }
  function recordsFor(id) {
    if (!current) return []
    if (id == null) return Object.values(current.songs)
    const identities = new Set(selectedPlaylist(id)?.songs.map(songIdentity) || [])
    return Object.values(current.songs).filter(record => identities.has(songIdentity(record.song)))
  }
  function recordAllowed(record) {
    if (removingSongs.has(record)) return false
    if (!current || current.paused || authPaused || current.suppressed) return false
    if (record.kind === 'artwork') return true
    const playlists = current.playlists.filter(item => item.songs.some(song => songIdentity(song) === songIdentity(record.song)))
    return !playlists.length || playlists.some(item => !item.paused)
  }

  async function removeRecord(index, record, kind, key) {
    if (record.file) {
      const file = filePath(index.account, record.file)
      if (isLeased(index.account, record.file)) deferredDeletes.set(file, { account: index.account, file: record.file })
      else await discardFile(file)
    }
    if (kind === 'song') {
      if (index.songs[record.key] === record) delete index.songs[record.key]
      delete record.file
      record.status = 'evicted'
    }
    else if (kind === 'lyric') delete index.lyrics[key]
    else if (index.artworks[record.key] === record) delete index.artworks[record.key]
  }

  /** Reserve all in-flight bytes before writing; active downloads and granted leases are protected. */
  async function reserve(task, bytes) {
    return withCapacity(async () => {
      if (!isCurrent(task) || task.controller.signal.aborted) throw cacheError('CANCELLED', '缓存任务已停止')
      if (!Number.isSafeInteger(bytes) || bytes <= 0) throw cacheError('INVALID_AUDIO', '缓存文件长度无效')
      task.reserved = bytes
      try {
        // Reserve metadata growth for completion as well as its full temporary atomic copy.
        const changed = await ensureSpace(indexWriteBudget([task.index]) + 4096)
        await withDisk(async () => { for (const index of changed) await writeIndex(index) })
      } catch (error) {
        task.reserved = 0
        if (error.changed?.size) await withDisk(async () => { for (const index of error.changed) await writeIndex(index) })
        throw error
      }
    })
  }

  async function api(route, params, task) {
    const url = new URL(route, apiBase)
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value))
    if (session?.token) url.searchParams.set('cookie', `token=${encodeURIComponent(session.token)};userid=${encodeURIComponent(session.userId)}`)
    const response = await requestStream(url.href, { signal: task.controller.signal, localApi: true, allowLocalTestUrls })
    const chunks = []
    let length = 0
    for await (const chunk of response) {
      length += chunk.length
      if (length > 4 * 1024 ** 2) throw cacheError('INVALID_RESPONSE', '缓存接口响应过大')
      chunks.push(chunk)
    }
    let result
    try { result = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { throw cacheError(response.statusCode >= 400 ? 'NETWORK' : 'INVALID_RESPONSE', '缓存接口响应无效') }
    if (Number(result?.error_code ?? result?.data?.error_code) === 20017) throw cacheError('AUTH_EXPIRED', '登录状态已失效')
    if (result?.error_code === 'UPSTREAM_AUTH_UNCONFIRMED') throw cacheError('AUTH_UNCONFIRMED', '暂时无法确认登录状态，请稍后重试')
    if (response.statusCode >= 400 || Number(result?.status) === 0) throw cacheError(Number(result?.status) === 0 ? 'PERMISSION' : 'NETWORK', '暂时无法获取完整歌曲')
    return result
  }

  async function download(task, url, artwork, responseMeta = {}, sharedResponse) {
    const response = sharedResponse || await requestStream(url, { signal: task.controller.signal, artwork, allowLocalTestUrls })
    const declared = response.headers['content-length'] == null ? null : Number(response.headers['content-length'])
    const expected = declared ?? (Number(responseMeta.filesize) || (artwork ? 8 * 1024 ** 2 : 64 * 1024 ** 2))
    if (artwork && expected > 16 * 1024 ** 2) { response.destroy(); throw cacheError('INVALID_IMAGE', '封面文件过大') }
    try { await reserve(task, expected) } catch (error) { response.destroy(); throw error }
    const base = digest(`${artwork ? 'artwork' : 'audio'}:${task.record.key}`)
    const temporary = filePath(task.account, `${base}.${crypto.randomBytes(8).toString('hex')}.part`)
    let handle
    const sha = crypto.createHash('sha256')
    let head = Buffer.alloc(0)
    try {
      handle = await fsp.open(temporary, 'wx', 0o600)
      for await (const chunk of response) {
        if (!isCurrent(task) || task.controller.signal.aborted) throw cacheError('CANCELLED', '缓存任务已停止')
        if (task.written + chunk.length > task.reserved) throw cacheError('INVALID_AUDIO', '缓存实际长度超过声明长度')
        if (head.length < 8192) head = Buffer.concat([head, chunk.subarray(0, 8192 - head.length)])
        sha.update(chunk)
        await handle.writeFile(chunk)
        task.written += chunk.length
        accountFileSize(temporary, task.written)
        if (Date.now() - lastUsageReport >= 500) {
          lastUsageReport = Date.now()
          publish()
        }
      }
      const minimum = artwork ? 12 : 128
      if (task.written < minimum || (declared != null && task.written !== declared) || (Number(responseMeta.filesize) > 0 && task.written !== Number(responseMeta.filesize))) throw cacheError('INVALID_AUDIO', '缓存文件传输不完整')
      const format = detectFormat(head, artwork)
      if (!format) throw cacheError(artwork ? 'INVALID_IMAGE' : 'INVALID_AUDIO', '缓存文件格式无效')
      await handle.sync()
      await handle.close()
      handle = null
      if (!isCurrent(task) || task.controller.signal.aborted) throw cacheError('CANCELLED', '缓存任务已停止')
      // A cleared resource can still have an active playback lease; never overwrite it.
      const file = `${base}.${crypto.randomBytes(8).toString('hex')}.${format}`
      await fsp.rename(temporary, filePath(task.account, file))
      accountFileSize(temporary, 0)
      accountFileSize(filePath(task.account, file), task.written)
      if (!isCurrent(task) || task.controller.signal.aborted) {
        await discardFile(filePath(task.account, file))
        throw cacheError('CANCELLED', '缓存任务已停止')
      }
      return { file, size: task.written, sha256: sha.digest('hex'), extname: format, mime: MIME[format], bitrate: Number(responseMeta.bitrate) || null }
    } finally {
      response.destroy()
      if (handle) await handle.close().catch(() => {})
      await discardFile(temporary).catch(error => console.warn('[playlistCacheWorker] 临时文件清理失败', { code: error.code }))
    }
  }

  /** Reuse only an authorized full rendition. Interrupted playback falls back through the normal verified download. */
  async function downloadAuthorizedSong(task, url, response) {
    const leaseId = playbackLeases.get(task.record)
    playbackLeases.delete(task.record)
    if (!isCurrent(task) || task.controller.signal.aborted) throw cacheError('CANCELLED', '缓存任务已停止')
    const shared = leaseId && await openPlaybackStream?.({ generation, userId: session.userId, leaseId,
      identity: `${session.userId}:${songIdentity(task.record.song)}`, url, size: Number(response.filesize) || 0 })
    if (!shared?.stream) return download(task, url, false, response)
    const input = Readable.fromWeb(shared.stream, { signal: task.controller.signal })
    input.on('error', () => { /* The async iterator receives failures even while reserving disk space. */ })
    const timeout = setTimeout(() => input.destroy(cacheError('PLAYBACK_STREAM_LOST', '播放流已停止')), 8000)
    const body = Readable.from(async function* () {
      try {
        for await (const chunk of input) { timeout.refresh(); yield chunk }
      } catch { throw cacheError('PLAYBACK_STREAM_LOST', '播放流未完整传输') }
    }())
    body.headers = { 'content-length': String(shared.size) }
    try { return await download(task, url, false, response, body) }
    catch (error) {
      if (!isCurrent(task) || task.controller.signal.aborted || !['PLAYBACK_STREAM_LOST', 'INVALID_AUDIO'].includes(error.code)) throw error
      task.written = 0
      task.reserved = 0
    } finally {
      clearTimeout(timeout)
      input.destroy()
    }
    return download(task, url, false, response)
  }

  async function run(task) {
    const { record, index } = task
    record.status = 'downloading'
    record.error = null
    publish()
    try {
      let result
      if (task.artwork) result = await download(task, record.url, true)
      else {
        let detail = record.song
        if (!isCloud(detail) && !detail.album_audio_id) {
          const response = await api('/audio', { hash: record.hash }, task)
          if (Number(response.status) === 1 && response.data?.length) detail = { ...detail, ...publicData(response.data[0]), hash: record.hash }
        }
        if (isCloud(detail) && String(detail.sourceUserId) !== String(session?.userId)) throw cacheError('PERMISSION', '云盘歌曲不属于当前账号')
        let response = isCloud(detail)
          ? await api('/user/cloud/url', { hash: record.hash, audio_id: detail.audio_id || 0,
            album_audio_id: detail.album_audio_id || 0, name: detail.originalName || detail.name || '' }, task)
          : await api('/song/url', { hash: record.hash, album_id: detail.album_id || 0, album_audio_id: detail.album_audio_id || 0, quality: record.quality }, task)
        if (isCloud(detail)) response = { ...response, ...(response.data && !Array.isArray(response.data) ? response.data : {}),
          status: response.status, url: response.url ?? response.play_url ?? response.data?.url ?? response.data?.play_url }
        if (Number(response.status) !== 1 || isPreview(response)) throw cacheError('PERMISSION', '没有完整歌曲的缓存权限')
        const url = Array.isArray(response.url) ? response.url[0] : response.url
        if (typeof url !== 'string' || !url) throw cacheError('PERMISSION', '没有完整歌曲的缓存权限')
        result = await downloadAuthorizedSong(task, url, response)
        result.detail = publicData(detail)
      }
      if (!isCurrent(task) || task.controller.signal.aborted) {
        // Logout or disable may arrive after rename while download() closes and cleans the temporary file.
        await discardFile(filePath(index.account, result.file))
        return
      }
      if (task.previous && encodedQualityRank(result) <= encodedQualityRank(task.previous)) {
        await discardFile(filePath(index.account, result.file))
        return
      }
      Object.assign(record, result, { status: 'complete', error: null, attempts: 0, lastUsed: Date.now() })
      if (task.previous) index.songs[record.key] = record
      try { await persist(index) } catch (error) {
        if (task.previous) index.songs[record.key] = task.previous
        throw error
      }
      if (task.previous) {
        try { await removeRecord(index, task.previous, 'song') }
        catch (error) { console.warn('[playlistCacheWorker] 原音质文件暂未清理', { code: error.code }) }
      }
      if (!task.artwork && isCurrent(task)) {
        try {
          onSourceReady({ generation, userId: session.userId,
            hash: record.hash, quality: record.quality, source: isCloud(record.song) ? 'cloud' : 'catalog',
            ...(isCloud(record.song) ? { sourceUserId: String(record.song.sourceUserId) } : {}) })
        } catch {
          // Analysis notification is optional; its failure must not remove a complete playable file.
        }
      }
    } catch (error) {
      if (!isCurrent(task) || task.controller.signal.aborted) return
      // Publication can succeed before an index write fails; do not leave unusable quota behind.
      if (record.file) {
        await discardFile(filePath(index.account, record.file)).catch(error => console.warn('[playlistCacheWorker] 未提交的文件清理失败', { code: error.code }))
        delete record.file
        delete record.size
        delete record.sha256
      }
      const noRetry = ['PERMISSION', 'AUTH_EXPIRED', 'AUTH_UNCONFIRMED', 'INVALID_AUDIO', 'INVALID_IMAGE', 'INVALID_URL', 'INVALID_RESPONSE'].includes(error.code)
      record.attempts = (record.attempts || 0) + 1
      record.status = error.code === 'SPACE' ? 'space' : !noRetry && record.attempts < 3 ? 'waiting-network' : 'failed'
      record.error = { code: error.code || 'CACHE_FAILED', message: error.code === 'SPACE' ? '缓存空间不足'
        : error.code === 'AUTH_UNCONFIRMED' ? error.message : noRetry ? '歌曲或封面无法完整缓存' : '缓存下载失败，请联网后重试' }
      record.nextAttempt = Date.now() + Math.min(30_000, Math.max(10, retryBaseDelayMs) * 2 ** record.attempts)
      if (error.code === 'AUTH_EXPIRED' && isCurrent(task)) {
        authPaused = true
        onAuthExpired({ generation, userId: session.userId })
        for (const other of active.values()) if (other !== task) { other.record.status = 'queued'; other.controller.abort() }
      }
      await persist(index, false)
    } finally {
      if (upgrades.get(record.key) === record) upgrades.delete(record.key)
      if (active.get(task.id) === task) active.delete(task.id)
      publish()
      schedule()
    }
  }

  function schedule() {
    if (schedulerTimer) { clearTimeout(schedulerTimer); schedulerTimer = null }
    if (stopped || migration || !enabled || !session || !current || current.paused || authPaused || current.suppressed) return
    const queue = [...Object.values(current.songs), ...upgrades.values(), ...Object.values(current.artworks)]
      .filter(record => (record.status === 'queued' || record.status === 'waiting-network' && record.nextAttempt <= Date.now()) && recordAllowed(record))
    queue.sort((a, b) => (b.requestedAt || 0) - (a.requestedAt || 0))
    for (const record of queue) {
      if (active.size >= concurrency) break
      const id = `${current.account}:${record.key}`
      if (active.has(id)) continue
      const previous = upgrades.get(record.key) === record ? current.songs[record.key] : null
      const task = { id, account: current.account, index: current, record, previous, generation, artwork: record.kind === 'artwork', controller: new AbortController(), reserved: 0, written: 0 }
      active.set(id, task)
      task.promise = run(task).catch(() => { record.status = 'failed'; record.error = { code: 'DISK', message: '缓存文件写入失败，请检查磁盘' }; publish() })
    }
    const waiting = Object.values(current.songs).concat(Object.values(current.artworks)).filter(record => record.status === 'waiting-network' && recordAllowed(record))
    if (waiting.length) {
      const delay = Math.max(100, Math.min(...waiting.map(record => record.nextAttempt)) - Date.now())
      schedulerTimer = setTimeout(() => { schedulerTimer = null; schedule() }, delay)
      schedulerTimer.unref?.()
    }
  }

  async function cancelActive(status = 'queued', predicate = () => true, save = true) {
    const tasks = [...active.values()].filter(predicate)
    for (const task of tasks) { if (task.record.status === 'downloading') task.record.status = status; task.controller.abort() }
    await Promise.allSettled(tasks.map(task => task.promise))
    if (save) for (const index of new Set(tasks.map(task => task.index))) await persist(index, false)
  }

  /** Resolve every existing directory component without following user-supplied links. */
  async function migrationDirectory(directory, allowMissingLeaf = false) {
    if (typeof directory !== 'string' || !path.isAbsolute(directory) || directory.includes('\0')) throw cacheError('CACHE_MIGRATION_PATH', '请选择有效的绝对目录。')
    const resolved = path.resolve(directory)
    const parts = []
    for (let currentPath = resolved; ; currentPath = path.dirname(currentPath)) {
      parts.unshift(currentPath)
      if (path.dirname(currentPath) === currentPath) break
    }
    for (const currentPath of parts) {
      let stat
      try { stat = await fsp.lstat(currentPath) } catch (error) {
        if (allowMissingLeaf && currentPath === resolved && error.code === 'ENOENT') return path.join(await fsp.realpath(path.dirname(resolved)), path.basename(resolved))
        throw error
      }
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw cacheError('CACHE_MIGRATION_PATH', '缓存目录不能是文件、符号链接或目录链接。')
    }
    return fsp.realpath(resolved)
  }

  function migrationPathsOverlap(first, second) {
    const relative = path.relative(first, second)
    return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
  }

  function sameFile(first, second) { return first.dev === second.dev && first.ino === second.ino }

  async function migrationHash(filename, transaction, report = false) {
    const hash = crypto.createHash('sha256')
    const handle = await fsp.open(filename, 'r')
    try {
      const buffer = Buffer.allocUnsafe(256 * 1024)
      let position = 0
      while (true) {
        if (stopped) throw cacheError('CACHE_MIGRATION_CANCELLED', '应用正在退出，缓存迁移已停止。')
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, position)
        if (!bytesRead) break
        position += bytesRead
        hash.update(buffer.subarray(0, bytesRead))
        if (report) { transaction.verifiedBytes += bytesRead; migrationProgress(transaction) }
      }
      return hash.digest('hex')
    } finally { await handle.close() }
  }

  function migrationProgress(transaction, force = false) {
    if (!force && Date.now() - transaction.lastReport < 100) return
    transaction.lastReport = Date.now()
    publish()
  }

  /** Delete only files created/copied by this transaction; unrelated or replaced files survive. */
  async function removeMigrationFiles(transaction, directory, source = false) {
    let complete = true
    try { await migrationDirectory(directory) } catch (error) { return error.code === 'ENOENT' }
    for (const entry of transaction.entries) {
      const filename = path.join(directory, entry.relative)
      try {
        await migrationDirectory(path.dirname(filename))
        const stat = await fsp.lstat(filename)
        const expected = source ? entry.sourceStat : entry.targetStat
        if (!expected || !stat.isFile() || stat.isSymbolicLink() || !sameFile(stat, expected)) { complete = false; continue }
        // A second client or external process might have updated the old cache after the snapshot.
        if ((source || transaction.published && directory === transaction.targetRoot) && (stat.size !== entry.size || await migrationHash(filename, transaction) !== entry.sha256)) { complete = false; continue }
        if (source) {
          const account = path.dirname(entry.relative)
          const name = path.basename(entry.relative)
          const index = accounts.get(account)
          const referenced = name === 'index.json' || isLeased(account, name) || index && [...Object.values(index.songs), ...Object.values(index.artworks), ...Object.values(index.lyrics)].some(record => record.file === name)
          if (referenced) {
            const destination = path.join(root, entry.relative)
            await migrationDirectory(path.dirname(destination))
            const targetStat = await fsp.lstat(destination)
            if (!targetStat.isFile() || targetStat.isSymbolicLink()) { complete = false; continue }
            const exact = targetStat.size === entry.size && await migrationHash(destination, transaction) === entry.sha256
            // Normal LRU/queue changes atomically rewrite index.json after commit.
            if (!exact && !(name === 'index.json' && index && await fsp.readFile(destination, 'utf8') === JSON.stringify(index))) { complete = false; continue }
          }
        }
        await fsp.unlink(filename)
      } catch (error) { if (error.code !== 'ENOENT') complete = false }
    }
    for (const name of transaction.directories.slice().reverse()) {
      try { await migrationDirectory(path.join(directory, name)); await fsp.rmdir(path.join(directory, name)) } catch (error) { if (error.code !== 'ENOENT') complete = false }
    }
    if (source || !transaction.targetExisted || directory !== transaction.targetRoot) {
      try { await fsp.rmdir(directory) } catch (error) { if (error.code !== 'ENOENT') complete = false }
    }
    return complete
  }

  /** Validate every account before migration rewrites any source index, including accounts added after startup. */
  async function checkMigrationIndexes() {
    const owners = new Set([...accounts.keys(), ...unreadableAccounts])
    for (const entry of await fsp.readdir(root, { withFileTypes: true })) {
      if (entry.isDirectory() && /^[a-f\d]{64}$/.test(entry.name)) owners.add(entry.name)
    }
    for (const account of owners) {
      try {
        if (!accounts.has(account) || unreadableAccounts.has(account)) await tryLoadAccount(account)
        if (unmeasuredAccounts.has(account)) await measureAccount(account)
        if (unreadableAccounts.has(account) || unmeasuredAccounts.has(account)) throw cacheError('CACHE_MIGRATION_INDEX', '无法核对缓存目录')
        let stored = null
        try { stored = digest(await fsp.readFile(path.join(root, account, 'index.json'))) }
        catch (error) { if (error.code !== 'ENOENT') throw error }
        if (stored !== (indexDigests.get(account) || null)) throw cacheError('CACHE_MIGRATION_INDEX', '原缓存索引发生变化')
      } catch (error) {
        unreadableAccounts.add(account)
        pendingAccess.delete(accounts.get(account))
        accounts.delete(account)
        if (current?.account === account) current = null
        throw Object.assign(cacheError('CACHE_MIGRATION_INDEX', '源目录中存在无法读取或已变化的账号索引，已有缓存保留在原位置。'), { cause: error })
      }
    }
  }

  /** Freeze writes, copy all account data to a private staging folder, then publish a verified target. */
  async function prepareMigration(payload) {
    if (migration) throw cacheError('CACHE_MIGRATION_BUSY', '缓存正在迁移，请等待完成。')
    const sourceRoot = await migrationDirectory(root)
    const targetRoot = await migrationDirectory(payload?.targetRoot, true)
    if (migrationPathsOverlap(sourceRoot, targetRoot) || migrationPathsOverlap(targetRoot, sourceRoot)) throw cacheError('CACHE_MIGRATION_PATH', '新目录不能与当前缓存目录相同，也不能互相包含。')
    let targetExisted = false
    try {
      if ((await fsp.readdir(targetRoot)).length) throw cacheError('CACHE_MIGRATION_NOT_EMPTY', '目标缓存目录已有文件，请选择其他位置，原有文件不会被覆盖。')
      targetExisted = true
    } catch (error) { if (error.code !== 'ENOENT') throw error }
    const transaction = { sourceRoot: root, targetRoot, targetExisted, stagingRoot: null, publishing: false, published: false, phase: 'copying', copiedBytes: 0, verifiedBytes: 0, totalBytes: 0, lastReport: 0, entries: [], directories: [] }
    migration = transaction
    migrationWarning = null
    migrationProgress(transaction, true)
    try {
      if (schedulerTimer) clearTimeout(schedulerTimer)
      schedulerTimer = null
      await cancelActive('queued', () => true, false)
      await capacityChain
      await diskChain
      await checkMigrationIndexes()
      // Flush normalized indices and the cancelled queue before any file is copied.
      await withDisk(async () => { for (const index of accounts.values()) await writeIndex(index) })
      for (const directory of await fsp.readdir(sourceRoot, { withFileTypes: true })) {
        if (directory.isSymbolicLink()) throw cacheError('CACHE_MIGRATION_PATH', '原缓存中存在链接，请先检查缓存目录。')
        if (!directory.isDirectory() || !/^[a-f\d]{64}$/.test(directory.name)) continue
        await migrationDirectory(path.join(sourceRoot, directory.name))
        transaction.directories.push(directory.name)
        for (const entry of await fsp.readdir(path.join(sourceRoot, directory.name), { withFileTypes: true })) {
          if (entry.isSymbolicLink()) throw cacheError('CACHE_MIGRATION_PATH', '原缓存中存在链接，请先检查缓存目录。')
          if (!entry.isFile() || (entry.name !== 'index.json' && !/^[a-f\d]{64}(?:\.[a-z\d]{1,16}){1,2}$/.test(entry.name))) continue
          const relative = path.join(directory.name, entry.name)
          const sourceStat = await fsp.lstat(path.join(sourceRoot, relative))
          if (!sourceStat.isFile() || sourceStat.isSymbolicLink()) throw cacheError('CACHE_MIGRATION_PATH', '原缓存文件发生变化，请重试。')
          transaction.entries.push({ relative, size: sourceStat.size, sourceStat })
          transaction.totalBytes += sourceStat.size
        }
      }
      if (typeof fsp.statfs === 'function') {
        const disk = await fsp.statfs(path.dirname(targetRoot))
        if (disk.bavail * disk.bsize < transaction.totalBytes) throw cacheError('CACHE_MIGRATION_SPACE', '目标磁盘空间不足，请更换目录或释放空间后重试。')
      }
      transaction.stagingRoot = await fsp.mkdtemp(path.join(path.dirname(targetRoot), `.${path.basename(targetRoot)}.migration-`))
      for (const name of transaction.directories) await fsp.mkdir(path.join(transaction.stagingRoot, name))
      migrationProgress(transaction, true)
      const buffer = Buffer.allocUnsafe(256 * 1024)
      for (const entry of transaction.entries) {
        if (stopped) throw cacheError('CACHE_MIGRATION_CANCELLED', '应用正在退出，缓存迁移已停止。')
        const source = path.join(sourceRoot, entry.relative)
        const destination = path.join(transaction.stagingRoot, entry.relative)
        let input, output
        try {
          input = await fsp.open(source, 'r')
          if (!sameFile(await input.stat(), entry.sourceStat)) throw cacheError('CACHE_MIGRATION_CHANGED', '缓存文件在迁移期间发生变化，请重试。')
          output = await fsp.open(destination, 'wx', 0o600)
          entry.targetStat = await output.stat()
          const hash = crypto.createHash('sha256')
          let position = 0
          while (true) {
            if (stopped) throw cacheError('CACHE_MIGRATION_CANCELLED', '应用正在退出，缓存迁移已停止。')
            const { bytesRead } = await input.read(buffer, 0, buffer.length, position)
            if (!bytesRead) break
            hash.update(buffer.subarray(0, bytesRead))
            for (let written = 0; written < bytesRead;) {
              const result = await output.write(buffer, written, bytesRead - written, position + written)
              if (!result.bytesWritten) throw cacheError('CACHE_MIGRATION_WRITE', '无法完整写入目标缓存，请检查磁盘。')
              written += result.bytesWritten
            }
            position += bytesRead
            transaction.copiedBytes += bytesRead
            migrationProgress(transaction)
          }
          const after = await input.stat()
          if (position !== entry.size || after.size !== entry.size || after.mtimeMs !== entry.sourceStat.mtimeMs) throw cacheError('CACHE_MIGRATION_CHANGED', '缓存文件在迁移期间发生变化，请重试。')
          entry.sha256 = hash.digest('hex')
          await output.sync()
        } finally {
          await Promise.all([input?.close(), output?.close()])
        }
      }
      transaction.phase = 'verifying'
      migrationProgress(transaction, true)
      for (const entry of transaction.entries) {
        const filename = path.join(transaction.stagingRoot, entry.relative)
        if ((await fsp.stat(filename)).size !== entry.size || await migrationHash(filename, transaction, true) !== entry.sha256) throw cacheError('CACHE_MIGRATION_VERIFY', '迁移后的缓存校验失败，仍使用原目录，请重试。')
      }
      // Publish only complete data. A crash during copying leaves the chosen target reusable.
      await migrationDirectory(targetRoot, true)
      try {
        if ((await fsp.readdir(targetRoot)).length) throw cacheError('CACHE_MIGRATION_NOT_EMPTY', '目标缓存目录已有文件，请选择其他位置，原有文件不会被覆盖。')
        await fsp.rmdir(targetRoot)
      } catch (error) { if (error.code !== 'ENOENT') throw error }
      // Some Windows filesystem filters refuse renaming a nonempty directory even after all
      // handles close. Fall back to moving verified files into an exclusively created target.
      for (let attempt = 0; ; attempt++) {
        try { await fsp.rename(transaction.stagingRoot, targetRoot); break } catch (error) {
          if (!['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error
          if (attempt >= 2) {
            await fsp.mkdir(targetRoot)
            transaction.publishing = true
            for (const name of transaction.directories) await fsp.mkdir(path.join(targetRoot, name))
            for (const entry of transaction.entries) {
              const destination = path.join(targetRoot, entry.relative)
              let occupied = false
              try { await fsp.lstat(destination); occupied = true } catch (cause) { if (cause.code !== 'ENOENT') throw cause }
              if (occupied) throw cacheError('CACHE_MIGRATION_NOT_EMPTY', '目标缓存目录出现其他文件，迁移已停止，原有文件不会被覆盖。')
              await fsp.rename(path.join(transaction.stagingRoot, entry.relative), destination)
            }
            for (const name of transaction.directories) await fsp.rmdir(path.join(transaction.stagingRoot, name))
            await fsp.rmdir(transaction.stagingRoot)
            break
          }
          await new Promise(resolve => setTimeout(resolve, 40 * (attempt + 1)))
        }
      }
      transaction.published = true
      transaction.phase = 'committing'
      migrationProgress(transaction, true)
      return { ...snapshot(), targetRoot }
    } catch (error) {
      const cleanupRoots = new Set([transaction.stagingRoot, transaction.published || transaction.publishing ? targetRoot : null].filter(Boolean))
      for (const directory of cleanupRoots) if (!await removeMigrationFiles(transaction, directory)) migrationWarning = { code: 'CACHE_MIGRATION_CLEANUP', message: '迁移未生效，部分临时副本未能清理；原缓存保持可用。' }
      migration = null
      publish()
      schedule()
      if (String(error.code).startsWith('CACHE_MIGRATION_')) throw error
      const reason = error.code === 'ENOSPC' ? '目标磁盘空间不足，请释放空间后重试。' : ['EACCES', 'EPERM', 'EROFS'].includes(error.code) ? '无法写入所选目录，请选择有写入权限的位置。' : '缓存迁移失败，仍使用原目录，请检查磁盘后重试。'
      throw Object.assign(cacheError('CACHE_MIGRATION_FAILED', reason), { cause: error })
    }
  }

  /** Called only after the main process durably saves targetRoot; this phase changes memory only. */
  function commitMigration() {
    if (!migration?.published || migration.phase !== 'committing') throw cacheError('CACHE_MIGRATION_STATE', '缓存迁移尚未完成复制校验。')
    const transaction = migration
    root = transaction.targetRoot
    fileSizes.clear()
    usedBytes = 0
    for (const entry of transaction.entries) accountFileSize(path.join(root, entry.relative), entry.size)
    for (const lease of leases.values()) lease.path = filePath(lease.account, lease.file)
    const deferred = [...deferredDeletes.values()]
    deferredDeletes.clear()
    for (const entry of deferred) deferredDeletes.set(filePath(entry.account, entry.file), entry)
    retiredDirectories.push(transaction)
    migration = null
    publish()
    schedule()
    return snapshot()
  }

  /** A failed settings save discards only this transaction's copy and resumes the original queue. */
  async function rollbackMigration() {
    if (!migration) return snapshot()
    const transaction = migration
    if (transaction.stagingRoot && !await removeMigrationFiles(transaction, transaction.published ? transaction.targetRoot : transaction.stagingRoot)) migrationWarning = { code: 'CACHE_MIGRATION_CLEANUP', message: '迁移未生效，部分临时副本未能清理；原缓存保持可用。' }
    migration = null
    publish()
    schedule()
    return snapshot()
  }

  /** The main process waits for reads opened against old paths before requesting source cleanup. */
  async function finalizeMigration() {
    // Cleanup compares a rewritten target index with current state, including recent accesses.
    if (retiredDirectories.length) await flushAccess()
    for (let index = retiredDirectories.length - 1; index >= 0; index--) {
      const transaction = retiredDirectories[index]
      if (await removeMigrationFiles(transaction, transaction.sourceRoot, true)) retiredDirectories.splice(index, 1)
    }
    migrationWarning = retiredDirectories.length ? { code: 'CACHE_MIGRATION_CLEANUP', message: '新缓存目录已生效，部分原目录文件被占用或已更改，暂时保留。' } : null
    publish()
    return snapshot()
  }

  async function configure(settings = {}) {
    await ready
    const download = settings.download || settings
    const nextEnabled = download.offlinePlaylistCacheEnabled !== false
    const nextConcurrency = Number.isInteger(download.concurrentDownloads) ? Math.max(1, Math.min(10, download.concurrentDownloads)) : 3
    const size = CACHE_LIMITS[download.cacheSizeIndex] ?? CACHE_LIMITS[0]
    const nextLimit = limitBytesOverride ?? (size < 0 ? -1 : size * 1024 ** 2)
    const nextQuality = normalizeQuality(settings.playback?.quality)
    // Playback checkpoints also save settings. Only recheck disk usage when cache preferences change.
    if (configured && nextEnabled === enabled && nextConcurrency === concurrency &&
        nextLimit === limitBytes && nextQuality === qualityPreference) return snapshot()
    configured = false
    const previousLimit = limitBytes
    enabled = nextEnabled
    concurrency = nextConcurrency
    limitBytes = nextLimit
    qualityPreference = nextQuality
    if (!enabled || limitBytes >= 0 && (previousLimit < 0 || limitBytes < previousLimit)) await cancelActive()
    await trim()
    configured = true
    publish()
    schedule()
    return snapshot()
  }

  async function setSession(value, nextGeneration) {
    await ready
    generation = nextGeneration
    session = null
    await cancelActive()
    upgrades.clear()
    authPaused = false
    current = null
    if (value?.userId && value?.token) {
      session = { userId: String(value.userId), token: String(value.token) }
      const account = digest(session.userId)
      if (unreadableAccounts.has(account)) await tryLoadAccount(account)
      if (unmeasuredAccounts.has(account)) await measureAccount(account)
      if (unreadableAccounts.has(account)) { publish(); return snapshot() }
      current = accounts.get(account) || emptyIndex(account)
      accounts.set(account, current)
      await fsp.mkdir(path.join(root, account), { recursive: true })
      const expired = [...Object.values(current.songs), ...Object.values(current.artworks)].filter(record => record.error?.code === 'AUTH_EXPIRED')
      if (expired.length) {
        // Older indexes used the manual pause bit for expiry; new records use a session-only pause.
        if (current.paused && current.manualPause !== true) current.paused = false
        for (const record of expired) Object.assign(record, { status: 'queued', attempts: 0, nextAttempt: 0, error: null })
        await persist(current, false)
      }
    }
    publish()
    schedule()
    return snapshot()
  }

  async function putPlaylist(payload) {
    if (!current) return null
    if (!payload || !Array.isArray(payload.songs) || payload.songs.length > 20_000 || payload.id == null || String(payload.id).length > 128 || Buffer.byteLength(JSON.stringify(payload)) > 16 * 1024 ** 2) throw cacheError('INVALID_PLAYLIST', '歌单缓存参数无效')
    const index = current
    if (removedPlaylists.get(index.account)?.has(String(payload.id))) return null
    const favorite = payload.isFavorite === true
    const previous = selectedPlaylist(payload.id)
    const item = { id: String(payload.id), name: String(payload.name || (favorite ? '我喜欢' : '歌单')).slice(0, 500), isFavorite: favorite || previous?.isFavorite === true, songs: publicData(payload.songs), openedAt: Date.now(), paused: previous?.paused === true }
    const previousPlaylists = index.playlists
    index.playlists = index.playlists.filter(previous => previous.id !== item.id && !(favorite && previous.isFavorite))
    index.playlists.unshift(item)
    let count = 0
    index.playlists = index.playlists.filter(playlist => playlist.isFavorite || ++count <= 10)
    try { await persist(index) } catch (error) { index.playlists = previousPlaylists; throw error }
    publish()
    schedule()
    return copy(item)
  }

  async function cacheSong(payload) {
    if (!current || !enabled) return snapshot()
    const hash = songHash(payload?.song)
    if (!hash) throw cacheError('INVALID_SONG', '歌曲缓存参数无效')
    if (Buffer.byteLength(JSON.stringify(payload.song)) > 2 * 1024 ** 2) throw cacheError('INVALID_SONG', '歌曲缓存参数过大')
    if (isCloud(payload.song) && (!payload.song.sourceUserId || String(payload.song.sourceUserId) !== String(session?.userId))) throw cacheError('PERMISSION', '云盘歌曲不属于当前账号')
    const quality = isCloud(payload.song) ? 'original' : normalizeQuality(payload.quality ?? qualityPreference)
    const key = songKey(payload.song, quality)
    const existing = current.songs[key]
    const result = async () => {
      try {
        const hasLyrics = await readLyrics(hash, true)
        return { ...snapshot(), hasLyrics }
      } catch (error) {
        // A locked lyric file does not invalidate it or change the outcome of the audio operation.
        console.warn('[playlistCacheWorker] 暂时无法确认歌词文件', { code: error.code })
        return snapshot()
      }
    }
    const upgrading = existing?.status === 'complete'
    if (active.has(`${current.account}:${key}`) || (upgrading && (isCloud(payload.song) ||
        !QUALITY.has(payload.actualQuality) || qualityRank(payload.actualQuality) <= encodedQualityRank(existing)))) return result()
    current.suppressed = false
    const record = { key, hash, quality, kind: 'song', song: { ...publicData(payload.song), hash }, status: 'queued', attempts: 0, nextAttempt: 0, requestedAt: Date.now(), error: null }
    if (typeof payload.mediaLeaseId === 'string') playbackLeases.set(record, payload.mediaLeaseId)
    if (upgrading) upgrades.set(key, record)
    else {
      const index = current
      index.songs[key] = record
      // Pending metadata alone must never evict a song before the incoming media size is known.
      try { await persist(index, false) } catch (error) {
        if (existing) index.songs[key] = existing
        else delete index.songs[key]
        throw error
      }
    }
    schedule()
    publish()
    return result()
  }

  /** Remove only this account's directory snapshot; audio records and active leases remain valid. */
  async function removePlaylist(payload) {
    if (!current) return null
    if (payload?.id == null || !String(payload.id) || String(payload.id).length > 128) throw cacheError('INVALID_PLAYLIST', '歌单标识无效')
    const index = current
    const previous = index.playlists
    index.playlists = previous.filter(playlist => String(playlist.id) !== String(payload.id))
    try { await commitRemoval(index) } catch (error) { index.playlists = previous; throw error }
    if (!removedPlaylists.has(index.account)) removedPlaylists.set(index.account, new Set())
    removedPlaylists.get(index.account).add(String(payload.id))
    publish()
    return snapshot()
  }

  function sameFileVersion(first, second) {
    return second.isFile() && sameFile(first, second) && first.size === second.size &&
      first.mtimeNs === second.mtimeNs && first.ctimeNs === second.ctimeNs && first.birthtimeNs === second.birthtimeNs
  }

  /** Reuse SHA256 only while the file identity and change timestamps match the verified version. */
  async function verify(target, record) {
    const { size, sha256 } = record
    if (!Number.isSafeInteger(size)) return false
    try {
      const stat = await fsp.lstat(target, { bigint: true })
      if (!stat.isFile() || stat.size !== BigInt(size)) return false
      const verified = verifiedFiles.get(record)
      if (verified?.target === target && verified.sha256 === sha256 && sameFileVersion(verified.stat, stat)) return true
      const hash = crypto.createHash('sha256')
      for await (const chunk of fs.createReadStream(target)) hash.update(chunk)
      if (!sameFileVersion(stat, await fsp.lstat(target, { bigint: true }))) throw cacheError('CACHE_FILE_CHANGED', '缓存文件正在变化，请重试')
      if (hash.digest('hex') !== sha256) return false
      verifiedFiles.set(record, { target, sha256, stat })
      return true
    } catch (error) {
      if (error.code === 'ENOENT') return false
      throw error
    }
  }

  /** Analysis metadata is read only on demand; ordinary playback never loads the tag reader. */
  function readAnalysisMetadata(record, target) {
    if (!Number.isSafeInteger(record.size) || record.size <= 0 || record.size > 64 * 1024 ** 2) return null
    let file
    try {
      const library = require(taglibPath || 'node-taglib-sharp')
      file = library.File.createFromPath(target)
      const properties = file.properties
      const audio = { duration: properties.durationMilliseconds / 1000,
        channels: properties.audioChannels, sampleRate: properties.audioSampleRate }
      if (!Number.isFinite(audio.duration) || audio.duration <= 0 || audio.duration > 600 ||
          !Number.isInteger(audio.channels) || audio.channels < 1 || audio.channels > 8 ||
          !Number.isInteger(audio.sampleRate) || audio.sampleRate < 8000 || audio.sampleRate > 96000 ||
          Math.ceil(audio.duration * audio.sampleRate) * audio.channels * 4 > 128 * 1024 ** 2) return null
      return audio
    } catch {
      // Unsupported or unreadable headers disable this optional analysis, never normal playback.
      return null
    } finally { file?.dispose() }
  }

  async function acquire(record, analysis = false) {
    const index = current
    if (!index || !record?.file || evicting.has(record) || record.status !== 'complete') return null
    // A just-completed download can still be publishing its index.
    const task = active.get(`${index.account}:${record.key}`)
    if (task?.record === record) {
      await task.promise
      if (current !== index || !record.file || record.status !== 'complete') return null
    }
    const audioMetadata = analysis ? readAnalysisMetadata(record, filePath(index.account, record.file)) : null
    if (analysis && !audioMetadata) return null
    const leaseId = crypto.randomBytes(24).toString('hex')
    const resource = { leaseId, account: index.account, file: record.file, path: filePath(index.account, record.file), size: record.size, mime: record.mime, extname: record.extname, bitrate: record.bitrate, requestedQuality: record.quality, detail: record.detail || record.song || null, status: 1 }
    if (analysis) Object.assign(resource, { sha256: record.sha256, audioMetadata })
    leases.set(leaseId, resource)
    let valid = false
    try {
      valid = await verify(resource.path, record)
      if (!valid) { await retireMedia(index, record, resource.file); return null }
    } finally {
      if (!valid) await releaseSource(leaseId, false)
    }
    record.lastUsed = Date.now()
    touchIndex(index)
    return copy(resource)
  }

  async function trim() {
    return withCapacity(async () => {
      let changed
      try {
        changed = await ensureSpace(0)
        trimPending = false
      } catch (error) {
        if (error.code !== 'SPACE') throw error
        trimPending = true
        changed = error.changed
      }
      if (changed.size) await withDisk(async () => {
        for (const index of changed) await writeIndex(index)
      })
    })
  }

  async function getSource(payload) {
    const hash = normalizeHash(payload?.hash)
    if (!hash || !current) return null
    const cloud = isCloud(payload)
    if (cloud && (!payload.sourceUserId || String(payload.sourceUserId) !== String(session?.userId))) return null
    const analysis = payload.purpose === 'analysis'
    if (analysis && !cloud && !QUALITY.has(payload.quality)) return null
    const quality = cloud ? 'original' : normalizeQuality(payload.quality)
    const key = songKey({ ...payload, hash }, quality)
    const preferred = current.songs[key]
    const exact = quality === payload.excludeQuality ? null : await acquire(preferred, analysis)
    if (exact || analysis || cloud || !payload.allowFallback) return exact
    const alternatives = [...QUALITY].filter(tier => tier !== quality && tier !== payload.excludeQuality)
      .map(tier => current.songs[hash + ':' + tier]).filter(record => record?.file)
      .sort((left, right) => encodedQualityRank(right) - encodedQualityRank(left))
    for (const record of alternatives) {
      const source = await acquire(record)
      if (source) return source
    }
    return null
  }

  /** Publish only the removal of the verified bad version before releasing its bytes. */
  async function retireMedia(index, record, file) {
    const collection = record.kind === 'artwork' ? 'artworks' : 'songs'
    const task = active.get(`${index.account}:${record.key}`)
    if (task?.previous === record && index[collection][record.key] === record) await cancelActive('queued', candidate => candidate === task, false)
    const removed = await withCapacity(async () => {
      const entries = index[collection]
      if (accounts.get(index.account) !== index || entries[record.key] !== record || record.file !== file) return false
      delete entries[record.key]
      try { await withDisk(() => writeIndex(index)) } catch (error) { entries[record.key] = record; throw error }
      return true
    })
    if (!removed) return false
    await removeRecord(index, record, record.kind)
    publish()
    return true
  }

  async function invalidateSource(payload) {
    const lease = leases.get(payload?.leaseId)
    const index = current
    if (!lease || !index || lease.account !== index.account) return false
    const record = Object.values(index.songs).find(item => item.file === lease.file)
    return record ? retireMedia(index, record, lease.file) : false
  }

  async function releaseSource(leaseId, retryTrim = true) {
    const lease = leases.get(leaseId)
    if (!lease) return false
    leases.delete(leaseId)
    if (isLeased(lease.account, lease.file)) return true
    const target = filePath(lease.account, lease.file)
    const index = accounts.get(lease.account)
    const referenced = index && [...Object.values(index.songs), ...Object.values(index.artworks)].some(record => record.file === lease.file)
    if (!unreadableAccounts.has(lease.account) && (deferredDeletes.has(target) || !referenced)) {
      await discardFile(target)
      deferredDeletes.delete(target)
      publish()
    }
    if (retryTrim && trimPending) await trim()
    return true
  }

  async function cacheArtwork(raw) {
    if (!current || !enabled || typeof raw !== 'string' || raw.length > 4096 || (!allowedArtworkUrl(raw) && !(allowLocalTestUrls && /^http:\/\/127\.0\.0\.1:\d+\//.test(raw)))) return null
    const key = digest(raw)
    const existing = current.artworks[key]
    if (existing?.status === 'complete' || active.has(`${current.account}:${key}`)) return snapshot()
    if (existing?.status === 'queued') {
      schedule()
      return snapshot()
    }
    const index = current
    index.artworks[key] = { key, kind: 'artwork', url: raw, status: 'queued', attempts: 0, requestedAt: Date.now() }
    try { await persist(index, false) } catch (error) {
      if (existing) index.artworks[key] = existing
      else delete index.artworks[key]
      throw error
    }
    schedule()
    return snapshot()
  }

  /** Visible images share the scheduler's single download and then display its leased file. */
  async function prepareArtworkForDisplay(url) {
    const owner = current
    const version = generation
    if (!owner || typeof url !== 'string' || url.length > 4096) return null
    const key = digest(url)
    const cached = await acquire(owner.artworks[key])
    if (cached) return cached
    if (owner !== current || version !== generation || !enabled || owner.paused || owner.suppressed || authPaused || migration) return null
    await cacheArtwork(url)
    const record = owner.artworks[key]
    if (!record) return null
    async function waitForArtwork() {
      let timer
      const deadline = new Promise(resolve => { timer = setTimeout(() => resolve(true), 5000) })
      try {
        while (!stopped && owner === current && version === generation && owner.artworks[key] === record && !migration) {
          if (record.status === 'complete') return true
          if (!enabled || !recordAllowed(record) || !['downloading', 'queued'].includes(record.status)) break
          const running = [...active.values()].map(task => task.promise)
          if (!running.length || await Promise.race([deadline, ...running.map(task => task.then(() => false, () => false))])) break
        }
        return false
      } finally { clearTimeout(timer) }
    }
    return { waitForArtwork, acquireIfCurrent() {
      return !stopped && !migration && owner === current && version === generation && owner.artworks[key] === record
        ? acquire(record) : null
    } }
  }

  /** Read older inline lyrics as well as independently published lyric documents. */
  async function readLyrics(hash, checkOnly = false) {
    const index = current
    hash = normalizeHash(hash)
    const record = index?.lyrics[hash]
    if (!record?.file) return checkOnly ? Boolean(record) : copy(record || null)
    const target = filePath(index.account, record.file)
    try {
      const stat = await fsp.lstat(target, { bigint: true })
      if (!stat.isFile() || !Number.isSafeInteger(record.size) || stat.size !== BigInt(record.size)) throw cacheError('INVALID_LYRICS', '歌词文件长度异常')
      const known = verifiedLyrics.get(record)
      if (checkOnly && known && sameFileVersion(known, stat)) return true
      const serialized = await fsp.readFile(target, 'utf8')
      if (!sameFileVersion(stat, await fsp.lstat(target, { bigint: true }))) throw cacheError('CACHE_FILE_CHANGED', '歌词文件正在变化，请重试')
      if (record.file !== digest(hash + ':' + serialized) + '.lyric') throw cacheError('INVALID_LYRICS', '歌词文件内容已更改')
      const data = JSON.parse(serialized)
      verifiedLyrics.set(record, stat)
      if (checkOnly) return true
      record.lastUsed = Date.now()
      touchIndex(index)
      return data
    } catch (error) {
      if (!['ENOENT', 'INVALID_LYRICS'].includes(error.code) && !(error instanceof SyntaxError)) throw error
      await withCapacity(async () => {
        if (index.lyrics[hash] !== record) return
        delete index.lyrics[hash]
        try { await withDisk(() => writeIndex(index)) } catch (failure) { index.lyrics[hash] = record; throw failure }
        await discardFile(target)
        publish()
      })
      return checkOnly ? false : null
    }
  }

  /** Publish a lyric's bytes first, then atomically point the index at them; a failed save keeps the previous version. */
  async function putLyrics(payload) {
    const index = current
    const hash = normalizeHash(payload?.hash)
    if (!index || !enabled || index.suppressed || !hash || !payload.data || typeof payload.data !== 'object') return null
    const data = {}
    for (const [key, value] of Object.entries(payload.data)) if (LYRIC_FIELDS.has(key)) data[key] = publicData(value, 0, 2 * 1024 ** 2)
    const serialized = JSON.stringify(data)
    const size = Buffer.byteLength(serialized)
    if (size > 2 * 1024 ** 2) throw cacheError('INVALID_LYRICS', '歌词缓存过大')
    const file = digest(hash + ':' + serialized) + '.lyric'
    const existing = index.lyrics[hash]
    if ((existing?.file === file && await readLyrics(hash, true)) ||
        (existing && !existing.file && JSON.stringify(existing) === serialized)) return copy(data)
    const previous = index.lyrics[hash]
    await withCapacity(async () => {
      const record = { file, size, lastUsed: Date.now() }
      const changed = await ensureSpace(size + Buffer.byteLength(JSON.stringify(index)) + 256, true, previous)
      const target = filePath(index.account, file)
      const temp = target + '.' + crypto.randomBytes(6).toString('hex') + '.tmp'
      try {
        await fsp.writeFile(temp, serialized, { mode: 0o600, flag: 'wx' })
        await fsp.rename(temp, target)
        accountFileSize(target, size)
        index.lyrics[hash] = record
        try {
          await withDisk(async () => {
            for (const other of changed) if (other !== index) await writeIndex(other)
            await writeIndex(index)
          })
        } catch (error) {
          if (previous) index.lyrics[hash] = previous
          else delete index.lyrics[hash]
          await discardFile(target)
          throw error
        }
        if (previous?.file) await discardFile(filePath(index.account, previous.file))
      } finally { await fsp.rm(temp, { force: true }) }
    })
    publish()
    return copy(data)
  }

  async function control(action, id) {
    if (!current) return snapshot()
    const playlist = id == null ? null : selectedPlaylist(id)
    if (id != null && !playlist) return snapshot()
    if (action === 'pause') {
      if (playlist) playlist.paused = true
      else { current.paused = true; current.manualPause = true }
      await cancelActive('queued', task => !recordAllowed(task.record))
    } else {
      if (playlist) playlist.paused = false
      else { current.paused = false; current.manualPause = false; for (const item of current.playlists) item.paused = false }
      current.suppressed = false
      const records = id == null ? [...Object.values(current.songs), ...Object.values(current.artworks)] : recordsFor(id)
      if (action === 'retry') for (const record of records) if (['waiting-network', 'failed', 'space'].includes(record.status)) { record.status = 'queued'; record.attempts = 0; record.nextAttempt = 0; record.error = null }
    }
    await persist(current)
    publish()
    schedule()
    return snapshot()
  }

  async function clear() {
    if (!current) return snapshot()
    const index = current
    const previousSuppression = index.suppressed
    index.suppressed = true
    upgrades.clear()
    await cancelActive()
    const previous = { songs: index.songs, artworks: index.artworks, lyrics: index.lyrics }
    index.songs = {}
    index.artworks = {}
    index.lyrics = {}
    try { await commitRemoval(index) } catch (error) { Object.assign(index, previous, { suppressed: previousSuppression }); throw error }
    for (const record of Object.values(previous.songs)) await removeRecord(index, record, 'song')
    for (const record of Object.values(previous.artworks)) await removeRecord(index, record, 'artwork')
    for (const record of Object.values(previous.lyrics)) if (record.file) await discardFile(filePath(index.account, record.file))
    publish()
    return snapshot()
  }

  async function stop() {
    stopped = true
    if (schedulerTimer) clearTimeout(schedulerTimer)
    schedulerTimer = null
    if (accessTimer) clearTimeout(accessTimer)
    accessTimer = null
    await cancelActive()
    await flushAccess()
    await diskChain
  }

  /** Update only an existing offline copy without promoting a hidden playlist or resurrecting a removed one. */
  async function updatePlaylist(payload) {
    const index = current
    if (!index || payload?.id == null) return false
    const playlist = selectedPlaylist(payload.id)
    if (!playlist || playlist.isFavorite) return false
    if (!Array.isArray(payload.songs) || payload.songs.length > 20_000 ||
        Buffer.byteLength(JSON.stringify(payload.songs)) > 16 * 1024 ** 2) throw cacheError('INVALID_PLAYLIST', '歌单缓存参数无效')
    const old = playlist.songs
    if (payload.edit === 'remove') {
      const ids = new Set(payload.songs.filter(song => song?.fileid != null).map(song => String(song.fileid)))
      const hashes = new Set(payload.songs.map(songIdentity))
      playlist.songs = old.filter(song => song.fileid != null ? !ids.has(String(song.fileid)) : !hashes.has(songIdentity(song)))
    } else if (payload.edit === 'add') {
      const existing = new Set(old.map(songIdentity))
      const additions = []
      for (const song of publicData(payload.songs)) {
        if (!songHash(song) || existing.has(songIdentity(song))) continue
        existing.add(songIdentity(song))
        // A fileid from the source playlist cannot identify the new entry in the destination playlist.
        delete song.fileid
        additions.push(song)
      }
      if (!additions.length) return true
      const songs = old.concat(additions)
      if (songs.length > 20_000 || Buffer.byteLength(JSON.stringify(songs)) > 16 * 1024 ** 2) {
        throw cacheError('INVALID_PLAYLIST', '更新后的歌单超出缓存上限')
      }
      playlist.songs = songs
    } else if (payload.edit == null) playlist.songs = publicData(payload.songs)
    else throw cacheError('INVALID_PLAYLIST', '歌单修改类型无效')
    try { await persist(index) } catch (error) { playlist.songs = old; throw error }
    publish()
    return true
  }

  function touchPlaylist(id) {
    const playlist = selectedPlaylist(id)
    if (!playlist) return false
    playlist.openedAt = Date.now()
    touchIndex(current)
    if (current.playlists[0] !== playlist) {
      current.playlists = [playlist, ...current.playlists.filter(item => item !== playlist)]
      publish()
    }
    return true
  }

  /** Build only the requested page for the offline library, grouping quality variants by their playable identity. */
  function listSongs({ offset = 0, limit = 50 } = {}) {
    const groups = new Map()
    for (const record of Object.values(current?.songs || {})) {
      if (record.status !== 'complete' || !record.file) continue
      const id = songIdentity(record.song)
      const group = groups.get(id) || { id, song: record.song, size: 0, formats: [], lastUsed: 0 }
      group.size += record.size
      const format = typeof record.extname === 'string' ? record.extname.toUpperCase() : ''
      if (format && !group.formats.includes(format)) group.formats.push(format)
      group.lastUsed = Math.max(group.lastUsed, record.lastUsed || 0)
      groups.set(id, group)
    }
    const start = Number.isSafeInteger(offset) ? Math.max(0, offset) : 0
    const count = Number.isSafeInteger(limit) ? Math.max(1, Math.min(100, limit)) : 50
    const sorted = [...groups.values()].sort((a, b) => b.lastUsed - a.lastUsed || a.id.localeCompare(b.id))
    return { total: sorted.length, items: copy(sorted.slice(start, start + count)) }
  }

  /** Forget this source's quality variants after an explicit removal. Open leases retain their files. */
  async function removeSong(payload) {
    if (!current || !normalizeHash(payload?.hash) ||
        (isCloud(payload) && String(payload.sourceUserId) !== session.userId)) return snapshot()
    const index = current
    const id = songIdentity(payload)
    const records = Object.values(index.songs).filter(record => songIdentity(record.song) === id)
    if (!records.length) return snapshot()
    for (const record of records) {
      removingSongs.add(record)
      upgrades.delete(record.key)
    }
    const hash = normalizeHash(payload.hash)
    const lyric = index.lyrics[hash]
    try {
      await cancelActive('queued', task => removingSongs.has(task.record) || removingSongs.has(task.previous))
      for (const record of records) delete index.songs[record.key]
      if (!Object.values(index.songs).some(record => record.hash === hash)) delete index.lyrics[hash]
      await commitRemoval(index)
    } catch (error) {
      for (const record of records) {
        index.songs[record.key] = record
      }
      if (lyric) index.lyrics[hash] = lyric
      throw error
    } finally {
      for (const record of records) removingSongs.delete(record)
      schedule()
    }
    for (const record of records) await removeRecord(index, record, 'song')
    if (lyric?.file && !index.lyrics[hash]) await discardFile(filePath(index.account, lyric.file))
    publish()
    return snapshot()
  }

  async function retryNetwork() {
    if (!current || current.suppressed) return snapshot()
    let changed = false
    for (const record of [...Object.values(current.songs), ...Object.values(current.artworks)]) {
      if (['waiting-network', 'failed'].includes(record.status) && record.error?.code === 'NETWORK') {
        changed = true
        record.status = 'queued'
        record.attempts = 0
        record.nextAttempt = 0
        record.error = null
      }
    }
    if (!changed) return snapshot()
    await persist(current, false)
    publish()
    schedule()
    return snapshot()
  }

  async function dispatch(action, payload, requestGeneration, deferArtworkRead = false) {
    await ready
    if (action === 'prepareMigration') return prepareMigration(payload)
    if (action === 'commitMigration') return commitMigration()
    if (action === 'rollbackMigration') return rollbackMigration()
    if (action === 'finalizeMigration') return finalizeMigration()
    if (migration && !['getState', 'stop'].includes(action)) throw cacheError('CACHE_MIGRATION_BUSY', '缓存正在迁移，请等待完成。')
    if (action === 'bootstrap') {
      for (const lease of payload?.leases || []) {
        try { if (filePath(lease.account, lease.file) === lease.path) leases.set(lease.leaseId, lease) } catch { /* Invalid private descriptors are not restored. */ }
      }
      await configure(payload.settings)
      return setSession(payload.session, requestGeneration)
    }
    if (action === 'configure') return configure(payload)
    if (action === 'setSession') return setSession(payload, requestGeneration)
    if (action === 'stop') return stop()
    if (action === 'releaseSource') return releaseSource(payload?.leaseId)
    if (requestGeneration !== generation || stopped) return null
    if (action === 'retry' && session) {
      for (const owner of [...unmeasuredAccounts]) await measureAccount(owner)
      if (!current) {
        const rebound = await setSession(session, generation)
        if (rebound.error) return rebound
      }
    }
    if (session && !current && !['getState', 'getSource', 'getArtwork', 'readLyrics', 'readPlaylist', 'listSongs'].includes(action)) {
      throw cacheError('CACHE_INDEX_UNAVAILABLE', '缓存索引暂时无法读取，已有文件已保留。')
    }
    switch (action) {
      case 'getState': return snapshot()
      case 'readPlaylist': return touchPlaylist(payload?.id) ? copy(selectedPlaylist(payload?.id)) : null
      case 'touchPlaylist': return touchPlaylist(payload?.id)
      case 'updatePlaylist': return updatePlaylist(payload)
      case 'listSongs': return listSongs(payload || {})
      case 'removeSong': return removeSong(payload)
      case 'putPlaylist': return putPlaylist(payload)
      case 'removePlaylist': return removePlaylist(payload)
      case 'cacheSong': return cacheSong(payload)
      case 'getSource': return getSource(payload)
      case 'invalidateSource': return invalidateSource(payload)
      case 'readLyrics': return readLyrics(payload?.hash)
      case 'putLyrics': return putLyrics(payload)
      case 'getArtwork': return acquire(current?.artworks[digest(String(payload?.url || ''))])
      case 'getArtworkForDisplay': {
        const prepared = await prepareArtworkForDisplay(payload?.url)
        if (!prepared?.waitForArtwork || deferArtworkRead) return prepared
        return await prepared.waitForArtwork() ? prepared.acquireIfCurrent() : null
      }
      case 'cacheArtwork': return cacheArtwork(payload?.url)
      case 'pause': case 'resume': case 'retry': return control(action, payload?.id)
      case 'retryNetwork': return retryNetwork()
      case 'clear': return clear()
      default: throw cacheError('INVALID_ACTION', '缓存操作无效')
    }
  }

  return { dispatch, ready, stop, snapshot }
}

if (!isMainThread && parentPort) {
  configureMediaProxy(workerData.proxyServer, workerData.proxyModules || undefined)
  let nextStreamId = 0
  const pendingStreams = new Map()
  function openPlaybackStream(request) {
    const id = ++nextStreamId
    return new Promise(resolve => {
      const timer = setTimeout(() => { pendingStreams.delete(id); resolve(null) }, 750)
      pendingStreams.set(id, result => { clearTimeout(timer); resolve(result) })
      parentPort.postMessage({ type: 'playbackStreamRequest', id, ...request })
    })
  }
  const engine = createCacheEngine({ ...workerData, openPlaybackStream, onState: state => parentPort.postMessage({ type: 'state', state }),
    onAuthExpired: identity => parentPort.postMessage({ type: 'authExpired', ...identity }),
    onSourceReady: source => parentPort.postMessage({ type: 'sourceReady', ...source }) })
  let commands = Promise.resolve()
  parentPort.on('message', message => {
    if (message.type === 'networkProxy') {
      configureMediaProxy(message.server, message.modules || workerData.proxyModules || undefined)
      return
    }
    if (message.type === 'playbackStreamResult') {
      const resolve = pendingStreams.get(message.id)
      if (resolve) { pendingStreams.delete(message.id); resolve(message) }
      else if (message.stream) void message.stream.cancel().catch(() => {})
      return
    }
    commands = commands.then(async () => {
      try {
        const result = await engine.dispatch(message.action, message.payload, message.generation, true)
        if (result?.waitForArtwork) {
          // Transfer completion may outlast unrelated playback, logout or clear commands.
          result.waitForArtwork().then(ready => {
            // Publish the lease in the same mutation queue as clear, migration and session changes.
            commands = commands.then(async () => {
              let source = null
              try { if (ready) source = await result.acquireIfCurrent() }
              catch (error) { console.warn('[playlistCacheWorker] 无法读取已下载的封面', { code: error?.code }) }
              parentPort.postMessage({ id: message.id, type: 'result', result: source })
            })
          })
          return
        }
        parentPort.postMessage({ id: message.id, type: 'result', result })
        if (message.action === 'stop') parentPort.close()
      } catch (error) {
        parentPort.postMessage({ id: message.id, type: 'error', error: { code: error.code || 'CACHE_FAILED', message: ['INVALID_SONG', 'INVALID_PLAYLIST', 'INVALID_LYRICS'].includes(error.code) || String(error.code).startsWith('CACHE_MIGRATION_') ? error.message : '缓存操作失败，请重试' } })
      }
    })
  })
}

module.exports = { createCacheEngine, allowedArtworkUrl, privateAddress, detectFormat, isPreview, normalizeHash }
