import { normalizeLyricTiming } from './desktopLyrics.js'

const storagePrefix = 'betterkugou_lyric_timing_v1:'

/** Match the same timed lyric whether it comes from the network, offline cache or lyric library. */
export function lyricTimingKey(songKey, content) {
  if (!songKey || typeof content !== 'string' || !content) return ''
  const normalized = content.replace(/\r\n?/g, '\n').replace(/^\ufeff/, '')
  let hash = 2166136261
  for (let index = 0; index < normalized.length; index++) {
    hash = Math.imul(hash ^ normalized.charCodeAt(index), 16777619)
  }
  return `${storagePrefix}${encodeURIComponent(songKey)}:${normalized.length}:${(hash >>> 0).toString(16)}`
}

export function readLyricTiming(key, storage = globalThis.localStorage) {
  const raw = key ? storage?.getItem(key) : null
  if (!raw) return normalizeLyricTiming()
  try { return normalizeLyricTiming(JSON.parse(raw)) } catch { return normalizeLyricTiming() }
}

/** Persist only the calibration; the default pair needs no per-song record. */
export function writeLyricTiming(key, timing, storage = globalThis.localStorage) {
  const value = normalizeLyricTiming(timing)
  if (value.offsetMs === 0 && value.rate === 1000) storage.removeItem(key)
  else storage.setItem(key, JSON.stringify(value))
}
