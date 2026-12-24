const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

function loadShuffleUtility(file, globals = {}) {
  const source = fs.readFileSync(path.join(__dirname, '../src/utils', file), 'utf8')
    .replace(/^import[^\n]*\n/gm, '').replace(/^export /gm, '')
  vm.runInNewContext(source, globals, { filename: file })
  return globals
}

const metadata = loadShuffleUtility('songMetadata.js')
const { librarySongKey } = loadShuffleUtility('libraryMetadata.js', { getSongArtists: metadata.getSongArtists })
const { createShufflePreferences } = loadShuffleUtility('shufflePreferences.js', { librarySongKey, getSongArtists: metadata.getSongArtists })
const plain = value => JSON.parse(JSON.stringify(value))
const halfLife = 30 * 60 * 1000
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-10, a + ' != ' + b)

test('shuffle uses source identity, collaborating artists, explicit genres, album IDs and known tempo only', () => {
  const { describe } = createShufflePreferences()
  const song = { hash: 'AbC', source: 'cloud', sourceUserId: '42', album_id: 0, AlbumID: 123, bpm: '105.5',
    singerinfo: [{ id: 9, name: 'One' }, { name: ' AC/DC ' }, { id: 9, name: 'Uno' }],
    genre: ' Ambient、Jazz', tags: [{ tag_name: 'JAZZ' }, { name: 'Dream  Pop' }, {}, null] }
  const before = plain(song)
  assert.deepEqual(plain(describe(song)), { key: 'cloud:42:abc', artists: ['id:9', 'name:ac/dc'], album: '123',
    genres: ['ambient', 'jazz', 'dream pop'], bpm: 105.5 })
  assert.equal(describe(song, 133).bpm, 133)
  assert.equal(describe(song, Infinity).bpm, 105.5)
  assert.deepEqual(song, before)
  const unknown = { hash: 'A', name: 'Jazz', singername: '未知歌手', album_audio_id: 123,
    album_id: '0', genres: [0, '未知', 'unknown', '-'], bpm: 900, category: 'Jazz', playlist: { tags: ['Jazz'] } }
  assert.deepEqual(plain(describe(unknown)), { key: 'catalog:a', artists: [], album: '', genres: [], bpm: null })
  assert.deepEqual(plain(describe(null)), { key: '', artists: [], album: '', genres: [], bpm: null })
})

test('shuffle gives one skip a small effect, builds evidence across different songs and keeps unrelated songs neutral', () => {
  const { describe, record, scorer } = createShufflePreferences({ now: () => 0 })
  const related = describe({ hash: 'another', genre: 'pop' })
  const unrelated = describe({ hash: 'other', genre: 'jazz' })
  const first = describe({ hash: 'first', genre: 'Pop' })
  record(first, 'cancel')
  record(describe(null), 'skip')
  assert.equal(scorer()(related), 1)
  record(first, 'early')
  const one = scorer()
  assert.ok(one(related) > 0.9 && one(related) < 1)
  for (let n = 0; n < 3; n++) record(describe({ hash: 'next-' + n, genre: 'pop' }), 'early')
  assert.ok(scorer()(related) < 0.7)
  assert.equal(scorer()(unrelated), 1)
  assert.ok(one(related) > 0.9, 'an in-progress draw uses one consistent set of weights')
  for (let n = 0; n < 7; n++) record(describe({ hash: 'liked-' + n, genre: 'pop' }), 'complete')
  assert.ok(scorer()(related) > 1)
})

test('shuffle feedback strength is ordered, bounded and sensitive to overlapping metadata', () => {
  const impact = kind => {
    const { describe, record, scorer } = createShufflePreferences({ now: () => 0 })
    record(describe({ hash: 'A', SingerId: 7, SingerName: 'One' }), kind)
    return scorer()(describe({ hash: 'B', singerinfo: [{ name: 'Alias', id: '7' }] }))
  }
  assert.ok(impact('early') < impact('skip') && impact('skip') < impact('partial') && impact('partial') < 1)
  assert.ok(1 < impact('select') && impact('select') < impact('complete') && impact('complete') < impact('repeat'))
  const { describe, record, scorer } = createShufflePreferences({ now: () => 0 })
  const song = describe({ hash: 'A', singername: 'One', album_id: 42, genre: 'Jazz', bpm: 119 })
  record(song, 'complete')
  const score = fields => scorer()(describe({ hash: 'B', ...fields }))
  assert.ok(score({ albumid: '42' }) > 1)
  assert.ok(score({ bpm: 120 }) > 1)
  assert.equal(score({ bpm: 150 }), 1)
  assert.ok(score({ singername: 'One' }) > score({ singername: 'One、Two' }))
  assert.ok(score({ singername: 'One、Two' }) > 1)
  assert.equal(score({ hash: 'A', source: 'cloud', sourceUserId: '1' }), 1)
  for (let n = 0; n < 100; n++) record(song, 'early')
  assert.ok(scorer()(song) >= 0.35 && scorer()(song) < 1)
  for (let n = 0; n < 100; n++) record(song, 'repeat')
  assert.ok(scorer()(song) <= 2 && scorer()(song) > 1)
})

test('shuffle decays across restarts, never refreshes on read and expires old votes', () => {
  let clock = 1000
  const now = () => clock
  const original = createShufflePreferences({ now })
  const song = original.describe({ hash: 'A', genre: 'pop' })
  original.record(song, 'early')
  const saved = plain(original.snapshot())
  const delta = original.scorer()(song) - 1
  clock += halfLife
  near(original.scorer()(song), 1 + delta / 2)
  assert.deepEqual(plain(original.snapshot()), saved)
  const resumed = createShufflePreferences({ now })
  assert.equal(resumed.restore(saved), true)
  near(resumed.scorer()(song), 1 + delta / 2)
  resumed.record(song, 'early')
  near(resumed.scorer()(song), 1 + delta * 1.5)
  clock += 8 * halfLife
  assert.equal(resumed.scorer()(song), 1)
  assert.equal(resumed.restore(saved), false)
})

test('shuffle snapshots store bounded numeric aggregates and reject malformed data atomically', () => {
  const preferences = createShufflePreferences({ now: () => 500 })
  const { describe, record, scorer, snapshot, restore } = preferences
  const item = describe({ hash: 'last', singername: 'Artist', tags: ['genre'], token: 'sensitive', source: 'cloud', sourceUserId: 'user' })
  assert.equal(restore(snapshot()), true)
  for (let index = 0; index < 400; index++) record(describe({ hash: 'track-' + index }), 'complete')
  record(item, 'complete')
  const saved = plain(snapshot())
  assert.equal(saved.entries.length, 256)
  assert.ok(saved.entries.every(pair => pair.length === 2 && pair.every(Number.isFinite)))
  assert.doesNotMatch(JSON.stringify(saved), /artist|genre|sensitive|cloud|user|last/i)
  assert.equal(scorer()(describe({ hash: 'track-0' })), 1)
  for (const invalid of [null, {}, { ...saved, version: 2 }, { ...saved, at: 501 }, { ...saved, at: -1 },
    { ...saved, entries: [...saved.entries, [1, 1]] }, ...[null, ['abc', 1], [1, Infinity], [1, 7], [1, 1, 2],
      [0x100000000, 1], saved.entries[0]].map(pair => ({ ...saved, entries: [saved.entries[0], pair] }))]) {
    assert.equal(restore(saved), true)
    assert.ok(scorer()(item) > 1)
    assert.equal(restore(invalid), false)
    assert.equal(scorer()(item), 1)
    assert.equal(snapshot().entries.length, 0)
  }
})

test('a shuffle draw reads the clock once for a large queue', () => {
  let reads = 0
  const { describe, record, scorer } = createShufflePreferences({ now: () => ++reads })
  record(describe({ hash: 'first', genre: 'Pop' }), 'complete')
  const draw = scorer()
  for (let n = 0; n < 10000; n++) assert.ok(draw(describe({ hash: String(n), genre: 'Pop' })) > 1)
  assert.equal(reads, 2)
})
