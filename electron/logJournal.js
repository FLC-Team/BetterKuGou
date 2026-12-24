const fs = require('node:fs/promises')
const path = require('node:path')
const { randomUUID } = require('node:crypto')

const MAX_BYTES = 5 * 1024 * 1024
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000

/** Publish a complete UTF-8 file or leave the existing destination intact. */
async function writeLogFile(destination, content, canPublish = () => true,
  temporary = path.join(path.dirname(destination), `.bk-log-${randomUUID()}.tmp`)) {
  const handle = await fs.open(temporary, 'wx', 0o600)
  try {
    try { await handle.writeFile(content, 'utf8') }
    finally { await handle.close() }
    if (!canPublish()) return false
    await fs.rename(temporary, destination)
    return true
  } finally {
    await fs.rm(temporary, { force: true })
  }
}

function parseLine(line) {
  try { return JSON.parse(line) } catch { return null }
}

function validTimestamp(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) && Number.isFinite(Date.parse(value))
}

function validEntry(entry) {
  return entry && validTimestamp(entry.timestamp) &&
    ['trace', 'debug', 'info', 'warn', 'error'].includes(entry.level) &&
    ['main', 'renderer', 'backend'].includes(entry.source) &&
    typeof entry.module === 'string' && /^[\w-]{1,48}$/.test(entry.module) &&
    typeof entry.event === 'string' && /^[\w.-]{1,48}$/.test(entry.event)
}

/** The main process owns one journal. Keep the current session in memory even if disk I/O fails. */
function createLogJournal({ directory, metadata, onError, maxBytes = MAX_BYTES, retentionMs = RETENTION_MS, writeDelay = 200 }) {
  const currentPath = path.join(directory, 'current.jsonl')
  const previousPath = path.join(directory, 'previous.jsonl')
  const currentTemp = path.join(directory, '.current.jsonl.tmp')
  const previousTemp = path.join(directory, '.previous.jsonl.tmp')
  const header = `${JSON.stringify({ format: 1, ...metadata })}\n`
  let records = []
  let size = Buffer.byteLength(header)
  let pending = []
  let replace = true
  let previous = null
  let timer
  let expiryTimer
  let writing
  let writable = false
  let closed = false
  let reported = false

  function report(error) {
    if (reported) return
    reported = true
    onError(error)
  }

  async function readSession(file) {
    const handle = await fs.open(file, 'r').catch(error => {
      if (error.code !== 'ENOENT') throw error
      return null
    })
    if (!handle) return null
    try {
      const { size: fileBytes, mtimeMs } = await handle.stat()
      if (fileBytes > maxBytes || mtimeMs + retentionMs <= Date.now()) return null
      const content = await handle.readFile('utf8')
      // A crash can leave a partial final record. Keep the last complete line.
      const lines = content.slice(0, content.lastIndexOf('\n')).split('\n')
      if (lines.length < 2) return null
      const session = parseLine(lines.shift())
      if (!session || session.format !== 1 || !validTimestamp(session.startedAt) ||
          typeof session.version !== 'string' || !/^[\w.+-]{1,64}$/.test(session.version) ||
          typeof session.platform !== 'string' || !/^[\w-]{1,16}$/.test(session.platform) ||
          typeof session.arch !== 'string' || !/^[\w-]{1,16}$/.test(session.arch)) return null
      const entries = lines.map(parseLine).filter(validEntry)
      if (!entries.length) return null
      return { session, records: entries, mtimeMs }
    } finally {
      await handle.close()
    }
  }

  async function initialize() {
    await fs.mkdir(directory, { recursive: true, mode: 0o700 })
    await Promise.all([currentTemp, previousTemp].map(file => fs.rm(file, { force: true })))
    previous = await readSession(currentPath)
    if (previous) {
      const contents = [previous.session, ...previous.records].map(entry => JSON.stringify(entry)).join('\n') + '\n'
      await writeLogFile(previousPath, contents, undefined, previousTemp)
      const modified = previous.mtimeMs / 1000
      await fs.utimes(previousPath, modified, modified)
    } else {
      previous = await readSession(previousPath)
    }
    if (previous) {
      expiryTimer = setTimeout(() => {
        previous = null
        void fs.rm(previousPath, { force: true }).catch(report)
      }, Math.max(0, previous.mtimeMs + retentionMs - Date.now()))
      expiryTimer.unref()
    } else {
      await fs.rm(previousPath, { force: true })
    }
    await fs.rm(currentPath, { force: true })
    writable = true
  }

  const ready = initialize().catch(report).then(schedule)

  function schedule() {
    if (timer || writing || !writable || closed || !pending.length) return
    timer = setTimeout(() => {
      timer = undefined
      void flush()
    }, writeDelay)
    timer.unref()
  }

  function flush() {
    if (writing) return writing
    if (!writable || (!replace && !pending.length)) return Promise.resolve()
    const content = (replace ? records : pending).map(record => record.line).join('')
    const operation = replace ? writeLogFile(currentPath, header + content, undefined, currentTemp) : fs.appendFile(currentPath, content, 'utf8')
    pending = []
    replace = false
    writing = operation.catch(error => {
      replace = true
      report(error)
    }).finally(() => {
      writing = undefined
      schedule()
    })
    return writing
  }

  /** Drop the oldest records in batches so rotation stays cheap under bursts. */
  function append(entry) {
    if (closed) return
    const line = `${JSON.stringify(entry)}\n`
    const bytes = Buffer.byteLength(line)
    if (Buffer.byteLength(header) + bytes > maxBytes) return
    const record = { entry, line, bytes }
    records.push(record)
    size += bytes
    if (size > maxBytes) {
      let removed = 0
      while (removed < records.length - 1 && size > maxBytes / 2) size -= records[removed++].bytes
      records = records.slice(removed)
      pending = []
      replace = true
    }
    pending.push(record)
    schedule()
  }

  function hasPrevious() {
    return Boolean(previous && previous.mtimeMs + retentionMs > Date.now())
  }

  function snapshot(scope) {
    const exportedAt = new Date().toISOString()
    if (scope === 'previous') {
      return ready.then(() => hasPrevious() ? { ...previous, exportedAt } : null)
    }
    return { session: metadata, records: records.map(record => record.entry), exportedAt }
  }

  async function close() {
    closed = true
    clearTimeout(timer)
    await ready
    clearTimeout(expiryTimer)
    await writing
    await flush()
  }

  async function exportTo(destination, snapshot, canPublish) {
    const parent = await fs.realpath(path.dirname(destination))
    const journalDirectory = await fs.realpath(directory).catch(error => {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
      return path.resolve(directory)
    })
    if (path.relative(journalDirectory, parent) === '') {
      throw Object.assign(new Error('Cannot export into the diagnostic journal directory'), { code: 'ERR_LOG_DESTINATION' })
    }
    if (!canPublish()) return false
    return writeLogFile(destination, formatLogSnapshot(snapshot), canPublish)
  }

  return { append, close, ready, snapshot, hasPrevious, exportTo }
}

/** Present environment and time range once, followed by one searchable entry per line. */
function formatLogSnapshot({ session, records, exportedAt }) {
  return [
    'BetterKuGou Diagnostic Log',
    `Version: ${session.version}`,
    `Platform: ${session.platform} ${session.arch}`,
    `Session started (UTC): ${session.startedAt}`,
    `Exported (UTC): ${exportedAt}`,
    `Retained range (UTC): ${records[0]?.timestamp ?? 'empty'} to ${records.at(-1)?.timestamp ?? 'empty'}`,
    `Entries: ${records.length}`,
    '',
    ...records.map(({ timestamp, level, source, module, event, fields }) =>
      `${timestamp} ${level.toUpperCase()} [${source}/${module}] ${event}${fields ? ` ${JSON.stringify(fields)}` : ''}`),
    ''
  ].join('\n')
}

module.exports = { createLogJournal, formatLogSnapshot }
