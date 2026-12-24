const AUDIO_VISUALIZER_MODES = ['level', 'spectrum', 'stereo']
const AUDIO_VISUALIZER_SIZES = { compact: [340, 200], normal: [480, 278], wide: [640, 320] }
const SPECTRUM_BANDS = 96
const STEREO_POINTS = 96

/** Only copy fixed presentation properties across windows. Never transfer stylesheet text or settings. */
function normalizeVisualizerTheme(value) {
  if (!['dark', 'light'].includes(value?.base)) return null
  const tokens = {}
  for (const name of ['--color-primary', '--color-text', '--color-text-secondary', '--color-background-light',
    '--color-border', '--color-error', '--font-family', '--radius-lg']) {
    const token = value.tokens?.[name]
    if (typeof token !== 'string' || !token.trim() || token.length > 8192 ||
        /[;{}@\\<>\u0000-\u001f]|\/\*|\*\//.test(token)) return null
    if (name === '--font-family') {
      if (token.length > 512 || /[()]/.test(token.replace(/"[^"]*"|'[^']*'/g, ''))) return null
    } else if (name === '--radius-lg') {
      if (!/^\d+(?:\.\d+)?(?:px|em|rem)$/.test(token)) return null
    } else if (!/^(?:#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})|transparent|currentColor|(?:rgba?|hsla?|color-mix)\(.+\))$/i.test(token) ||
        /(?:url|expression|image-set|var)\s*\(/i.test(token)) return null
    tokens[name] = token
  }
  return { base: value.base, tokens }
}

function normalizeAudioVisualizer(value) {
  const clamp = (number, min, max, fallback) => Number.isFinite(number) ? Math.max(min, Math.min(max, number)) : fallback
  const position = value?.position
  return {
    enabled: value?.enabled === true,
    mode: AUDIO_VISUALIZER_MODES.includes(value?.mode) ? value.mode : 'spectrum',
    opacity: clamp(value?.opacity, 0, 1, 0.72),
    sensitivity: clamp(value?.sensitivity, -24, 24, 0),
    smoothing: clamp(value?.smoothing, 0, 0.95, 0.65),
    alwaysOnTop: value?.alwaysOnTop !== false,
    clickThrough: value?.clickThrough === true,
    size: typeof value?.size === 'string' && Object.hasOwn(AUDIO_VISUALIZER_SIZES, value.size) ? value.size : 'normal',
    position: position && Number.isFinite(position.x) && Number.isFinite(position.y)
      ? { x: Math.round(clamp(position.x, -100000, 100000, 0)), y: Math.round(clamp(position.y, -100000, 100000, 0)) }
      : null
  }
}

/** Accept only bounded, display-ready data from the current playback view. */
function normalizeVisualizerFrame(value, mode, revision) {
  if (value?.mode !== mode || value.revision !== revision) return null
  if (value.idle === true) return { mode, revision, idle: true }
  const valid = (values, count, min, max) => Array.isArray(values) && values.length === count &&
    Array.from(values).every(number => Number.isFinite(number) && number >= min && number <= max)
  if (mode === 'level' && valid(value.peak, 2, -96, 12) && valid(value.rms, 2, -96, 12)) {
    return { mode, revision, peak: value.peak, rms: value.rms }
  }
  if (mode === 'spectrum' && valid(value.bands, SPECTRUM_BANDS, -96, 12) &&
      Number.isFinite(value.maximumHz) && value.maximumHz >= 1000 && value.maximumHz <= 20000) {
    return { mode, revision, bands: value.bands, maximumHz: value.maximumHz }
  }
  if (mode === 'stereo' && valid(value.points, STEREO_POINTS * 2, -1, 1) &&
      Number.isFinite(value.correlation) && Math.abs(value.correlation) <= 1) {
    return { mode, revision, points: value.points, correlation: value.correlation }
  }
  return null
}

module.exports = { normalizeAudioVisualizer, normalizeVisualizerFrame, normalizeVisualizerTheme, AUDIO_VISUALIZER_MODES, AUDIO_VISUALIZER_SIZES }
