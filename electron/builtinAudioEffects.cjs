const range = (min, max, step, initial) => Object.freeze({ min, max, step, initial })
const frequency = initial => range(10, 24000, 1, initial)
const percent = (initial, max = 100) => range(0, max, 1, initial)
const modulationRate = initial => range(0.01, 20, 0.01, initial)
const gain = range(-24, 24, 0.1, 0)

const EQ_BAND_DEFINITIONS = Object.freeze({ frequency: frequency(1000), gain, q: range(0.1, 30, 0.01, 0.707) })
const BUILTIN_PARAMETER_DEFINITIONS = Object.freeze({
  eq: Object.freeze({ outputGain: gain }),
  reverb: Object.freeze({
    size: percent(45), preDelay: range(0, 500, 1, 15), lateDelay: range(0, 250, 1, 20),
    decay: range(0.1, 20, 0.1, 1.8), lowCut: frequency(80), highCut: frequency(12000),
    modDepth: percent(12), modRate: modulationRate(0.6), diffusion: percent(70),
    bassMultiplier: range(0.25, 4, 0.01, 1), crossover: frequency(250), damping: percent(40),
    dry: percent(100), early: percent(18), wet: percent(23)
  }),
  delay: Object.freeze({
    time: range(1, 3000, 1, 320), feedback: percent(32, 98), reverb: percent(0),
    lowCut: frequency(70), highCut: frequency(8500), modDepth: percent(0), modRate: modulationRate(0.5),
    dry: percent(100), wet: percent(27)
  })
})

const bandTypes = new Set(['bell', 'lowShelf', 'highShelf', 'lowCut', 'highCut'])
const bandSlopes = new Set([12, 24, 36, 48])
const validId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(value)
const record = value => value != null && typeof value === 'object' && !Array.isArray(value)

function normalizeValues(definitions, source) {
  return Object.fromEntries(Object.entries(definitions).map(([key, { min, max, initial }]) => {
    const value = Object.hasOwn(source, key) ? source[key] : undefined
    return [key, Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : initial]
  }))
}

/** Normalize only the documented keys. Versioning belongs to the instance snapshot envelope. */
function normalizeBuiltinParameters(builtin, input = {}, { strict = false } = {}) {
  if (!Object.hasOwn(BUILTIN_PARAMETER_DEFINITIONS, builtin)) throw new Error('未知的内置效果类型')
  if (strict && !record(input)) throw new Error('内置效果参数无效')
  const source = record(input) ? input : {}
  const definitions = BUILTIN_PARAMETER_DEFINITIONS[builtin]
  if (strict && Object.keys(definitions).some(key => !Number.isFinite(source[key]))) throw new Error('内置效果参数不完整')
  const parameters = normalizeValues(definitions, source)
  if (builtin !== 'eq') return parameters

  if (strict && (!Array.isArray(source.bands) || source.bands.length > 20)) throw new Error('EQ 最多支持 20 个节点')
  const seen = new Set()
  parameters.bands = []
  for (const band of Array.isArray(source.bands) ? source.bands.slice(0, 20) : []) {
    if (!record(band) || !validId(band.id) || seen.has(band.id) || !bandTypes.has(band.type)) {
      if (strict) throw new Error('EQ 节点标识或类型无效')
      continue
    }
    if (strict && (Object.keys(EQ_BAND_DEFINITIONS).some(key => !Number.isFinite(band[key])) ||
      !bandSlopes.has(band.slope) || typeof band.enabled !== 'boolean')) throw new Error('EQ 节点参数不完整')
    seen.add(band.id)
    parameters.bands.push({ id: band.id, type: band.type, ...normalizeValues(EQ_BAND_DEFINITIONS, band),
      slope: bandSlopes.has(band.slope) ? band.slope : 12, enabled: band.enabled !== false })
  }
  return parameters
}

function plugin(builtin, name, category, presets = [], initialParameters) {
  return {
    id: `builtin.${builtin}`, builtin, name, category, vendor: 'BetterKuGou', hasEditor: true,
    parameterDefinitions: BUILTIN_PARAMETER_DEFINITIONS[builtin],
    ...(builtin === 'eq' ? { bandDefinitions: EQ_BAND_DEFINITIONS } : {}),
    defaultParameters: normalizeBuiltinParameters(builtin, initialParameters),
    presets: presets.map(([id, presetName, values]) => ({ id, name: presetName, parameters: normalizeBuiltinParameters(builtin, values) }))
  }
}

const flatEq = {
  bands: [[60, 'lowShelf'], [150, 'bell'], [350, 'bell'], [900, 'bell'],
    [2200, 'bell'], [5500, 'bell'], [12000, 'highShelf']]
    .map(([frequency, type], index) => ({ id: `default-band-${index + 1}`, frequency, type }))
}

const BUILTIN_EFFECTS = [
  plugin('eq', '参数均衡器 EQ', '均衡', [], flatEq),
  plugin('reverb', '混响 Reverb', '空间', [
    ['room', '小房间', { size: 27, preDelay: 7, lateDelay: 9, decay: 0.65, damping: 48, early: 29, wet: 17 }],
    ['plate', '板式', { size: 49, preDelay: 15, lateDelay: 12, decay: 2.3, diffusion: 94, highCut: 16000, damping: 27, early: 9, wet: 26 }],
    ['hall', '大厅', { size: 83, preDelay: 28, lateDelay: 36, decay: 4.2, bassMultiplier: 1.35, damping: 37, early: 16, wet: 29 }]
  ]),
  plugin('delay', '延迟 Delay', '回声', [
    ['slap', '短回声', { time: 95, feedback: 13, lowCut: 135, highCut: 6500, wet: 23 }],
    ['stereo', '立体声回声', { time: 310, feedback: 40, modDepth: 31, modRate: 0.67, wet: 26 }],
    ['long', '长回声', { time: 680, feedback: 56, reverb: 18, lowCut: 165, highCut: 5200, wet: 29 }]
  ])
]

const byId = new Map(BUILTIN_EFFECTS.map(effect => [effect.id, effect]))
const getBuiltinEffect = id => byId.get(id)

/** The host supplies binned data only. Bound cross-window payload size and numerical ranges. */
function isBuiltinSpectrum(value) {
  const { generation, subscriptionId, sampleRate, frequencies, before, after } = value
  if (!validId(value.instanceId) || !Number.isSafeInteger(generation) || generation < 0 ||
      !Number.isSafeInteger(subscriptionId) || subscriptionId < 1 || !Number.isFinite(sampleRate) ||
      sampleRate < 8000 || sampleRate > 384000 || !Array.isArray(frequencies) || frequencies.length < 2 || frequencies.length > 512 ||
      !Array.isArray(before) || !Array.isArray(after) || before.length !== frequencies.length || after.length !== frequencies.length) return false
  return frequencies.every((frequency, index) => Number.isFinite(frequency) && frequency > (frequencies[index - 1] ?? 0) && frequency <= sampleRate / 2) &&
    [before, after].every(series => series.every(db => Number.isFinite(db) && db >= -300 && db <= 100))
}

module.exports = { BUILTIN_EFFECTS, BUILTIN_PARAMETER_DEFINITIONS, EQ_BAND_DEFINITIONS, getBuiltinEffect, normalizeBuiltinParameters, isBuiltinSpectrum }
