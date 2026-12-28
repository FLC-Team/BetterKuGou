const test = require('node:test')
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const { createHash, randomUUID } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')

const root = path.resolve(__dirname, '..')
const windows = { skip: process.platform !== 'win32' }
const app = 'BetterKuGou.exe'
const uninstaller = 'Uninstall BetterKuGou.exe'
const resource = 'resources\\app.asar'

// Use the real Windows PowerShell 5.1 helper and a synthetic ZIP. No installed
// application, executable, registration or system installation directory is used.
function fixture(t) {
  // Match the native installer fixtures: expand short names and use the system volume for renames.
  const temporary = fs.realpathSync.native(os.tmpdir())
  const directory = fs.mkdtempSync(path.join(temporary, 'quick-files-'))
  assert.equal(path.dirname(directory), temporary)
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const target = path.join(directory, '已安装')
  const payload = path.join(directory, 'bk-quick-' + randomUUID().replaceAll('-', ''), 'payload')
  const manifest = path.join(directory, 'quick-manifest.json')
  const archive = path.join(directory, 'package.zip')
  const result = path.join(directory, 'result.txt')
  fs.mkdirSync(payload, { recursive: true })
  fs.mkdirSync(path.join(target, 'resources'), { recursive: true })
  fs.writeFileSync(path.join(target, app), 'old')
  fs.writeFileSync(path.join(target, resource), 'old resources')
  const env = {
    ...process.env, BK_INSTALL_MODE: 'CurrentUser', BK_INSTALL_EXISTING: '1', BK_INSTALL_ALLOW_BACKUP: '1',
    BK_INSTALL_VERSION: '2.0.0', BK_INSTALL_RECORDED_VERSION: '1.0.0', BK_INSTALL_TARGET: target,
    BK_INSTALL_EXE: app, BK_INSTALL_UNINSTALLER: uninstaller, BK_INSTALL_RESULT: result,
    BK_QUICK_PAYLOAD: payload, BK_QUICK_MANIFEST: manifest, BK_TEST_ARCHIVE: archive
  }
  function invoke(args, overrides = {}, success = true) {
    const executed = spawnSync(path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', ...args],
      { cwd: directory, env: { ...env, ...overrides }, encoding: 'utf8', windowsHide: true, timeout: 30000 })
    assert.ifError(executed.error)
    const output = fs.existsSync(result) ? fs.readFileSync(result, 'utf16le') : ''
    assert.equal(executed.status, success ? 0 : 1, executed.stdout + executed.stderr + output)
    return output
  }
  function run(action, overrides, success) {
    return invoke(['-File', path.join(root, 'installer', 'windows-files.ps1'), action], overrides, success)
  }
  function makeArchive(extra = '') {
    fs.mkdirSync(path.join(payload, 'resources', '空目录'), { recursive: true })
    fs.writeFileSync(path.join(payload, app), 'new')
    fs.writeFileSync(path.join(payload, resource), 'new resources')
    fs.writeFileSync(path.join(payload, 'resources', '歌词.txt'), '')
    invoke(['-Command', `
      $ErrorActionPreference = 'Stop'
      Add-Type -AssemblyName System.IO.Compression.FileSystem
      [IO.Compression.ZipFile]::CreateFromDirectory($env:BK_QUICK_PAYLOAD, $env:BK_TEST_ARCHIVE)
      if ($env:BK_TEST_ENTRY) {
        $zip = [IO.Compression.ZipFile]::Open($env:BK_TEST_ARCHIVE, 'Update')
        try { $null = $zip.CreateEntry($env:BK_TEST_ENTRY) } finally { $zip.Dispose() }
      }
    `], { BK_TEST_ENTRY: extra })
    fs.writeFileSync(manifest, '') // NSIS !tempfile already exists when makensis invokes the generator.
    invoke(['-File', path.join(root, 'installer', 'quick-manifest.ps1'), '-Archive', archive, '-Output', manifest], {}, !extra)
  }
  return { run, makeArchive, directory, target, payload, manifest }
}

test('quick update stages verified payload bytes separately and rechecks after the player exits', windows, t => {
  const { run, makeArchive, target, payload, manifest } = fixture(t)
  assert.equal(run('quickempty'), '')
  makeArchive()
  const record = JSON.parse(fs.readFileSync(manifest, 'utf8'))
  assert.equal(record.files.length, 3)
  const item = record.files.find(file => file.path === resource)
  assert.equal(item.length, 13)
  assert.equal(item.sha256.toLowerCase(), createHash('sha256').update('new resources').digest('hex'))
  assert.match(run('quickempty', {}, false), /必须为空/)
  assert.equal(run('quickverify'), '')
  assert.equal(fs.existsSync(target + '.BetterKuGou-install'), false)
  assert.match(run('quickcopy', {}, false), /暂存目录/)
  const stage = run('prepare')
  assert.equal(run('quickcopy'), '')
  assert.equal(fs.existsSync(path.join(stage, uninstaller)), false)
  assert.equal(fs.readFileSync(path.join(stage, resource), 'utf8'), 'new resources')
  assert.equal(fs.existsSync(path.join(stage, 'resources', '空目录')), true)
  assert.match(run('quickcopy', {}, false), /暂存目录/)
  fs.writeFileSync(path.join(stage, uninstaller), 'NSIS')
  fs.writeFileSync(path.join(stage, app), 'bad')
  assert.match(run('commit', {}, false), /SHA256/)
  assert.equal(fs.readFileSync(path.join(target, app), 'utf8'), 'old')
  assert.equal(fs.readFileSync(path.join(payload, app), 'utf8'), 'new')
  run('rollback')
  assert.equal(fs.existsSync(stage), false)
})

test('quick update publishes the full verified tree and keeps the legacy backup', windows, t => {
  const { run, makeArchive, target, payload, directory } = fixture(t)
  const sample = path.join(directory, 'rename-sample')
  fs.mkdirSync(sample)
  try {
    fs.renameSync(sample, sample + '-renamed')
  } catch (error) {
    if (process.env.BK_REQUIRE_INSTALLER_FILES_TESTS === '1' || !['EACCES', 'EPERM', 'EBUSY'].includes(error.code)) throw error
    return t.skip('The host rejected a direct directory rename')
  }
  const modules = path.join(payload, 'resources', 'backend', 'node_modules', 'fixture')
  fs.mkdirSync(modules, { recursive: true })
  for (let i = 0; i < 1024; i++) fs.writeFileSync(path.join(modules, i + '.js'), 'file ' + i)
  makeArchive()
  run('quickverify')
  const stage = run('prepare')
  run('quickcopy')
  fs.writeFileSync(path.join(stage, uninstaller), 'NSIS')
  run('commit')
  const backup = run('finish')
  assert.equal(fs.readFileSync(path.join(backup, app), 'utf8'), 'old')
  assert.equal(fs.readFileSync(path.join(target, app), 'utf8'), 'new')
  assert.equal(fs.readFileSync(path.join(target, uninstaller), 'utf8'), 'NSIS')
  assert.equal(fs.readdirSync(path.join(target, path.relative(payload, modules))).length, 1024)
  assert.equal(fs.existsSync(target + '.BetterKuGou-install'), false)
  assert.equal(run('validate'), target)
})

test('quick update rejects a changed payload, unexpected files and directories, and invalid cache paths', windows, t => {
  const { run, makeArchive, target, payload, directory } = fixture(t)
  makeArchive()
  assert.match(run('quickverify', { BK_QUICK_PAYLOAD: directory }, false), /缓存位置无效/)
  assert.match(run('quickverify', { BK_INSTALL_EXISTING: '0' }, false), /缓存位置无效/)
  const extra = path.join(payload, '.betterkugou-files.json')
  fs.writeFileSync(extra, '{}')
  assert.match(run('quickverify', {}, false), /文件列表/)
  fs.unlinkSync(extra)
  fs.mkdirSync(path.join(payload, 'unknown'))
  assert.match(run('quickverify', {}, false), /文件列表/)
  fs.rmdirSync(path.join(payload, 'unknown'))
  fs.writeFileSync(path.join(payload, app), 'bad')
  assert.match(run('quickverify', {}, false), /SHA256/)
  const stage = run('prepare', { BK_INSTALL_MODE: 'all' })
  assert.match(run('quickcopy', { BK_INSTALL_MODE: 'all' }, false), /SHA256/)
  assert.equal(fs.readFileSync(path.join(target, app), 'utf8'), 'old')
  run('rollback', { BK_INSTALL_MODE: 'all' })
  assert.equal(fs.existsSync(stage), false)
  fs.writeFileSync(path.join(payload, app), '')
  assert.match(run('quickverify', {}, false), /大小不符/)
  fs.unlinkSync(path.join(payload, app))
  assert.match(run('quickverify', {}, false), /文件列表/)
})

test('quick update refuses a junction in the payload before copying any files', windows, t => {
  const { run, makeArchive, payload, target } = fixture(t)
  makeArchive()
  const link = path.join(payload, 'junction')
  try {
    fs.symlinkSync(target, link, 'junction')
  } catch (error) {
    if (process.env.BK_REQUIRE_INSTALLER_FILES_TESTS === '1' || !['EACCES', 'EPERM'].includes(error.code)) throw error
    return t.skip('This host does not allow creating the independent junction fixture')
  }
  try {
    assert.match(run('quickverify', {}, false), /链接/)
    const stage = run('prepare')
    assert.match(run('quickcopy', {}, false), /链接/)
    assert.deepEqual(fs.readdirSync(stage), [])
    run('rollback')
  } finally {
    fs.rmdirSync(link)
  }
})

for (const entry of ['../unknown.exe', 'BETTERKUGOU.EXE', uninstaller]) {
  test('quick manifest rejects unsafe or conflicting ZIP entry ' + entry, windows, t => {
    const { makeArchive, manifest } = fixture(t)
    makeArchive(entry)
    assert.equal(fs.statSync(manifest).size, 0)
  })
}
