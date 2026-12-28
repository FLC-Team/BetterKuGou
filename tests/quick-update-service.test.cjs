const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { createUpdateService } = require('../electron/services/updateService')
const { inspectQuickUpdates } = require('../electron/services/quickUpdateService')
const { createUpdateEngine } = require('../electron/services/updateWorker.cjs')

const tools = path.resolve(__dirname, '../.agent/tools')
const logger = { warn() {}, error() {} }

async function until(condition) {
  for (let i = 0; i < 300; i++) {
    if (condition()) return
    await delay(10)
  }
  assert.fail('Timed out waiting for ' + condition)
}

/** Keep the real package hash, pending records and cleanup, replacing only GitHub and the installer processes. */
async function fixture(t, { marker = true, packaged = true, platform = 'win32' } = {}) {
  fs.mkdirSync(tools, { recursive: true })
  const root = fs.mkdtempSync(path.join(tools, 'quick-client-'))
  const executable = path.join(root, 'original', 'BetterKuGou.exe')
  const downloadRoot = path.join(root, 'updates')
  fs.mkdirSync(downloadRoot)
  const bytes = Buffer.concat([Buffer.from('MZ'), Buffer.from(marker ? 'BKQuickUpdate\0\0BKQuickUpdateV1\0' : 'legacy', 'utf16le')])
  const asset = { id: 2, format: 'exe', name: 'BetterKuGou-v2.0.0-setup.exe', size: bytes.length }
  const file = { path: path.join(downloadRoot, asset.name), format: 'exe', size: asset.size, assetId: asset.id,
    digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex'), assetName: asset.name, version: '2.0.0' }
  fs.writeFileSync(file.path, bytes)
  const engine = createUpdateEngine({ downloadRoot, request() { throw new Error('unexpected network') } })
  const release = { id: 1, tag: 'v2.0.0', version: '2.0.0', defaultAssetId: 2, assets: [asset] }
  const children = [], errors = [], commands = []
  const worker = new EventEmitter()
  worker.postMessage = command => {
    const { id, action } = command
    commands.push(action)
    const result = result => worker.emit('message', { id, type: 'result', result })
    if (action === 'check') result({ release })
    if (action === 'download' || action === 'verify') {
      engine.verify({ file: command.file || file }).then(result, error => worker.emit('message', { id, type: 'error', error }))
    }
    if (action === 'stop') worker.emit('exit', 0)
  }
  const service = createUpdateService({
    platform, executable: packaged ? executable : undefined, currentVersion: '1.0.0', downloadRoot,
    logger, onQuickFailure: (...args) => errors.push(args), utilityProcess: { fork: () => worker },
    runInstaller(filename, args, options) {
      const id = args[0].split('=')[1]
      const directory = path.join(downloadRoot, 'bk-quick-' + id)
      const child = Object.assign(new EventEmitter(), {
        filename, args, options, id, directory, pid: process.ppid, unref() { this.unreferenced = true },
        finish(code) { this.exitCode = code; this.emit('exit', code) },
        kill() { this.killed = true; setTimeout(() => this.finish(null), 15) }
      })
      children.push(child)
      return child
    }
  })
  t.after(async () => {
    await service.stop()
    assert.equal(path.dirname(root), tools)
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  })
  service.configure({ autoCheck: false })
  service.check()
  service.download(2)
  const state = () => service.getState()
  await until(() => state().status === 'downloaded')
  async function ready() {
    service.prepareUpdate()
    await until(() => children.length === 1)
    const child = children[0]
    const payload = path.join(child.directory, 'payload')
    assert.deepEqual(fs.readdirSync(payload), [])
    fs.mkdirSync(path.join(payload, 'resources'))
    fs.writeFileSync(path.join(payload, 'BetterKuGou.exe'), 'fixture')
    fs.writeFileSync(path.join(payload, 'resources', 'app.asar'), 'fixture')
    child.finish(0)
    await until(() => state().status === 'readyToRestart')
    return child
  }
  async function apply(restart) {
    // A renamed file can be visible to readFileSync before Node delivers the
    // rename completion. Let the service finish persisting and arming the handoff.
    const pending = path.join(children[0].directory, 'pending.json')
    const { rename } = fs.promises
    let recordWrite
    t.mock.method(fs.promises, 'rename', (from, to) => {
      const write = rename(from, to)
      if (to === pending) recordWrite = write
      return write
    })
    service.applyUpdate(restart)
    await until(() => children.length === 2 && recordWrite)
    await recordWrite
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(children[1].directory, children[0].directory)
    assert.equal(JSON.parse(fs.readFileSync(pending)).phase, 'applying')
    return children[1]
  }
  const inspect = currentVersion => inspectQuickUpdates({ currentVersion, downloadRoot, executable, logger })
  return { service, children, commands, errors, ready, apply, state, inspect, executable, file, downloadRoot }
}

test('verified Windows package needs both a packaged client and the version-resource marker', async t => {
  for (const options of [{ marker: false }, { platform: 'darwin' }, { packaged: false }]) {
    const f = await fixture(t, options)
    assert.equal(f.state().quickUpdate, false)
    assert.throws(() => f.service.prepareUpdate(), /尚未/)
    assert.equal(f.children.length, 0)
  }
})

for (const restart of [true, false]) {
  test('quick update preserves the pending version and hands off once on ' + (restart ? 'restart' : 'later exit'), async t => {
    const f = await fixture(t)
    assert.equal(f.state().quickUpdate, true)
    assert.equal(f.children.length, 0)
    const stage = await f.ready()
    assert.deepEqual(stage.args, ['/BKPrepare=' + stage.id, '/BKPid=' + process.pid])
    assert.equal(stage.filename, f.file.path)
    assert.equal(stage.options.shell, false)
    assert.equal(f.service.authorizeQuickQuit(stage.id), false)
    assert.equal(f.state().currentVersion, '1.0.0')
    assert.doesNotMatch(JSON.stringify(f.state()), /pending\.json|bk-quick-|sha256:|installerPid/)
    f.service.check()
    f.service.download(2)
    assert.deepEqual(f.commands, ['check', 'download', 'verify'])
    if (!restart) {
      f.service.deferUpdate()
      assert.equal(f.state().deferred, true)
      assert.equal(f.children.length, 1)
    }
    const installer = await f.apply(restart)
    assert.deepEqual(installer.args, ['/BKApply=' + stage.id, '/BKPid=' + process.pid, ...(restart ? ['/BKRestart=1'] : [])])
    assert.equal(installer.options.detached, true)
    assert.equal(installer.unreferenced, true)
    assert.throws(() => f.service.applyUpdate(true), /尚未/)
    assert.equal(f.service.authorizeQuickQuit('wrong'), false)
    assert.equal(f.service.authorizeQuickQuit(stage.id), true)
    assert.equal(f.service.authorizeQuickQuit(stage.id), false)
    assert.equal(f.service.confirmQuickQuit(), true)
    f.service.handOffQuickUpdate()
    await f.service.stop()
    assert.equal(fs.existsSync(stage.directory), true)
    assert.equal((await f.inspect('1.0.0')).waitForInstaller, true)
    assert.equal(fs.existsSync(path.join(stage.directory, 'reopen')), true)
    const transaction = path.dirname(f.executable) + '.BetterKuGou-install'
    fs.mkdirSync(transaction)
    fs.writeFileSync(path.join(transaction, 'transaction.json'), '{}')
    assert.equal((await f.inspect('2.0.0')).waitForInstaller, true)
    fs.writeFileSync(path.join(transaction, 'committed.json'), '{}')
    installer.finish(0)
    const result = await f.inspect('2.0.0')
    assert.equal(result.notice.type, 'success')
    assert.equal(fs.existsSync(stage.directory), true)
    await result.complete()
    assert.equal(fs.existsSync(stage.directory), false)
    assert.equal((await f.inspect('2.0.0')).notice, null)
    assert.deepEqual(f.errors, [])
  })
}

test('cancellation ends only the preparation, ignores late results and keeps the verified installer', async t => {
  const f = await fixture(t)
  f.service.prepareUpdate()
  assert.equal(f.state().status, 'preparing')
  assert.throws(() => f.service.prepareUpdate(), /尚未/)
  await until(() => f.children.length === 1)
  assert.equal(f.service.cancel().status, 'downloaded')
  assert.equal(f.children[0].killed, true)
  await f.service.stop()
  assert.equal(fs.existsSync(f.children[0].directory), false)
  assert.equal(fs.existsSync(f.file.path), true)
  assert.deepEqual(f.errors, [])
})

test('an empty preparation and a changed package never authorize exit', async t => {
  const f = await fixture(t)
  f.service.prepareUpdate()
  await until(() => f.children.length === 1)
  f.children[0].finish(0)
  await until(() => f.errors.length === 1)
  assert.equal(f.state().status, 'downloaded')
  const g = await fixture(t)
  const stage = await g.ready()
  fs.appendFileSync(g.file.path, 'changed')
  g.service.applyUpdate(false)
  await until(() => g.errors.length === 1)
  assert.equal(g.errors[0][1], true)
  assert.equal(g.state().downloaded, null)
  assert.equal(g.state().status, 'error')
  assert.equal(g.children.length, 1)
  assert.equal(g.service.authorizeQuickQuit(stage.id), false)
})

test('channel changes during final settings save revoke the pending installer request', async t => {
  const f = await fixture(t)
  const stage = await f.ready()
  const child = await f.apply(true)
  assert.equal(f.service.authorizeQuickQuit(stage.id), true)
  f.service.configure({ channel: 'beta', autoCheck: false })
  assert.equal(f.service.confirmQuickQuit(), false)
  child.finish(2)
  await until(() => !fs.existsSync(stage.directory))
  assert.equal(f.state().channel, 'beta')
  assert.equal(f.state().status, 'available')
  assert.deepEqual(f.errors, [])
})

test('canceling UAC preserves the client and provides a new preparation attempt', async t => {
  const f = await fixture(t)
  const stage = await f.ready()
  const child = await f.apply(false)
  child.finish(1223)
  await until(() => f.errors.length === 1)
  assert.match(f.errors[0][0], /取消/)
  assert.equal(f.state().status, 'downloaded')
  assert.equal(f.service.authorizeQuickQuit(stage.id), false)
  assert.equal(fs.existsSync(stage.directory), false)
})
