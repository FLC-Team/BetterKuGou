const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const http = require('node:http')
const { once } = require('node:events')
const { constructServer } = require('../KuGouMusicApi/server')
const { createRequest } = require('../KuGouMusicApi/util/request')

const ok = (body = { status: 1 }) => ({ status: 200, cookie: [], headers: {}, body })
const registered = async () => ok({ status: 1, data: { dfid: 'registered-placeholder' } })
const session = '?cookie=' + encodeURIComponent('token=placeholder-token;userid=123')
const routes = ['login_qr_key', 'login_qr_check', 'captcha_sent', 'song_url', 'user_detail', 'user_cloud_url', 'everyday_recommend']
  .map(name => ({ route: '/' + name.replaceAll('_', '/'), module: require('../KuGouMusicApi/module/' + name) }))

test('all song URL variants preserve explicit device registration and never invent a missing dfid', async t => {
  for (const name of ['song_url', 'song_url_new', 'song_url_auth', 'song_url_auth_merge']) {
    const module = require('../KuGouMusicApi/module/' + name)
    for (const cookie of [{}, { dfid: 'registered-placeholder' }]) {
      const calls = []
      await module({ hash: 'placeholder', cookie }, async config => {
        calls.push(config.cookie.dfid)
        return ok({ status: 1, data: { auth: 'placeholder' } })
      })
      assert.equal(calls.length, name === 'song_url_auth_merge' ? 2 : 1)
      assert.ok(calls.every(dfid => (dfid || '-') === (cookie.dfid || '-')))
    }
  }
  const authorize = require('../KuGouMusicApi/module/song_url_auth_merge')
  const failure = { status: 502, body: { error_code: 20017 } }
  const request = t.mock.fn(async () => { throw failure })
  await assert.rejects(authorize({}, request), error => error === failure)
  assert.equal(request.mock.callCount(), 1)
})

async function listen(t, handler) {
  const server = http.createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  })
  return 'http://127.0.0.1:' + server.address().port
}

/** Real Express routes and module adapters, with isolated installation state and a local upstream. */
function fixture(t) {
  const parent = path.resolve(__dirname, '../.agent/tools')
  fs.mkdirSync(parent, { recursive: true })
  const directory = fs.mkdtempSync(path.join(parent, 'desktop-session-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const filePath = path.join(directory, 'device.json')
  const events = []
  async function start(request, registerDevice = registered) {
    return listen(t, await constructServer(routes, {
      desktop: { filePath, request, registerDevice }, onDiagnostic: event => events.push(event)
    }))
  }
  return { start, filePath, events }
}

test('login, preload, cloud, cache and download share the registered device on the wire and after restart', async t => {
  const { start, filePath } = fixture(t)
  const upstream = []
  const url = await listen(t, (req, res) => {
    upstream.push({ headers: req.headers, params: Object.fromEntries(new URL(req.url, 'http://localhost').searchParams) })
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end('{"status":1}')
  })
  const previousProxy = process.env.KUGOU_API_PROXY
  delete process.env.KUGOU_API_PROXY
  t.after(() => { if (previousProxy !== undefined) process.env.KUGOU_API_PROXY = previousProxy })
  const identities = []
  const request = (config, options) => {
    identities.push(config.cookie)
    return createRequest({ ...config, baseURL: url }, options)
  }
  const register = t.mock.fn(registered)
  const base = await start(request, register)
  const calls = [
    ['/login/qr/key', {}], ['/login/qr/check?key=placeholder', {}], ['/captcha/sent', {}],
    ['/song/url' + session, {}], ['/song/url' + session, { 'X-BK-Source': 'preload' }],
    ['/song/url' + session, { 'User-Agent': 'BetterKuGou/OfflineCache' }],
    ['/song/url' + session, { 'User-Agent': 'BetterKuGou/Download' }],
    ['/user/cloud/url' + session, {}], ['/everyday/recommend?token=placeholder-token&userid=123', {}],
    ['/song/url?cookie=' + encodeURIComponent('dfid=stale;KUGOU_API_MID=stale;token=placeholder-token;userid=123'), {}]
  ]
  await Promise.all(calls.map(async ([route, headers]) => {
    const result = await fetch(base + route, { headers: { ...headers, Cookie: 'token=old;userid=456;dfid=old;KUGOU_API_GUID=old' } })
    assert.equal(result.status, 200)
    assert.equal(result.headers.get('set-cookie'), null)
  }))
  const restarted = await start(request, register)
  assert.equal((await fetch(restarted + '/song/url' + session)).status, 200)
  assert.equal(register.mock.callCount(), 1)
  const saved = JSON.parse(fs.readFileSync(filePath, 'utf8'))
  assert.equal(saved.dfid, 'registered-placeholder')
  assert.equal(register.mock.calls[0].arguments[0].cookie.token, undefined)
  assert.equal(identities.length, calls.length + 1)
  for (const identity of identities) {
    for (const key of ['KUGOU_API_MID', 'KUGOU_API_GUID', 'KUGOU_API_DEV', 'KUGOU_API_WEBGL', 'dfid']) {
      assert.equal(identity[key], saved[key])
    }
  }
  assert.equal(upstream.length, identities.length)
  for (const { headers, params } of upstream) {
    assert.equal(headers.mid, saved.KUGOU_API_MID)
    assert.equal(params.mid, headers.mid)
    assert.equal(headers.dfid, saved.dfid)
    assert.equal(params.dfid, headers.dfid)
    assert.equal(headers['x-bk-source'], undefined)
  }
  assert.equal(upstream.filter(entry => entry.params.token === 'placeholder-token' && entry.params.userid === '123').length, calls.length - 2)
  assert.equal(upstream.some(entry => entry.params.token === 'old'), false)
})

test('QR login credentials are returned only in the expected body and transport errors cannot expose device state', async t => {
  const { start, events } = fixture(t)
  const base = await start(async config => {
    if (config.url === '/v2/get_userinfo_qrcode') return ok({ data: { status: 4, userid: 123, token: 'placeholder-token' } })
    if (config.url === '/v2/qrcode') throw { status: 502, headers: {}, body: { status: 0, error_code: 34139 } }
    const error = Object.assign(new Error('network'), { config })
    throw { status: 502, headers: {}, body: { status: 0, msg: error } }
  })
  const login = await fetch(base + '/login/qr/check?key=placeholder')
  assert.equal(login.headers.get('set-cookie'), null)
  assert.equal((await login.json()).data.token, 'placeholder-token')
  const challenge = await fetch(base + '/login/qr/key')
  assert.equal((await challenge.json()).error_code, 34139)
  assert.equal(events.find(event => event.route === '/login/qr/key').result, 'challenge')
  const response = await fetch(base + '/user/detail' + session)
  assert.equal((await response.json()).error_code, 'UPSTREAM_NETWORK_ERROR')
  assert.doesNotMatch(JSON.stringify(events), /placeholder-token|registered-placeholder|KUGOU_API/)
})

test('managed registration uses the bundled anonymous protocol and a bounded failure keeps a single fallback', async t => {
  const { start, events } = fixture(t)
  const requests = []
  const base = await start(async config => {
    requests.push(config)
    if (config.url === '/risk/v3/r_register_dev') throw new Error('sensitive-upstream-example')
    return ok()
  }, require('../KuGouMusicApi/module/register_dev'))
  for (let i = 0; i < 3; i++) assert.equal((await fetch(base + '/song/url' + session)).status, 200)
  assert.equal(requests.length, 4)
  assert.equal(requests[0].url, '/risk/v3/r_register_dev')
  assert.equal(requests[0].cookie.token, undefined)
  assert.equal(requests[0].cookie.userid, undefined)
  assert.equal(new Set(requests.map(entry => entry.cookie.KUGOU_API_MID)).size, 1)
  assert.ok(requests.every(entry => entry.cookie.dfid === '-'))
  assert.equal(events[0].code, 'UPSTREAM_DEVICE_REGISTRATION_FAILED')
  assert.doesNotMatch(JSON.stringify(events), /sensitive-upstream-example|placeholder-token/)
})

test('all four sources retain the session on isolated 20017 and log only the route, source and decision', async t => {
  const { start, events } = fixture(t)
  const checks = []
  const base = await start(async config => {
    if (config.url === '/v3/get_my_info') { checks.push(config); return ok({ status: 1, data: { userid: 123 } }) }
    throw { status: 502, body: { error_code: 20017, msg: 'sensitive-upstream-example' } }
  })
  for (const [source, headers] of Object.entries({
    renderer: {}, preload: { 'X-BK-Source': 'preload' },
    download: { 'User-Agent': 'BetterKuGou/Download' }, cache: { 'User-Agent': 'BetterKuGou/OfflineCache' }
  })) {
    const response = await fetch(base + '/song/url' + session.replace('placeholder', source), { headers })
    assert.equal(response.status, 502)
    assert.equal((await response.json()).error_code, 'UPSTREAM_AUTH_UNCONFIRMED')
    assert.equal(checks.at(-1).cookie.token, source + '-token')
    assert.equal(checks.at(-1).cookie.dfid, 'registered-placeholder')
    const decisions = events.filter(event => event.event === 'auth.check' && event.source === source)
    assert.deepEqual(decisions.map(item => item.result), ['pending', 'valid'])
    assert.ok(decisions.every(event => event.code === 20017 && event.deviceChanged && event.route === '/song/url'))
  }
  assert.equal(checks.length, 4)
  assert.doesNotMatch(JSON.stringify(events), /-token|registered-placeholder|sensitive-upstream-example|cookie|userid/)
})

test('a user detail failure is confirmed only through a separate read and never by repeating the failed request', async t => {
  const { start, events } = fixture(t)
  const requests = []
  const request = async config => {
    requests.push(config)
    throw { status: 502, headers: {}, body: { status: 0, error_code: 20017 } }
  }
  const base = await start(request)
  const response = await fetch(base + '/user/detail' + session)
  assert.equal((await response.json()).error_code, 20017)
  assert.deepEqual(requests.map(item => item.url), ['/v3/get_my_info', '/v7/get_all_list'])
  assert.equal(requests[1].data.pagesize, 1)
  assert.equal(events.find(event => event.result === 'expired').code, 20017)
  const restarted = await start(async () => ok({ status: 2, errcode: 20028 }))
  await fetch(restarted + '/song/url' + session)
  assert.equal(events.at(-1).result, 'challenge')
  assert.equal(events.at(-1).deviceChanged, false)
})
