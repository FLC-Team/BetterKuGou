const assert = require('node:assert/strict')
const test = require('node:test')
const { createNetworkProxyService, normalizeProxySettings } = require('../electron/services/networkProxy')

function fixture({ resolutions = ['PROXY 127.0.0.1:8001', 'PROXY 127.0.0.1:8002'], responses = ['CN', 'US', 'US'] } = {}) {
  const native = []
  const checked = []
  const media = []
  const session = {
    defaultSession: { setProxy: async config => native.push(['music', config]) },
    fromPartition(name) {
      return { name, setProxy: async () => {}, resolveProxy: async url => resolutions[url.includes('kugou') ? 0 : 1] }
    }
  }
  const app = { setProxy: config => native.push(['updates', config]) }
  const countries = { 'bk-proxy-direct': responses[0], 'bk-proxy-music-check': responses[1], 'bk-proxy-update-check': responses[2] }
  const service = createNetworkProxyService({ app, session, onRoutes: server => media.push(server), country: async partition => {
    checked.push(partition.name)
    return countries[partition.name]
  } })
  return { service, media, checked, native }
}

test('automatic routing checks both exit routes and applies different choices to mainland music and updates', async t => {
  const f = fixture()
  t.after(f.service.stop)
  assert.deepEqual(await f.service.configure({ mode: 'auto' }), {
    music: 'direct', updates: 'system', directCountry: 'CN', proxyCountry: 'US', musicProxyCountry: 'US', updatesProxyCountry: 'US'
  })
  assert.deepEqual(f.native, [['updates', { mode: 'system' }], ['music', { mode: 'direct' }]])
  assert.deepEqual(f.media, [''])
  assert.equal(f.checked.length, 3)
})

test('an overseas direct exit and mainland proxy prefer the mainland routing for music', async t => {
  const f = fixture({ responses: ['JP', 'CN', 'CN'] })
  t.after(f.service.stop)
  const state = await f.service.configure({ mode: 'auto' })
  assert.equal(state.music, 'system')
  assert.equal(state.updates, 'direct')
  assert.equal(f.media[0], 'http://127.0.0.1:8001')
})

test('missing system proxy skips IP probing and custom or direct modes explicitly override routing', async t => {
  const f = fixture({ resolutions: ['DIRECT', 'DIRECT'], responses: [null, null, null] })
  t.after(f.service.stop)
  assert.equal((await f.service.configure({ mode: 'auto' })).music, 'direct')
  assert.deepEqual(f.checked, [])
  const custom = await f.service.configure({ mode: 'custom', server: 'http://localhost:17890/' })
  assert.equal(custom.updates, 'custom')
  assert.deepEqual(f.checked, [])
  assert.equal((await f.service.refresh(true)).proxyConnection, 'unknown')
  assert.equal(f.media.at(-1), 'http://localhost:17890')
  assert.equal((await f.service.configure({ mode: 'direct' })).updates, 'direct')
  assert.equal(f.media.at(-1), '')
  assert.deepEqual(normalizeProxySettings({ mode: 'custom', server: 'http://user:pass@localhost:3000/' }), { mode: 'auto', server: '' })
})

test('unsupported system music proxies report an error without applying an empty backend route', async t => {
  for (const mode of ['system', 'auto']) {
    for (const resolution of ['SOCKS5 127.0.0.1:1080', 'SOCKS 127.0.0.1:1080; DIRECT']) {
      await t.test(`${mode}: ${resolution.split(' ')[0]}`, async t => {
        const f = fixture({ resolutions: [resolution, 'DIRECT'], responses: ['JP', null, null] })
        t.after(f.service.stop)
        await assert.rejects(f.service.configure({ mode }), { code: 'UNSUPPORTED_MUSIC_PROXY', message: /HTTP\/HTTPS/ })
        assert.throws(() => f.service.getState(), { code: 'UNSUPPORTED_MUSIC_PROXY' })
        await assert.rejects(f.service.configure({ mode }), { code: 'UNSUPPORTED_MUSIC_PROXY' })
        await assert.rejects(f.service.refresh(), { code: 'UNSUPPORTED_MUSIC_PROXY' })
        assert.deepEqual(f.media, [])
        assert.deepEqual(f.native, [])
      })
    }
  }
})

test('a rejected system route keeps the previous backend route and recovers after a supported PAC change', async t => {
  const resolutions = ['SOCKS5 127.0.0.1:1080', 'DIRECT']
  const f = fixture({ resolutions })
  t.after(f.service.stop)
  await f.service.configure({ mode: 'custom', server: 'http://127.0.0.1:7890' })
  await assert.rejects(f.service.configure({ mode: 'system' }), { code: 'UNSUPPORTED_MUSIC_PROXY' })
  assert.deepEqual(f.media, ['http://127.0.0.1:7890'])
  assert.equal(f.native.length, 2)
  for (const [resolution, expected] of [
    ['PROXY 127.0.0.1:8001; DIRECT', 'http://127.0.0.1:8001'],
    ['HTTPS 127.0.0.1:8002; DIRECT', 'https://127.0.0.1:8002']
  ]) {
    resolutions[0] = resolution
    assert.equal((await f.service.refresh()).music, 'system')
    assert.equal(f.media.at(-1), expected)
    assert.equal(f.service.getState().music, 'system')
  }
  resolutions[0] = 'SOCKS5 127.0.0.1:1080'
  await assert.rejects(f.service.refresh(), { code: 'UNSUPPORTED_MUSIC_PROXY' })
  assert.equal((await f.service.configure({ mode: 'direct' })).music, 'direct')
  assert.equal(f.media.at(-1), '')
})

test('PAC DIRECT remains valid and a SOCKS update route does not block supported music routing', async t => {
  const direct = fixture({ resolutions: ['DIRECT; SOCKS5 127.0.0.1:1080', 'SOCKS5 127.0.0.1:1080'] })
  t.after(direct.service.stop)
  const state = await direct.service.configure({ mode: 'system' })
  assert.equal(state.music, 'direct')
  assert.equal(state.updates, 'system')
  assert.deepEqual(direct.media, [''])

  const automatic = fixture({ resolutions: ['SOCKS5 127.0.0.1:1080', 'DIRECT'], responses: ['CN', null, null] })
  t.after(automatic.service.stop)
  assert.equal((await automatic.service.configure({ mode: 'auto' })).music, 'direct')
  assert.deepEqual(automatic.media, [''])
})
