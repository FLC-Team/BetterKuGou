const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const { Arch, log } = require('builder-util')
const { minimatch } = require('minimatch')
const { load } = require('js-yaml')
const { PlatformPackager } = require('app-builder-lib')
const { FileMatcher, copyFiles } = require('app-builder-lib/out/fileMatcher')
const { default: FpmTarget } = require('app-builder-lib/out/targets/FpmTarget')
const { default: AppImageTarget } = require('app-builder-lib/out/targets/AppImageTarget')
const { LinuxTargetHelper } = require('app-builder-lib/out/targets/LinuxTargetHelper')
const { validateConfiguration } = require('app-builder-lib/out/util/config/config')
const { configureBuildCommand, createYargs, normalizeOptions } = require('electron-builder/out/builder')
const { releaseAssetGroups, selectAssets } = require('../electron/services/updateAssets.cjs')
const { distributionCommands } = require('../scripts/build-distribution.cjs')
const { validateReleaseAssets, verifyReleaseTag, publishRelease } = require('../scripts/publish-release.cjs')
const manifest = require('../package.json')

const root = path.resolve(__dirname, '..')
const config = manifest.build
const workflow = load(fs.readFileSync(path.join(root, '.github/workflows/release.yml'), 'utf8'))
const methods = ['artifactPatternConfig', 'computeArtifactName', 'expandMacro', 'expandArtifactNamePattern']
const builderTargets = { windows: 'win', linux: 'linux', macos: 'mac' }
const updatePlatforms = { windows: 'win32', linux: 'linux', macos: 'darwin' }
const assetGroups = releaseAssetGroups(manifest.version)

function makePackager(platform, onArtifact, overrides) {
  return {
    config,
    appInfo: { ...manifest, productName: config.productName, sanitizedProductName: config.productName },
    platform: { buildConfigurationKey: platform },
    platformSpecificBuildOptions: { ...config[platform], ...overrides },
    info: { callArtifactBuildStarted: onArtifact },
    ...Object.fromEntries(methods.map(name => [name, PlatformPackager.prototype[name]]))
  }
}

function builderOptions(command) {
  return normalizeOptions(configureBuildCommand(createYargs()).parse(command))
}

/** Stop the real builder target immediately after it calculates the artifact name, before any file writes. */
async function targetFilename(target, arch) {
  let filename
  const stopped = new Error('artifact-name-only')
  const platform = target === 'exe' ? 'win' : target === 'dmg' ? 'mac' : 'linux'
  const [command] = distributionCommands([`--${platform}`, `--${Arch[arch]}`, '--publish', 'never'])
  const options = builderOptions(command)
  const packager = makePackager(platform, async event => {
    filename = path.basename(event.file)
    throw stopped
  }, options.config?.[platform])
  if (target === 'exe') return packager.expandArtifactNamePattern(config.nsis, target, arch)
  if (target === 'dmg' && process.platform !== 'darwin') {
    // The macOS builder target loads platform-specific dmg-license on import.
    return packager.expandArtifactNamePattern(config.dmg, target, arch, '${productName}-${version}-${arch}.${ext}', true)
  }
  const prototype = target === 'dmg' ? require('dmg-builder/out/dmg').DmgTarget.prototype
    : target === 'AppImage' ? AppImageTarget.prototype : FpmTarget.prototype
  const context = { name: target, packager, options: config[target] || packager.platformSpecificBuildOptions, outDir: 'release' }
  await assert.rejects(prototype.build.call(context, 'unused-app-directory', arch), error => error === stopped)
  return filename
}

function testDirectory(t) {
  const tools = path.join(root, '.agent/tools')
  fs.mkdirSync(tools, { recursive: true })
  const directory = fs.mkdtempSync(path.join(tools, 'installer-packaging-'))
  t.after(() => {
    assert.equal(path.dirname(path.resolve(directory)), tools)
    fs.rmSync(directory, { recursive: true, force: true })
  })
  return directory
}

async function stageInstallerFiles(directory) {
  const files = []
  for (const [group, expected] of Object.entries(assetGroups)) {
    const [, arch] = group.split('-')
    const names = await Promise.all(expected.map(name => targetFilename(path.extname(name).slice(1), Arch[arch])))
    assert.deepEqual(names, expected, group)
    const folder = path.join(directory, `BetterKuGou-${group}`)
    fs.mkdirSync(folder)
    for (const name of names) {
      const file = path.join(folder, name)
      fs.writeFileSync(file, 'fixture')
      files.push(file)
    }
  }
  return files
}

test('local distribution commands give each builder process a single architecture', () => {
  const verifyInvocations = (commands, expectedArchs) => {
    assert.deepEqual(commands.map(command => {
      const { targets, publish } = builderOptions(command)
      assert.equal(publish, 'never')
      assert.equal(targets.size, 1)
      const [arches] = targets.values()
      assert.equal(arches.size, 1)
      return Arch[arches.keys().next().value]
    }), expectedArchs)
  }
  const flags = ['--publish', 'never']
  verifyInvocations(distributionCommands(flags, 'win32', 'x64'), ['x64', 'ia32', 'arm64'])
  verifyInvocations(distributionCommands(['--win', '--ia32', ...flags]), ['ia32'])
  verifyInvocations(distributionCommands(['--mac', ...flags]), ['x64', 'arm64'])
  verifyInvocations(distributionCommands(['--linux', ...flags], 'linux', 'arm64'), ['arm64'])
  verifyInvocations(distributionCommands(['--dir', ...flags], 'win32', 'arm64'), ['arm64'])
  verifyInvocations(distributionCommands(['--win', '--x64']), ['x64'])
  verifyInvocations(distributionCommands(['--win', '--x64=false']), ['ia32', 'arm64'])
  assert.throws(() => distributionCommands(['--linux', '--arm64=false'], 'linux', 'arm64'), /至少选择一个/)
  assert.equal(builderOptions(distributionCommands(['--win', '--x64', '--publish', 'always'])[0]).publish, 'always')
  assert.throws(() => distributionCommands(['--mac', '--universal']), /不支持/)
  assert.throws(() => distributionCommands(['--win', '--prepackaged', 'unpacked']), /明确的架构/)
  assert.equal(config.win.target, 'nsis')
  assert.equal(config.mac.target, 'dmg')
})

test('release waits for every matrix build and validates all real installer names and the package tag', async t => {
  const { build, release } = workflow.jobs
  const upload = build.steps.find(step => step.name === 'Upload Build Artifacts')
  assert.equal(release.needs, 'build')
  assert.equal(workflow.permissions.contents, 'read')
  assert.equal(release.permissions.contents, 'write')
  assert.equal(upload.with['if-no-files-found'], 'error')
  assert.equal(release.if, "startsWith(github.ref, 'refs/tags/v')")
  const publish = release.steps.find(step => step.name === 'Publish complete release').run
  assert.match(publish, /publish-release\.cjs --publish "\$GITHUB_REF_NAME" release-assets/)
  assert.doesNotThrow(() => verifyReleaseTag(`v${manifest.version}`))
  assert.throws(() => verifyReleaseTag(`v${manifest.version}-mismatched`), /不一致/)

  const matrix = build.strategy.matrix.include
  assert.deepEqual(matrix.map(entry => entry.artifact).sort(), Object.keys(assetGroups).sort())
  assert.equal(matrix.find(entry => entry.artifact === 'linux-arm64').os, 'ubuntu-24.04-arm')
  const packageStep = build.steps.find(step => step.name === 'Package one architecture')
  assert.match(packageStep.run, /"dist:\$BK_TARGET" -- "--\$BK_ARCH" --publish never/)
  const patterns = arch => upload.with.path.replaceAll('${{ matrix.arch }}', arch).trim().split(/\r?\n/)
  for (const entry of matrix) {
    const [platform, arch] = entry.artifact.split('-')
    assert.equal(entry.target, builderTargets[platform])
    assert.equal(entry.arch, arch)
    for (const name of assetGroups[entry.artifact]) {
      const format = path.extname(name).slice(1)
      assert.ok(patterns(arch).some(pattern => minimatch(`release/${name}`, pattern)), `workflow uploads ${name}`)
      const selected = selectAssets([{ id: 1, name, format }], { platform: updatePlatforms[platform], arch, releaseVersion: manifest.version })
      assert.equal(selected[0]?.name, name, `updater accepts ${name}`)
      assert.equal(selected[0]?.arch, arch)
    }
  }
  const directory = testDirectory(t)
  const staged = await stageInstallerFiles(directory)
  assert.equal(staged.length, 11)
  assert.equal(new Set(staged.map(file => path.basename(file))).size, 11)
  assert.deepEqual(validateReleaseAssets(directory), staged)

  const missing = staged.at(-1)
  fs.unlinkSync(missing)
  assert.throws(() => validateReleaseAssets(directory), /macos-arm64 安装包不完整/)
  fs.writeFileSync(missing, '')
  assert.throws(() => validateReleaseAssets(directory), /安装包为空/)
  fs.writeFileSync(missing, 'fixture')
  const unexpected = path.join(path.dirname(missing), 'BetterKuGou-foreign.dmg')
  fs.writeFileSync(unexpected, 'fixture')
  assert.throws(() => validateReleaseAssets(directory), /存在多余文件/)
  fs.unlinkSync(unexpected)
  fs.mkdirSync(path.join(directory, 'BetterKuGou-windows'))
  assert.throws(() => validateReleaseAssets(directory), /存在多余目录/)

  for (const name of [`BetterKuGou-v${manifest.version}-setup.exe`, 'BetterKuGou-portable.exe', 'BetterKuGou.zip', 'builder-debug.yml']) {
    assert.equal(patterns('x64').some(pattern => minimatch(`release/${name}`, pattern)), false)
  }
})

test('publication bypasses a stale release list, resumes partial drafts and verifies the same release ID', async t => {
  const directory = testDirectory(t)
  const files = await stageInstallerFiles(directory)
  const tag = `v${manifest.version}`
  const prerelease = manifest.version.split('+', 1)[0].includes('-')
  const repo = 'FLC-Team/BetterKuGou'
  const input = { tag, directory, repository: repo }
  const uploaded = file => ({
    name: path.basename(file), state: 'uploaded', size: fs.statSync(file).size,
    digest: `sha256:${createHash('sha256').update(fs.readFileSync(file)).digest('hex')}`
  })
  const writes = []
  let release
  let interruptUpload = true
  let dropLastUpload = false
  const runGh = args => {
    if (args[0] === 'api') {
      // A newly created draft and its uploaded assets are absent from the lagging list index.
      if (args.at(-1) === `repos/${repo}/releases`) return ''
      if (args[1] === 'graphql') {
        assert.ok(args.includes(`tag=${tag}`) && args.includes('owner=FLC-Team') && args.includes('name=BetterKuGou'))
        return JSON.stringify({ data: { repository: { release: release ? { databaseId: release.id } : null } } })
      }
      assert.deepEqual(args, ['api', `repos/${repo}/releases/41`])
      return JSON.stringify(release)
    }
    const [group, command, ref, repoFlag, repository, ...flags] = args
    assert.deepEqual([group, ref, repoFlag, repository], ['release', tag, '--repo', repo])
    if (command === 'view') {
      assert.deepEqual(flags, ['--json', 'databaseId'])
      if (!release) throw Object.assign(new Error('missing fixture release'), { status: 1, stderr: 'release not found\n' })
      return JSON.stringify({ databaseId: release.id })
    }
    writes.push({ command, flags })
    if (command === 'create') {
      assert.equal(release, undefined, 'never recreate an existing draft')
      assert.ok(flags.includes('--draft') && flags.includes('--verify-tag') && flags.includes('--latest=false'))
      // The exact CLI lookup also supports drafts whose tag is still pending in REST.
      release = { id: 41, tag_name: '', draft: true, prerelease, assets: [] }
    } else if (command === 'upload') {
      assert.equal(release.draft, true)
      assert.ok(flags.every(file => files.includes(file) && !release.assets.some(asset => asset.name === path.basename(file))))
      if (interruptUpload) {
        release.assets.push(uploaded(flags[0]))
        throw new Error('interrupted fixture upload')
      }
      release.assets.push(...(dropLastUpload ? flags.slice(0, -1) : flags).map(uploaded))
    } else if (command === 'edit') {
      assert.equal(release.draft, true)
      assert.equal(release.assets.length, files.length)
      assert.ok(flags.includes('--draft=false') && flags.includes(`--latest=${!prerelease}`))
      release.draft = false
      release.tag_name = tag
    } else assert.fail(`Unexpected GitHub command ${command}`)
    return ''
  }

  await assert.rejects(publishRelease(input, runGh), /interrupted fixture upload/)
  assert.equal(release.draft, true)
  assert.equal(release.assets.length, 1)
  assert.deepEqual(writes.map(write => write.command), ['create', 'upload'])

  writes.length = 0
  interruptUpload = false
  dropLastUpload = true
  await assert.rejects(publishRelease(input, runGh), /尚未收齐/)
  assert.equal(release.draft, true)
  assert.deepEqual(writes, [{ command: 'upload', flags: files.slice(1) }])

  writes.length = 0
  const firstAsset = release.assets[0]
  release.assets[0] = { ...firstAsset, digest: `sha256:${'0'.repeat(64)}` }
  await assert.rejects(publishRelease(input, runGh), /草稿安装包与本轮构建内容不一致/)
  assert.deepEqual(writes, [])
  release.assets[0] = firstAsset

  dropLastUpload = false
  await publishRelease(input, runGh)
  assert.deepEqual(writes.map(write => write.command), ['upload', 'edit'])
  assert.deepEqual(writes[0].flags, [files.at(-1)])
  assert.equal(release.draft, false)

  writes.length = 0
  fs.writeFileSync(files[0], 'different rebuild of the already published tag')
  await publishRelease(input, runGh)
  assert.deepEqual(writes, [])
  release.assets.pop()
  await assert.rejects(publishRelease(input, runGh), /已公开，但安装包或发布类型不完整/)
  assert.deepEqual(writes, [])
})

test('publication preserves lookup failures and rejects invalid release identity without remote writes', async t => {
  const directory = testDirectory(t)
  await stageInstallerFiles(directory)
  const tag = `v${manifest.version}`
  const repository = 'FLC-Team/BetterKuGou'
  const input = { tag, directory, repository }
  for (const stderr of [
    'HTTP 401: Bad credentials', 'HTTP 403: Resource not accessible by integration',
    'HTTP 404: Not Found', 'HTTP 429: API rate limit exceeded', 'HTTP 503: Service Unavailable',
    'Post https://api.github.com/graphql: dial tcp: lookup api.github.com: no such host'
  ]) {
    const failure = Object.assign(new Error(stderr), { status: 1, stderr })
    const calls = []
    await assert.rejects(publishRelease(input, args => {
      calls.push(args)
      throw failure
    }), error => error === failure)
    assert.deepEqual(calls, [['release', 'view', tag, '--repo', repository, '--json', 'databaseId']])
  }

  for (const output of ['{invalid', '{}', '{"databaseId":0}', '{"databaseId":"41"}', '{"databaseId":9007199254740992}']) {
    const calls = []
    await assert.rejects(publishRelease(input, args => { calls.push(args); return output }))
    assert.equal(calls.length, 1, 'invalid lookup never reaches an API mutation')
  }

  const valid = { id: 41, tag_name: tag, draft: true, prerelease: false, assets: [] }
  for (const release of [
    { ...valid, id: 42 }, { ...valid, tag_name: 'v0.0.0' }, { ...valid, draft: false, tag_name: '' },
    { ...valid, draft: 'true' }, { ...valid, prerelease: undefined }, { ...valid, assets: undefined }, null
  ]) {
    await assert.rejects(publishRelease(input, args => {
      if (args[0] === 'release') {
        assert.equal(args[1], 'view', 'invalid identity must not create, upload or publish')
        return '{"databaseId":41}'
      }
      assert.deepEqual(args, ['api', `repos/${repository}/releases/41`])
      return JSON.stringify(release)
    }), /发布记录身份或内容无效/)
  }

  const failure = Object.assign(new Error('HTTP 404 after exact lookup'), { status: 1, stderr: 'HTTP 404: Not Found' })
  await assert.rejects(publishRelease(input, args => {
    if (args[0] === 'release') {
      assert.equal(args[1], 'view')
      return '{"databaseId":41}'
    }
    throw failure
  }), error => error === failure)
})

test('a CLI not-found result cannot hide a failed draft lookup or recreate an existing draft', async t => {
  const directory = testDirectory(t)
  await stageInstallerFiles(directory)
  const tag = `v${manifest.version}`
  const repository = 'FLC-Team/BetterKuGou'
  const input = { tag, directory, repository }
  const missing = () => { throw Object.assign(new Error('missing'), { status: 1, stderr: 'release not found\n' }) }
  for (const stderr of ['HTTP 403: Resource not accessible by integration', 'HTTP 503: Service Unavailable', 'connection reset']) {
    const failure = Object.assign(new Error(stderr), { status: 1, stderr })
    const calls = []
    await assert.rejects(publishRelease(input, args => {
      calls.push(args.slice(0, 2))
      if (args[0] === 'release') return missing()
      throw failure
    }), error => error === failure)
    assert.deepEqual(calls, [['release', 'view'], ['api', 'graphql']])
  }
  for (const response of [
    {}, { data: { repository: null } }, { data: { repository: {} } },
    { data: { repository: { release: null } }, errors: [{ message: 'Resource not accessible' }] }
  ]) {
    await assert.rejects(publishRelease(input, args => {
      if (args[0] === 'release') { assert.equal(args[1], 'view'); return missing() }
      assert.equal(args[1], 'graphql')
      return JSON.stringify(response)
    }), /发布查询响应无效/)
  }

  const writes = []
  const stopUpload = new Error('reached the existing draft upload')
  await assert.rejects(publishRelease(input, args => {
    if (args[0] === 'release' && args[1] === 'view') return missing()
    if (args[0] === 'api' && args[1] === 'graphql') return '{"data":{"repository":{"release":{"databaseId":41}}}}'
    if (args[0] === 'api') {
      assert.deepEqual(args, ['api', `repos/${repository}/releases/41`])
      return JSON.stringify({ id: 41, tag_name: tag, draft: true, prerelease: false, assets: [] })
    }
    writes.push(args[1])
    throw stopUpload
  }), error => error === stopUpload)
  assert.deepEqual(writes, ['upload'])
})

test('actual backend resource copy retains runtime files and excludes local settings and credentials', async t => {
  const directory = testDirectory(t)
  const source = path.join(directory, 'source')
  const output = path.join(directory, 'output')
  const runtime = ['app.js', 'index.js', 'main.js', 'server.js', 'package.json', 'LICENSE', 'module/audio.js',
    'util/config.json', 'util/util.js', 'util/device.js', 'public/index.html', 'public/verifySlide.html',
    'public/fingerprint.js', 'public/verify-pkg/verifycode.js', 'public/verify-pkg/verifycode_bg.wasm',
    'node_modules/express/index.js']
  const local = ['.env', '.env.local', '.npmrc', 'token.pem', 'notes.txt', 'module/.env', 'util/local.json',
    'public/secret.p12', 'node_modules/express/.env.local', 'node_modules/express/private.key']
  for (const name of [...runtime, ...local]) {
    const file = path.join(source, name)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, 'fixture')
  }
  const resource = config.extraResources.find(entry => entry.to === 'backend')
  await copyFiles([new FileMatcher(source, output, value => value, resource.filter)])
  for (const name of runtime) assert.ok(fs.existsSync(path.join(output, name)), name)
  for (const name of local) assert.equal(fs.existsSync(path.join(output, name)), false, name)
})

test('the packaged updater can load its architecture catalog from the resource directory', async t => {
  const output = testDirectory(t)
  const resource = config.extraResources.find(entry => entry.to === 'updater')
  await copyFiles([new FileMatcher(path.join(root, resource.from), output, value => value, resource.filter)])
  assert.deepEqual(fs.readdirSync(output).sort(), ['updateAssets.cjs', 'updateWorker.cjs'])
  const worker = require(path.join(output, 'updateWorker.cjs'))
  const [name] = assetGroups['windows-arm64']
  assert.equal(worker.selectAssets([{ name, format: 'exe' }], { platform: 'win32', arch: 'arm64', releaseVersion: manifest.version })[0]?.name, name)
})

async function renderLinuxRemove(directory, format) {
  const packager = makePackager('linux')
  packager.projectDir = root
  packager.executableName = manifest.name
  packager.info.tempDirManager = {
    getTempFile: async ({ suffix }) => path.join(directory, `${format}-${suffix}`)
  }
  const [, remove] = await FpmTarget.prototype.createScripts.call({ packager, options: config[format] })
  return fs.readFileSync(remove, 'utf8')
}

function pngSize(filename) {
  const bytes = fs.readFileSync(filename)
  assert.deepEqual(bytes.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)]
}

test('Linux launcher uses standard hicolor sizes and the same identity as the running app', async t => {
  const directory = testDirectory(t)
  const packager = makePackager('linux')
  Object.assign(packager, {
    executableName: manifest.name,
    projectDir: root,
    buildResourcesDir: root,
    fileAssociations: [],
    resolveIcon: PlatformPackager.prototype.resolveIcon,
    expandMacro: () => directory,
    getDefaultFrameworkIcon: () => null
  })
  const helper = new LinuxTargetHelper(packager)
  const icons = await helper.icons
  assert.deepEqual(icons.map(icon => icon.size), [16, 32, 48, 64, 128, 256, 512])
  for (const icon of icons) {
    assert.deepEqual(pngSize(path.resolve(root, icon.file)), [icon.size, icon.size])
  }

  assert.equal(manifest.desktopName, `${packager.executableName}.desktop`)
  const entries = await Promise.all([
    ...['deb', 'rpm'].map(target => helper.computeDesktopEntry({ ...config.linux, ...config[target] })),
    new AppImageTarget(null, packager, helper, directory).desktopEntry.value
  ])
  for (const entry of entries) {
    const lines = entry.split('\n')
    assert.ok(lines.includes(`Icon=${packager.executableName}`))
    assert.ok(lines.includes(`StartupWMClass=${manifest.productName || manifest.name}`))
  }
})

test('the real builder configures both DEB and RPM to remove the registered program target', async t => {
  const directory = testDirectory(t)
  const deb = await renderLinuxRemove(directory, 'deb')
  const rpm = await renderLinuxRemove(directory, 'rpm')
  assert.equal(deb, rpm)
  assert.match(deb, /^target='\/opt\/BetterKuGou\/betterkugou'$/m)
  assert.match(deb, /update-alternatives --remove 'betterkugou' "\$target"/)
})

test('DEB and RPM write their own package markers without consulting a Git remote', async t => {
  // Node 20 uses stdout for test IPC; the real builder's raw Unicode logs belong on stderr.
  const previousLogStream = log.stream
  log.stream = process.stderr
  t.after(() => { log.stream = previousLogStream })
  const directory = testDirectory(t)
  const stopped = new Error('package-marker-only')
  const packager = makePackager('linux', async () => {})
  packager.packagerOptions = {}
  Object.assign(packager.info, { config, appInfo: packager.appInfo })
  packager.getResourcesDir = appDir => path.join(appDir, 'resources')
  Object.defineProperty(packager.info, 'repositoryInfo', { get() { assert.fail('Packaged format metadata uses the fixed repository') } })
  for (const name of ['deb', 'rpm']) {
    const target = {
      name, packager, options: config[name], outDir: directory,
      supportsAutoUpdate: FpmTarget.prototype.supportsAutoUpdate,
      get scriptFiles() { throw stopped }
    }
    await assert.rejects(FpmTarget.prototype.build.call(target, 'unused-app-directory', Arch.x64), error => error === stopped)
    const resources = path.join(directory, 'linux-unpacked', 'resources')
    assert.equal(fs.readFileSync(path.join(resources, 'package-type'), 'utf8'), name)
    const metadata = load(fs.readFileSync(path.join(resources, 'app-update.yml'), 'utf8'))
    assert.deepEqual([metadata.provider, metadata.owner, metadata.repo], ['github', 'FLC-Team', 'BetterKuGou'])
  }
})

test('the package marker fixture keeps real builder diagnostics off stdout', () => {
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  // Run the fixture directly so the CLI reporter cannot merge stderr back into TAP stdout.
  const result = spawnSync(process.execPath, [
    '--test-reporter=tap',
    '--test-name-pattern=^DEB and RPM write their own package markers without consulting a Git remote$',
    __filename
  ], { cwd: root, encoding: 'utf8', env, timeout: 30000 })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /ok \d+ - DEB and RPM write their own package markers/)
  assert.doesNotMatch(result.stdout, /adding autoupdate files for:/)
  for (const format of ['deb', 'rpm']) {
    assert.ok(result.stderr.includes(`adding autoupdate files for: ${format}.`), result.stderr)
  }
})

test('Linux removal cleans the registered target and its fallback only on final removal', { skip: process.platform === 'win32' }, async t => {
  const directory = testDirectory(t)
  const command = path.join(directory, 'betterkugou')
  const target = '/opt/BetterKuGou/betterkugou'
  const template = (await renderLinuxRemove(directory, 'deb')).replace('/usr/bin/betterkugou', './betterkugou')
  fs.writeFileSync(path.join(directory, 'update-alternatives'), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o755 })
  const env = { ...process.env, PATH: `${directory}${path.delimiter}${process.env.PATH}` }
  const run = argument => {
    const result = spawnSync('sh', ['-c', template, 'probe', argument], { cwd: directory, encoding: 'utf8', env })
    assert.ifError(result.error)
    assert.equal(result.status, 0, result.stderr)
    return result.stdout
  }
  fs.symlinkSync(target, command)
  for (const argument of ['upgrade', '1', 'abort-upgrade']) {
    assert.equal(run(argument), '')
    assert.equal(fs.readlinkSync(command), target)
  }
  for (const argument of ['remove', 'purge', '0']) {
    assert.deepEqual(run(argument).trim().split('\n'), ['--remove', 'betterkugou', target])
    assert.throws(() => fs.lstatSync(command), { code: 'ENOENT' })
    if (argument !== '0') fs.symlinkSync(target, command)
  }
  fs.symlinkSync('/unrelated/betterkugou', command)
  run('remove')
  assert.equal(fs.readlinkSync(command), '/unrelated/betterkugou')
})

test('electron-builder accepts installer configuration and static DMG assets have exact 1x/2x dimensions', async () => {
  await validateConfiguration(config, { isEnabled: false })
  const background = path.resolve(root, config.dmg.background)
  assert.deepEqual(pngSize(background), [config.dmg.window.width, config.dmg.window.height])
  assert.deepEqual(pngSize(background.replace(/\.png$/, '@2x.png')), [1280, 840])
})
