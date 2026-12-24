import { findQueueSongIndex, librarySongKey } from './libraryMetadata.js'
import { createShufflePreferences } from './shufflePreferences.js'
import { createShuffleListening } from './shuffleListening.js'

// The queue itself is already in the session. Bind its compact row indexes to
// the exact order (including cloud owners and duplicate playlist occurrences).
function shuffleQueueSignature(songs) {
  let hash = 2166136261
  for (const song of songs) {
    const key = librarySongKey(song) + '/' + (song?.fileid ?? '') + '\n'
    for (let i = 0; i < key.length; i++) hash = Math.imul(hash ^ key.charCodeAt(i), 16777619)
  }
  return songs.length + '-' + (hash >>> 0)
}

/** Prefer retained objects on edits, then match copies one occurrence at a time. */
function shuffleIndexMap(previous, songs) {
  const remap = new Map()
  const used = new Set()
  const identity = song => librarySongKey(song) + '/' + (song?.fileid ?? '')
  for (const key of [song => song, identity]) {
    const available = new Map()
    for (let i = songs.length - 1; i >= 0; i--) {
      if (used.has(i)) continue
      const id = key(songs[i])
      if (!available.has(id)) available.set(id, [])
      available.get(id).push(i)
    }
    previous.forEach((song, index) => {
      if (remap.has(index)) return
      const row = available.get(key(song))?.pop()
      if (row == null) return
      remap.set(index, row)
      used.add(row)
    })
  }
  return remap
}

/** One local shuffle session. Peeking can reserve a draw, only a confirmed switch advances it. */
export function createShufflePlayback({ owner = '', random = Math.random, now = Date.now } = {}) {
  const preferences = createShufflePreferences({ now })
  let listening = createShuffleListening()
  let songs = null
  let signature = ''
  let features = []
  let remaining = new Set()
  let history = []
  let cursor = -1
  let reserved = null
  let token = Symbol()
  let readingGenres = false
  let nextGenreRead = 0
  const checkedIds = new Set()

  /** Reconcile queue edits without reintroducing tracks already heard in this round. */
  function sync(queue, current, replace = false) {
    if (!replace && songs === queue) return
    const old = songs
    const featuresBefore = features
    songs = queue
    signature = shuffleQueueSignature(queue)
    const remap = old && !replace ? shuffleIndexMap(old, queue) : null
    features = new Array(queue.length)
    remap?.forEach((after, before) => {
      if (old[before] === queue[after]) features[after] = featuresBefore[before]
    })
    const all = new Set()
    for (let i = 0; i < queue.length; i++) {
      features[i] ??= preferences.describe(queue[i])
      if (features[i].key) all.add(i)
    }
    reserved = null
    if (!remap) {
      token = Symbol()
      checkedIds.clear()
      nextGenreRead = 0
      const index = findQueueSongIndex(queue, current)
      history = all.has(index) ? [index] : []
      cursor = history.length - 1
      all.delete(index)
      listening = createShuffleListening()
    } else {
      for (const [before, after] of remap) {
        if (!remaining.has(before)) all.delete(after)
      }
      cursor = history.slice(0, cursor + 1).filter(row => remap.has(row)).length - 1
      history = history.filter(row => remap.has(row)).map(row => remap.get(row))
    }
    remaining = all
  }

  /** One optional metadata batch per playback, never an audio prefetch. Keep
   * the reserved draw stable and apply new evidence only to future draws. */
  async function enrichGenres(load, active) {
    if (readingGenres || now() < nextGenreRead || !active()) return
    const batch = new Map()
    const add = i => {
      const song = songs[i]
      if (!song || song.source === 'cloud' || features[i].genres.length) return
      const id = String(song.album_audio_id ?? song.MixSongID ?? song.mixsongid ?? '')
      if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id)) || checkedIds.has(id)) return
      if (!batch.has(id)) batch.set(id, [])
      batch.get(id).push(i)
    }
    add(history[cursor])
    for (const i of remaining) {
      add(i)
      if (batch.size >= 50) break
    }
    if (!batch.size) return
    const queue = songs
    const shouldStart = () => active() && songs === queue
    readingGenres = true
    nextGenreRead = now() + 5000
    try {
      const genres = await load([...batch.keys()], { shouldStart })
      if (!shouldStart()) return
      for (const [id, indexes] of batch) {
        checkedIds.add(id)
        const names = genres.get(id)
        if (!names?.length) continue
        const labels = preferences.describe({ genres: names }).genres
        for (const i of indexes) features[i] = { ...features[i], genres: labels }
      }
    } finally {
      readingGenres = false
    }
  }

  /** Explore uniformly on one draw in five. For weighted draws, ease the artist
   * penalty for dominant artists so they don't all accumulate at the end. */
  function draw(pool, current) {
    if (pool.length <= 1) return pool[0]
    if (random() < 0.2) return pool[Math.floor(random() * pool.length)]
    const score = preferences.scorer()
    const artist = current?.artists[0]
    const share = artist ? pool.reduce((n, i) => n + Number(features[i].artists.includes(artist)), 0) / pool.length : 0
    const repeatFactor = share > 0.5 ? Math.max(0.06, 2 - 1 / share) : 0.06
    const weights = new Float64Array(pool.length)
    let total = 0
    for (let j = 0; j < pool.length; j++) {
      const item = features[pool[j]]
      let weight = score(item)
      if (current?.artists.length && item.artists.some(id => current.artists.includes(id))) weight *= repeatFactor
      if (current?.album && item.album === current.album) weight *= 0.25
      weights[j] = total += weight
    }
    const value = random() * total
    return pool[weights.findIndex(limit => limit > value)] ?? pool.at(-1)
  }

  /** Walk actual history before drawing. Outstanding requests only offset the
   * speculative cursor, so repeated clicks never credit unplayed candidates. */
  function peek(direction = 1, rejected = new Set(), pending = null) {
    const reusable = !pending && rejected.size === 0 && direction > 0
    if (reusable && reserved) return reserved
    const from = pending?.historyIndex ?? cursor
    for (let i = from + direction; i >= 0 && i < history.length; i += direction) {
      const index = history[i]
      if (!rejected.has(features[index].key)) return { song: songs[index], historyIndex: i }
    }
    const current = features[history[cursor]]
    const eligible = index => features[index]?.key && !rejected.has(features[index].key)
    let pool = Array.from(remaining).filter(eligible)
    const newRound = pool.length === 0
    if (newRound) pool = features.map((_, i) => i).filter(eligible)
    if (!pool.length) return null
    if (current && pool.some(i => features[i].key !== current.key)) {
      pool = pool.filter(i => features[i].key !== current.key)
    }
    if (direction < 0) pool.reverse()
    const index = draw(pool, current)
    const result = { song: songs[index], newRound, backwards: direction < 0 }
    if (reusable) reserved = result
    return result
  }

  /** Snapshot feedback at the user's action, not after a slow network load. */
  function leave(reason, bpm) {
    const row = history[cursor]
    if (row == null) return null
    const kind = listening.feedback(reason)
    return { kind, key: features[row].key, bpm }
  }

  /** Store exactly one navigation step per accepted source. History replay never
   * consumes a second turn, even when the user crosses a round boundary. */
  function commit(song, { selection, feedback, direct = false, restart = false } = {}) {
    const index = findQueueSongIndex(songs, song)
    if (index < 0 || !features[index].key) return
    const previous = history[cursor]
    const item = features[index]
    if (previous === index && !restart) {
      if (direct) preferences.record(item, 'repeat')
      return
    }
    if (feedback && feedback.key === features[previous]?.key) {
      if (Number.isFinite(feedback.bpm) && feedback.bpm >= 20 && feedback.bpm <= 400) {
        features[previous] = { ...features[previous], bpm: feedback.bpm }
      }
      if (feedback.kind) preferences.record(features[previous], feedback.kind)
    }
    if (direct) preferences.record(item, previous === index || history.includes(index) ? 'repeat' : 'select')
    reserved = null
    listening = createShuffleListening()
    const position = selection?.historyIndex
    if (Number.isInteger(position) && history[position] === index) {
      cursor = position
      return
    }
    if (selection?.newRound) remaining = new Set(features.flatMap((entry, i) => entry.key ? [i] : []))
    remaining.delete(index)
    if (previous === index) return
    if (selection?.backwards) {
      history.unshift(index)
      if (history.length > 200) history.pop()
      cursor = 0
    } else {
      history = history.slice(0, cursor + 1)
      history.push(index)
      if (history.length > 200) history.shift()
      cursor = history.length - 1
    }
  }

  /** Save only confirmed indexes and bounded local feedback, never song data or URLs. */
  function snapshot() {
    return { version: 1, owner, signature, remaining: [...remaining], history: [...history], cursor,
      preferences: preferences.snapshot(), listening: listening.snapshot() }
  }

  /** Invalid or outdated indexes must not alter the new queue. Optional expired votes drop independently. */
  function restore(value, current) {
    const valid = i => Number.isInteger(i) && !!features[i]?.key
    if (value?.version !== 1 || value.owner !== owner || value.signature !== signature ||
        !Array.isArray(value.remaining) || value.remaining.length > songs.length ||
        !value.remaining.every(valid) || new Set(value.remaining).size !== value.remaining.length ||
        !Array.isArray(value.history) || value.history.length > 200 || !value.history.every(valid) ||
        !Number.isInteger(value.cursor) || !valid(value.history[value.cursor]) ||
        value.history[value.cursor] !== findQueueSongIndex(songs, current)) return false
    history = [...value.history]
    cursor = value.cursor
    remaining = new Set(value.remaining)
    reserved = null
    preferences.restore(value.preferences)
    listening.restore(value.listening)
    return true
  }

  return Object.freeze({ owner, get token() { return token }, sync, enrichGenres, peek, leave, commit, snapshot, restore,
    sample: sample => listening.sample(sample), discontinuity: () => listening.discontinuity() })
}
