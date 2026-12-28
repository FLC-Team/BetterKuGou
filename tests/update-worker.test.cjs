const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { EventEmitter, once } = require('node:events')
const { Readable, PassThrough, Writable } = require('node:stream')
const { parseVersion, compareVersions, selectAssets, normalizeMirrorUrl, createChromiumRequest, createTransport, createUpdateEngine, attachWorker } = require('../electron/services/updateWorker.cjs')
const { releaseAssetGroups } = require('../electron/services/updateAssets.cjs')

const repository = 'FLC-Team/BetterKuGou'
const target = { currentVersion: '1.0.0', channel: 'stable', platform: 'win32', arch: 'x64' }
const packageBytes = Buffer.from('fixture installer content')
const packageDigest = `sha256:${crypto.createHash('sha256').update(packageBytes).digest('hex')}`

function rawRelease(version = '1.1.0', changes = {}) {
  const tag = `v${version}`
  const name = `BetterKuGou-v${version}-setup.exe`
  return {
    id: 51, tag_name: tag, name: version, draft: false, prerelease: false, body: 'Release notes', published_at: '2026-10-16T00:00:00Z',
    assets: [rawAsset(tag, name, 71)],
    ...changes
  }
}

function rawAsset(tag, name, id) {
  return { id, name, size: packageBytes.length, digest: packageDigest, state: 'uploaded', browser_download_url: `https://github.com/${repository}/releases/download/${tag}/${name}` }
}

function normalizedPackage(version = '1.1.0') {
  const raw = rawRelease(version)
  return {
    release: { id: raw.id, version, tag: raw.tag_name, channel: 'stable', platform: 'win32', arch: 'x64' },
    asset: { id: raw.assets[0].id, name: raw.assets[0].name, size: raw.assets[0].size, url: raw.assets[0].browser_download_url, digest: packageDigest, format: 'exe', platform: 'win32', arch: 'universal' }
  }
}

/** 控制传输而保留真实 Node 流、文件系统和哈希流程，完全不访问外网。 */
function requestFixture(handler) {
  const calls = []
  function request(url, options, callback) {
    const req = new EventEmitter()
    req.setTimeout = () => {}
    req.destroy = error => {
      if (req.destroyed) return
      req.destroyed = true
      if (error) queueMicrotask(() => req.emit('error', error))
    }
    req.end = () => queueMicrotask(async () => {
      calls.push({ url: String(url), options })
      try {
        const config = await handler(String(url), calls.length)
        if (req.destroyed || config?.hang) return
        if (config?.error) { req.emit('error', config.error); return }
        const body = config?.body ?? ''
        const response = config?.stream ?? Readable.from(Array.isArray(body) ? body : [Buffer.isBuffer(body) ? body : Buffer.from(body)])
        response.statusCode = config?.status ?? 200
        response.headers = config?.headers ?? { 'content-type': 'application/json' }
        callback(response)
      } catch (error) { req.emit('error', error) }
    })
    return req
  }
  return { request, calls }
}

function jsonResponse(value) { return { body: JSON.stringify(value) } }

function createEngine(t, handler, { officialResponse = () => jsonResponse(rawRelease()), ...options } = {}) {
  const toolsRoot = path.resolve(__dirname, '../.agent/tools')
  fs.mkdirSync(toolsRoot, { recursive: true })
  const directory = fs.mkdtempSync(path.join(toolsRoot, 'update-worker-test-'))
  t.after(() => {
    assert.equal(path.dirname(path.resolve(directory)), toolsRoot)
    fs.rmSync(directory, { recursive: true, force: true })
  })
  const officialEndpoint = `https://api.github.com/repos/${repository}/releases/tags/`
  const fixture = requestFixture((url, index) => url.startsWith(officialEndpoint) ? officialResponse(url) : handler(url, index))
  return { engine: createUpdateEngine({ downloadRoot: directory, request: fixture.request, ...options }), directory, ...fixture }
}

test('a confirmed custom accelerator serves only fixed-repository fallback URLs and cannot authenticate an asset', async t => {
  const mirror = { url: 'https://accelerator.example.org/forward', enabled: true }
  const prefix = normalizeMirrorUrl(mirror.url)
  const install = normalizedPackage()
  const fixture = createEngine(t, url => url.startsWith(prefix)
    ? (url.includes('api.github.com') ? jsonResponse([rawRelease()]) : { headers: {}, body: packageBytes })
    : { status: 503 })
  const checked = await fixture.engine.check({ ...target, mirror })
  assert.equal(checked.source, 'custom-mirror')
  assert.match(fixture.calls[0].url, /^https:\/\/api\.github\.com\//)
  assert.equal(fixture.calls[1].url, prefix + fixture.calls[0].url)
  const record = await fixture.engine.download({ ...install, mirror })
  assert.equal(record.source, 'custom-mirror')
  assert.equal(fixture.calls[4].url, prefix + install.asset.url)
  assert.equal(fixture.calls[2].url, `https://api.github.com/repos/${repository}/releases/tags/v1.1.0`)
  const untrusted = createEngine(t, () => ({ headers: {}, body: packageBytes }), { officialResponse: () => ({ status: 503 }) })
  await assert.rejects(untrusted.engine.download({ ...install, mirror }), { code: 'UNVERIFIED_RELEASE' })
  assert.equal(untrusted.calls.length, 1)
  for (const input of ['http://accelerator.example.org/', 'https://127.0.0.1/', 'https://example.local/',
    'https://user@accelerator.example.org/', 'https://accelerator.example.org/?q=x', 'https://api.github.com/']) assert.equal(normalizeMirrorUrl(input), '')
})

test('SemVer compares numeric components, prereleases, build metadata and rejects malformed versions', () => {
  assert.equal(parseVersion('v0.1.6-alpha-pre1').version, '0.1.6-alpha-pre1')
  for (const bad of ['1.2', '01.2.3', '1.2.3-01', '1.2.3-', 'vbad', null]) assert.equal(parseVersion(bad), null)
  assert.equal(compareVersions('1.10.0', '1.9.9'), 1)
  assert.equal(compareVersions('1.2.3', '1.2.3-beta.10'), 1)
  assert.equal(compareVersions('1.2.3-beta.10', '1.2.3-beta.2'), 1)
  assert.equal(compareVersions('1.2.3-2', '1.2.3-alpha'), -1)
  assert.equal(compareVersions('1.2.3-alpha', '1.2.3-alpha.1'), -1)
  assert.equal(compareVersions('1.2.3+one', '1.2.3+two'), 0)
  assert.equal(compareVersions('999999999999999999.0.0', '999999999999999998.0.0'), 1)
})

test('asset matching keeps Windows universal setup and strictly matches macOS/Linux architectures', () => {
  const assets = [
    { id: 1, name: 'BetterKuGou-v1.0.0-setup.exe', format: 'exe' },
    { id: 2, name: 'BetterKuGou-1.0.0-arm64.dmg', format: 'dmg' },
    { id: 3, name: 'BetterKuGou-1.0.0.dmg', format: 'dmg' },
    { id: 4, name: 'BetterKuGou-1.0.0.AppImage', format: 'AppImage' },
    { id: 5, name: 'betterkugou_1.0.0_amd64.deb', format: 'deb' },
    { id: 6, name: 'betterkugou-1.0.0.aarch64.rpm', format: 'rpm' },
    { id: 7, name: 'BetterKuGou-1.0.0-arm64.AppImage', format: 'AppImage' },
    { id: 8, name: 'BetterKuGou-1.0.0-riscv64.AppImage', format: 'AppImage' },
    { id: 9, name: 'betterkugou-1.0.0.x86_64.rpm', format: 'rpm' }
  ]
  assert.deepEqual(selectAssets(assets, { platform: 'win32', arch: 'arm64', releaseVersion: '1.0.0' }).map(a => a.id), [1])
  assert.deepEqual(selectAssets(assets, { platform: 'darwin', arch: 'arm64', releaseVersion: '1.0.0' }).map(a => a.id), [2])
  assert.deepEqual(selectAssets(assets, { platform: 'darwin', arch: 'x64', releaseVersion: '1.0.0' }).map(a => a.id), [3])
  assert.deepEqual(selectAssets(assets, { platform: 'linux', arch: 'x64', releaseVersion: '1.0.0' }).map(a => a.id), [4, 5, 9])
  assert.deepEqual(selectAssets(assets, { platform: 'linux', arch: 'arm64', releaseVersion: '1.0.0' }).map(a => a.id), [7, 6])
  assert.deepEqual(selectAssets(assets, { platform: 'linux', arch: 'ia32', releaseVersion: '1.0.0' }), [])
})

test('the release catalog gives every supported architecture its own package names', () => {
  const version = '2.0.0-beta.arm64'
  const groups = releaseAssetGroups(version)
  assert.deepEqual(groups, {
    'windows-x64': [`BetterKuGou-v${version}-win-x64-setup.exe`],
    'windows-ia32': [`BetterKuGou-v${version}-win-ia32-setup.exe`],
    'windows-arm64': [`BetterKuGou-v${version}-win-arm64-setup.exe`],
    'linux-x64': [`BetterKuGou-v${version}-linux-x64.AppImage`, `BetterKuGou-v${version}-linux-x64.deb`, `BetterKuGou-v${version}-linux-x64.rpm`],
    'linux-arm64': [`BetterKuGou-v${version}-linux-arm64.AppImage`, `BetterKuGou-v${version}-linux-arm64.deb`, `BetterKuGou-v${version}-linux-arm64.rpm`],
    'macos-x64': [`BetterKuGou-v${version}-mac-x64.dmg`],
    'macos-arm64': [`BetterKuGou-v${version}-mac-arm64.dmg`]
  })
  const assets = Object.values(groups).flat().map((name, index) => ({ id: index + 1, name }))
  for (const [group, expected] of Object.entries(groups)) {
    const [os, arch] = group.split('-')
    const platform = { windows: 'win32', linux: 'linux', macos: 'darwin' }[os]
    const packages = selectAssets(assets, { platform, arch, releaseVersion: version })
    assert.deepEqual(packages.map(asset => asset.name), expected)
    assert.ok(packages.every(asset => asset.platform === platform && asset.arch === arch))
  }
})

test('split packages take priority and only exact historical filenames can fall back', () => {
  const releaseVersion = '2.0.0-beta.arm64'
  const compatible = [
    { id: 1, name: `BetterKuGou-v${releaseVersion}-Setup.exe` },
    { id: 2, name: `BetterKuGou-v${releaseVersion}-x64-setup.exe` },
    { id: 3, name: `BetterKuGou-v${releaseVersion}-win-x64-setup.exe` }
  ]
  const unknown = [
    `AnotherApp-v${releaseVersion}-setup.exe`,
    `BetterKuGou-v${releaseVersion}-unknown-setup.exe`,
    `BetterKuGou-v${releaseVersion}-win-arm64-setup.exe`,
    `BetterKuGou-v${releaseVersion}-mac-x64-setup.exe`,
    'BetterKuGou-v2.0.0-beta.ARM64-win-x64-setup.exe',
    'BetterKuGou-v1.0.0-win-x64-setup.exe'
  ].map((name, index) => ({ id: index + 4, name }))
  const select = assets => selectAssets(assets, { platform: 'win32', arch: 'x64', releaseVersion })
  assert.deepEqual(select([...unknown, ...compatible]), [{ ...compatible[2], platform: 'win32', arch: 'x64', format: 'exe' }])
  assert.deepEqual(select(compatible.slice(0, 2)).map(asset => asset.id), [2])
  assert.equal(select(compatible.slice(0, 1))[0].arch, 'universal')
  assert.deepEqual(select(unknown), [])
})

test('check uses the official release API first, sorts versions and excludes draft and tag prereleases on stable', async t => {
  const { engine, calls } = createEngine(t, () => jsonResponse([
    rawRelease('1.9.0'), rawRelease('1.10.0'), rawRelease('3.0.0', { draft: true }), rawRelease('4.0.0-beta.1'), rawRelease('5.0.0', { prerelease: true }), rawRelease('nightly')
  ]), { now: () => Date.parse('2026-10-17T00:00:00Z') })
  const result = await engine.check(target)
  assert.equal(result.release.version, '1.10.0')
  assert.equal(result.release.defaultAssetId, 71)
  assert.equal(result.release.assets[0].digest, packageDigest)
  assert.equal(result.checkedAt, '2026-10-17T00:00:00.000Z')
  assert.equal(result.source, 'github')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://api.github.com/repos/FLC-Team/BetterKuGou/releases?per_page=100&page=1')
  assert.equal((await engine.check({ ...target, channel: 'beta' })).release.version, '5.0.0')
})

test('check paginates before choosing latest instead of trusting release publication order', async t => {
  const firstPage = Array.from({ length: 100 }, (_, index) => rawRelease('0.9.0', { id: index + 1 }))
  const { engine, calls } = createEngine(t, url => jsonResponse(url.endsWith('page=1') ? firstPage : [rawRelease('2.0.0')]))
  const result = await engine.check(target)
  assert.equal(result.release.version, '2.0.0')
  assert.equal(calls.length, 2)
  assert.match(calls[1].url, /page=2$/)
})

test('a newer release without a matching package does not hide a compatible update', async t => {
  const otherArch = rawAsset('v2.0.0', 'BetterKuGou-v2.0.0-win-arm64-setup.exe', 72)
  const { engine } = createEngine(t, () => jsonResponse([rawRelease('2.0.0', { assets: [otherArch] }), rawRelease('1.1.0'), rawRelease('1.2.0')]))
  const available = await engine.check(target)
  assert.equal(available.latestVersion, '2.0.0')
  assert.equal(available.release.version, '1.2.0')
  assert.equal(available.release.defaultAssetId, 71)
  const unavailable = await engine.check({ ...target, currentVersion: '1.2.0' })
  assert.equal(unavailable.release.version, '2.0.0')
  assert.equal(unavailable.release.defaultAssetId, null)
  assert.equal((await engine.check({ ...target, arch: 'arm64' })).release.defaultAssetId, 72)
})

test('Linux checks prefer a newer release of the installed format and retain same-arch manual alternatives', async t => {
  const { engine } = createEngine(t, () => jsonResponse([
    rawRelease('3.0.0', { assets: [
      rawAsset('v3.0.0', 'BetterKuGou-v3.0.0-linux-arm64.AppImage', 30),
      rawAsset('v3.0.0', 'BetterKuGou-v3.0.0-linux-x64.deb', 31)
    ] }),
    rawRelease('2.0.0', { assets: [
      rawAsset('v2.0.0', 'BetterKuGou-v2.0.0-linux-arm64.AppImage', 20),
      rawAsset('v2.0.0', 'BetterKuGou-v2.0.0-linux-arm64.deb', 21),
      rawAsset('v2.0.0', 'BetterKuGou-v2.0.0-linux-arm64.rpm', 22)
    ] })
  ]))
  const linux = { ...target, platform: 'linux', arch: 'arm64' }
  const installedDeb = await engine.check({ ...linux, preferredFormat: 'deb' })
  assert.equal(installedDeb.latestVersion, '3.0.0')
  assert.equal(installedDeb.release.version, '2.0.0')
  assert.equal(installedDeb.release.defaultAssetId, 21)
  assert.deepEqual(installedDeb.release.assets.map(asset => asset.format), ['deb', 'AppImage', 'rpm'])
  assert.equal((await engine.check({ ...linux, preferredFormat: 'rpm' })).release.defaultAssetId, 22)
  assert.equal((await engine.check({ ...linux, preferredFormat: 'AppImage' })).release.defaultAssetId, 30)
  assert.equal((await engine.check(linux)).release.defaultAssetId, 30)
  const manualAlternative = await engine.check({ ...linux, currentVersion: '2.0.0', preferredFormat: 'deb' })
  assert.equal(manualAlternative.release.version, '3.0.0')
  assert.equal(manualAlternative.release.defaultAssetId, 30)
  assert.ok(manualAlternative.release.assets.every(asset => asset.arch === 'arm64'))
})

test('current/newer installed version yields no update; absent channel releases remain distinguishable', async t => {
  const { engine } = createEngine(t, () => jsonResponse([rawRelease('1.0.0')]))
  const current = await engine.check(target)
  assert.deepEqual(current, { release: null, hasReleases: true, latestVersion: '1.0.0', source: 'github', checkedAt: current.checkedAt })
  assert.equal((await engine.check({ ...target, currentVersion: '2.0.0' })).release, null)
  const empty = createEngine(t, () => jsonResponse([]))
  const noRelease = await empty.engine.check(target)
  assert.equal(noRelease.hasReleases, false)
  assert.equal(noRelease.latestVersion, null)
  const noAssets = createEngine(t, () => jsonResponse([rawRelease('2.0.0')]))
  assert.deepEqual((await noAssets.engine.check({ ...target, platform: 'darwin', arch: 'arm64' })).release.assets, [])
})

for (const failure of [
  { name: 'HTML', response: { headers: { 'content-type': 'text/html' }, body: '<html>Gateway failure</html>' } },
  { name: 'invalid JSON', response: { body: '{' } },
  { name: 'invalid schema', response: jsonResponse({ message: 'error' }) },
  { name: 'HTTP 403', response: { status: 403 } },
  { name: 'unreachable proxy route', response: { error: new Error('net::ERR_PROXY_CONNECTION_FAILED') } },
  { name: 'wrong repository redirect', response: { status: 302, headers: { location: 'https://api.github.com/repos/other/project/releases' } } }
]) {
  test(`metadata ${failure.name} falls back to the fixed mirror for the same repository`, async t => {
    const { engine, calls } = createEngine(t, url => url.startsWith('https://api.github.com/') ? failure.response : jsonResponse([rawRelease()]))
    const result = await engine.check(target)
    assert.equal(result.source, 'proxy')
    assert.equal(calls.length, 2)
    assert.equal(calls[1].url, 'https://git.tangbai.cc/' + calls[0].url)
  })
}

test('an empty or stale mirror cannot confirm the latest version when the official API is unreachable', async t => {
  for (const releases of [[], [rawRelease('0.9.9')], [rawRelease('1.0.0')]]) {
    const { engine, calls } = createEngine(t, url => url.startsWith('https://api.github.com/')
      ? { error: new Error('net::ERR_PROXY_CONNECTION_FAILED') } : jsonResponse(releases))
    await assert.rejects(engine.check(target), { code: 'UNCONFIRMED_RELEASE' })
    assert.equal(calls.length, 2)
  }
})

test('metadata size and request timeout are bounded, with cancellation bypassing fallback', async t => {
  const large = createEngine(t, url => url.startsWith('https://api.github.com/') ? { body: Buffer.alloc(8 * 1024 * 1024 + 1) } : jsonResponse([rawRelease()]))
  assert.equal((await large.engine.check(target)).source, 'proxy')
  const timed = createEngine(t, () => ({ hang: true }), { metadataTimeout: 15 })
  await assert.rejects(timed.engine.check(target), { code: 'TIMEOUT' })
  assert.equal(timed.calls.length, 2)
  const abort = new AbortController()
  const pending = createEngine(t, () => ({ hang: true }))
  const running = pending.engine.check(target, { signal: abort.signal })
  await new Promise(resolve => setImmediate(resolve))
  abort.abort()
  await assert.rejects(running, { code: 'CANCELLED' })
  assert.equal(pending.calls.length, 1)
})

test('HTTPS redirects follow approved hosts and reject insecure, unknown and looping destinations', async () => {
  const approved = requestFixture((_url, index) => index === 1
    ? { status: 302, headers: { location: 'https://release-assets.githubusercontent.com/fixture' } }
    : { headers: { 'content-type': 'application/octet-stream' }, body: packageBytes })
  const options = { allowRedirect: () => true }
  const response = await createTransport({ request: approved.request }).open('https://github.com/FLC-Team/BetterKuGou/releases', options)
  const chunks = []
  for await (const chunk of response) chunks.push(chunk)
  assert.deepEqual(Buffer.concat(chunks), packageBytes)
  for (const location of ['http://github.com/fixture', 'https://untrusted.example/fixture', 'https://github.com:444/fixture']) {
    const bad = requestFixture(() => ({ status: 302, headers: { location } }))
    await assert.rejects(createTransport({ request: bad.request }).open('https://github.com/fixture', options), { code: 'NETWORK' })
    assert.equal(bad.calls.length, 1)
  }
  const loop = requestFixture(() => ({ status: 302, headers: { location: '/loop' } }))
  await assert.rejects(createTransport({ request: loop.request }).open('https://github.com/fixture', options), { code: 'NETWORK' })
  assert.equal(loop.calls.length, 6)
})

test('Chromium manual redirects are aborted before transport requests an approved CDN URL', async () => {
  const direct = normalizedPackage().asset.url
  const cdn = 'https://release-assets.githubusercontent.com/github-production-release-asset/probe?sig=fixture'
  const calls = []
  let aborts = 0
  const request = createChromiumRequest({ request(options) {
    calls.push(options)
    const req = new EventEmitter()
    req.abort = () => { aborts++ }
    req.end = () => queueMicrotask(() => {
      if (options.url === direct) req.emit('redirect', 302, 'GET', cdn)
      else req.emit('response', Object.assign(Readable.from([packageBytes]), { statusCode: 200, headers: {} }))
    })
    return req
  } })
  const response = await createTransport({ request }).open(direct, { allowRedirect: target => target.href === cdn })
  const chunks = []
  for await (const chunk of response) chunks.push(chunk)
  assert.deepEqual(Buffer.concat(chunks), packageBytes)
  assert.deepEqual(calls.map(item => item.url), [direct, cdn])
  assert.ok(calls.every(item => item.redirect === 'manual' && item.cache === 'no-store'))
  assert.equal(aborts, 1)
})

test('asset redirects can reach the GitHub CDN but cannot select a different GitHub package', async t => {
  const direct = normalizedPackage().asset.url
  const cdn = 'https://release-assets.githubusercontent.com/github-production-release-asset/probe?sig=fixture'
  const wrong = 'https://github.com/other/project/releases/download/v2.0.0/setup.exe'
  for (const target of [cdn, wrong]) {
    const { engine, calls } = createEngine(t, url => url === direct
      ? { status: 302, headers: { location: target } }
      : { headers: {}, body: packageBytes })
    const record = await engine.download(normalizedPackage())
    const expected = target === cdn ? cdn : 'https://git.tangbai.cc/' + direct
    assert.equal(calls[2].url, expected)
    assert.equal(record.source, target === cdn ? 'github' : 'proxy')
    assert.equal(calls.some(item => item.url === wrong), false)
  }
})

test('downloads stream to a dedicated file and reuse intact cache after official verification', async t => {
  const { engine, directory, calls } = createEngine(t, () => ({ headers: { 'content-type': 'application/octet-stream', 'content-length': String(packageBytes.length) }, body: [packageBytes.subarray(0, 5), packageBytes.subarray(5)] }))
  const progress = []
  const record = await engine.download(normalizedPackage(), { onProgress: value => progress.push(value) })
  assert.equal(path.dirname(record.path), directory)
  assert.equal(record.source, 'github')
  assert.equal(record.digest, packageDigest)
  assert.equal(record.format, 'exe')
  assert.equal(record.platform, 'win32')
  assert.equal(record.arch, 'universal')
  assert.deepEqual(fs.readFileSync(record.path), packageBytes)
  assert.equal(progress[0].percent, 0)
  assert.equal(progress.at(-1).percent, 100)
  assert.deepEqual(await engine.verify({ file: record }), record)
  assert.equal((await engine.download(normalizedPackage())).source, 'cache')
  assert.equal(calls.length, 3)
  assert.match(calls[0].url, /^https:\/\/api\.github\.com\/repos\/FLC-Team\/BetterKuGou\/releases\/tags\/v1\.1\.0$/)
  assert.equal(calls[1].url, normalizedPackage().asset.url)
  assert.equal(calls[2].url, calls[0].url, 'cache reuse still authenticates the official package')
  assert.equal(fs.readdirSync(directory).filter(name => name.endsWith('.part')).length, 0)
})

test('download authenticates the selected native asset and rejects a spoofed architecture before access', async t => {
  const version = '2.0.0'
  const official = rawRelease(version, { assets: [
    rawAsset(`v${version}`, `BetterKuGou-v${version}-win-arm64-setup.exe`, 73),
    rawAsset(`v${version}`, `BetterKuGou-v${version}-win-x64-setup.exe`, 74)
  ] })
  const { engine, calls } = createEngine(t, url => url.includes('api.github.com/')
    ? jsonResponse([official]) : { headers: {}, body: packageBytes }, { officialResponse: () => jsonResponse(official) })
  const { release } = await engine.check(target)
  assert.equal(release.platform, 'win32')
  assert.equal(release.arch, 'x64')
  assert.equal(release.defaultAssetId, 74)
  const [asset] = release.assets
  const wrong = official.assets[0]
  await assert.rejects(engine.download({ release, asset: { ...asset, id: wrong.id, name: wrong.name, url: wrong.browser_download_url } }), { code: 'INVALID_INPUT' })
  await assert.rejects(engine.download({ release, asset: { ...asset, arch: 'arm64' } }), { code: 'INVALID_INPUT' })
  assert.equal(calls.length, 1)
  const result = await engine.download({ release, asset })
  assert.equal(result.assetId, 74)
  assert.equal(result.arch, 'x64')
  assert.equal(calls.length, 3)
})

test('a proxy cannot advertise a different architecture for an official asset ID', async t => {
  const version = '2.0.0'
  const discovery = rawRelease(version, { assets: [rawAsset(`v${version}`, `BetterKuGou-v${version}-win-x64-setup.exe`, 74)] })
  const official = rawRelease(version, { assets: [rawAsset(`v${version}`, `BetterKuGou-v${version}-win-arm64-setup.exe`, 74)] })
  const { engine, calls, directory } = createEngine(t, () => jsonResponse([discovery]), { officialResponse: () => jsonResponse(official) })
  const { release } = await engine.check(target)
  await assert.rejects(engine.download({ release, asset: release.assets[0] }), { code: 'UNVERIFIED_RELEASE' })
  assert.equal(calls.length, 2)
  assert.deepEqual(fs.readdirSync(directory), [])
})

for (const failure of [
  { name: 'network', response: { error: new Error('connection reset') } },
  { name: 'HTML payload', response: { headers: { 'content-type': 'text/html' }, body: packageBytes } },
  { name: 'content length', response: { headers: { 'content-length': '999' }, body: packageBytes } },
  { name: 'truncated stream', response: { headers: {}, body: packageBytes.subarray(0, 4) } },
  { name: 'wrong hash', response: { headers: {}, body: Buffer.alloc(packageBytes.length, 3) } }
]) {
  test(`download ${failure.name} retries from scratch on the mirror and removes temporary files`, async t => {
    const { engine, calls, directory } = createEngine(t, url => url.startsWith('https://github.com/') ? failure.response : { headers: {}, body: packageBytes })
    const record = await engine.download(normalizedPackage())
    assert.equal(record.source, 'proxy')
    assert.equal(calls.length, 3)
    assert.equal(calls[2].url, 'https://git.tangbai.cc/' + calls[1].url)
    assert.deepEqual(fs.readFileSync(record.path), packageBytes)
    assert.equal(fs.readdirSync(directory).length, 1)
  })
}

test('corrupt cached files are rejected by verify and safely replaced by a fresh validated download', async t => {
  const { engine, calls } = createEngine(t, () => ({ headers: {}, body: packageBytes }))
  const record = await engine.download(normalizedPackage())
  fs.writeFileSync(record.path, Buffer.alloc(packageBytes.length, 9))
  await assert.rejects(engine.verify({ file: record }), { code: 'HASH_MISMATCH' })
  assert.equal((await engine.download(normalizedPackage())).source, 'github')
  assert.equal(calls.length, 4)
  fs.truncateSync(record.path, 1)
  await assert.rejects(engine.verify({ file: record }), { code: 'SIZE_MISMATCH' })
  fs.unlinkSync(record.path)
  await assert.rejects(engine.verify({ file: record }), { code: 'DISK_ERROR' })
})

test('proxy discovery and file bytes cannot supply their own trust anchor', async t => {
  const substitutedBytes = Buffer.alloc(packageBytes.length, 9)
  const discovery = rawRelease()
  discovery.assets[0].digest = `sha256:${crypto.createHash('sha256').update(substitutedBytes).digest('hex')}`
  const { engine, directory, calls } = createEngine(t, url => {
    if (url.startsWith('https://api.github.com/')) return { status: 503 }
    if (url.includes('api.github.com/')) return jsonResponse([discovery])
    if (url.startsWith('https://github.com/')) return { status: 503 }
    return { headers: {}, body: substitutedBytes }
  })
  const { release } = await engine.check(target)
  assert.equal(release.assets[0].digest, discovery.assets[0].digest)
  await assert.rejects(engine.download({ release, asset: release.assets[0] }), { code: 'HASH_MISMATCH' })
  assert.deepEqual(fs.readdirSync(directory), [])
  assert.equal(calls.length, 5)
})

for (const [name, officialResponse] of [
  ['missing official release', () => ({ status: 404 })],
  ['official redirect', () => ({ status: 302, headers: { location: 'https://git.tangbai.cc/fixture' } })],
  ['official network failure', () => ({ error: new Error('unreachable') })],
  ['different official release', () => jsonResponse(rawRelease('1.1.0', { id: 999 }))],
  ['official prerelease on the stable channel', () => jsonResponse(rawRelease('1.1.0', { prerelease: true }))],
  ['different official asset', () => {
    const official = rawRelease()
    official.assets[0].size += 1
    return jsonResponse(official)
  }],
  ['missing official digest', () => {
    const official = rawRelease()
    delete official.assets[0].digest
    return jsonResponse(official)
  }]
]) {
  test(`${name} blocks download and cache reuse`, async t => {
    const { engine, directory, calls } = createEngine(t, () => ({ headers: {}, body: packageBytes }), { officialResponse })
    const cached = path.join(directory, '51-71-BetterKuGou-v1.1.0-setup.exe')
    fs.writeFileSync(cached, packageBytes)
    await assert.rejects(engine.download(normalizedPackage()), { code: 'UNVERIFIED_RELEASE' })
    assert.equal(calls.length, 1)
    assert.deepEqual(fs.readdirSync(directory), [path.basename(cached)])
  })
}

test('cancellation during the initial source notification prevents package network and file I/O', async t => {
  const response = new PassThrough()
  let writes = 0
  const fsApi = { ...fs, createWriteStream(...arguments_) {
    writes += 1
    return fs.createWriteStream(...arguments_)
  } }
  const { engine, calls, directory } = createEngine(t, () => ({ headers: {}, stream: response }), { fsApi })
  const abort = new AbortController()
  const running = engine.download(normalizedPackage(), { signal: abort.signal, onProgress: () => { abort.abort() } })
  await assert.rejects(running, { code: 'CANCELLED' })
  assert.equal(calls.length, 1)
  assert.equal(writes, 0, 'a cancelled initial progress callback must not start writing a file')
  assert.deepEqual(fs.readdirSync(directory), [])
})

test('cancellation waits for a pending file open to close before removing its partial file', async t => {
  const response = new PassThrough()
  const abort = new AbortController()
  let releaseOpen
  let output
  let reportOpen
  let cleanupBeforeClose = false
  const opened = new Promise(resolve => { reportOpen = resolve })
  const delayedFs = { ...fs, createWriteStream(filename, options) {
    output = fs.createWriteStream(filename, { ...options, fs: { ...fs, open(...arguments_) {
      releaseOpen = () => fs.open(...arguments_)
      reportOpen()
    } } })
    return output
  }, promises: { ...fs.promises, async unlink(filename) {
    if (filename.endsWith('.part') && !output.closed) {
      cleanupBeforeClose = true
      throw Object.assign(new Error('file has not opened yet'), { code: 'ENOENT' })
    }
    return fs.promises.unlink(filename)
  } } }
  const { engine, calls, directory } = createEngine(t, () => ({ headers: {}, stream: response }), { fsApi: delayedFs })
  let settled = false
  const running = engine.download(normalizedPackage(), { signal: abort.signal }).then(
    () => { settled = true; assert.fail('cancelled download must reject') },
    error => { settled = true; return error }
  )
  await opened
  abort.abort()
  // Drain the abort's stream callbacks while the actual file open is held.
  await new Promise(resolve => setImmediate(resolve))
  const settledBeforeOpen = settled
  releaseOpen()
  const error = await running
  if (!output.closed) await new Promise(resolve => output.once('close', resolve))
  assert.equal(error.code, 'CANCELLED')
  assert.equal(settledBeforeOpen, false, 'cancellation must await the pending file handle')
  assert.equal(cleanupBeforeClose, false, 'the file must close before unlink')
  assert.equal(calls.length, 2)
  assert.deepEqual(fs.readdirSync(directory), [])
})

test('disk write failures never switch download source', async t => {
  const failingFs = { ...fs, createWriteStream() {
    return new Writable({ write(_chunk, _encoding, callback) { callback(Object.assign(new Error('permission denied'), { code: 'EACCES' })) } })
  } }
  const { engine, calls, directory } = createEngine(t, () => ({ headers: {}, body: packageBytes }), { fsApi: failingFs })
  await assert.rejects(engine.download(normalizedPackage()), { code: 'DISK_ERROR' })
  assert.equal(calls.length, 2)
  assert.deepEqual(fs.readdirSync(directory), [])
})

test('disk cache read errors fail before downloading rather than switching sources', async t => {
  const failingFs = { ...fs, promises: { ...fs.promises, async lstat(filename) {
    if (filename.endsWith('.exe')) throw Object.assign(new Error('permission denied'), { code: 'EACCES' })
    return fs.promises.lstat(filename)
  } } }
  const { engine, calls } = createEngine(t, () => ({ headers: {}, body: packageBytes }), { fsApi: failingFs })
  await assert.rejects(engine.download(normalizedPackage()), { code: 'DISK_ERROR' })
  assert.equal(calls.length, 1)
})

test('mid-stream errors and total download timeout both discard partial bytes before fallback', async t => {
  for (const kind of ['disconnect', 'timeout']) {
    const { engine, calls, directory } = createEngine(t, url => {
      if (url.startsWith('https://git.tangbai.cc/')) return { headers: {}, body: packageBytes }
      if (kind === 'timeout') return { headers: {}, stream: new PassThrough() }
      return { headers: {}, stream: Readable.from((async function * () {
        yield Buffer.from('partial')
        throw Object.assign(new Error('connection reset while reading'), { code: 'ECONNRESET' })
      })()) }
    }, { downloadTimeout: 15 })
    const record = await engine.download(normalizedPackage())
    assert.equal(record.source, 'proxy')
    assert.equal(calls.length, 3)
    assert.deepEqual(fs.readFileSync(record.path), packageBytes)
    assert.equal(fs.readdirSync(directory).length, 1)
  }
})

test('unresponsive or continuously slow official downloads fall back after a bounded wait', async t => {
  for (const kind of ['no headers', 'slow body']) {
    const { engine, calls, directory } = createEngine(t, url => {
      if (url.startsWith('https://git.tangbai.cc/')) return { headers: {}, body: packageBytes }
      if (kind === 'no headers') return { hang: true }
      return { headers: {}, stream: Readable.from((async function * () {
        for (const byte of packageBytes) {
          yield Buffer.from([byte])
          await new Promise(resolve => setTimeout(resolve, 5))
        }
      })()) }
    }, { responseTimeout: 25, speedWindowMs: 25, minimumBytesPerSecond: 600, idleTimeout: 500, downloadTimeout: 1000 })
    const progress = []
    const record = await engine.download(normalizedPackage(), { onProgress: value => progress.push(value) })
    assert.equal(record.source, 'proxy')
    assert.equal(calls.length, 3)
    assert.deepEqual(progress.filter(value => value.percent === 0).map(value => value.source), ['github', 'proxy'])
    assert.deepEqual(fs.readFileSync(record.path), packageBytes)
    assert.equal(fs.readdirSync(directory).length, 1)
  }
})

test('both invalid downloads fail with integrity error and leave no runnable or partial package', async t => {
  const { engine, calls, directory } = createEngine(t, () => ({ headers: {}, body: Buffer.alloc(packageBytes.length, 8) }))
  await assert.rejects(engine.download(normalizedPackage()), { code: 'HASH_MISMATCH' })
  assert.equal(calls.length, 3)
  assert.deepEqual(fs.readdirSync(directory), [])
})

test('progress messages are throttled during chunk streaming and end with verified completion', async t => {
  let clock = 0
  const chunks = Array.from(packageBytes, byte => Buffer.from([byte]))
  const { engine } = createEngine(t, () => ({ headers: {}, body: chunks }), { now: () => { clock += 100; return clock } })
  const progress = []
  await engine.download(normalizedPackage(), { onProgress: event => progress.push(event) })
  assert.equal(progress[0].received, 0)
  assert.equal(progress.at(-1).received, packageBytes.length)
  assert.equal(progress.at(-1).percent, 100)
  assert.ok(progress.length < chunks.length)
  assert.ok(progress.every(event => event.source === 'github' && event.total === packageBytes.length))
})

test('worker rejects arbitrary repository URLs, file names and verify paths before network or access', async t => {
  const { engine, calls } = createEngine(t, () => { throw new Error('must not request') })
  for (const changes of [{ url: 'https://evil.example/file.exe' }, { name: '../escape-setup.exe' }, { url: 'https://github.com/other/repo/releases/download/v1.1.0/file-setup.exe' }]) {
    const payload = normalizedPackage()
    Object.assign(payload.asset, changes)
    await assert.rejects(engine.download(payload), { code: 'INVALID_INPUT' })
  }
  await assert.rejects(engine.verify({ file: { path: path.resolve(__dirname, '../package.json'), size: 1, digest: packageDigest } }), { code: 'INVALID_PATH' })
  assert.equal(calls.length, 0)
})

test('worker serializes commands while cancel interrupts immediately and retains request identities', async () => {
  const port = new EventEmitter()
  const messages = []
  port.postMessage = message => { messages.push(message); port.emit('posted', message) }
  const send = data => port.emit('message', { data })
  const exit = () => port.emit('closed')
  const starts = []
  const engine = { check(payload, { signal, onProgress }) {
    starts.push(payload.id)
    if (payload.id === 1) return new Promise((_resolve, reject) => {
      onProgress({ received: 1, total: 10, percent: 10, source: 'proxy' })
      signal.addEventListener('abort', () => setTimeout(() => reject(Object.assign(new Error('cancelled'), { code: 'CANCELLED' })), 10), { once: true })
    })
    return Promise.resolve({ release: null })
  } }
  attachWorker(port, engine, exit)
  const firstProgress = once(port, 'posted')
  send({ id: 1, action: 'check' })
  await firstProgress
  send({ id: 10, action: 'cancel', targetId: 999 })
  assert.equal(messages.at(-1).result.cancelled, false)
  send({ id: 11, action: 'cancel', targetId: 1 })
  send({ id: 2, action: 'check' })
  const closed = once(port, 'closed')
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.deepEqual(starts, [1, 2])
  assert.ok(messages.some(message => message.id === 1 && message.error?.code === 'CANCELLED'))
  assert.ok(messages.some(message => message.id === 2 && message.type === 'result'))
  send({ id: 12, action: 'stop' })
  await closed
  assert.equal(port.listenerCount('message'), 0)
})

test('worker stop aborts the running task, rejects queued work and closes the port after cleanup', async () => {
  const port = new EventEmitter()
  const messages = []
  port.postMessage = message => messages.push(message)
  const send = data => port.emit('message', { data })
  let started
  const ready = new Promise(resolve => { started = resolve })
  const starts = []
  attachWorker(port, { async check(payload, { signal }) {
    starts.push(payload.id)
    started()
    await new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('cancelled'), { code: 'CANCELLED' })), { once: true }))
  } }, () => port.emit('closed'))
  send({ id: 1, action: 'check' })
  await ready
  send({ id: 2, action: 'check' })
  const closed = once(port, 'closed')
  send({ id: 3, action: 'stop' })
  await closed
  assert.deepEqual(starts, [1])
  assert.ok(messages.some(message => message.id === 1 && message.error?.code === 'CANCELLED'))
  assert.ok(messages.some(message => message.id === 2 && message.error?.code === 'CANCELLED'))
  assert.ok(messages.some(message => message.id === 3 && message.result?.stopped))
})

test('rapid channel changes cancel queued commands while previous cancellation is still releasing IO', async () => {
  const port = new EventEmitter()
  const messages = []
  port.postMessage = message => { messages.push(message); port.emit('posted', message) }
  const send = data => port.emit('message', { data })
  const starts = []
  attachWorker(port, { check(payload, { signal, onProgress }) {
    starts.push(payload.id)
    if (payload.id === 1) return new Promise((_resolve, reject) => {
      onProgress({ received: 0, total: 1, percent: 0, source: 'proxy' })
      signal.addEventListener('abort', () => setTimeout(() => reject(Object.assign(new Error('cancelled'), { code: 'CANCELLED' })), 15), { once: true })
    })
    return Promise.resolve({ release: null })
  } }, () => port.emit('closed'))
  const ready = once(port, 'posted')
  send({ id: 1, action: 'check' })
  await ready
  send({ id: 101, action: 'cancel', targetId: 1 })
  send({ id: 2, action: 'check' })
  send({ id: 102, action: 'cancel', targetId: 2 })
  assert.equal(messages.at(-1).result.cancelled, true)
  send({ id: 3, action: 'check' })
  await new Promise(resolve => setTimeout(resolve, 35))
  assert.deepEqual(starts, [1, 3])
  assert.ok(messages.some(message => message.id === 2 && message.error?.code === 'CANCELLED'))
  assert.ok(messages.some(message => message.id === 3 && message.type === 'result'))
  const closed = once(port, 'closed')
  send({ id: 103, action: 'stop' })
  await closed
})

test('the updater rejects unsupported utility messages and exits when the parent disconnects', async () => {
  const port = new EventEmitter()
  const messages = []
  port.postMessage = message => messages.push(message)
  attachWorker(port, {}, () => port.emit('closed'))
  port.emit('message', { data: { id: 1, action: 'unknown' } })
  assert.equal(messages[0].id, 1)
  assert.equal(messages[0].error.code, 'INVALID_INPUT')
  const exited = once(port, 'closed')
  port.emit('close')
  await exited
  assert.equal(port.listenerCount('message'), 0)
})

test('verified installer resource activates quick updates on download, cache reuse and final verification', async t => {
  const value = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(400000), Buffer.from('BKQuickUpdate\0\0BKQuickUpdateV1\0', 'utf16le')])
  const raw = rawRelease()
  const request = normalizedPackage()
  const metadata = { size: value.length, digest: 'sha256:' + crypto.createHash('sha256').update(value).digest('hex') }
  Object.assign(raw.assets[0], metadata)
  Object.assign(request.asset, metadata)
  const { engine } = createEngine(t, () => ({ headers: {}, body: value }), { officialResponse: () => jsonResponse(raw) })
  const record = await engine.download(request)
  assert.equal(record.quickUpdate, true)
  const cached = await engine.download(request)
  assert.equal(cached.source, 'cache')
  assert.equal(cached.quickUpdate, true)
  assert.equal((await engine.verify({ file: { ...record, quickUpdate: false } })).quickUpdate, true)
  value[42] = 1
  fs.writeFileSync(record.path, value)
  await assert.rejects(engine.verify({ file: record }), { code: 'HASH_MISMATCH' })
})

test('quick capability preserves beta-channel architecture selection and exact universal fallback', async t => {
  const version = '1.0.5-pre-3'
  const value = Buffer.concat([Buffer.from('MZ'), Buffer.from('BKQuickUpdate\0\0BKQuickUpdateV1\0', 'utf16le')])
  const metadata = { size: value.length, digest: 'sha256:' + crypto.createHash('sha256').update(value).digest('hex') }
  const tag = `v${version}`
  const native = ['x64', 'ia32', 'arm64'].map((arch, index) => ({
    ...rawAsset(tag, `BetterKuGou-v${version}-win-${arch}-setup.exe`, 71 + index), ...metadata
  }))
  const universal = { ...rawAsset(tag, `BetterKuGou-v${version}-setup.exe`, 80), ...metadata }
  for (const arch of ['x64', 'ia32', 'arm64']) {
    for (const fallback of [false, true]) {
      await t.test(`${arch}: ${fallback ? 'universal' : 'native'}`, async t => {
        const raw = rawRelease(version, { prerelease: true, assets: fallback ? [universal] : [...native, universal] })
        const { engine } = createEngine(t, url => url.startsWith('https://api.github.com/')
          ? jsonResponse([raw]) : { headers: {}, body: value }, { officialResponse: () => jsonResponse(raw) })
        const current = { ...target, currentVersion: '1.0.5-pre-2', channel: 'beta', arch }
        const { release } = await engine.check(current)
        assert.equal(release.arch, arch)
        assert.equal(release.assets.length, 1)
        assert.equal(release.assets[0].arch, fallback ? 'universal' : arch)
        assert.equal((await engine.check({ ...current, channel: 'stable' })).release, null)
        const record = await engine.download({ release, asset: release.assets[0] })
        assert.equal(record.arch, fallback ? 'universal' : arch)
        assert.equal(record.quickUpdate, true)
        assert.equal((await engine.verify({ file: record })).quickUpdate, true)
        assert.equal((await engine.download({ release, asset: release.assets[0] })).source, 'cache')
      })
    }
  }
})
