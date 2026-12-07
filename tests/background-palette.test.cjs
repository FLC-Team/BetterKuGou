const assert = require('node:assert/strict')
const test = require('node:test')
const dark = require('../src/themes/default-dark.json')
const light = require('../src/themes/default-light.json')

const paletteModule = import('../src/themes/backgroundPalette.mjs')

function pixels(...groups) {
  return Uint8ClampedArray.from(groups.flatMap(([count, ...color]) => Array.from({ length: count }, () => color).flat()))
}

function rgb(css) {
  return css.startsWith('#')
    ? css.match(/[\da-f]{2}/gi).map(channel => parseInt(channel, 16))
    : css.match(/[\d.]+/g).map(Number)
}

function blend(background, foreground, opacity) {
  return background.map((color, index) => color * (1 - opacity) + foreground[index] * opacity)
}

function relativeLuminance(color) {
  return color.reduce((total, channel, index) => {
    const srgb = channel / 255
    const linear = srgb > 0.04045 ? ((srgb + 0.055) / 1.055) ** 2.4 : srgb / 12.92
    return total + linear * [0.2126, 0.7152, 0.0722][index]
  }, 0)
}

function assertContrast(text, surface, message) {
  const colors = [relativeLuminance(text), relativeLuminance(surface)]
  const contrast = (Math.max(...colors) + 0.05) / (Math.min(...colors) + 0.05)
  assert.ok(contrast >= 4.5, `${message} at ${contrast.toFixed(3)}:1`)
}

test('thumbnail statistics group nearby shades and reject negligible or transparent color noise', async () => {
  const { analyzeBackgroundPixels, isBackgroundSample } = await paletteModule
  const blue = analyzeBackgroundPixels(pixels(
    [20, 44, 117, 178, 255], [20, 54, 129, 191, 255],
    [20, 75, 81, 81, 255], [5, 245, 0, 0, 255], [35, 150, 255, 0, 0]
  ))
  assert.equal(blue.accent, '#317bb9')
  assert.equal(blue.coverage, 0.65)
  assert.equal(blue.version, 3)
  assert.ok(blue.luminanceLow < blue.luminanceMedian && blue.luminanceMedian < blue.luminanceHigh)
  assert.equal(isBackgroundSample(JSON.parse(JSON.stringify(blue))), true)

  const neutral = analyzeBackgroundPixels(pixels([99, 120, 120, 122, 255], [1, 255, 20, 20, 255]))
  assert.equal(neutral.accent, null)
  const subdued = analyzeBackgroundPixels(pixels([90, 126, 115, 105, 255], [10, 230, 230, 230, 255]))
  assert.equal(subdued.accent, '#7e7369')
  assert.equal(analyzeBackgroundPixels(pixels([15, 126, 115, 105, 255], [85, 230, 230, 230, 255])).accent, null)
  const transparent = analyzeBackgroundPixels(pixels([4, 10, 255, 0, 20]))
  assert.equal(transparent.coverage, 0)
  assert.equal(transparent.accent, null)
  assert.equal(isBackgroundSample(transparent), true)
  assert.equal(analyzeBackgroundPixels(pixels([4096, 2, 100, 235, 255])).coverage, 1)
  assert.equal(analyzeBackgroundPixels(pixels([4097, 2, 100, 235, 255])), null)
  assert.equal(analyzeBackgroundPixels([1, 2, 3]), null)
  assert.equal(analyzeBackgroundPixels([NaN, 0, 0, 255]), null)
  assert.equal(analyzeBackgroundPixels(null), null)
})

test('the median brightness of visible pixels selects the base and transparent images use the fallback', async () => {
  const { analyzeBackgroundPixels, selectBackgroundBase } = await paletteModule
  const moonlight = analyzeBackgroundPixels(pixels([60, 60, 60, 60, 255], [40, 255, 255, 255, 255]))
  const daytime = analyzeBackgroundPixels(pixels([60, 190, 190, 190, 255], [40, 0, 0, 0, 255]))
  const transparentForeground = analyzeBackgroundPixels(pixels([10, 184, 184, 184, 255], [90, 0, 0, 0, 0]))
  const transparent = analyzeBackgroundPixels(pixels([100, 245, 245, 245, 0]))

  assert.strictEqual(moonlight.luminanceMedian, relativeLuminance([60, 60, 60]))
  assert.strictEqual(daytime.luminanceMedian, relativeLuminance([190, 190, 190]))
  assert.equal(selectBackgroundBase(moonlight, 'light'), 'dark')
  assert.equal(selectBackgroundBase(daytime, 'dark'), 'light')
  assert.equal(selectBackgroundBase(transparentForeground, 'dark'), 'light')
  assert.equal(selectBackgroundBase({ ...daytime, luminanceMedian: 0.2999 }, 'light'), 'dark')
  assert.equal(selectBackgroundBase({ ...daytime, luminanceMedian: 0.3 }, 'dark'), 'light')
  assert.equal(selectBackgroundBase(transparent, 'dark'), 'dark')
  assert.equal(selectBackgroundBase(transparent, 'light'), 'light')
  assert.equal(selectBackgroundBase(null, 'light'), 'light')
})

test('invalid serialized or fully transparent samples fall back to the applicable built-in colors', async () => {
  const { analyzeBackgroundPixels, createBackgroundPalette, isBackgroundSample } = await paletteModule
  const valid = analyzeBackgroundPixels(pixels([5, 200, 121, 22, 255]))
  const transparent = analyzeBackgroundPixels(pixels([10, 120, 80, 160, 0]))
  for (const theme of [dark, light]) {
    const safe = createBackgroundPalette(theme, null)
    assert.equal(safe.tokens['--color-background'], theme.tokens['--color-background'])
    assert.equal(safe.tokens['--sidebar-bg'], theme.tokens['--sidebar-bg'])
    assert.deepEqual(createBackgroundPalette(theme, transparent), safe)
    for (const broken of [
      { ...valid, version: 2 }, { ...valid, coverage: '1' }, { ...valid, coverage: -0.1 },
      { ...valid, accent: 'rgb(0, 0, 0)' }, { ...valid, coverage: 0 },
      { ...valid, luminanceLow: NaN }, { ...valid, luminanceMedian: undefined },
      { ...valid, luminanceMedian: valid.luminanceHigh + 0.01 }, { ...valid, luminanceLow: 1, luminanceHigh: 0 }
    ]) {
      assert.equal(isBackgroundSample(broken), false)
      assert.deepEqual(createBackgroundPalette(theme, broken), safe)
    }
  }
})

test('the selected built-in surfaces blend exactly 70/30 with the sampled color or grayscale median', async () => {
  const { analyzeBackgroundPixels, createBackgroundPalette, selectBackgroundBase } = await paletteModule
  const colors = [[48, 100, 67], [119, 57, 138], [232, 176, 94], [212, 185, 251], [95, 95, 95], [192, 192, 192]]
  const cases = colors.map(color => [pixels([100, ...color, 255]), color])
  cases.push([pixels([16, 16, 16, 16, 255], [55, 173, 173, 173, 255], [29, 244, 244, 244, 255]), [173, 173, 173]])
  const roles = ['--color-background', '--color-background-light', '--color-background-lighter',
    '--titlebar-bg', '--sidebar-bg', '--bg-menu']
  const mixWithBuiltIn = (theme, name, color) => {
    const original = rgb(theme.tokens[name])
    return [...original.slice(0, 3).map((channel, index) => Math.round((7 * channel + 3 * color[index]) / 10)), ...original.slice(3)]
  }
  const fills = new Map([['dark', new Set()], ['light', new Set()]])
  for (const [thumbnail, color] of cases) {
    const sample = analyzeBackgroundPixels(thumbnail)
    const theme = selectBackgroundBase(sample, 'dark') === 'light' ? light : dark
    const { tokens, controlTokens } = createBackgroundPalette(theme, sample)
    for (const name of roles) {
      assert.deepEqual(rgb(tokens[name]), mixWithBuiltIn(theme, name, color), `${theme.base} ${name}`)
    }
    assert.deepEqual(rgb(controlTokens['--color-primary-fill']), mixWithBuiltIn(theme, '--color-primary', color), `${theme.base} button fill`)
    fills.get(theme.base).add(controlTokens['--color-primary-fill'])
  }
  assert.ok(fills.get('dark').size > 1)
  assert.ok(fills.get('light').size > 1)
})

test('text, accent, and primary states maintain contrast after automatic base selection', async () => {
  const { analyzeBackgroundPixels, createBackgroundPalette, selectBackgroundBase } = await paletteModule
  const samples = [null, ...[
    pixels([100, 0, 0, 0, 255]), pixels([100, 255, 255, 255, 255]),
    pixels([51, 0, 0, 0, 255], [49, 255, 255, 255, 255]), pixels([100, 255, 0, 0, 0]),
    pixels([98, 0, 0, 0, 255], [2, 255, 255, 255, 255]),
    pixels([78, 0, 0, 0, 255], [22, 255, 248, 140, 255]),
    pixels([90, 120, 32, 235, 255], [9, 214, 31, 65, 255], [1, 250, 250, 250, 255]),
    pixels([100, 254, 45, 0, 255]), pixels([100, 55, 246, 32, 255]), pixels([100, 0, 30, 244, 255])
  ].map(analyzeBackgroundPixels)]

  for (const fallback of ['dark', 'light']) {
    for (const sample of samples) {
      const theme = selectBackgroundBase(sample, fallback) === 'light' ? light : dark
      const { tokens, opacity, controlTokens } = createBackgroundPalette(theme, sample)
      assert.ok(opacity >= 0 && opacity <= 1)
      assert.ok(Object.keys(tokens).every(name => Object.hasOwn(theme.tokens, name)))
      assert.equal(tokens['--lyric-accent'], undefined)
      assert.equal(tokens['--color-error'], undefined)
      const canvas = rgb(tokens['--color-background'])
      const photo = [[0, 0, 0], [255, 255, 255], [50, 0, 255], [255, 210, 5]]
      const surfaces = ['--color-background-light', '--color-background-lighter', '--titlebar-bg', '--sidebar-bg'].map(name => rgb(tokens[name]))
      surfaces.push(...photo.map(pixel => blend(canvas, pixel, opacity)))
      const menu = rgb(tokens['--bg-menu'])
      surfaces.push(...photo.map(pixel => blend(pixel, menu.slice(0, 3), menu[3])))
      const textRoles = ['--color-text', '--color-text-secondary', '--color-text-tertiary', '--link-color',
        '--color-primary', '--color-primary-hover', '--color-primary-active', '--titlebar-icon-color']
      for (const surface of surfaces) {
        for (const state of ['--bg-hover', '--color-primary-light', '--bg-focus-medium']) {
          const tint = rgb(tokens[state])
          const composed = blend(surface, tint.slice(0, 3), tint[3])
          for (const name of textRoles) assertContrast(rgb(tokens[name]), composed, `${theme.base} ${name} over ${state}`)
        }
      }

      const onPrimary = rgb(tokens['--color-on-primary'])
      const primary = rgb(tokens['--color-primary'])
      for (const surface of Object.values(controlTokens).map(rgb)) {
        assertContrast(onPrimary, surface, `${theme.base} on primary`)
      }
      // Linear-sRGB gradient luminance is interpolated between the two checked stops.
      assert.equal(tokens['--gradient-primary'], `linear-gradient(135deg in srgb-linear, ${controlTokens['--color-primary-fill']} 0%, ${controlTokens['--color-primary-fill-hover']} 100%)`)
      assert.equal(tokens['--color-primary-rgb'], primary.join(', '))
      assert.match(tokens['--shadow-focus'], new RegExp(`${tokens['--color-primary']}$`))
    }
  }
})
