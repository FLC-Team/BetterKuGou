const test = require('node:test')
const assert = require('node:assert/strict')
const { createSessionGuard } = require('../KuGouMusicApi/util/sessionGuard')

const context = {
  route: '/song/url', source: 'preload', deviceChanged: true,
  cookie: { token: 'placeholder-session', userid: '123', KUGOU_API_DEV: 'placeholder-device' }
}
const valid = { status: 200, body: { status: 1 }, cookie: [], headers: {} }
const expired = { status: 502, body: { status: 0, error_code: 20017 }, cookie: [], headers: {} }
const unconfirmed = { status: 502,
  body: { status: 0, error_code: 'UPSTREAM_AUTH_UNCONFIRMED', msg: '暂时无法确认登录状态，请稍后重试' }, cookie: [], headers: {} }
const flush = () => new Promise(resolve => setImmediate(resolve))

test('a single expiry pauses only that session, merges in-flight failures and never replays an operation', async () => {
  const events = []
  let finish
  let operations = 0
  const guard = createSessionGuard({
    onDiagnostic: event => events.push(event),
    verify: (input, signal) => {
      assert.equal(input.cookie, context.cookie)
      assert.equal(signal.aborted, false)
      return new Promise(resolve => { finish = resolve })
    }
  })
  const perform = () => { operations++; return valid }
  const original = guard.run(context, () => { operations++; throw expired })
  const concurrent = guard.run({ ...context, source: 'cache' }, () => expired)
  await flush()
  const held = guard.run({ ...context, source: 'download' }, perform)
  assert.equal(await guard.run({ ...context, cookie: { ...context.cookie, userid: '456' } }, perform), valid)
  assert.equal(await guard.run({ ...context, cookie: { ...context.cookie, token: 'placeholder-new' } }, perform), valid)
  assert.equal(operations, 3)
  finish(valid)
  await assert.rejects(original, unconfirmed)
  await assert.rejects(concurrent, unconfirmed)
  assert.equal(await held, valid)
  assert.equal(operations, 4)
  await assert.rejects(guard.run(context, () => expired), unconfirmed)
  assert.deepEqual(events, ['pending', 'valid'].map(result => ({
    type: 'backend:diagnostic', event: 'auth.check', route: '/song/url', source: 'preload',
    deviceChanged: true, code: 20017, result
  })))
})

test('an independent 20017 confirms expiry for both resolved and rejected module responses', async () => {
  for (const body of [{ error_code: 20017 }, { errcode: '20017' }, { data: { error_code: '20017' } }, { data: { errcode: 20017 } }]) {
    const events = []
    const guard = createSessionGuard({
      verify: () => { throw { status: 502, body } },
      onDiagnostic: event => events.push(event.result)
    })
    const response = await guard.run(context, () => ({ status: 200, body }))
    assert.equal(Number(response.body.error_code ?? response.body.data?.error_code), 20017)
    await assert.rejects(guard.run(context, () => { throw expired }), error => error === expired)
    assert.deepEqual(events, ['pending', 'expired'])
  }
})

test('a queued mutation is never sent after confirmed expiry or an inconclusive check', async () => {
  for (const result of [expired, undefined, { status: 429 }, { status: 502, body: { status: 1 } }]) {
    let finish
    let sent = false
    const guard = createSessionGuard({ verify: () => new Promise(resolve => { finish = resolve }) })
    const original = guard.run(context, () => { throw expired })
    await flush()
    const queued = guard.run(context, () => { sent = true })
    finish(result)
    const expected = result === expired ? expired : unconfirmed
    await assert.rejects(original, expected)
    await assert.rejects(queued, expected)
    assert.equal(sent, false)
    if (result !== expired) assert.equal(await guard.run(context, () => valid), valid)
  }
})

test('a challenge takes precedence over any expiry code and diagnostics exclude the response and credentials', async () => {
  for (const [body, code] of [[{ errcode: 20028 }, 20028], [{ data: { error_code: '34139' } }, 34139],
    [{ status: 5, error: 'Bad behavior placeholder-private' }, 27], [{ ssaCode: 'placeholder-private' }, 0]]) {
    const events = []
    const challenge = { status: 502, body }
    const guard = createSessionGuard({ verify: () => { throw challenge }, onDiagnostic: event => events.push(event) })
    await assert.rejects(guard.run(context, () => { throw challenge }), error => error === challenge)
    await assert.rejects(guard.run(context, () => ({ ...challenge, body: { error_code: 20017, ...body } })), unconfirmed)
    await assert.rejects(guard.run(context, () => expired), unconfirmed)
    assert.deepEqual(events.map(event => event.result), ['challenge', 'challenge', 'pending', 'challenge'])
    assert.equal(events.at(-1).code, code)
    assert.doesNotMatch(JSON.stringify(events), /placeholder|123/)
  }
})

test('a verification result for a different account cannot confirm or invalidate a session', async () => {
  for (const status of [valid, expired]) {
    const events = []
    const guard = createSessionGuard({
      verify: () => ({ ...status, body: { ...status.body, data: { userinfo: { userid: 456 } } } }),
      onDiagnostic: event => events.push(event.result)
    })
    await assert.rejects(guard.run(context, () => expired), unconfirmed)
    assert.deepEqual(events, ['pending', 'unknown'])
  }
})

test('anonymous and incomplete identities cannot trigger verification or a global logout', async () => {
  let calls = 0
  const events = []
  const guard = createSessionGuard({ verify: () => { calls++; return expired }, onDiagnostic: event => events.push(event) })
  for (const cookie of [null, {}, { userid: '123' }, { token: 'placeholder' }, { token: 'placeholder', userid: '0' }]) {
    await assert.rejects(guard.run({ route: '/foo?token=placeholder', source: 'placeholder', cookie }, () => expired), unconfirmed)
  }
  assert.equal(calls, 0)
  assert.doesNotMatch(JSON.stringify(events), /placeholder|123/)
  const networkError = new Error('unrelated transport failure')
  await assert.rejects(guard.run(context, () => { throw networkError }), error => error === networkError)
})

test('malformed codes and SSA headers cannot be mistaken for verified expiry', async () => {
  const malformed = { status: 200, body: { status: 1, data: { error_code: [20017] } } }
  const challenge = { ...expired, headers: { 'ssa-code': 'placeholder-private' } }
  let checks = 0
  const guard = createSessionGuard({
    verify: () => { checks++; return malformed },
    onDiagnostic: () => { throw new Error('diagnostics disconnected') }
  })
  await assert.rejects(guard.run(context, () => malformed), unconfirmed)
  await assert.rejects(guard.run(context, () => challenge), unconfirmed)
  assert.equal(checks, 0)
  await assert.rejects(guard.run(context, () => expired), unconfirmed)
  assert.equal(checks, 1)
})

test('bounded session slots do not evict active checks and are released after cooldown', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const guards = Array.from({ length: 33 }, (_, i) => ({ ...context, cookie: { ...context.cookie, userid: i + 1 } }))
  let checks = 0
  const guard = createSessionGuard({ verify: () => { checks++; return valid } })
  await Promise.all(guards.map(input => assert.rejects(guard.run(input, () => expired), unconfirmed)))
  assert.equal(checks, 32)
  await assert.rejects(guard.run(guards[0], () => expired), unconfirmed)
  assert.equal(checks, 32)
  t.mock.timers.tick(5000)
  await assert.rejects(guard.run(guards[32], () => expired), unconfirmed)
  assert.equal(checks, 33)
})

test('timeouts abort verification, release waiters and allow a fresh check after the short batch window', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let signal
  let checks = 0
  const events = []
  const guard = createSessionGuard({
    verify: (_, input) => {
      signal = input
      if (++checks === 1) return new Promise(() => {})
      throw new Error('offline')
    },
    onDiagnostic: event => events.push(event.result)
  })
  const original = guard.run(context, () => expired)
  await flush()
  const waiting = guard.run(context, () => valid)
  t.mock.timers.tick(2499)
  assert.equal(signal.aborted, false)
  t.mock.timers.tick(1)
  await assert.rejects(original, unconfirmed)
  await assert.rejects(waiting, unconfirmed)
  assert.equal(signal.aborted, true)
  await assert.rejects(guard.run(context, () => expired), unconfirmed)
  assert.equal(checks, 1)
  t.mock.timers.tick(5000)
  await assert.rejects(guard.run(context, () => expired), unconfirmed)
  assert.equal(checks, 2)
  assert.deepEqual(events, ['pending', 'unknown', 'pending', 'unknown'])
})
