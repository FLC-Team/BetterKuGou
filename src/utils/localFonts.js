let cachedFamilies
let pendingEnumeration

const collator = new Intl.Collator('zh-CN', { sensitivity: 'base', numeric: true })
const comparisonKey = name => name.normalize('NFKC').toLocaleLowerCase()

/** Keep family names only. Faces, files and enumeration results stay local. */
export function localFontFamilies() {
  if (cachedFamilies) return Promise.resolve(cachedFamilies)
  if (pendingEnumeration) return pendingEnumeration
  if (typeof globalThis.queryLocalFonts !== 'function') {
    return Promise.reject(new Error('当前环境无法读取本机字体。'))
  }
  // Call directly from the picker's opening gesture to retain transient user activation.
  pendingEnumeration = globalThis.queryLocalFonts().then(fonts => {
    const names = new Map()
    for (const font of fonts) {
      const family = font.family?.trim()
      if (!family || /[\u0000-\u001f\u007f-\u009f<>]/.test(family)) continue
      const key = comparisonKey(family)
      if (!names.has(key)) names.set(key, family)
    }
    const families = [...names.values()].sort(collator.compare)
    if (families.length) cachedFamilies = Object.freeze(families)
    return families
  }).finally(() => { pendingEnumeration = undefined })
  return pendingEnumeration
}

export function matchesFont(name, query) {
  return comparisonKey(name).includes(comparisonKey(query.trim()))
}

export function sameFontFamily(left, right) {
  return comparisonKey(left) === comparisonKey(right)
}

/** Theme font fields also accept existing stacks; only the leading family is a picker choice. */
export function firstFontFamily(value) {
  const match = value.trim().match(/^(?:"([^"]+)"|'([^']+)'|([^,]+))/)
  return (match?.[1] || match?.[2] || match?.[3] || '').trim()
}

export function themeFontChoice(family) {
  return !/[;{}@\\<>]|\/\*|\*\//.test(family) && !(family.includes('"') && family.includes("'"))
}

export function fontStack(family, fallback = 'system-ui, sans-serif') {
  if (!family) return fallback
  const name = family.includes('"') && !family.includes("'") ? `'${family.replace(/\\/g, '\\\\')}'` : JSON.stringify(family)
  return `${name}, ${fallback}`
}
