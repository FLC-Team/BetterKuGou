import { createBackgroundPalette, selectBackgroundBase } from './backgroundPalette.mjs'
import { BUILTIN_THEMES, MAX_INSTALLED_THEMES, normalizeThemePackage } from './themePackages.js'

/** Install an independent snapshot of the palette and select it without replacing any installed theme. */
export function createWallpaperThemePatch(custom, imageId, sample, fallbackBase) {
  const installed = Array.isArray(custom.themePackages) ? custom.themePackages : []
  if (installed.length >= MAX_INSTALLED_THEMES) {
    throw new Error(`主题包已达 ${MAX_INSTALLED_THEMES} 个，请移除一个不再使用的主题后重试。`)
  }
  const base = selectBackgroundBase(sample, fallbackBase)
  const builtin = BUILTIN_THEMES[base === 'light' ? 1 : 0]
  const palette = createBackgroundPalette(builtin, sample)
  const ids = new Set(installed.map(theme => theme?.id))
  const names = new Set(installed.map(theme => theme?.name))
  const uniqueKey = globalThis.crypto?.randomUUID?.() || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  const idPrefix = `wallpaper-${uniqueKey}`
  let id = idPrefix
  for (let suffix = 2; ids.has(id); suffix++) id = `${idPrefix}-${suffix}`
  let number = 1
  while (names.has(`背景主题 ${number}`)) number++

  const theme = normalizeThemePackage({
    format: builtin.format,
    schemaVersion: builtin.schemaVersion,
    id,
    name: `背景主题 ${number}`,
    description: '由主界面背景生成的独立主题。',
    base: builtin.base,
    wallpaperOpacity: palette.opacity,
    tokens: { ...builtin.tokens, ...palette.tokens, ...palette.controlTokens }
  })
  return { backgroundThemeSource: imageId, theme: theme.id, themePackages: [...installed, theme] }
}
