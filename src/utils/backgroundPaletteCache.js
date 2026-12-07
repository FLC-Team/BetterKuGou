import { normalizeBackgroundImageId } from '../../electron/backgroundImage.mjs'
import { analyzeBackgroundPixels, isBackgroundSample } from '../themes/backgroundPalette.mjs'
import { readBackgroundImagePixels } from './backgroundImageSample.js'

const cacheKey = 'betterkugou_background_samples_v1'
const cacheLimit = 8
const pending = new Map()
let samples

function getSamples() {
  if (samples) return samples
  samples = new Map()
  try {
    const stored = globalThis.localStorage?.getItem(cacheKey)
    if (!stored || stored.length > 8192) return samples
    const entries = JSON.parse(stored)
    if (Array.isArray(entries)) {
      for (const entry of entries.slice(-cacheLimit)) {
        if (Array.isArray(entry) && normalizeBackgroundImageId(entry[0]) && isBackgroundSample(entry[1])) {
          samples.set(entry[0], entry[1])
        }
      }
    }
  } catch {
    // A corrupt or unavailable local cache can be rebuilt from the managed image.
  }
  return samples
}

/** Keep only small, derived color statistics for recently sampled managed images. */
export function cacheBackgroundSample(id, pixels) {
  if (!normalizeBackgroundImageId(id)) return null
  const sample = analyzeBackgroundPixels(pixels)
  if (!sample) return null
  const entries = getSamples()
  entries.delete(id)
  entries.set(id, sample)
  if (entries.size > cacheLimit) entries.delete(entries.keys().next().value)
  try {
    globalThis.localStorage?.setItem(cacheKey, JSON.stringify([...entries]))
  } catch {
    // Keep the in-memory result if the renderer cannot write local storage.
  }
  return sample
}

/** Share an in-flight read and leave failed reads eligible for a later retry. */
export async function loadBackgroundSample(id) {
  if (!normalizeBackgroundImageId(id)) return null
  const cached = getSamples().get(id)
  if (cached) return cached
  if (pending.has(id)) return pending.get(id)
  const read = readBackgroundImagePixels(id)
    .then(pixels => cacheBackgroundSample(id, pixels))
    .finally(() => pending.delete(id))
  pending.set(id, read)
  return read
}
