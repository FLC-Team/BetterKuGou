const SAMPLE_LIMIT = 64 * 64
const SAMPLE_VERSION = 3
const BACKGROUND_COLOR_WEIGHT = 0.30
const TEXT_CONTRAST = 4.5
const MIN_BACKGROUND_CONTRAST = 6.4
const MAX_INTERACTION_TINT = 0.10
const BLACK = [0, 0, 0]
const WHITE = [255, 255, 255]
const HEX_COLOR = /^#[0-9a-f]{6}$/i

function luminance([red, green, blue]) {
  const linear = channel => {
    const value = channel / 255
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue)
}

function contrast(left, right) {
  return (Math.max(left, right) + 0.05) / (Math.min(left, right) + 0.05)
}

function mix(start, end, amount, round = Math.round) {
  return start.map((channel, index) => round(channel + (end[index] - channel) * amount))
}

function gray(value) {
  return [value, value, value]
}

function toHex(color) {
  return `#${color.map(channel => channel.toString(16).padStart(2, '0')).join('')}`
}

function fromHex(value) {
  if (typeof value !== 'string' || !HEX_COLOR.test(value)) return null
  return [1, 3, 5].map(start => Number.parseInt(value.slice(start, start + 2), 16))
}

function rgba(color, opacity) {
  return `rgba(${color.join(', ')}, ${opacity})`
}

function isUnit(value) {
  return Number.isFinite(value) && value >= 0 && value <= 1
}

/** Validate the persisted thumbnail statistics before using them as palette inputs. */
export function isBackgroundSample(value) {
  return value?.version === SAMPLE_VERSION &&
    (value.accent === null || (typeof value.accent === 'string' && HEX_COLOR.test(value.accent))) &&
    isUnit(value.coverage) && isUnit(value.luminanceLow) && isUnit(value.luminanceMedian) && isUnit(value.luminanceHigh) &&
    value.luminanceLow <= value.luminanceMedian && value.luminanceMedian <= value.luminanceHigh &&
    (value.coverage > 0 || value.accent === null)
}

function hue([red, green, blue], max, chroma) {
  if (max === red) return (green - blue) / chroma
  if (max === green) return (blue - red) / chroma + 2
  return (red - green) / chroma + 4
}

/** Sample a bounded RGBA thumbnail. Hue groups preserve a common image color across shades. */
export function analyzeBackgroundPixels(pixels) {
  if ((!Array.isArray(pixels) && !ArrayBuffer.isView(pixels)) || !pixels.length ||
      pixels.length % 4 !== 0 || pixels.length > SAMPLE_LIMIT * 4) return null

  const luminances = []
  const hueGroups = Array.from({ length: 24 }, () => [0, 0, 0, 0])

  for (let offset = 0; offset < pixels.length; offset += 4) {
    const red = pixels[offset]
    const green = pixels[offset + 1]
    const blue = pixels[offset + 2]
    const alpha = pixels[offset + 3]
    if (![red, green, blue, alpha].every(value => Number.isInteger(value) && value >= 0 && value <= 255)) return null
    if (alpha < 128) continue

    const color = [red, green, blue]
    const light = luminance(color)
    luminances.push(light)
    const max = Math.max(...color)
    const chroma = max - Math.min(...color)
    if (chroma < 12 || light < 0.008 || light > 0.97) continue

    const index = Math.floor((hue(color, max, chroma) + 6) * 4) % hueGroups.length
    const group = hueGroups[index]
    group[0] += red
    group[1] += green
    group[2] += blue
    group[3]++
  }

  // Merge neighbors so a broad color stays competitive at a hue bucket boundary.
  let dominant = [0, 0, 0, 0]
  for (const [index, group] of hueGroups.entries()) {
    const previous = hueGroups.at(index - 1)
    const next = hueGroups[(index + 1) % hueGroups.length]
    const merged = group.map((value, channel) => value + previous[channel] + next[channel])
    if (merged[3] > dominant[3]) dominant = merged
  }

  const count = luminances.length
  let accent = null
  if (dominant[3] > 0) {
    const average = dominant.slice(0, 3).map(value => Math.round(value / dominant[3]))
    const minimumShare = Math.max(...average) - Math.min(...average) >= 24 ? 0.08 : 0.28
    if (dominant[3] >= count * minimumShare) accent = toHex(average)
  }
  luminances.sort((left, right) => left - right)
  return {
    version: SAMPLE_VERSION,
    accent,
    coverage: count / (pixels.length / 4),
    luminanceLow: luminances[Math.floor((count - 1) * 0.1)] ?? 0,
    luminanceMedian: luminances[Math.floor((count - 1) * 0.5)] ?? 0,
    luminanceHigh: luminances[Math.floor((count - 1) * 0.9)] ?? 1
  }
}

/** A small bright patch should not choose a light theme for an otherwise dark photograph. */
export function selectBackgroundBase(sample, fallback) {
  if (!isBackgroundSample(sample) || sample.coverage === 0) return fallback
  return sample.luminanceMedian >= 0.30 ? 'light' : 'dark'
}

function grayFromLuminance(value) {
  const channel = value <= 0.0031308 ? value * 12.92 : 1.055 * value ** (1 / 2.4) - 0.055
  return gray(Math.round(channel * 255))
}

function fromRgb(value) {
  const match = typeof value === 'string' && /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*[\d.]+)?\s*\)$/i.exec(value)
  if (!match) return null
  const color = match.slice(1).map(Number)
  return color.every(channel => channel <= 255) ? color : null
}

function fitForeground(preferred, ink, test) {
  for (let step = 0; step < 32; step++) {
    const candidate = mix(preferred, ink, step / 32)
    if (test(luminance(candidate))) return candidate
  }
  return ink
}

function primaryGradient(from, to) {
  return `linear-gradient(135deg in srgb-linear, ${toHex(from)} 0%, ${toHex(to)} 100%)`
}

/** Blend 30% image color into the selected base, then fit foregrounds over the composited surfaces. */
export function createBackgroundPalette(theme, sample) {
  const dark = theme?.base !== 'light'
  const ink = dark ? WHITE : BLACK
  const stats = isBackgroundSample(sample) && sample.coverage > 0 ? sample : null
  const photoColor = stats ? fromHex(stats.accent) ?? grayFromLuminance(stats.luminanceMedian) : null
  const baseColor = (name, fallback) => fromHex(theme?.tokens?.[name]) ?? fromRgb(theme?.tokens?.[name]) ?? fallback
  const tinted = (name, fallback) => {
    const color = baseColor(name, fallback)
    return photoColor ? mix(color, photoColor, BACKGROUND_COLOR_WEIGHT) : color
  }
  const surface = (name, darkShade, lightShade) => tinted(name, gray(dark ? darkShade : lightShade))
  const background = surface('--color-background', 26, 246)
  const raised = surface('--color-background-light', 44, 253)
  const raisedHover = surface('--color-background-lighter', 58, 232)
  const titlebar = surface('--titlebar-bg', 26, 246)
  const sidebar = surface('--sidebar-bg', 26, 246)
  const menu = surface('--bg-menu', 30, 255)
  const overlay = tinted('--bg-overlay', BLACK)
  const playlistOverlay = tinted('--playlist-overlay', BLACK)

  // Percentiles guide the initial opacity. For readability also account for an extreme
  // pixel that may be visible after cropping, and the strongest shared surface tint.
  const exposure = stats ? (dark ? stats.luminanceHigh : 1 - stats.luminanceLow) : 0
  const spread = stats ? stats.luminanceHigh - stats.luminanceLow : 0
  let opacity = stats ? (dark ? 0.31 : 0.44) - exposure * 0.11 - spread * 0.035 : (dark ? 0.19 : 0.25)
  opacity = Math.round(opacity * 100) / 100
  const roundTowardInk = dark ? Math.ceil : Math.floor

  const fixedSurfaces = [raised, raisedHover, titlebar, sidebar, mix(menu, ink, 0.02, roundTowardInk)]
  const inkLightness = luminance(ink)
  function leastContrastSurface(surfaces, interactionTint) {
    const lightnesses = surfaces.map(color => luminance(mix(color, ink, interactionTint, roundTowardInk)))
    return dark ? Math.max(...lightnesses) : Math.min(...lightnesses)
  }

  let interactionTint = MAX_INTERACTION_TINT
  let fixedContrast = contrast(inkLightness, leastContrastSurface(fixedSurfaces, interactionTint))
  while (fixedContrast < TEXT_CONTRAST + 0.1 && interactionTint > 0) {
    interactionTint = Math.max(0, Math.round(interactionTint * 100 - 1) / 100)
    fixedContrast = contrast(inkLightness, leastContrastSurface(fixedSurfaces, interactionTint))
  }

  const minPhotoContrast = Math.min(MIN_BACKGROUND_CONTRAST, fixedContrast)
  const photoSurface = () => mix(background, ink, opacity, roundTowardInk)
  while (contrast(inkLightness, leastContrastSurface([photoSurface()], interactionTint)) < minPhotoContrast && opacity > 0) {
    opacity = Math.max(0, Math.round(opacity * 100 - 1) / 100)
  }

  const backdrop = leastContrastSurface([...fixedSurfaces, photoSurface()], interactionTint)
  const detailTint = Math.min(dark ? 0.08 : 0.06, interactionTint)
  const meetsText = lightness => contrast(lightness, backdrop) >= TEXT_CONTRAST
  const text = fitForeground(tinted('--color-text', gray(dark ? 247 : 23)), ink, lightness => contrast(lightness, backdrop) >= 5.65)
  const secondary = fitForeground(tinted('--color-text-secondary', gray(dark ? 213 : 58)), ink, lightness => contrast(lightness, backdrop) >= 5.05)
  const tertiary = fitForeground(tinted('--color-text-tertiary', gray(dark ? 184 : 92)), ink, meetsText)
  const fill = tinted('--color-primary', dark ? [55, 125, 182] : [51, 102, 255])
  const fillLightness = luminance(fill)
  const onPrimary = contrast(fillLightness, 0) >= contrast(fillLightness, 1) ? BLACK : WHITE
  const fillTarget = onPrimary === BLACK ? WHITE : BLACK
  const fillHover = mix(fill, fillTarget, 0.14)
  const fillActive = mix(fill, fillTarget, 0.24)
  const primary = fitForeground(fill, ink, meetsText)
  const primaryHover = mix(primary, ink, 0.16)
  const primaryActive = mix(primary, ink, 0.29)
  const primaryHex = toHex(primary)
  const primaryHoverHex = toHex(primaryHover)
  const iconFilter = color => {
    const channel = dark ? Math.max(...color) : Math.min(...color)
    return `brightness(0) invert(${(channel / 255 * 100).toFixed(2)}%)`
  }
  return {
    opacity,
    controlTokens: {
      '--color-primary-fill': toHex(fill),
      '--color-primary-fill-hover': toHex(fillHover),
      '--color-primary-fill-active': toHex(fillActive)
    },
    tokens: {
      '--color-primary': primaryHex,
      '--color-primary-hover': primaryHoverHex,
      '--color-primary-active': toHex(primaryActive),
      '--color-primary-light': rgba(primary, detailTint),
      '--color-primary-rgb': primary.join(', '),
      '--color-on-primary': toHex(onPrimary),
      '--color-background': toHex(background),
      '--color-background-light': toHex(raised),
      '--color-background-lighter': toHex(raisedHover),
      '--color-background-lighter-rgb': raisedHover.join(', '),
      '--color-background-hover': rgba(ink, detailTint),
      '--color-text': toHex(text),
      '--color-text-secondary': toHex(secondary),
      '--color-text-tertiary': toHex(tertiary),
      '--color-border': toHex(surface('--color-border', 64, 220)),
      '--color-border-light': toHex(surface('--color-border-light', 80, 235)),
      '--border-light-alpha': rgba(ink, 0.1),
      '--bg-menu': rgba(menu, 0.98),
      '--bg-overlay': rgba(overlay, 0.60),
      '--playlist-overlay': rgba(playlistOverlay, 0.50),
      '--bg-dark-default': toHex(surface('--bg-dark-default', 36, 36)),
      '--bg-hover': rgba(primary, detailTint),
      '--bg-hover-light': rgba(primary, detailTint / 2),
      '--bg-focus': rgba(primary, detailTint),
      '--bg-focus-medium': rgba(primary, interactionTint),
      '--gradient-primary': primaryGradient(fill, fillHover),
      '--shadow-primary': rgba(primary, dark ? 0.23 : 0.19),
      '--shadow-primary-hover': rgba(primary, dark ? 0.34 : 0.28),
      '--shadow-focus': `0 0 0 3px ${primaryHex}`,
      '--shadow-settings-focus': `0 0 0 3px ${primaryHex}`,
      '--shadow-shortcut-focus': `0 0 0 2px ${primaryHex}`,
      '--link-color': primaryHex,
      '--link-hover': primaryHoverHex,
      '--link-light': primaryHoverHex,
      '--sidebar-bg': toHex(sidebar),
      '--titlebar-bg': toHex(titlebar),
      '--titlebar-btn-hover': rgba(primary, detailTint),
      '--titlebar-icon-color': toHex(tertiary),
      '--titlebar-icon-hover': toHex(text),
      '--icon-filter': iconFilter(tertiary),
      '--titlebar-icon-filter': iconFilter(tertiary),
      '--icon-hover-filter': iconFilter(text),
      '--titlebar-icon-hover-filter': iconFilter(text)
    }
  }
}
