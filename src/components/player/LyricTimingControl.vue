<template>
  <section class="lyric-timing" :aria-labelledby="headingId">
    <h3 :id="headingId">当前歌曲歌词同步</h3>
    <p v-if="!snapshot?.key" class="timing-description">播放有同步歌词的歌曲后可调整。</p>
    <p v-else-if="snapshot.songName" class="timing-description">{{ snapshot.songName }}</p>

    <div class="timing-row">
      <label :for="offsetId">整体偏移</label>
      <div class="timing-range">
        <AnimatedSlider :id="offsetId" :model-value="timing.offsetMs" :aria-valuetext="offsetLabel" :disabled="unavailable"
          min="-5000" max="5000" step="50" @update:model-value="update('offsetMs', $event)" />
        <output :for="offsetId">{{ offsetLabel }}</output>
      </div>
    </div>
    <div class="timing-row">
      <label :for="rateId">歌词速度</label>
      <div class="timing-range">
        <AnimatedSlider :id="rateId" :model-value="timing.rate" :aria-valuetext="rateLabel" :disabled="unavailable"
          min="950" max="1050" step="1" @update:model-value="update('rate', $event)" />
        <output :for="rateId">{{ rateLabel }}</output>
      </div>
    </div>
    <button type="button" class="timing-reset" :disabled="unavailable || isDefaultTiming && !snapshot?.error"
      @click="change(defaultTiming)">恢复默认</button>
    <AppNotice :message="unavailable ? '' : snapshot?.error" type="error" title="歌词同步"
      :actions="[{ label: '重试', run: retry }]" />
  </section>
</template>

<script setup>
import { computed, useId } from 'vue'
import AnimatedSlider from '../common/AnimatedSlider.vue'

const props = defineProps({ snapshot: Object, disabled: Boolean })
const emit = defineEmits(['change', 'retry'])
const id = useId()
const headingId = `${id}-lyric-timing`
const offsetId = `${id}-lyric-offset`
const rateId = `${id}-lyric-rate`
const defaultTiming = { offsetMs: 0, rate: 1000 }
const timing = computed(() => props.snapshot?.timing ?? defaultTiming)
const isDefaultTiming = computed(() => timing.value.offsetMs === defaultTiming.offsetMs && timing.value.rate === defaultTiming.rate)
const unavailable = computed(() => props.disabled || !props.snapshot?.key)
const offsetLabel = computed(() => {
  const offset = timing.value.offsetMs
  return offset ? `${offset > 0 ? '提前' : '延后'} ${Math.abs(offset)} ms` : '0 ms'
})
const rateLabel = computed(() => `${(timing.value.rate / 10).toFixed(1)}%`)

function change(value) {
  if (!unavailable.value) emit('change', { key: props.snapshot.key, timing: value })
}

function update(field, value) {
  if (Number.isFinite(value)) change({ ...timing.value, [field]: value })
}

function retry() {
  if (!unavailable.value) emit('retry', props.snapshot.key)
}
</script>

<style scoped>
.lyric-timing { min-width: 0; padding-top: 20px; }
.lyric-timing h3 { margin: 0 0 8px; font-size: var(--font-size-sm); font-weight: 600; }
.timing-description { margin: 5px 0 0; color: var(--color-text-secondary); font-size: var(--font-size-xs); overflow-wrap: anywhere; }
.timing-row { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 16px 0; }
.timing-row + .timing-row { border-top: 1px solid color-mix(in srgb, var(--color-border) 55%, transparent); }
.timing-row label { color: var(--color-text); font-size: var(--font-size-sm); line-height: 1.7; }
.timing-range { display: flex; align-items: center; gap: 10px; width: min(230px, 62%); }
.timing-range output { min-width: 11ch; text-align: end; white-space: nowrap; color: var(--color-text-secondary); font-size: var(--font-size-xs); font-variant-numeric: tabular-nums; }
.timing-reset { min-height: 34px; padding: 7px 14px; border: 1px solid var(--color-border); border-radius: 40px; color: var(--color-text); font-size: 11px; }
.timing-reset:hover:not(:disabled) { border-color: var(--color-primary); color: var(--color-primary); }
.timing-reset:disabled { opacity: .5; cursor: default; }
</style>
