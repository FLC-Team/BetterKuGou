/** The native equalizer uses RBJ biquads and cascaded Butterworth sections for cut filters. */
export function equalizerSections(bands, sampleRate) {
  const sections = []
  for (const band of bands) {
    if (!band.enabled) continue
    const w = 2 * Math.PI * Math.min(band.frequency, sampleRate * 0.475) / sampleRate
    const c = Math.cos(w)
    const s = Math.sin(w)
    if (band.type === 'lowCut' || band.type === 'highCut') {
      const count = band.slope / 12
      const passHigh = band.type === 'lowCut'
      const b = (1 + (passHigh ? c : -c)) / 2
      for (let index = 0; index < count; index++) {
        const alpha = s * Math.cos((2 * index + 1) * Math.PI / (4 * count))
        sections.push([b, (passHigh ? -2 : 2) * b, b, 1 + alpha, -2 * c, 1 - alpha])
      }
      continue
    }

    const a = 10 ** (band.gain / 40)
    const alpha = s / (2 * band.q)
    if (band.type === 'bell') {
      sections.push([1 + alpha * a, -2 * c, 1 - alpha * a, 1 + alpha / a, -2 * c, 1 - alpha / a])
      continue
    }

    const plus = a + 1
    const minus = a - 1
    const beta = 2 * Math.sqrt(a) * alpha
    if (band.type === 'lowShelf') {
      sections.push([a * (plus - minus * c + beta), 2 * a * (minus - plus * c), a * (plus - minus * c - beta),
        plus + minus * c + beta, -2 * (minus + plus * c), plus + minus * c - beta])
    } else if (band.type === 'highShelf') {
      sections.push([a * (plus + minus * c + beta), -2 * a * (minus + plus * c), a * (plus + minus * c - beta),
        plus - minus * c + beta, 2 * (minus - plus * c), plus - minus * c - beta])
    }
  }
  return sections
}

/** Include exact filter centres and sample each narrow peak on both sides in the bilinear frequency domain. */
export function equalizerResponse(bands, sampleRate, outputGain) {
  const minimum = 10
  const maximum = Math.min(24000, sampleRate * 0.475)
  const span = Math.log(maximum / minimum)
  const frequencies = new Set(Array.from({ length: 241 }, (_, index) => minimum * Math.exp(span * index / 240)))
  for (const band of bands) {
    if (!band.enabled) continue
    const center = Math.min(maximum, Math.max(minimum, band.frequency))
    frequencies.add(center)
    if (!band.q || band.type.endsWith('Cut')) continue
    const warped = Math.tan(Math.PI * center / sampleRate)
    for (const step of [-2, -1, -0.5, -0.25, -0.125, 0.125, 0.25, 0.5, 1, 2]) {
      const hz = Math.atan(warped * Math.exp(step / band.q)) * sampleRate / Math.PI
      if (hz > minimum && hz < maximum) frequencies.add(hz)
    }
  }
  const sections = equalizerSections(bands, sampleRate)
  return [...frequencies].sort((a, b) => a - b).map(frequency => ({
    x: Math.log(frequency / minimum) / span,
    db: equalizerDecibels(sections, frequency, sampleRate, outputGain)
  }))
}

/** Evaluate the product of the filters' transfer magnitudes in decibels. */
export function equalizerDecibels(sections, frequency, sampleRate, outputGain) {
  const w = 2 * Math.PI * frequency / sampleRate
  const c1 = Math.cos(w)
  const c2 = Math.cos(2 * w)
  const s1 = Math.sin(w)
  const s2 = Math.sin(2 * w)
  let db = outputGain
  for (const [b0, b1, b2, a0, a1, a2] of sections) {
    const numerator = (b0 + b1 * c1 + b2 * c2) ** 2 + (b1 * s1 + b2 * s2) ** 2
    const denominator = (a0 + a1 * c1 + a2 * c2) ** 2 + (a1 * s1 + a2 * s2) ** 2
    db += 10 * Math.log10(Math.max(numerator, 1e-30) / Math.max(denominator, 1e-30))
  }
  return db
}
