import { librarySongKey } from './libraryMetadata.js'
import { getSongArtists } from './songMetadata.js'

const shuffleHalfLife = 30 * 60 * 1000
const shuffleFeatureLimit = 256
const shuffleTermCache = new WeakMap()
const shuffleSignals = new Map([
  ['early', -1], ['skip', -0.65], ['partial', -0.15],
  ['complete', 0.8], ['select', 0.4], ['repeat', 1.2]
])

function shuffleLabel(value) {
  if (typeof value !== 'string' || value.length > 128) return ''
  const label = value.trim().replace(/\s+/g, ' ').toLowerCase()
  return /^(?:[-–—]|unknown|n\/a|未分类|未知(?:流派|歌手|风格|曲风)?)$/.test(label) ? '' : label
}

/** Only use explicit music metadata. A track title or its parent playlist's category is not a genre. */
function describeShuffleSong(song, measuredBpm) {
  const artists = new Set()
  for (const { id, name } of getSongArtists(song)) {
    const label = shuffleLabel(name)
    if (id != null) artists.add('id:' + String(id).trim())
    else if (label) artists.add('name:' + label)
    if (artists.size === 8) break
  }
  const genres = new Set()
  for (const field of [song?.genre, song?.genres, song?.Genre, song?.genre_name, song?.genreName,
    song?.music_style, song?.song_tags, song?.tag_name, song?.tags, song?.Tags]) {
    if (field == null) continue
    for (const value of Array.isArray(field) ? field.slice(0, 64) : [field]) {
      if (value?.pid != null && ![3, 4].includes(Number(value.pid))) continue
      if (Number(value?.is_publish) === 0) continue
      const text = typeof value === 'string' ? value : value?.genre_name ?? value?.tag_name ?? value?.name
      if (typeof text !== 'string' || text.length > 512) continue
      for (const part of text.split(/[,，、;；|]/, 8)) {
        const label = shuffleLabel(part)
        if (label && !/^\d+$/.test(label) && genres.size < 8) genres.add(label)
      }
    }
  }
  const album = [song?.album_id, song?.AlbumID, song?.albumid, song?.base?.album_id, song?.album_info?.album_id,
    song?.album_info?.id, song?.albuminfo?.album_id]
    .find(value => (typeof value === 'string' || typeof value === 'number') && /^[1-9]\d{0,19}$/.test(String(value).trim()))
  const bpm = [measuredBpm, song?.bpm, song?.BPM, song?.audio_info?.bpm]
    .find(value => (typeof value === 'string' || typeof value === 'number') && Number(value) >= 20 && Number(value) <= 400)
  return { key: librarySongKey(song), artists: [...artists], album: album ? String(album).trim() : '',
    genres: [...genres], bpm: bpm == null ? null : Number(bpm) }
}

/** Local matching only. Persist compact numeric aggregates without song objects, names or account keys. */
function shuffleFeatureId(value) {
  let hash = 2166136261
  for (let index = 0; index < value.length; index++) hash = Math.imul(hash ^ value.charCodeAt(index), 16777619)
  return hash >>> 0
}

/** Compile a read-only description once. Normalize both sides of collaborations and multi-tag tracks. */
function shuffleTerms(features) {
  const cached = shuffleTermCache.get(features)
  if (cached) return cached
  const { key, artists, album, genres, bpm } = features
  const terms = []
  const add = (value, share, strength) => terms.push({ id: shuffleFeatureId(value), share, weight: share * strength })
  // One strong vote should affect the exact song more than all similarity cues combined.
  if (key) add('song:' + key, 1, 0.3)
  if (album) add('album:' + album, 1, 0.045)
  for (const artist of artists) add('artist:' + artist, 1 / Math.sqrt(artists.length), 0.08)
  for (const genre of genres) add('genre:' + genre, 1 / Math.sqrt(genres.length), 0.09)
  // Overlapping tempo bands retain a weak match for nearby songs across a bucket boundary.
  if (Number.isFinite(bpm)) {
    const band = Math.floor(bpm / 10)
    add('tempo:' + band, Math.SQRT1_2, 0.025)
    add('tempo:' + (band + 1), Math.SQRT1_2, 0.025)
  }
  shuffleTermCache.set(features, terms)
  return terms
}

/** Short-lived, account-local feedback. The owner decides when to commit an event or save a snapshot. */
export function createShufflePreferences({ now = Date.now } = {}) {
  let scores = new Map()
  let at = 0
  const fade = age => age < 0 || age >= 8 * shuffleHalfLife ? 0 : 2 ** (-age / shuffleHalfLife)

  /** Decay at write time and replace the map so an in-flight draw keeps one consistent view. */
  function record(features, kind) {
    const signal = shuffleSignals.get(kind)
    if (!signal || !features?.key) return
    const time = now()
    const factor = fade(time - at)
    const next = new Map()
    for (const [id, score] of scores) {
      if (Math.abs(score * factor) >= 0.005) next.set(id, score * factor)
    }
    for (const { id, share } of shuffleTerms(features)) {
      const score = (next.get(id) || 0) + signal * share
      next.delete(id)
      if (Math.abs(score) >= 0.005) next.set(id, Math.max(-6, Math.min(6, score)))
    }
    while (next.size > shuffleFeatureLimit) next.delete(next.keys().next().value)
    scores = next
    at = time
  }

  /** One clock read per draw. Each candidate performs only its own bounded feature lookups. */
  function scorer() {
    const index = scores
    const factor = fade(now() - at)
    if (!factor || !index.size) return () => 1
    return features => {
      let bias = 0
      for (const { id, weight } of shuffleTerms(features)) bias += (index.get(id) || 0) * weight
      return 1 + factor * Math.max(-0.65, Math.min(1, bias))
    }
  }

  function snapshot() {
    return { version: 1, at, entries: [...scores] }
  }

  /** Reject malformed or stale snapshots as a unit, leaving no previous account's votes. */
  function restore(value) {
    scores = new Map()
    at = 0
    if (value?.version !== 1 || !Number.isSafeInteger(value.at) || value.at < 0 ||
        !Array.isArray(value.entries) || value.entries.length > shuffleFeatureLimit) return false
    if (!value.at && !value.entries.length) return true
    if (!fade(now() - value.at)) return false
    const next = new Map()
    for (const pair of value.entries) {
      if (!Array.isArray(pair) || pair.length !== 2) return false
      const [id, score] = pair
      if (!Number.isInteger(id) || id < 0 || id > 0xffffffff || next.has(id) ||
          !Number.isFinite(score) || Math.abs(score) > 6) return false
      next.set(id, score)
    }
    at = value.at
    scores = next
    return true
  }

  return { describe: describeShuffleSong, record, scorer, snapshot, restore }
}
