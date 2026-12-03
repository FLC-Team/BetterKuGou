const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const fs = require('node:fs/promises')
const path = require('node:path')
const { Worker } = require('node:worker_threads')
const { createPlaylistCacheService } = require('../electron/services/playlistCacheService')
const { createCacheEngine } = require('../electron/services/playlistCacheWorker.cjs')
const { createAudioEffectsMedia } = require('../electron/services/audioEffectsMedia')
const { requestStream } = require('../electron/services/musicTransfer.cjs')

function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { resolve, promise }
}

async function fixture(t, workerOptions = {}) {
  const base = path.resolve(__dirname, '../.agent/tools')
  await fs.mkdir(base, { recursive: true })
  const cacheRoot = await fs.mkdtemp(path.join(base, 'media-reuse-'))
  const audio = Buffer.alloc(8192, 42)
  audio.write('RIFF', 0)
  audio.write('WAVE', 8)
  const image = Buffer.alloc(256, 42)
  image.set([255, 216, 255])
  const requests = []
  const authorized = []
  const coverStarted = deferred()
  const claimed = deferred()
  let origin, finishAudio, finishArtwork
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, origin).pathname
    requests.push(pathname)
    if (pathname === '/song/url') {
      const preview = req.url.includes('hash=preview')
      res.end(JSON.stringify({ status: 1, url: [origin + '/media'], filesize: audio.length, bitrate: 128000, is_trial: preview }))
    } else if (pathname === '/cover') {
      res.writeHead(200, { 'Content-Length': image.length })
      res.write(image.subarray(0, 40))
      finishArtwork = () => { if (!res.writableEnded && !res.destroyed) res.end(image.subarray(40)) }
      coverStarted.resolve()
    } else if (pathname === '/media') {
      if (req.headers.range === 'bytes=0-') {
        res.writeHead(206, { 'Content-Length': audio.length, 'Content-Range': `bytes 0-${audio.length - 1}/${audio.length}` })
        res.write(audio.subarray(0, 1024))
        finishAudio = () => { if (!res.writableEnded && !res.destroyed) res.end(audio.subarray(1024)) }
      } else {
        res.writeHead(200, { 'Content-Length': audio.length })
        res.end(audio)
      }
    } else { res.writeHead(404); res.end() }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${server.address().port}`
  let service
  const media = createAudioEffectsMedia({ canCapturePlayback: identity => service?.canCapturePlayback(identity),
    request: (url, options) => requestStream(url, { ...options, allowLocalTestUrls: true }) })
  class TestWorker extends Worker {
    constructor(filename, options) {
      super(filename, { ...options, workerData: { ...options.workerData, ...workerOptions, apiBase: origin, allowLocalTestUrls: true } })
    }
  }
  const complete = deferred()
  service = createPlaylistCacheService({ workerPath: path.resolve(__dirname, '../electron/services/playlistCacheWorker.cjs'),
    Worker: TestWorker, cacheRoot, onSourceReady: complete.resolve, openPlaybackStream(id, url, size, identity) {
      authorized.push(url)
      const source = media.openCacheStream(id, url, size, identity)
      claimed.resolve(Boolean(source))
      return source
    } })
  t.after(async () => {
    finishAudio?.()
    finishArtwork?.()
    media.dispose()
    await service.stop()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    assert.equal(path.dirname(cacheRoot), base)
    await fs.rm(cacheRoot, { recursive: true, force: true })
  })
  await service.setSession({ userId: 'test-user', token: 'placeholder-token' })
  return { service, media, origin, requests, authorized, claimed, complete, audio, image, coverStarted, cacheRoot,
    finishAudio: () => finishAudio?.(), finishArtwork: () => finishArtwork?.() }
}

test('first play streams one full CDN response to both Chromium and the independently authorized offline Worker', { timeout: 8000 }, async t => {
  const f = await fixture(t)
  const source = f.media.acquire({ url: f.origin + '/media', identity: 'test-user:catalog:first' })
  const response = await f.media.handleRequest(new Request(source.url, { headers: { Range: 'bytes=0-' } }))
  const browser = response.arrayBuffer()
  assert.equal(f.service.getState().cachedSongCount, 0, 'preparing the media alone did not schedule an offline download')
  await f.service.cacheSong({ song: { hash: 'first', album_audio_id: 1 }, quality: '128', mediaLeaseId: source.leaseId })
  assert.ok(await f.claimed.promise)
  f.finishAudio()
  assert.deepEqual(Buffer.from(await browser), f.audio)
  await f.complete.promise
  const disk = await f.service.getSource({ hash: 'first', quality: '128' })
  const replay = await f.service.handleRequest(new Request(disk.url))
  assert.deepEqual(Buffer.from(await replay.arrayBuffer()), f.audio)
  await f.service.releaseSource(disk.leaseId)
  assert.deepEqual(f.requests, ['/media', '/song/url'])
})

test('visible cover requests coalesce, allow concurrent Worker commands, and reuse the same bytes after caching is disabled', { timeout: 8000 }, async t => {
  const f = await fixture(t)
  const url = f.origin + '/cover'
  const first = f.service.getArtworkForDisplay(url)
  const second = f.service.getArtworkForDisplay(url)
  await f.coverStarted.promise
  assert.equal(await f.service.readPlaylist('missing'), null)
  f.finishArtwork()
  const leases = await Promise.all([first, second])
  assert.equal(new Set(leases.map(source => source.leaseId)).size, 2)
  await f.service.configure({ download: { offlinePlaylistCacheEnabled: false } })
  leases.push(await f.service.getArtworkForDisplay(url))
  for (const lease of leases) {
    const response = await f.service.handleRequest(new Request(lease.url))
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), f.image)
    await f.service.releaseSource(lease.leaseId)
  }
  assert.deepEqual(f.requests, ['/cover'])
})

test('a browser stream cancelled after the offline claim falls back to one complete download and never publishes the prefix', { timeout: 8000 }, async t => {
  const f = await fixture(t)
  const source = f.media.acquire({ url: f.origin + '/media', identity: 'test-user:catalog:first' })
  const response = await f.media.handleRequest(new Request(source.url, { headers: { Range: 'bytes=0-' } }))
  const browser = response.arrayBuffer().catch(() => null)
  await f.service.cacheSong({ song: { hash: 'first', album_audio_id: 1 }, quality: '128', mediaLeaseId: source.leaseId })
  assert.ok(await f.claimed.promise)
  f.media.release(source.leaseId)
  assert.equal(await browser, null)
  await f.complete.promise
  const disk = await f.service.getSource({ hash: 'first', quality: '128' })
  const replay = await f.service.handleRequest(new Request(disk.url))
  assert.deepEqual(Buffer.from(await replay.arrayBuffer()), f.audio)
  await f.service.releaseSource(disk.leaseId)
  assert.equal(f.requests.filter(path => path === '/media').length, 2)
})

test('a full-size preview still requires an independent grant and cannot enter the cache by claiming an online lease', { timeout: 8000 }, async t => {
  const f = await fixture(t)
  const source = f.media.acquire({ url: f.origin + '/media', identity: 'test-user:catalog:preview' })
  const playback = await f.media.handleRequest(new Request(source.url))
  await playback.arrayBuffer()
  await f.service.putPlaylist({ id: 'preview-list', songs: [{ hash: 'preview' }] })
  await f.service.cacheSong({ song: { hash: 'preview', album_audio_id: 1 }, quality: '128', mediaLeaseId: source.leaseId })
  const deadline = Date.now() + 3000
  while (f.service.getState().playlists[0].status !== 'failed' && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(f.service.getState().playlists[0].status, 'failed')
  assert.equal(await f.service.getSource({ hash: 'preview', quality: '128' }), null)
  assert.equal(f.authorized.length, 0)
  assert.deepEqual(f.requests, ['/media', '/song/url'])
})

for (const reason of ['quota', 'disable', 'account-change']) {
  test(`a cache ${reason} leaves an in-progress online playback response readable`, { timeout: 8000 }, async t => {
    const f = await fixture(t, reason === 'quota' ? { limitBytesOverride: 7000 } : {})
    const lease = f.media.acquire({ url: f.origin + '/media', identity: 'test-user:catalog:first' })
    const playback = await f.media.handleRequest(new Request(lease.url, { headers: { Range: 'bytes=0-' } }))
    const listening = playback.arrayBuffer()
    await f.service.putPlaylist({ id: 'playlist', songs: [{ hash: 'first' }] })
    await f.service.cacheSong({ song: { hash: 'first', album_audio_id: 1 }, quality: '128', mediaLeaseId: lease.leaseId })
    assert.ok(await f.claimed.promise)
    if (reason === 'quota') {
      const deadline = Date.now() + 3000
      while (f.service.getState().playlists[0].status !== 'space' && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      assert.equal(f.service.getState().playlists[0].status, 'space')
    } else if (reason === 'disable') await f.service.configure({ download: { offlinePlaylistCacheEnabled: false } })
    else await f.service.setSession({ userId: 'another-user', token: 'placeholder-another' })
    f.finishAudio()
    assert.deepEqual(Buffer.from(await listening), f.audio)
    assert.equal(await f.service.getSource({ hash: 'first', quality: '128' }), null)
    assert.deepEqual(f.requests, ['/media', '/song/url'])
  })
}

test('account change after file rename but before download completion removes the unpublished file', { timeout: 8000 }, async t => {
  const f = await fixture(t)
  const cacheRoot = path.join(f.cacheRoot, 'race')
  const engine = createCacheEngine({ cacheRoot, apiBase: f.origin, allowLocalTestUrls: true })
  await engine.dispatch('setSession', { userId: 'old', token: 'placeholder-old' }, 1)
  const cleaning = deferred()
  const proceed = deferred()
  const rm = fs.rm
  fs.rm = async function (file, ...options) {
    if (path.dirname(path.dirname(file)) === cacheRoot && file.endsWith('.part')) {
      cleaning.resolve()
      await proceed.promise
    }
    return rm.call(fs, file, ...options)
  }
  try {
    await engine.dispatch('cacheSong', { song: { hash: 'first', album_audio_id: 1 }, quality: '128' }, 1)
    await cleaning.promise
    const [old] = await fs.readdir(cacheRoot)
    assert.ok((await fs.readdir(path.join(cacheRoot, old))).some(file => file.endsWith('.wav')))
    const switched = engine.dispatch('setSession', { userId: 'new', token: 'placeholder-new' }, 2)
    await new Promise(resolve => setImmediate(resolve))
    proceed.resolve()
    await switched
    assert.deepEqual(await fs.readdir(path.join(cacheRoot, old)), ['index.json'])
  } finally {
    proceed.resolve()
    fs.rm = rm
    await engine.stop()
  }
})
