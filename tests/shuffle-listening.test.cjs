const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const source = fs.readFileSync(path.join(__dirname, '../src/utils/shuffleListening.js'), 'utf8').replace(/^export /gm, '')
const createShuffleListening = vm.runInNewContext(`${source}; createShuffleListening`)

function fixture(duration = 100) {
  let clock = 0, position = 0
  const listener = createShuffleListening({ now: () => clock })
  const sample = (extra = {}) => listener.sample({ position, duration, playing: true, ready: true, ...extra })
  const advance = (seconds, extra = {}) => {
    clock += seconds * 1000
    position += seconds * (extra.rate ?? 1)
    sample(extra)
  }
  return {
    ...listener, sample, advance,
    seek(value, extra) { listener.discontinuity(); position = value; sample(extra) },
    play(seconds, extra) {
      sample(extra)
      for (let i = 0; i < seconds; i++) advance(1, extra)
    },
  }
}

test('manual feedback uses actual elapsed seconds, 30% and 90% thresholds, with completion first', () => {
  const f = fixture()
  f.play(9)
  assert.equal(f.feedback('next'), 'early')
  assert.equal(f.feedback('auto'), null)
  f.advance(1)
  assert.equal(f.feedback('next'), 'skip')
  f.play(20)
  assert.equal(f.feedback('next'), 'partial')
  f.play(60)
  assert.equal(f.feedback('auto'), 'complete', 'a confirmed silent tail may be skipped')
  assert.equal(f.feedback('next'), 'complete')
  assert.equal(f.feedback('previous'), null)
  assert.equal(f.feedback('select'), null)
  const short = fixture(5)
  short.play(5)
  assert.equal(short.feedback('next'), 'complete')
})

test('loading, paused or stalled media, discontinuities and suspended clocks give no feedback', () => {
  const f = fixture()
  for (const extra of [{ ready: false }, { playing: false }, { seeking: true }, { waiting: true }, { rate: 0 }]) {
    f.play(2, extra)
    f.sample()
  }
  f.advance(12)
  f.discontinuity()
  f.advance(3)
  f.sample({ position: NaN })
  f.advance(1)
  assert.equal(f.snapshot().elapsed, 0)
  assert.equal(f.feedback('next'), null)
  assert.equal(f.feedback('auto'), null)
})

test('seeking to the end earns neither a completion nor a skip, even without a seeking event', () => {
  const f = fixture()
  f.play(3)
  f.seek(98)
  f.play(2)
  assert.equal(f.feedback('auto'), null)
  assert.equal(f.feedback('next'), null)
  assert.equal(f.snapshot().elapsed, 5)
  const jump = fixture()
  jump.play(3)
  jump.advance(1, { position: 99 })
  assert.equal(jump.feedback('auto'), null)
  jump.sample({ position: 99, playing: false })
  assert.equal(jump.feedback('next'), null)
  assert.equal(jump.snapshot().elapsed, 3)
})

test('repeated or overlapping portions only cover their union, and gaps can be filled later', () => {
  const f = fixture()
  f.play(40)
  f.seek(20)
  f.play(40)
  f.seek(70)
  f.play(20)
  assert.equal(f.snapshot().elapsed, 100)
  assert.equal(f.feedback('auto'), null)
  f.seek(60)
  f.play(10)
  assert.equal(f.feedback('auto'), 'complete')
  assert.deepEqual(JSON.parse(JSON.stringify(f.snapshot().ranges)), [[0, 90]])
})

test('playback rate affects media coverage, but early skips use the listening clock', () => {
  const f = fixture()
  f.play(9, { rate: 2 })
  assert.equal(f.feedback('next'), 'early')
  f.play(36, { rate: 2 })
  assert.equal(f.snapshot().elapsed, 45)
  assert.equal(f.feedback('auto'), 'complete')
  const unknown = fixture(NaN)
  unknown.play(90)
  assert.equal(unknown.feedback('auto'), null)
  assert.equal(unknown.feedback('next'), null)
  unknown.sample({ duration: 100 })
  assert.equal(unknown.feedback('auto'), 'complete')
})

test('rapid media timestamp jumps cannot accumulate more coverage than the clock allows', () => {
  const f = fixture(10)
  f.sample()
  for (let i = 1; i <= 20; i++) f.advance(0.01, { position: i * 0.5 })
  assert.ok(f.snapshot().elapsed <= 0.21)
  assert.equal(f.feedback('auto'), null)
})

test('local snapshots are independent, bounded, and restore no wall-clock credit', () => {
  const first = fixture()
  first.play(60)
  const saved = first.snapshot()
  const second = fixture()
  const restored = JSON.parse(JSON.stringify(saved))
  assert.equal(second.restore(restored), true)
  restored.ranges[0][1] = 99
  saved.ranges[0][1] = 99
  assert.equal(first.feedback('auto'), null)
  assert.equal(second.feedback('auto'), null)
  second.advance(1, { position: 99 })
  assert.equal(second.snapshot().elapsed, 60)
  second.seek(60)
  second.play(30)
  assert.equal(second.feedback('auto'), 'complete')
  const many = fixture(1000)
  for (let i = 0; i < 100; i++) {
    many.seek(i * 2)
    many.play(1)
  }
  assert.ok(many.snapshot().ranges.length <= 64)
  assert.equal(fixture().restore(many.snapshot()), true)
})

test('invalid snapshots cannot replace a valid listening record', () => {
  const f = fixture()
  f.play(30)
  const saved = f.snapshot()
  for (const invalid of [null, {}, { ...saved, duration: Infinity }, { ...saved, elapsed: -1 },
    { ...saved, elapsed: 0.1 }, { ...saved, ranges: [[2, 1]] }, { ...saved, ranges: [[0, 20], [10, 20]] },
    { ...saved, ranges: [[0, NaN]] }, { ...saved, ranges: [[0, 1e12]] }, { ...saved, ranges: [[95, 110]] },
    { ...saved, ranges: Array.from({ length: 100 }, (_, i) => [i * 2, i * 2 + 1]) }]) {
    assert.equal(f.restore(invalid), false)
    assert.equal(f.feedback('next'), 'partial')
  }
})
