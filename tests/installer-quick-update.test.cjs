const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { fork, spawnSync } = require('node:child_process')
const { once } = require('node:events')
const { randomBytes } = require('node:crypto')

const root = path.resolve(__dirname, '..')
const read = file => fs.readFileSync(path.join(root, 'installer', file), 'utf8').replace(/\r\n/g, '\n')
const installer = read('windows.nsh')
const quick = read('windows-quick-update.nsh')
const functions = read('windows-functions.nsh')

test('quick preparation is separate from the locked transaction and normal installer', () => {
  assert.match(installer, /VIAddVersionKey \/LANG=1033 "BKQuickUpdate" "BKQuickUpdateV1"/)
  assert.match(installer, /\$\{If\} \$\{Silent\}\s+SetErrorLevel 2\s+Quit/)
  const preparation = quick.match(/^Function BKQuickInit\n[\s\S]*?^FunctionEnd/m)[0]
  assert.doesNotMatch(preparation, /BKLockFiles|BKRequestQuit|BKCheckRunning|WriteReg|BKRunFileHelper (?:prepare|commit)/)
  assert.match(preparation, /BKRunFileHelper quickempty[\s\S]*?nsisunz::Unzip[\s\S]*?BKRunFileHelper quickverify[\s\S]*?SetErrorLevel 0/)
  const section = read('windows-install-section.nsh')
  assert.match(section, /BKLockFiles[\s\S]*BKAssertRegistration[\s\S]*BKRunFileHelper prepare[\s\S]*BKRunFileHelper quickcopy[\s\S]*Call BKQuickWaitForExit[\s\S]*BKRunFileHelper commit[\s\S]*registryAddInstallInfo/)
  assert.match(functions, /Function BKPreparePage\s+\$\{If\} \$BKQuickMode == apply[\s\S]*?Abort/)
  const failure = functions.match(/^Function BKProgressLeave\n[\s\S]*?^FunctionEnd/m)[0]
  assert.match(failure, /请先关闭此窗口[\s\S]*EnableWindow \$BKCancel 1[\s\S]*ShowWindow \$BKCancel 1[\s\S]*SetFocus\(p \$BKCancel\)/)
})

function findCompiler() {
  if (process.env.BK_NSIS_COMPILER) return process.env.BK_NSIS_COMPILER
  const cache = path.join(root, '.cache', 'nsis', '3.12')
  if (!fs.existsSync(cache)) return
  return fs.readdirSync(cache).map(entry => path.join(cache, entry, 'nsis-bundle/windows/Bin/makensis.exe'))
    .find(candidate => fs.existsSync(candidate))
}

// Match NsisTarget's Unicode plug-in directory. The standalone compiler
// bundle can contain an ANSI nsisunz.dll even in its Unicode folder.
function findPlugins() {
  return [
    process.env.ELECTRON_BUILDER_CACHE, path.join(root, '.agent/tools/electron-builder-cache'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'electron-builder/Cache'),
    path.join(os.homedir(), 'AppData/Local/electron-builder/Cache')
  ].filter(Boolean).map(dir => path.join(dir, 'nsis/nsis-resources-3.4.1/plugins/x86-unicode'))
    .find(dir => fs.existsSync(path.join(dir, 'nsisunz.dll')))
}

function run(file, args, cwd, compare = '1') {
  const result = spawnSync(file, args, { cwd, windowsHide: true, encoding: 'utf8', timeout: 20000,
    env: { ...process.env, BK_TEST_QUICK_COMPARE: compare, BK_TEST_QUICK_TRANSACTION: '0' } })
  assert.ifError(result.error)
  return result
}

// Exercise the shipping section inside the controlled fixture. Replace the
// registry transaction with a text file and reject unexpected registry code.
function isolatedTransaction() {
  const section = read('windows-install-section.nsh')
    .replace(/ReadRegStr \$BKPriorInstallVersion[\s\S]+?(?=!insertmacro BKRunFileHelper finish)/, [
      'FileOpen $0 "$EXEDIR\\registered.txt" w', 'FileWrite $0 "${VERSION}"', 'FileClose $0', ''
    ].join('\n')).split('; Registration was checked above')[0]
  assert.match(section, /registered\.txt[\s\S]*BKRunFileHelper finish/)
  assert.doesNotMatch(section, /(?:Write|Read|Delete)Reg|registryAddInstallInfo/i)
  return section
}

// A unique product name isolates native process enumeration. Registry
// checks, shortcuts and launching are simulated, and UAC is never requested.
function compileProbe(directory, name, compiler, plugins) {
  const nsis = value => value.replaceAll('$', '$$$$')
  const source = path.join(directory, 'quick.nsi')
  const exe = path.join(directory, 'quick.exe')
  const app = path.join(directory, 'package')
  fs.mkdirSync(path.join(app, 'resources'), { recursive: true })
  for (const file of [name + '.exe', 'BetterKuGou.exe', 'resources/app.asar']) fs.writeFileSync(path.join(app, file), 'fixture')
  const zip = path.join(directory, 'package.zip')
  const packed = run(path.join(root, 'node_modules/7zip-bin/win/ia32/7za.exe'), ['a', '-tzip', zip, '.'], app)
  assert.equal(packed.status, 0, packed.stdout + packed.stderr)
  const declarations = [...installer.matchAll(/^Var BK\w+$/gm)].map(match => match[0])
  const native = ['BKFindRunning', 'BKRequestQuit', 'BKReadReply', 'BKValidateDestination', 'BKValidateInstallSpace'].map(name =>
    functions.match(new RegExp('^Function ' + name + '\\n[\\s\\S]*?^FunctionEnd', 'm'))[0])
  fs.writeFileSync(source, [
    'Unicode true', 'SilentInstall silent', 'RequestExecutionLevel user', 'Name "Quick update fixture"',
    '!addplugindir /x86-unicode "' + nsis(plugins) + '"',
    'OutFile "' + nsis(exe) + '"', '!include LogicLib.nsh', '!include FileFunc.nsh', '!include UAC.nsh', '!include x64.nsh',
    '!define PRODUCT_FILENAME "' + name + '"', '!define APP_EXECUTABLE_FILENAME "' + name + '.exe"',
    '!define INSTALL_REGISTRY_KEY "Software\\' + name + '"', '!define UNINSTALL_FILENAME "Uninstall BetterKuGou.exe"',
    '!define APP_GUID "' + name + '"', '!define UNINSTALLER_OUT_FILE "' + nsis(path.join(app, name + '.exe')) + '"',
    '!define VERSION "2.0.0"', '!define PROJECT_DIR "' + nsis(root) + '"', '!define APP_32 "' + nsis(zip) + '"',
    '!define StdUtils.ExecShellAsUser "!insertmacro RecordRestart"', '!macro RecordRestart out image verb arguments',
    '  FileOpen $0 "$EXEDIR\\restart.txt" a', '  FileSeek $0 0 END', '  FileWrite $0 "${image}$\\n"', '  FileClose $0',
    '  StrCpy ${out} "ok"', '!macroend', 'Var installMode', ...declarations,
    read('windows-file-helper.nsh').replace(/ReadRegStr \$R8 .+/, 'StrCpy $R8 "1.0.0"').replace(/!macroend\s*$/, [
      '  FileOpen $4 "$EXEDIR\\helper.txt" a', '  FileSeek $4 0 END',
      '  FileWriteUTF16LE $4 "${ACTION} $BKFilesExit $BKFilesResult$\\n"', '  FileClose $4', '!macroend'
    ].join('\n')), ...native,
    'Function BKAbortFileInstall', '  SetErrorLevel 2', '  Quit', 'FunctionEnd',
    'Function BKAssertRegistration', '  StrCmp $INSTDIR "$EXEDIR\\current" +2', '  Abort', 'FunctionEnd',
    'Function BKCheckRunning', '  Abort', 'FunctionEnd',
    '!include "${PROJECT_DIR}\\installer\\windows-quick-update.nsh"',
    'Function .onInit', '  Call BKQuickParse',
    '  ${If} $BKQuickMode == ""', '    SetErrorLevel 15', '    Quit', '  ${EndIf}',
    '  StrCpy $INSTDIR "$EXEDIR\\current"',
    '  StrCpy $BKExistingPath "$INSTDIR"', '  StrCpy $BKExisting 1', '  StrCpy $installMode CurrentUser',
    '  ReadEnvStr $BKCompareResult "BK_TEST_QUICK_COMPARE"',
    '  StrCpy $BKConfirmed 0', '  !insertmacro BKEmbedFileHelper',
    '  ${If} $BKQuickMode == prepare', '  ${AndIf} ${UAC_IsAdmin}', '    SetErrorLevel 13', '    Quit', '  ${EndIf}',
    '  Call BKQuickInit', 'FunctionEnd', 'Section',
    '  ReadEnvStr $0 "BK_TEST_QUICK_TRANSACTION"', '  ${If} $0 == 1',
    '    StrCpy $BKInstallTarget $INSTDIR', isolatedTransaction(),
    '  ${Else}', '    Call BKQuickWaitForExit', '  ${EndIf}', '  StrCpy $BKDone 1', 'SectionEnd'
  ].join('\n') + '\n')
  const compiled = run(compiler, ['/V2', '/INPUTCHARSET', 'UTF8', source], directory)
  assert.equal(compiled.status, 0, compiled.stdout + compiled.stderr)
  return exe
}

// Runs in the copied Node process using the application's real service code.
// The trusted local fixture stands in for an already verified download.
async function runInstalledClient() {
  const path = require('node:path')
  const fs = require('node:fs')
  const services = path.join(process.argv[2], 'electron/services')
  const { createInstallQuitService } = require(path.join(services, 'installQuitService'))
  const { createQuickUpdateService } = require(path.join(services, 'quickUpdateService'))
  // Electron's real windows keep its event loop alive during the hand-off.
  const guard = setTimeout(() => { throw new Error('Timed out waiting for the installer') }, 35000)
  const file = { path: path.join(__dirname, 'quick.exe'), format: 'exe', quickUpdate: true, version: '2.0.0', assetId: 1, digest: 'fixture' }
  const quick = createQuickUpdateService({
    downloadRoot: __dirname, currentVersion: '1.0.0', executable: process.execPath,
    verify: async () => file, logger: console,
    publish: state => { if (state.status) fs.appendFileSync('states.txt', state.status + '\n') }
  })
  const pipe = createInstallQuitService({
    authorizeQuickQuit: quick.authorize, confirmQuickQuit: quick.confirm, isApplyingQuickUpdate: quick.busy,
    onPrepare({ requestId, phase }) {
      if (phase !== 'prepare') return
      fs.appendFileSync('states.txt', 'saved\n')
      pipe.complete(requestId, { success: true })
    },
    onQuit(authorized) {
      if (!authorized) throw new Error('Expected quick hand-off')
      quick.handedOff()
      clearTimeout(guard)
      fs.appendFileSync('states.txt', 'handedOff\n')
      void pipe.stop()
      void quick.stop()
    }
  })
  if (!await pipe.start()) throw new Error('Could not start fixture pipe')
  await quick.prepare(file, 'stable')
  await quick.apply(true)
}

async function verifyTransaction(directory, client) {
  const target = path.dirname(client)
  const files = [path.basename(client), 'resources\\app.asar', 'Uninstall BetterKuGou.exe']
  fs.mkdirSync(path.join(target, 'resources'))
  for (const file of files.slice(1)) fs.writeFileSync(path.join(target, file), 'old')
  fs.writeFileSync(path.join(target, '.betterkugou-files.json'), JSON.stringify({
    product: 'BetterKuGou', format: 1, id: randomBytes(16).toString('hex'), files, directories: ['resources']
  }))
  const script = path.join(directory, 'integration.cjs')
  fs.writeFileSync(script, '(' + runInstalledClient.toString() + ')().catch(error => { console.error(error); process.exit(1) })')
  const result = spawnSync(client, [script, root], { cwd: directory, encoding: 'utf8', windowsHide: true, timeout: 45000,
    env: { ...process.env, BK_TEST_QUICK_COMPARE: '1', BK_TEST_QUICK_TRANSACTION: '1' } })
  assert.ifError(result.error)
  const helpers = () => fs.readFileSync(path.join(directory, 'helper.txt'), 'utf16le')
  assert.equal(result.status, 0, result.stderr + helpers())
  const report = path.join(directory, 'restart.txt')
  const deadline = Date.now() + 20000
  while (!fs.existsSync(report) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50))
  assert.match(helpers(), /quickverify 0 [\s\S]*prepare 0 [\s\S]*quickcopy 0 [\s\S]*commit 0 [\s\S]*finish 0 /)
  assert.equal(fs.readFileSync(path.join(directory, 'states.txt'), 'utf8'), 'preparing\nreadyToRestart\napplying\nsaved\nhandedOff\n')
  assert.equal(fs.readFileSync(report, 'utf8'), client + '\n')
  assert.equal(fs.readFileSync(path.join(directory, 'registered.txt'), 'utf8'), '2.0.0')
  for (const file of files) assert.equal(fs.readFileSync(path.join(target, file), 'utf8'), 'fixture')
  assert.equal(fs.existsSync(target + '.BetterKuGou-install'), false)
  const { inspectQuickUpdates } = require('../electron/services/quickUpdateService')
  const launched = await inspectQuickUpdates({ downloadRoot: directory, currentVersion: '2.0.0', executable: client, logger: console })
  assert.equal(launched.notice.type, 'success')
  await launched.complete()
}

const peer = [
  "const net = require('node:net')",
  "const fs = require('node:fs')",
  "const server = net.createServer(socket => {",
  "  const reader = require('node:readline').createInterface({ input: socket })",
  "  reader.on('line', line => {",
  "    fs.appendFileSync('commands.txt', line + '\\n')",
  "    if (line === 'HELLO/1') socket.write('READY/1\\n')",
  "    else socket.write(process.argv[2] === 'refuse' ? 'FAILED/1\\n' : 'SAVED/1\\n')",
  "  })",
  "  socket.on('end', () => server.close(() => setTimeout(() => {",
  "    fs.writeFileSync('closed.txt', 'closed')",
  "    process.disconnect()",
  "  }, 250)))",
  "})",
  "server.listen('\\\\\\\\.\\\\pipe\\\\BetterKuGou.InstallQuit.v1.' + process.pid, () => process.send('ready'))"
].join('\n')

test('native quick update authenticates its request, waits for exit and restarts exactly once when requested',
  { skip: process.platform !== 'win32', timeout: 90000 }, async t => {
    const compiler = findCompiler()
    const plugins = findPlugins()
    if (!compiler || !plugins) {
      assert.notEqual(process.env.BK_REQUIRE_NSIS_TESTS, '1', 'NSIS compiler and resources required for quick update probe')
      return t.skip('Build the Windows installer first to prepare NSIS and its Unicode resources')
    }
    // Match the other native transaction fixtures and expand Windows short TEMP names.
    const temporary = fs.realpathSync.native(os.tmpdir())
    const directory = fs.mkdtempSync(path.join(temporary, 'installer-quick-'))
    assert.equal(path.dirname(directory), temporary)
    t.after(() => fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5 }))
    const name = 'BKProbe' + randomBytes(5).toString('hex')
    const exe = compileProbe(directory, name, compiler, plugins)
    const client = path.join(directory, 'current', name + '.exe')
    fs.mkdirSync(path.dirname(client))
    fs.copyFileSync(process.execPath, client)
    const script = path.join(directory, 'peer.cjs')
    fs.writeFileSync(script, peer)
    const id = randomBytes(16).toString('hex')
    const cache = path.join(directory, 'bk-quick-' + id)
    const payload = path.join(cache, 'payload')
    fs.mkdirSync(payload, { recursive: true })
    const apply = '/BKApply=' + id
    const prepare = '/BKPrepare=' + id
    const pid = '/BKPid=' + process.pid
    assert.equal(run(exe, [], directory).status, 15, 'ordinary installs are not quick updates')
    assert.equal(run(exe, ['/allusers'], directory).status, 15, 'manual install scope flags remain valid')
    for (const args of [[apply, '/BKPid=0'], [prepare, pid, '/BKRestart=1'], [apply, pid, '/BKRestart=0'],
      [apply, pid, pid], [apply, pid, prepare], [apply, pid, '/allusers'], [apply.slice(0, -1), pid],
      [apply.slice(0, -1) + 'A', pid], [prepare.slice(0, -1) + '.', pid]]) {
      assert.equal(run(exe, args, directory).status, 10, 'Reject ' + args.join(' '))
    }
    assert.equal(run(exe, [apply, pid], directory).status, 11, 'the parent Node executable is not the installed image')
    let canPrepare = false
    for (const mode of ['later', 'restart', 'reopen', 'refuse']) {
      const child = fork(script, [mode], { cwd: directory, execPath: client, execArgv: [], windowsHide: true })
      const exited = once(child, 'exit')
      try {
        await once(child, 'message', { signal: AbortSignal.timeout(5000) })
        const clientPid = '/BKPid=' + child.pid
        if (mode === 'later') {
          for (const comparison of ['unknown', '0', '-1']) {
            assert.equal(run(exe, [apply, clientPid], directory, comparison).status, 11, 'require a strictly newer version')
          }
          const status = run(exe, [prepare, clientPid], directory).status
          if (status === 13) t.diagnostic('Elevated test host cannot exercise ordinary-user preparation')
          else {
            const diagnostic = path.join(directory, 'helper.txt')
            assert.equal(status, 0, 'ordinary user prepares and verifies an isolated cache. ' +
              (fs.existsSync(diagnostic) ? fs.readFileSync(diagnostic, 'utf16le') : 'helper not reached'))
            assert.equal(fs.readFileSync(path.join(payload, 'resources/app.asar'), 'utf8'), 'fixture')
            assert.equal(run(exe, [prepare, clientPid], directory).status, 12, 'nonempty cache is rejected')
            canPrepare = true
          }
          assert.equal(fs.existsSync(path.join(directory, 'commands.txt')), false, 'preparation never requests exit')
        }
        if (mode === 'reopen') fs.writeFileSync(path.join(cache, 'reopen'), '')
        const args = [apply, clientPid]
        if (mode === 'restart') args.push('/BKRestart=1')
        const result = run(exe, args, directory)
        assert.equal(result.status, mode === 'refuse' ? 2 : 0, mode + ': ' + result.stderr)
        if (mode !== 'refuse') assert.ok(fs.existsSync(path.join(directory, 'closed.txt')), 'waited for the real process exit')
        assert.deepEqual(await exited, [0, null])
        assert.equal(fs.readFileSync(path.join(directory, 'commands.txt'), 'utf8'), 'HELLO/1\nQUICK/1 ' + id + '\n')
        const report = path.join(directory, 'restart.txt')
        if (mode === 'restart' || mode === 'reopen') assert.equal(fs.readFileSync(report, 'utf8'), client + '\n')
        else assert.equal(fs.existsSync(report), false)
        for (const file of ['closed.txt', 'commands.txt', 'restart.txt']) fs.rmSync(path.join(directory, file), { force: true })
      } finally {
        if (child.exitCode === null) child.kill()
        await exited
      }
    }
    // Only the later service fixture owns a pending.json record.
    fs.rmSync(cache, { recursive: true, force: true })
    await t.test('real client services and isolated native file transaction', { skip: !canPrepare },
      () => verifyTransaction(directory, client))
  })
