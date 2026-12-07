import { MAX_BACKGROUND_IMAGE_BYTES, normalizeBackgroundImageId } from '../../electron/backgroundImage.mjs'
import { logger } from './logger.js'

const MAX_SAMPLE_DIMENSION = 64

/** Downsample a decoded background into bounded sRGB pixels while preserving its proportions. */
export function sampleBackgroundImagePixels(source, width, height) {
  const scale = Math.min(1, MAX_SAMPLE_DIMENSION / Math.max(width, height))
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(width * scale))
  canvas.height = Math.max(1, Math.round(height * scale))
  const context = canvas.getContext('2d')
  if (!context) return null
  context.imageSmoothingQuality = 'high'
  context.drawImage(source, 0, 0, canvas.width, canvas.height)
  return context.getImageData(0, 0, canvas.width, canvas.height).data
}

/** Decode stored WebP bytes independently of the display-only background protocol. */
export async function readBackgroundImagePixels(id) {
  const bridge = globalThis.window?.electronAPI
  if (!normalizeBackgroundImageId(id) || typeof bridge?.readBackgroundImageForSampling !== 'function') return null
  try {
    const bytes = await bridge.readBackgroundImageForSampling(id)
    if (!(bytes instanceof Uint8Array) || !bytes.byteLength || bytes.byteLength > MAX_BACKGROUND_IMAGE_BYTES) return null
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/webp' }))
    try {
      return sampleBackgroundImagePixels(bitmap, bitmap.width, bitmap.height)
    } finally {
      bitmap.close()
    }
  } catch (error) {
    logger.trace('background-image', '背景采样不可用', error)
    return null
  }
}
