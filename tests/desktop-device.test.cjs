const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { createDesktopDevice } = require('../KuGouMusicApi/util/desktopDevice')
const { getDeviceCookies } = require('../KuGouMusicApi/util/device')
const { calculateMid } = require('../KuGouMusicApi/util/util')

const registered = dfid => ({ body: { status: 1, data: { dfid } } })

/** Isolate the per-install file and device overrides. No test calls the upstream service. */
function fixture(t) {
  const parent = path.resolve(__dirname, '../.agent/tools')
  fs.mkdirSync(parent, { recursive: true })
  const directory = fs.mkdtempSync(path.join(parent, 'desktop-device-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  for (const key of ['platform', 'KUGOU_API_GUID', 'KUGOU_API_DEV', 'KUGOU_API_WEBGL', 'KUGOU_API_MAC']) {
    const saved = process.env[key]
    delete process.env[key]
    t.after(() => {
      if (saved !== undefined) process.env[key] = saved
      else delete process.env[key]
    })
  }
  return path.join(directory, 'profile', 'device.json')
}

test('one device per installation, concurrent anonymous registration and restart preserve only device fields', async t => {
  const filePath = fixture(t)
  const register = t.mock.fn(async cookies => {
    assert.deepEqual(cookies, original)
    cookies.token = 'placeholder'
    return { body: { status: 1, data: { dfid: 'registered-device', userid: 'ignored', token: 'ignored' } } }
  })
  const device = createDesktopDevice({ filePath, register })
  const original = device.getCookies()
  assert.equal(device.changed, true)
  assert.deepEqual(Object.keys(original).sort(), [...Object.keys(getDeviceCookies()), 'dfid'].sort())
  assert.equal(original.dfid, '-')
  assert.equal(original.KUGOU_API_MID, calculateMid(original.KUGOU_API_GUID))
  assert.deepEqual(createDesktopDevice({ filePath, register }).getCookies(), original)
  const second = createDesktopDevice({ filePath: filePath + '.other', register })
  assert.notEqual(second.getCookies().KUGOU_API_MID, original.KUGOU_API_MID)
  const results = await Promise.all(Array.from({ length: 16 }, () => device.ensureRegistered()))
  const expected = { ...original, dfid: 'registered-device' }
  for (const cookies of results) assert.deepEqual(cookies, expected)
  results[0].dfid = 'caller-mutation'
  assert.deepEqual(device.getCookies(), expected)
  const restored = createDesktopDevice({ filePath, register })
  assert.equal(restored.changed, false)
  assert.deepEqual(await restored.ensureRegistered(), expected)
  assert.equal(register.mock.callCount(), 1)
  assert.deepEqual(JSON.parse(fs.readFileSync(filePath)), { version: 1, ...expected })
})

test('explicit overrides keep MID tied to GUID and invalidate only the previous device registration', async t => {
  const filePath = fixture(t)
  const options = { filePath, register: async () => registered('old-device') }
  const original = await createDesktopDevice(options).ensureRegistered()
  process.env.KUGOU_API_GUID = '550e8400-e29b-41d4-a716-446655440000'
  const updated = createDesktopDevice(options)
  const cookies = updated.getCookies()
  assert.equal(updated.changed, true)
  assert.equal(cookies.dfid, '-')
  assert.equal(cookies.KUGOU_API_GUID, getDeviceCookies().KUGOU_API_GUID)
  assert.equal(cookies.KUGOU_API_MID, calculateMid(cookies.KUGOU_API_GUID))
  assert.equal(cookies.KUGOU_API_WEBGL, original.KUGOU_API_WEBGL)
  assert.equal(createDesktopDevice(options).changed, false)
  await updated.ensureRegistered()
  process.env.KUGOU_API_DEV = 'test-device'
  process.env.KUGOU_API_MAC = '02:00:00:00:00:ab'
  process.env.KUGOU_API_WEBGL = '12345'
  const override = createDesktopDevice(options)
  assert.equal(override.changed, true)
  assert.deepEqual(override.getCookies(), { ...getDeviceCookies(), dfid: '-' })
  const prior = fs.readFileSync(filePath, 'utf8')
  process.env.KUGOU_API_DEV = 'invalid;field'
  assert.throws(() => createDesktopDevice(options), { code: 'DESKTOP_DEVICE_INVALID' })
  assert.equal(fs.readFileSync(filePath, 'utf8'), prior)
})

test('corrupt data is repaired once, preserving usable identity fields and stripping foreign data', async t => {
  const filePath = fixture(t)
  const create = () => createDesktopDevice({ filePath, register: async () => registered('old-dfid') })
  const original = await create().ensureRegistered()
  fs.writeFileSync(filePath, JSON.stringify({ ...original, KUGOU_API_MID: 'invalid', token: 'placeholder' }))
  const repaired = create()
  assert.equal(repaired.changed, true)
  assert.deepEqual(repaired.getCookies(), { ...original, dfid: '-' })
  assert.deepEqual(JSON.parse(fs.readFileSync(filePath)), { version: 1, ...repaired.getCookies() })
  fs.writeFileSync(filePath, '{')
  const replaced = create()
  assert.equal(replaced.changed, true)
  assert.notEqual(replaced.getCookies().KUGOU_API_MID, original.KUGOU_API_MID)
  assert.equal(create().changed, false)
  assert.deepEqual(create().getCookies(), replaced.getCookies())
})

test('failed, malformed or indefinitely pending registration does not rotate IDs or retry indefinitely', async t => {
  const filePath = fixture(t)
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  const failures = []
  let signal, finish
  const register = t.mock.fn((cookies, abort) => {
    if (!failures.length) {
      signal = abort
      return new Promise(resolve => { finish = resolve })
    }
    if (failures.length === 1) throw new Error('private-placeholder')
    return registered('invalid;token=placeholder')
  })
  const device = createDesktopDevice({ filePath, register, onRegistrationFailure: code => failures.push(code) })
  const initial = device.getCookies()
  const pending = device.ensureRegistered()
  t.mock.timers.tick(2500)
  assert.deepEqual(await pending, initial)
  assert.equal(signal.aborted, true)
  finish(registered('late-device'))
  assert.deepEqual(await device.ensureRegistered(), initial)
  assert.equal(register.mock.callCount(), 1)
  for (let i = 0; i < 5; ++i) {
    t.mock.timers.tick(300000)
    assert.deepEqual(await device.ensureRegistered(), initial)
  }
  assert.deepEqual(failures, ['DEVICE_REGISTRATION_TIMEOUT', 'DEVICE_REGISTRATION_FAILED', 'DEVICE_REGISTRATION_INVALID'])
  assert.equal(register.mock.callCount(), 3)
  assert.deepEqual(createDesktopDevice({ filePath, register }).getCookies(), initial)
})

test('only a new request after cooldown retries registration and accepts a confirmed response', async t => {
  const filePath = fixture(t)
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  const register = t.mock.fn()
  register.mock.mockImplementationOnce(async () => ({ body: { status: 0, data: { dfid: 'unconfirmed' } } }))
  register.mock.mockImplementation(async () => registered('confirmed'))
  const device = createDesktopDevice({ filePath, register })
  assert.equal((await device.ensureRegistered()).dfid, '-')
  t.mock.timers.tick(299999)
  assert.equal((await device.ensureRegistered()).dfid, '-')
  t.mock.timers.tick(1)
  assert.equal(register.mock.callCount(), 1)
  assert.equal((await device.ensureRegistered()).dfid, 'confirmed')
  assert.equal(createDesktopDevice({ filePath, register }).getCookies().dfid, 'confirmed')
})

test('failed atomic publication and late responses cannot replace the saved device', async t => {
  const filePath = fixture(t)
  const failures = []
  const options = { filePath, register: async () => registered('registered-device'), onRegistrationFailure: code => failures.push(code) }
  assert.throws(() => createDesktopDevice({ ...options, filePath: 'relative.json' }), { code: 'DESKTOP_DEVICE_INVALID' })
  const rename = t.mock.method(fs, 'renameSync', () => { throw new Error('private-path') })
  assert.throws(() => createDesktopDevice(options), { code: 'DESKTOP_DEVICE_IO', message: 'DESKTOP_DEVICE_IO' })
  assert.deepEqual(fs.readdirSync(path.dirname(filePath)), [])
  rename.mock.restore()
  const first = createDesktopDevice(options)
  const pending = first.ensureRegistered()
  process.env.KUGOU_API_DEV = 'replacement'
  const next = createDesktopDevice(options)
  assert.deepEqual(await pending, first.getCookies())
  assert.equal(first.getCookies().dfid, '-')
  assert.deepEqual(failures, ['DEVICE_REGISTRATION_SAVE_FAILED'])
  assert.deepEqual(createDesktopDevice(options).getCookies(), next.getCookies())
  assert.deepEqual(fs.readdirSync(path.dirname(filePath)), ['device.json'])
})
