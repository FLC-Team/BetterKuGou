<template>
  <section class="eq-faders" aria-label="频段增益推子">
    <div class="faders-heading"><span>频段增益 · dB</span><span>{{ bands.length }} / 20</span></div>
    <div v-if="bands.length" ref="bank" class="fader-bank">
      <div v-for="(band, index) in bands" :key="band.id" class="fader-strip"
        :data-selected="band.id === selectedId" :class="{ bypassed: !band.enabled }" :style="{ '--band-color': bandColors[index] }">
        <button type="button" class="band-select" :aria-pressed="band.id === selectedId"
          :aria-label="`选择频段 ${index + 1}，${band.frequency} Hz`" @click="emit('select', band.id)">
          {{ index + 1 }}
        </button>
        <span class="band-frequency" :title="`${band.frequency} Hz`">{{ frequencyLabel(band.frequency) }}</span>
        <div class="fader-rail">
          <span class="midpoint" aria-hidden="true"></span>
          <input type="range" :min="gain.min" :max="gain.max" :step="gain.step" :value="isCut(band) ? 0 : band.gain"
            :disabled="isCut(band)" :aria-label="`频段 ${index + 1} 增益`" aria-orientation="vertical"
            :aria-valuetext="`${band.gain} dB`" @focus="emit('select', band.id)"
            @input="previewGain(band.id, $event.target.valueAsNumber)"
            @change="commitGain" @pointercancel="commitGain" @blur="commitGain">
        </div>
        <span class="band-value" :title="isCut(band) ? `${band.slope} dB/oct` : `${band.gain} dB`">
          {{ isCut(band) ? `${band.slope}/oct` : formatGain(band.gain) }}
        </span>
      </div>
    </div>
  </section>
</template>

<script setup>
import { ref, watch } from 'vue'

const props = defineProps({
  bands: { type: Array, required: true }, bandColors: { type: Array, required: true },
  gain: { type: Object, required: true }, selectedId: String
})
const emit = defineEmits(['select', 'gain', 'commit'])
const bank = ref(null)
const isCut = band => band.type === 'lowCut' || band.type === 'highCut'
const formatGain = value => `${value > 0 ? '+' : ''}${value}`
const frequencyLabel = value => value < 1000 ? `${value}` : `${Math.round(value / 100) / 10}k`
let pendingGain = false

function previewGain(id, value) {
  if (!Number.isFinite(value)) return
  pendingGain = true
  emit('gain', { id, value })
}

function commitGain() {
  if (!pendingGain) return
  pendingGain = false
  emit('commit')
}

/** Reveal the selected fader inside its bank without moving the surrounding settings page. */
watch(() => props.selectedId, () => {
  const viewport = bank.value
  const strip = viewport?.querySelector('[data-selected="true"]')
  if (!strip) return
  const bounds = viewport.getBoundingClientRect()
  const selected = strip.getBoundingClientRect()
  if (selected.left < bounds.left) viewport.scrollLeft += selected.left - bounds.left
  else if (selected.right > bounds.right) viewport.scrollLeft += selected.right - bounds.right
}, { flush: 'post' })
</script>

<style scoped>
.eq-faders { display: grid; grid-template-rows: auto minmax(0, 1fr); gap: 8px; min-width: 0; padding: 11px 8px 7px; border: 1px solid var(--color-border); border-radius: var(--radius-md); background: var(--color-background); }
.faders-heading { display: flex; justify-content: space-between; align-items: center; gap: 6px; padding-inline: 4px; color: var(--color-text); font-size: var(--font-size-xs); font-weight: 550; }
.faders-heading span + span { color: var(--color-text-secondary); font-size: calc(var(--font-size-xs) - 1px); font-weight: 500; font-variant-numeric: tabular-nums; }
.fader-bank { display: flex; gap: 3px; overflow-x: auto; overflow-y: hidden; min-width: 0; padding: 2px 2px 6px; scrollbar-width: thin; }
.fader-strip { display: grid; flex: 1 0 32px; min-width: 3em; font-size: var(--font-size-xs); grid-template-rows: 26px 16px minmax(115px, 1fr) 19px; justify-items: center; gap: 3px; padding: 4px 0 3px; border-radius: var(--radius-md); border: 1px solid transparent; transition: border-color var(--ui-motion-normal), background-color var(--ui-motion-normal); }
.fader-strip[data-selected="true"] { border-color: color-mix(in srgb, var(--band-color) 72%, var(--color-border)); background: color-mix(in srgb, var(--band-color) 12%, var(--color-background-light)); }
.fader-strip.bypassed > :is(.band-frequency, .fader-rail, .band-value) { opacity: .66; }
.band-select { display: grid; place-content: center; width: 24px; height: 24px; padding: 0; border: 1px solid color-mix(in srgb, var(--band-color) 80%, var(--color-border)); border-radius: 50%; background: color-mix(in srgb, var(--band-color) 17%, var(--color-background)); color: var(--color-text); font: 600 calc(var(--font-size-xs) - 1px)/1 var(--font-family); cursor: pointer; }
.band-select:hover { background: color-mix(in srgb, var(--band-color) 30%, var(--color-background)); }
.band-frequency, .band-value { align-self: center; color: var(--color-text-secondary); font: calc(var(--font-size-xs) - 2px)/1 var(--font-family); font-variant-numeric: tabular-nums; white-space: nowrap; }
.band-value { color: var(--color-text); }
.fader-rail { position: relative; display: grid; justify-items: center; align-items: stretch; width: 100%; }
.midpoint { position: absolute; inset: calc(50% - .5px) 3px auto; height: 1px; background: var(--color-border); pointer-events: none; }
.fader-rail input { appearance: none; writing-mode: vertical-lr; direction: rtl; display: block; position: relative; width: 26px; height: 100%; margin: 0; padding: 0; border: 0; border-radius: 5px; background: transparent; cursor: ns-resize; touch-action: none; }
.fader-rail input::-webkit-slider-runnable-track { width: 5px; border-radius: 999px; background: color-mix(in srgb, var(--band-color) 27%, var(--color-border)); }
.fader-rail input::-webkit-slider-thumb { appearance: none; width: 20px; height: 9px; margin-left: -7.5px; border: 1px solid var(--band-color); border-radius: 4px; background: color-mix(in srgb, var(--band-color) 32%, var(--color-background-light)); box-shadow: var(--shadow-sm); transition: scale var(--ui-motion-fast); }
.fader-rail input:hover:enabled::-webkit-slider-thumb { scale: 1.12; }
.fader-rail input:active:enabled::-webkit-slider-thumb { scale: .94; }
.fader-rail input:disabled { cursor: default; opacity: .45; }
.fader-rail input:focus-visible, .band-select:focus-visible { outline: 2px solid var(--color-primary); outline-offset: 1px; }
</style>
