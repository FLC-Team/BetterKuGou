const BANDS = 96
const POINTS = 96
const MIN_HZ = 20
const FLOOR_DB = -96
const CEILING_DB = 12

function decibels(amplitude) {
  return amplitude > 0 ? Math.max(FLOOR_DB, Math.min(CEILING_DB, 20 * Math.log10(amplitude))) : FLOOR_DB
}

/** Measure paired channel buffers from the same audio graph quantum. */
export function analyzeVisualizerStereo(mode, left, right) {
  const length = Math.min(left.length, right.length)
  let leftEnergy = 0
  let rightEnergy = 0
  let product = 0
  let leftPeak = 0
  let rightPeak = 0
  for (let index = 0; index < length; index++) {
    const l = left[index]
    const r = right[index]
    leftEnergy += l * l
    rightEnergy += r * r
    if (mode === 'level') {
      leftPeak = Math.max(leftPeak, Math.abs(l))
      rightPeak = Math.max(rightPeak, Math.abs(r))
    } else product += l * r
  }
  if (mode === 'level') return {
    peak: [decibels(leftPeak), decibels(rightPeak)],
    rms: [decibels(Math.sqrt(leftEnergy / length)), decibels(Math.sqrt(rightEnergy / length))]
  }

  const points = new Array(POINTS * 2)
  for (let index = 0; index < POINTS; index++) {
    const sample = Math.floor(index * length / POINTS)
    const l = left[sample]
    const r = right[sample]
    points[index * 2] = Math.max(-1, Math.min(1, (l - r) / 2))
    points[index * 2 + 1] = Math.max(-1, Math.min(1, (l + r) / 2))
  }
  const scale = Math.sqrt(leftEnergy * rightEnergy)
  return { points, correlation: scale > 1e-9 ? Math.max(-1, Math.min(1, product / scale)) : 0 }
}

/** Reduce FFT data into fixed logarithmic bands without losing narrow peaks. */
export function projectVisualizerSpectrum(spectrum, sampleRate) {
  const binWidth = sampleRate / (spectrum.length * 2)
  const maximumHz = Math.min(20000, sampleRate / 2)
  const ratio = (maximumHz / MIN_HZ) ** (1 / BANDS)
  const bands = Array.from({ length: BANDS }, (_, index) => {
    const first = Math.max(1, Math.round(MIN_HZ * ratio ** index / binWidth))
    const end = Math.min(spectrum.length, Math.max(first + 1, Math.round(MIN_HZ * ratio ** (index + 1) / binWidth)))
    let peak = FLOOR_DB
    for (let bin = first; bin < end; bin++) peak = Math.max(peak, Math.min(CEILING_DB, spectrum[bin]))
    return peak
  })
  return { bands, maximumHz }
}

/** Attach a silent side branch only for subscribed modes. The master output remains connected as-is. */
export function createAudioVisualizerTap(context, master, mode) {
  if (!context?.createAnalyser || !master) return null
  if (mode === 'spectrum') {
    // Analyze each channel independently so out-of-phase audio keeps its spectral energy.
    if (!context.createChannelSplitter) return null
    const split = context.createChannelSplitter(2)
    const left = context.createAnalyser()
    const right = context.createAnalyser()
    left.fftSize = right.fftSize = context.sampleRate > 64000 ? 8192 : 4096
    const a = new Float32Array(left.frequencyBinCount)
    const b = new Float32Array(right.frequencyBinCount)
    master.connect(split)
    split.connect(left, 0)
    split.connect(right, 1)
    return {
      read(smoothing) {
        const value = Math.min(0.95, Math.max(0, smoothing ?? 0.65))
        if (left.smoothingTimeConstant !== value) left.smoothingTimeConstant = right.smoothingTimeConstant = value
        left.getFloatFrequencyData(a)
        right.getFloatFrequencyData(b)
        for (let index = 0; index < a.length; index++) a[index] = Math.max(a[index], b[index])
        return projectVisualizerSpectrum(a, context.sampleRate)
      },
      close() { master.disconnect(split); split.disconnect() }
    }
  }

  if (!context.createChannelSplitter || !['level', 'stereo'].includes(mode)) return null
  const split = context.createChannelSplitter(2)
  const left = context.createAnalyser()
  const right = context.createAnalyser()
  left.fftSize = right.fftSize = 1024
  const a = new Float32Array(left.fftSize)
  const b = new Float32Array(right.fftSize)
  master.connect(split)
  split.connect(left, 0)
  split.connect(right, 1)
  return {
    read() {
      left.getFloatTimeDomainData(a)
      right.getFloatTimeDomainData(b)
      return analyzeVisualizerStereo(mode, a, b)
    },
    close() { master.disconnect(split); split.disconnect() }
  }
}
