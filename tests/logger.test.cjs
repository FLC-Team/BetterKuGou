const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const files = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const mainLogger = require('../electron/logger')
const { createLogJournal, formatLogSnapshot } = require('../electron/logJournal')

function loadLogger(electronAPI, href) {
  const outputs = []
  const context = vm.createContext({
    window: { electronAPI, location: href ? { href } : undefined }, URL,
    console: Object.fromEntries(['debug', 'info', 'warn', 'error'].map(method => [method, (...args) => outputs.push(args)]))
  })
  const source = fs.readFileSync(path.join(__dirname, '../src/utils/logger.js'), 'utf8')
    .replace('export const logger', 'globalThis.logger')
  vm.runInContext(source, context)
  return { logger: context.logger, context, outputs }
}

test('all log outputs redact credentials and Axios request configuration while preserving diagnostics', () => {
  const entries = []
  const { logger, context, outputs } = loadLogger({ writeLog: entry => entries.push(entry) })
  vm.runInContext(`
    const error = new Error('GET /song/url?cookie=token%3Dsecret%3Buserid%3Dprivate failed')
    error.code = 'ECONNRESET'
    error.config = { headers: { Authorization: 'Bearer credential' }, data: { password: 'password-secret' } }
    logger.error('api', 'request failed', error)
    const diagnostic = { token: 'token-secret', nested: { accesskey: 'key-secret' }, count: 0 }
    diagnostic.self = diagnostic
    logger.warn('api', 'Bearer header-secret', diagnostic)
  `, context)
  const serialized = JSON.stringify({ entries, outputs, logs: logger.getLogs() })
  for (const secret of ['token-secret', 'key-secret', 'password-secret', 'credential', 'header-secret', 'private']) {
    assert.equal(serialized.includes(secret), false, secret)
  }
  assert.equal(entries[0].data.code, 'ECONNRESET')
  assert.equal(entries[0].data.name, 'Error')
  assert.ok(entries[0].data.stack)
  assert.equal(entries[1].data.count, 0)
  assert.equal(entries[1].data.self, '[CIRCULAR]')
})

test('default trace filtering and bounded retention prevent high-frequency log accumulation', () => {
  const { logger, outputs } = loadLogger()
  logger.trace('player', 'time update', 0)
  assert.equal(logger.getLogs().length, 0)
  assert.equal(outputs.length, 0)
  for (let index = 0; index < 510; index += 1) logger.info('player', 'event', index)
  assert.equal(logger.getLogs().length, 500)
  assert.equal(logger.getLogs()[0].data, 10)
  const copy = logger.getLogs()
  copy.length = 0
  assert.equal(logger.getLogs().length, 500)
})

test('rejected log IPC is handled once and does not reject a business operation', async () => {
  const { logger, outputs } = loadLogger({ writeLog: () => Promise.reject(new Error('Bridge closed')) })
  assert.doesNotThrow(() => logger.warn('api', 'recoverable'))
  await new Promise(resolve => setImmediate(resolve))
  assert.doesNotThrow(() => logger.warn('api', 'recoverable again'))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(outputs.filter(args => args[1] === '日志桥接不可用，继续使用控制台').length, 1)
})

test('renderer error frames retain same-document application locations only', () => {
  const forwarded = []
  const { context } = loadLogger({ writeLog: entry => forwarded.push(entry) }, 'file:///C:/personal-directory/BetterKuGou/dist/index.html')
  vm.runInContext(`
    const error = new Error('playback failed')
    error.stack += '\\n    at play (file:///C:/personal-directory/BetterKuGou/dist/assets/index-Rx.js:7:8)'
    error.stack += '\\n    at external (https://example.test/assets/external-name.js:5:2)'
    error.stack += '\\n    at outside (file:///C:/other/dist/assets/local-name.js:2:9)'
    logger.error('MusicPlayer', 'playback failed', error)
  `, context)
  assert.match(forwarded[0].data.stack, /at \/assets\/index-Rx\.js:7:8/)
  assert.doesNotMatch(forwarded[0].data.stack, /personal-directory|external-name|local-name|example\.test/)
})

async function journalFixture(t) {
  const root = await files.mkdtemp(path.join(os.tmpdir(), 'bk-logs-'))
  t.after(() => files.rm(root, { recursive: true, force: true }))
  const directory = path.join(root, 'diagnostic-logs')
  const metadata = { version: '1.0.0', platform: 'win32', arch: 'x64', startedAt: new Date().toISOString() }
  const journal = options => createLogJournal({ directory, metadata, writeDelay: 60_000, onError: assert.fail, ...options })
  const event = (code = 'ECONNRESET') => ({ timestamp: new Date().toISOString(), source: 'backend',
    level: 'error', module: 'kugou-api', event: 'request.failed', fields: { code } })
  return { root, directory, metadata, journal, event }
}

test('export uses a fixed snapshot and rejects arbitrary text, paths and credentials from all sources', async t => {
  const { root, directory, metadata } = await journalFixture(t)
  await mainLogger.startSession(directory, metadata)
  try {
    const location = path.resolve(__dirname, '../electron/main.js')
    mainLogger.diagnostic('main', 'error', 'main', 'app.startup-failed', { reason: 'settings', error: {
      name: 'Error', code: 'EACCES', message: 'secret-settings-path',
      stack: `Error: private message\n    at boot (${location}:220:7)\n    at other (https://example.net/assets/private-script.js:1:1)`
    } })
    mainLogger.writeRenderer({ type: 'error', module: 'MusicPlayer', event: 'playback.failed', fields: {
      source: 'online', reason: 'decode', token: 'secret-token', route: '/secret-lyrics',
      error: { name: 'MediaError', code: 3, stack: 'MediaError: secret-title\n    at /src/components/player/MusicPlayer.js:2:4\n    at C:\\Users\\me\\src\\secret-file.js:1:2' }
    } })
    assert.equal(mainLogger.writeRenderer({ type: { toString: '' }, module: 'MusicPlayer' }), false)
    mainLogger.writeRenderer({ type: 'warn', module: 'settingsStore', data: { code: 'EACCES', path: 'secret-directory' } })
    mainLogger.diagnostic('backend', 'error', 'kugou-api', 'request.failed', {
      route: '/song/url', code: 'UPSTREAM_CONNECTION_RESET', status: 502, elapsedMs: 121, cookie: 'secret-cookie'
    })
    const snapshot = mainLogger.snapshot('current')
    mainLogger.diagnostic('main', 'info', 'main', 'app.ready')
    const file = path.join(root, '开发排查.log')
    assert.equal(await mainLogger.exportSnapshot(file, snapshot, () => true), true)
    const text = await files.readFile(file, 'utf8')
    assert.match(text, /Version: 1\.0\.0/)
    assert.match(text, /electron\/main\.js:220:7/)
    assert.match(text, /src\/components\/player\/MusicPlayer\.js:2:4/)
    assert.match(text, /settingsStore\] log\.warn.*EACCES/)
    assert.match(text, /request\.failed.*UPSTREAM_CONNECTION_RESET.*\/song\/url/)
    assert.doesNotMatch(text, /secret|private-script|example\.net|app\.ready/)
    await assert.rejects(mainLogger.exportSnapshot(path.join(directory, 'current.jsonl'), snapshot, () => true), { code: 'ERR_LOG_DESTINATION' })
    assert.equal(await mainLogger.exportSnapshot(file, snapshot, () => false), false)
    assert.equal(await files.readFile(file, 'utf8'), text)
  } finally {
    await mainLogger.stopSession()
  }
})

test('GPU and renderer fault diagnostics keep process codes and local frames without raw messages', async t => {
  const { directory, metadata } = await journalFixture(t)
  await mainLogger.startSession(directory, metadata)
  try {
    mainLogger.diagnostic('main', 'warn', 'main', 'gpu.exited', { reason: 'crashed', exitCode: -3, name: 'private' })
    for (const event of ['vue.error', 'window.error', 'promise.rejected', 'gpu.exited']) {
      mainLogger.writeRenderer({ type: 'error', module: 'main', event, fields: {
        error: { name: 'TypeError', message: 'private', stack: 'private\n    at /assets/index.js:2:3' }
      } })
    }
    const snapshot = mainLogger.snapshot('current')
    assert.deepEqual(snapshot.records.map(row => row.event), ['gpu.exited', 'vue.error', 'window.error', 'promise.rejected'])
    assert.deepEqual(snapshot.records[0].fields, { reason: 'crashed', exitCode: -3 })
    assert.deepEqual(snapshot.records[1].fields.error, { name: 'TypeError', stack: ['assets/index.js:2:3'] })
    assert.doesNotMatch(formatLogSnapshot(snapshot), /private/)
  } finally {
    await mainLogger.stopSession()
  }
})

test('auth diagnostics reject malformed input and persist only anonymous check results', async t => {
  const { directory, metadata } = await journalFixture(t)
  await mainLogger.startSession(directory, metadata)
  try {
    const fields = { route: '/song/url', code: 20028, source: 'cache', deviceChanged: false, result: 'challenge' }
    const record = payload => mainLogger.diagnostic('backend', 'warn', 'kugou-api', 'auth.check', payload)
    record({ ...fields, token: 'private-token', dfid: 'private-device', userId: 'private-user', cookie: 'private-cookie',
      error: { code: 'EACCES', message: 'private-message' }, elapsedMs: 123, status: 502 })
    for (const invalid of [{ route: '/song/url?token=private-query' }, { route: '/user/12345678' },
      { source: 'online' }, { result: 'private-result' }, { code: 'ERR_NETWORK' }, { deviceChanged: 'private-device' }]) {
      record({ ...fields, ...invalid })
    }
    mainLogger.writeRenderer({ type: 'warn', module: 'MusicPlayer', event: 'auth.check', fields })
    const snapshot = mainLogger.snapshot('current')
    assert.deepEqual(snapshot.records.map(entry => entry.fields), [fields])
    assert.doesNotMatch(formatLogSnapshot(snapshot), /private-|EACCES/)
  } finally {
    await mainLogger.stopSession()
  }
  assert.doesNotMatch(await files.readFile(path.join(directory, 'current.jsonl'), 'utf8'), /private-|EACCES/)
})

test('the journal rotates within the byte limit and recovers complete records after restart', async t => {
  const { directory, journal, event } = await journalFixture(t)
  const maxBytes = 1800
  const first = journal({ maxBytes })
  for (let number = 0; number < 45; number += 1) first.append(event(number))
  assert.equal(first.snapshot('current').records.at(-1).fields.code, 44)
  await first.close()
  const current = path.join(directory, 'current.jsonl')
  assert.ok((await files.stat(current)).size < maxBytes - 16)
  await files.appendFile(current, 'null\n{"partial":')
  await files.writeFile(path.join(directory, '.current.jsonl.tmp'), 'abandoned')

  const second = journal({ maxBytes })
  await second.ready
  assert.equal(second.hasPrevious(), true)
  const previous = await second.snapshot('previous')
  assert.equal(previous.records.at(-1).fields.code, 44)
  assert.ok(previous.records.length < 45)
  assert.doesNotMatch(formatLogSnapshot(previous), /partial|abandoned/)
  await assert.rejects(files.stat(path.join(directory, '.current.jsonl.tmp')), { code: 'ENOENT' })
  await second.close()

  await files.writeFile(current, 'null\n{"broken":true}\n')
  const third = journal({ maxBytes })
  await third.ready
  assert.equal((await third.snapshot('previous')).records.at(-1).fields.code, 44)
  await third.close()
  const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000)
  await files.utimes(path.join(directory, 'previous.jsonl'), old, old)
  const expired = journal({ maxBytes })
  await expired.ready
  assert.equal(await expired.snapshot('previous'), null)
  await expired.close()
})

test('a journal directory failure leaves current export usable without disk history', async t => {
  const { root, directory, journal, event } = await journalFixture(t)
  await files.writeFile(directory, 'not a directory')
  const errors = []
  const session = journal({ onError: error => errors.push(error.code) })
  session.append(event())
  await session.ready
  assert.equal(errors.length, 1)
  const destination = path.join(root, 'diagnostic.log')
  assert.equal(await session.exportTo(destination, session.snapshot('current'), () => true), true)
  assert.match(await files.readFile(destination, 'utf8'), /ECONNRESET/)
  await session.close()
})
