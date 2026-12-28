import { createAudioVisualizerPlot, visualizerModeLabel } from './audioVisualizerPlot.mjs'

const api = window.audioVisualizerAPI
const canvas = document.querySelector('#plot')
const name = document.querySelector('#mode')
const close = document.querySelector('#close')
const root = document.documentElement
let colors
const plot = createAudioVisualizerPlot(canvas, () => {
  if (!colors) {
    const style = getComputedStyle(canvas)
    const read = key => style.getPropertyValue(key).trim()
    colors = { text: style.color, fontFamily: style.fontFamily, muted: read('--color-text-secondary'),
      grid: read('--grid-color'), accent: read('--color-primary'), error: read('--color-error') }
  }
  return colors
})
let active = { revision: -1, preferences: { mode: 'spectrum' } }

function acceptState(state) {
  if (!state || state.revision <= active.revision) return
  active = state
  const { mode, opacity, clickThrough } = state.preferences
  name.textContent = visualizerModeLabel(mode)
  canvas.setAttribute('aria-label', `音频${name.textContent}`)
  if (state.theme) {
    root.style.colorScheme = state.theme.base
    for (const [key, value] of Object.entries(state.theme.tokens)) root.style.setProperty(key, value)
    colors = null
  }
  root.style.setProperty('--background-opacity', Math.round(opacity * 100) + '%')
  document.body.dataset.clear = String(opacity < .5)
  close.hidden = clickThrough
  document.body.dataset.locked = String(clickThrough)
  plot.render(mode, null, state.preferences.sensitivity)
}

const removeState = api.onState(acceptState)
const removeFrame = api.onFrame(frame => {
  if (frame.revision !== active.revision) return
  const { mode, sensitivity, smoothing } = active.preferences
  plot.render(mode, frame, sensitivity, { smoothing })
})
await api.getState().then(acceptState)
close.addEventListener('click', async () => {
  close.disabled = true
  try { await api.hide() }
  finally { close.disabled = false }
})
window.addEventListener('pagehide', () => { removeFrame(); removeState(); plot.dispose() }, { once: true })
