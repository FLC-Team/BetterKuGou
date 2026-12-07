const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const axios = require('axios')

function readModule(file, globals = {}) {
  const source = fs.readFileSync(path.join(__dirname, '../src/api', file), 'utf8')
  const names = [...source.matchAll(/^export (?:function|const) (\w+)/gm)].map(match => match[1])
  return vm.runInNewContext(`${source.replace(/^import[^\n]*\n/gm, '').replace(/^export /gm, '')}\n;({ ${names.join(',')} })`, globals)
}

const waitForDispatch = () => new Promise(resolve => setImmediate(resolve))

function fixture(adapter) {
  const storage = new Map([['kugou_token', 'token-a'], ['kugou_userid', 'A']])
  const localStorage = { getItem: key => storage.get(key) ?? null }
  const requests = []
  const events = []
  let now = new Date(2026, 11, 7, 12).getTime()
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [now])) }
    static now() { return now }
  }
  const queue = readModule('musicReads.js', { AbortController, localStorage, Date: Clock })
  const api = readModule('music.js', { ...queue, localStorage, Date: Clock,
    logger: { error() {} }, CustomEvent: class { constructor(type) { this.type = type } },
    window: { dispatchEvent: event => events.push(event.type) },
    axios: { create: options => axios.create({ ...options, adapter: async config => {
      requests.push(config)
      const data = await adapter(config, requests.length)
      return { status: 200, data, config }
    } }) }
  })
  return { ...api, ...queue, storage, requests, events, advance: ms => { now += ms } }
}

const success = { status: 1, data: { song_list: [] } }
const background = { priority: 'background' }

test('startup reads run two at a time, share daily results with detail, and leave FM on its interactive path', async () => {
  const releases = new Map()
  const api = fixture(config => new Promise(resolve => releases.set(config.url, resolve)))
  const directory = api.scheduleMusicRead('/user/playlist', signal => api.apiClient.get('/user/playlist', { signal }), background)
  const daily = api.getEverydayRecommend(background)
  const rank = api.getRankList(background)
  const ai = api.getAIRecommend('seed', background)
  await waitForDispatch()
  assert.deepEqual(api.requests.map(request => request.url), ['/user/playlist', '/everyday/recommend'])
  assert.equal(api.getEverydayRecommend(), daily, 'opening detail reuses the homepage request')

  const fm = api.getPersonalFM()
  await waitForDispatch()
  assert.equal(api.requests.at(-1).url, '/personal/fm', 'explicit FM is dispatched while startup slots are busy')
  releases.get('/personal/fm')(success)
  releases.get('/everyday/recommend')(success)
  await Promise.all([daily, fm])
  assert.equal(await api.getEverydayRecommend(), success, 'a successful empty result is reusable for the day')
  await waitForDispatch()
  assert.equal(api.requests.at(-1).url, '/rank/list')
  assert.equal(api.requests.filter(request => request.url === '/everyday/recommend').length, 1)
  assert.equal(api.requests.some(request => request.url === '/ai/recommend'), false)

  releases.get('/user/playlist')(success)
  await directory
  await waitForDispatch()
  assert.equal(api.requests.at(-1).url, '/ai/recommend')
  assert.equal(api.getAIRecommend('seed'), ai)
  releases.get('/rank/list')(success)
  releases.get('/ai/recommend')(success)
  await Promise.all([rank, ai])
  const refresh = api.getAIRecommend('seed')
  await waitForDispatch()
  releases.get('/ai/recommend')(success)
  await refresh
  assert.equal(api.requests.filter(request => request.url === '/ai/recommend').length, 2, 'explicit refresh can fetch another batch')
})

test('a detail click advances the queued daily read without duplicating it', async () => {
  const api = fixture(async () => success)
  const releases = []
  const busy = [1, 2].map(() => api.scheduleMusicRead('/busy', () => new Promise(resolve => releases.push(resolve)), background))
  const pending = api.getEverydayRecommend(background)
  await waitForDispatch()
  assert.equal(api.requests.length, 0)
  assert.equal(api.getEverydayRecommend(), pending)
  assert.equal(await pending, success)
  assert.equal(api.requests.length, 1)
  for (const resolve of releases) resolve(success)
  await Promise.all(busy)
})

test('queued reads with yesterday’s date or a replaced AI seed never reach the transport', async () => {
  const api = fixture(async () => success)
  const releases = []
  const busy = [1, 2].map(() => api.scheduleMusicRead('/busy', () => new Promise(resolve => releases.push(resolve)), background))
  let seed = 'old-seed'
  const oldAI = api.getAIRecommend(seed, { ...background, shouldStart: () => seed === 'old-seed' })
  const oldDaily = api.getEverydayRecommend(background)
  const cancelled = Promise.all([assert.rejects(oldAI, { code: 'ERR_CANCELED' }), assert.rejects(oldDaily, { code: 'ERR_CANCELED' })])
  await waitForDispatch()
  api.advance(24 * 60 * 60 * 1000)
  seed = 'new-seed'
  for (const resolve of releases) resolve(success)
  await Promise.all([...busy, cancelled])
  assert.equal(api.requests.length, 0)
  assert.equal(await api.getAIRecommend(seed, background), success)
  assert.equal(api.requests[0].data, JSON.stringify({ album_audio_id: 'new-seed' }))
})

test('logout cancels queued and in-flight private reads and midnight expires the daily cache', async () => {
  let finishOld
  const api = fixture((config, count) => count === 1 ? new Promise(resolve => { finishOld = resolve }) : success)
  const oldDaily = api.getEverydayRecommend(background)
  let finishBusy
  const busy = api.scheduleMusicRead('/busy', () => new Promise(resolve => { finishBusy = resolve }), { ...background, publicRead: true })
  const oldAI = api.getAIRecommend('old-seed', background)
  const expectCancelled = Promise.all([assert.rejects(oldDaily, { code: 'ERR_CANCELED' }), assert.rejects(oldAI, { code: 'ERR_CANCELED' })])
  await waitForDispatch()
  api.storage.set('kugou_token', 'token-b')
  api.storage.set('kugou_userid', 'B')
  api.resetAccountMusicReads()
  assert.equal(api.requests[0].signal.aborted, true)
  assert.equal(await api.getEverydayRecommend(), success)
  finishOld({ status: 1, data: { song_list: ['stale'] } })
  finishBusy(success)
  await Promise.all([busy, expectCancelled])
  assert.equal(api.requests.length, 2)
  assert.equal(api.requests[1].params.userid, 'B')
  assert.equal(await api.getEverydayRecommend(), success)
  api.advance(24 * 60 * 60 * 1000)
  assert.equal(await api.getEverydayRecommend(), success)
  assert.equal(api.requests.length, 3)
})

test('honors rate-limit hints and backs off timed-out reads without an automatic retry', async () => {
  const api = fixture((_config, count) => {
    if (count <= 2) throw Object.assign(new Error('upstream failure'), {
      response: count === 1 ? { status: 429, headers: { 'retry-after': '18' } } : { status: 504 }
    })
    return success
  })
  await assert.rejects(api.getRankList(background), { message: 'upstream failure' })
  api.advance(17000)
  await assert.rejects(api.getRankList(), { code: 'BK_READ_COOLDOWN', message: /1 秒/ })
  assert.equal(api.requests.length, 1)
  api.advance(1000)
  await assert.rejects(api.getRankList(), { message: 'upstream failure' })
  await assert.rejects(api.getRankList(background), { code: 'BK_READ_COOLDOWN', message: /5 秒/ })
  api.advance(5000)
  assert.equal(api.requests.length, 2)
  assert.equal(await api.getRankList(), success)
})

test('public rank list omits credentials and cannot invalidate the signed-in account', async () => {
  const api = fixture(config => config.url === '/rank/list' ? { error_code: 20017 } : success)
  await assert.rejects(api.getRankList(), { code: 'KUGOU_AUTH_EXPIRED' })
  const rank = api.requests[0]
  assert.equal(rank.withCredentials, false)
  assert.equal(rank.params, undefined)
  assert.deepEqual(api.events, [])
  await api.apiClient.get('/song/url')
  assert.equal(api.requests[1].params.userid, 'A', 'authenticated playback retains existing request behavior')
})
