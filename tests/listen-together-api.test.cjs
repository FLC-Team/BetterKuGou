const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')
const { once } = require('node:events')
const axios = require('axios')
const { getModulesDefinitions, constructServer } = require('../KuGouMusicApi/server')
const { createRequest } = require('../KuGouMusicApi/util/request')
const { appid, clientver, liteAppid, liteClientver } = require('../KuGouMusicApi/util/config.json')
const { signatureConceptAndroidParams } = require('../KuGouMusicApi/util/helper')

const root = path.resolve(__dirname, '..')
const script = file => fs.readFileSync(path.join(root, file), 'utf8').replace(/^import[^\n]*\n/gm, '').replace(/^export /gm, '')
const flush = () => new Promise(resolve => setImmediate(resolve))

/** Keep both real axios interceptors, swapping the local endpoint or transport only. */
function client(options) {
  const account = { kugou_token: 'placeholder-primary', kugou_userid: '123' }
  const events = []
  const localStorage = { getItem: key => account[key] ?? null }
  const apiClient = new Function('axios', 'window', 'localStorage', 'logger', script('src/api/music.js') + '\nreturn apiClient')(
    { create: config => axios.create({ ...config, proxy: false, ...options }) },
    { dispatchEvent: event => events.push(event) }, localStorage, { error() {} })
  const api = new Function('apiClient', 'localStorage', script('src/api/listenTogether.js') +
    '\nreturn { listenTogetherRequest, clearTogetherLogin, startTogetherLogin }')(apiClient, localStorage)
  return { account, events, ...api }
}

function mockClient(respond) {
  const requests = []
  const api = client({ adapter: async config => {
    const body = JSON.parse(config.data)
    requests.push({ config, body })
    return { data: await respond(config.url, body), status: 200, config }
  } })
  return { ...api, requests }
}

async function serve(t, handler) {
  const server = http.createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)) })
  return 'http://127.0.0.1:' + server.address().port
}

test('real renderer, desktop routing and local upstream use Lite only for rooms and their QR, sharing the device', async t => {
  const parent = path.join(root, '.agent/tools')
  fs.mkdirSync(parent, { recursive: true })
  const dir = fs.mkdtempSync(path.join(parent, 'together-api-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const proxy = process.env.KUGOU_API_PROXY
  delete process.env.KUGOU_API_PROXY
  t.after(() => { if (proxy != null) process.env.KUGOU_API_PROXY = proxy })
  const wire = []
  const upstream = await serve(t, async (req, res) => {
    const url = new URL(req.url, 'http://localhost')
    let body = ''
    for await (const chunk of req) body += chunk
    const params = Object.fromEntries(url.searchParams)
    wire.push({ params, path: url.pathname, body })
    const data = url.pathname === '/v2/qrcode' ? { qrcode: 'placeholder-key' }
      : url.pathname === '/v2/get_userinfo_qrcode' ? { status: 4, token: 'placeholder-concept', userid: 123 }
        : { room_id: '17' }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(url.pathname.endsWith('/music_sync_player')
      ? { status: 0, error_code: 51002, error_msg: 'placeholder-private' }
      : { status: 1, data }))
  })
  const modules = await getModulesDefinitions(path.join(root, 'KuGouMusicApi/module'), {})
  const diagnostics = []
  const baseURL = await serve(t, await constructServer(modules, { desktop: {
    filePath: path.join(dir, 'device.json'),
    registerDevice: async () => ({ status: 200, body: { status: 1, data: { dfid: 'placeholder-device' } } }),
    request: (config, options) => createRequest({ ...config, baseURL: upstream }, options)
  }, onDiagnostic: event => diagnostics.push(event) }))
  const f = client({ baseURL })
  const [joined] = await Promise.all([
    f.listenTogetherRequest('room', 'join', { room_id: '17', biz: '1009', userid: 999, token: 'bad', cookie: 'bad' }),
    fetch(baseURL + '/login/qr/check?key=placeholder-key')
  ])
  assert.deepEqual(joined, { room_id: '17' })
  const ordinary = wire.find(item => item.path === '/v2/get_userinfo_qrcode')
  const room = wire.find(item => item.path === '/rmservice/v1/group/join')
  assert.equal(Number(ordinary.params.appid), process.env.platform === 'lite' ? liteAppid : appid)
  assert.equal(Number(ordinary.params.clientver), process.env.platform === 'lite' ? liteClientver : clientver)
  assert.equal(Number(room.params.appid), liteAppid)
  assert.equal(Number(room.params.clientver), liteClientver)
  const { signature, ...params } = room.params
  assert.equal(signature, signatureConceptAndroidParams(params, room.body))
  assert.deepEqual(JSON.parse(room.body), {
    userid: 123, token: f.account.kugou_token, groupid: '17', biz: '1009', pass_through_data: { cp_notice: 1 }
  })
  const qr = await f.startTogetherLogin()
  assert.match(qr.image, /^data:image\/png;base64,/)
  assert.equal(await qr.poll(), 'authorized')
  assert.equal(new URL(wire.at(-2).params.qrcode_txt).searchParams.get('appid'), String(liteAppid))
  assert.equal(wire.at(-1).params.appid, String(liteAppid))
  await f.listenTogetherRequest('chat', 'send', { message: 'placeholder-text', room_id: '17' })
  assert.equal(JSON.parse(wire.at(-1).body).message.alert, 'placeholder-text')
  assert.equal(wire.at(-1).params.token, 'placeholder-concept')
  assert.equal(f.account.kugou_token, 'placeholder-primary')
  await assert.rejects(f.listenTogetherRequest('music', 'sync_player', { room_id: '17' }),
    { code: 'TOGETHER_AUTH_REQUIRED', businessCode: 51002 })
  assert.deepEqual(f.events, [])
  f.clearTogetherLogin()
  await f.listenTogetherRequest('study', 'sync_player', { room_id: '17' })
  assert.equal(wire.at(-1).params.token, 'placeholder-primary')
  assert.equal(new Set(wire.map(item => item.params.mid)).size, 1)
  assert.doesNotMatch(JSON.stringify(diagnostics), /placeholder/)
})

test('all room requests bypass caching, isolate credentials in JSON and reject unsupported operations or visitors', async () => {
  const f = mockClient(() => ({ status: 1, data: [] }))
  const call = () => f.listenTogetherRequest('music', 'initialize', {
    operation: 'other', token: 'bad', cookie: 'bad', userid: 'bad', audios: [{ hash: 'abc', mixsongid: '30' }]
  })
  await call()
  await call()
  assert.ok(f.requests[0].config.params.timestamp < f.requests[1].config.params.timestamp)
  const { config, body } = f.requests[0]
  assert.deepEqual(Object.keys(config.params), ['timestamp'])
  assert.equal(config.method, 'post')
  assert.equal(body.operation, 'initialize')
  assert.deepEqual(body.audios, [{ hash: 'abc', mixsongid: '30' }])
  assert.equal(body.cookie, 'token=placeholder-primary;userid=123')
  assert.doesNotMatch(JSON.stringify(body), /bad/)
  await assert.rejects(f.listenTogetherRequest('invalid', 'list'), { code: 'TOGETHER_INVALID' })
  await assert.rejects(f.listenTogetherRequest('room', '__proto__'), { code: 'TOGETHER_INVALID' })
  f.account.kugou_token = null
  await assert.rejects(call(), { code: 'LOGIN_REQUIRED' })
  assert.equal(f.requests.length, 2)
})

test('unacknowledged writes, rejection and authorization errors never expose data or log out the primary account', async () => {
  const responses = [{ data: {} }, { status: 0, errcode: 55006 }, { status: 0, error_code: 20017 },
    { status: 0, error_code: 'UPSTREAM_AUTH_UNCONFIRMED' }, { status: 0, error_code: 51002 }]
  const f = mockClient(() => ({ msg: 'private-text', ...responses.shift() }))
  for (const code of ['TOGETHER_UNKNOWN', 'TOGETHER_FAILED', 'TOGETHER_AUTH_REQUIRED', 'TOGETHER_AUTH_REQUIRED', 'TOGETHER_AUTH_REQUIRED']) {
    await assert.rejects(f.listenTogetherRequest('chat', 'send'), error => {
      assert.equal(error.code, code)
      assert.doesNotMatch(error.message + JSON.stringify(error), /private-text|placeholder/)
      if (code === 'TOGETHER_FAILED') assert.equal(error.businessCode, 55006)
      return true
    })
  }
  assert.deepEqual(f.events, [])
})

test('account changes, explicit logout and abort discard late requests including QR credentials', async () => {
  let complete
  const f = mockClient(route => {
    if (route === '/login/qr/key') return { data: { qrcode: 'key' } }
    if (route === '/login/qr/create') return { data: { base64: 'data:image/png;base64,AAAA' } }
    return new Promise(resolve => { complete = resolve })
  })
  const before = f.listenTogetherRequest('music', 'list')
  f.account.kugou_token = 'placeholder-new'
  await assert.rejects(before, { code: 'ERR_CANCELED' })
  assert.equal(f.requests.length, 0)
  const pending = f.listenTogetherRequest('music', 'list')
  await flush()
  f.account.kugou_userid = '234'
  complete({ status: 1, data: [] })
  await assert.rejects(pending, { code: 'ERR_CANCELED' })
  for (const reason of ['other', 'abort', 'logout']) {
    const controller = new AbortController()
    const qr = await f.startTogetherLogin({ signal: controller.signal })
    const poll = qr.poll()
    await flush()
    if (reason === 'abort') controller.abort()
    if (reason === 'logout') f.clearTogetherLogin()
    complete({ data: { userid: reason === 'other' ? 123 : 234, status: 4, token: 'placeholder-secondary' } })
    await assert.rejects(poll, { code: reason === 'other' ? 'TOGETHER_ACCOUNT_MISMATCH' : 'ERR_CANCELED' })
  }
  assert.equal(f.account.kugou_token, 'placeholder-new')
})

test('compiled QR control serializes polling and releases both timers on cancel, timeout, success and deactivation', async () => {
  const { parse, compileScript } = require('@vue/compiler-sfc')
  const filename = path.join(root, 'src/components/common/TogetherLogin.vue')
  const { descriptor } = parse(fs.readFileSync(filename, 'utf8'), { filename })
  const source = compileScript(descriptor, { id: 'qr-test', inlineTemplate: true,
    templateOptions: { compilerOptions: { hoistStatic: false } } }).content
    .replace(/^import\s*\{([^}]+)\}\s*from\s*['"]vue['"]\s*;?\s*$/gm, (_, names) => `const { ${names.replace(/\bas\b/g, ':')} } = Vue`)
    .replace(/^import\b[^\n]*$/gm, '').replace('export default', 'return')
  const timers = new Map()
  const events = []
  let deactivate, unmount, signal, release, visible = false
  const vue = { ...require('vue'), resolveComponent: name => name,
    onDeactivated(fn) { deactivate = fn }, onBeforeUnmount(fn) { unmount = fn } }
  const component = new Function('Vue', 'startTogetherLogin', 'setTimeout', 'clearTimeout', source)(vue, async options => {
    signal = options.signal
    return { image: 'data:image/png;base64,AAAA', poll: () => new Promise(resolve => { release = resolve }) }
  }, (fn, ms) => { timers.set(ms, fn); return ms }, id => timers.delete(id))
  const render = component.setup({ disabled: false }, { emit: name => events.push(name) })
  const tree = () => render({}, []).children
  const surface = tree()[2].children[0]
  surface.props.ref.value = { showModal() { visible = true }, close() { visible = false } }
  const start = tree()[0].props.onClick
  const run = ms => { const fn = timers.get(ms); timers.delete(ms); return fn() }
  await start()
  assert.equal(visible, true)
  const waiting = run(2000)
  assert.equal(timers.has(2000), false)
  surface.props.onCancel({ preventDefault() {} })
  assert.ok(signal.aborted)
  release('authorized')
  await waiting
  assert.equal(timers.size, 0)
  assert.deepEqual(events, [])
  await start()
  run(180000)
  assert.equal(visible, false)
  assert.equal(timers.size, 0)
  assert.match(tree()[1].props.message, /过期/)
  await start()
  for (const state of ['waiting', 'scanned', 'authorized']) {
    const polling = run(2000)
    release(state)
    await polling
  }
  assert.equal(timers.size, 0)
  assert.deepEqual(events, ['authorized'])
  for (const stop of [deactivate, unmount]) {
    await start()
    stop()
    assert.equal(timers.size, 0)
    assert.equal(visible, false)
    assert.ok(signal.aborted)
  }
})
