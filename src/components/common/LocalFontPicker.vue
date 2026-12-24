<template>
  <div class="font-picker" @keydown.esc="dismissOnEscape">
    <button :id="id" ref="trigger" class="font-trigger" type="button" :disabled="disabled"
      :aria-label="`${label}：${currentLabel}`" :aria-expanded="open" :aria-controls="panelId" @click="toggle">
      <span>{{ currentLabel }}</span><span aria-hidden="true">⌄</span>
    </button>
    <div v-if="open" :id="panelId" class="font-options">
      <input ref="search" v-model="query" type="search" aria-label="搜索本机字体" placeholder="搜索本机字体" autocomplete="off">
      <p v-if="status" role="status">{{ status }}</p>
      <select v-model="draft" size="5" :aria-label="`${label}列表`" @keydown.enter.prevent="apply">
        <option value="">{{ defaultLabel }}</option>
        <option v-for="family in matching" :key="family" :value="family">{{ family }}</option>
      </select>
      <p class="font-preview" :style="{ fontFamily: fontStack(availableDraft ? draft : '') }" aria-label="字体预览">让音乐，更合你意 · BetterKuGou 123</p>
      <div class="font-actions">
        <button v-if="problem" type="button" :disabled="loading" @click="readFonts">重试</button>
        <button type="button" @click="close">取消</button>
        <button type="button" :disabled="!availableDraft" @click="apply">应用字体</button>
      </div>
    </div>
  </div>
</template>

<script setup>
import { computed, nextTick, ref, useId, watch } from 'vue'
import { firstFontFamily, fontStack, localFontFamilies, matchesFont, sameFontFamily, themeFontChoice } from '../../utils/localFonts.js'

const props = defineProps({
  id: String,
  label: { type: String, default: '字体' },
  modelValue: { type: String, default: '' },
  defaultValue: { type: String, default: '' },
  defaultLabel: { type: String, default: '系统默认字体' },
  maxLength: { type: Number, default: 100 },
  cssValue: Boolean,
  disabled: Boolean
})
const emit = defineEmits(['update:modelValue'])
const panelId = `local-font-${useId()}`
const open = ref(false)
const query = ref('')
const draft = ref('')
const families = ref([])
const loading = ref(false)
const problem = ref('')
const trigger = ref(null)
const search = ref(null)
const selected = computed(() => {
  if (props.modelValue === props.defaultValue) return ''
  return props.cssValue ? firstFontFamily(props.modelValue) : props.modelValue
})
const currentLabel = computed(() => selected.value || props.defaultLabel)
const choices = computed(() => families.value.filter(family => family.length <= props.maxLength && (!props.cssValue || themeFontChoice(family))))
const matching = computed(() => choices.value.filter(family => matchesFont(family, query.value)))
const availableDraft = computed(() => draft.value === '' || matching.value.includes(draft.value))
const status = computed(() => {
  if (loading.value) return '正在读取本机字体…'
  if (problem.value) return problem.value
  if (!choices.value.length) return '未找到可用的本机字体。'
  if (!matching.value.length) return '没有匹配的字体。'
  if (selected.value && !choices.value.some(family => sameFontFamily(family, selected.value))) return '当前字体在本机不可用，显示时使用默认字体。'
  return ''
})

async function readFonts() {
  if (loading.value) return
  loading.value = true
  problem.value = ''
  try {
    families.value = await localFontFamilies()
    if (draft.value === selected.value) {
      draft.value = choices.value.find(name => sameFontFamily(name, selected.value)) || draft.value
    }
  } catch (error) {
    problem.value = ['NotAllowedError', 'SecurityError'].includes(error.name) ? '无法取得本机字体访问权限。' : '无法读取本机字体，可重试或使用系统默认字体。'
  } finally { loading.value = false }
}

function toggle() {
  if (open.value) { close(); return }
  query.value = ''
  draft.value = selected.value
  open.value = true
  void readFonts()
  void nextTick(() => search.value?.focus({ preventScroll: true }))
}

function close() {
  open.value = false
  trigger.value?.focus({ preventScroll: true })
}

function dismissOnEscape(event) {
  if (!open.value) return
  event.stopPropagation()
  event.preventDefault()
  close()
}

function apply() {
  if (!availableDraft.value || props.disabled) return
  const value = draft.value ? (props.cssValue ? fontStack(draft.value) : draft.value) : props.defaultValue
  emit('update:modelValue', value)
  close()
}

watch(() => props.disabled, disabled => { if (disabled) open.value = false })
</script>

<style scoped>
.font-picker { width: min(100%, 280px); min-width: 0; }
.font-picker button, .font-options input, .font-options select { color: var(--color-text); background: var(--color-background-light); border: 1px solid var(--color-border); border-radius: 8px; padding: 8px 10px; font: inherit; }
.font-picker button { min-height: 36px; }
.font-trigger { width: 100%; display: flex; gap: 12px; align-items: center; justify-content: space-between; text-align: left; }
.font-trigger span:first-child { min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.font-options { display: grid; gap: 8px; margin-top: 8px; }
.font-options input, .font-options select { width: 100%; min-width: 0; }
.font-options select { min-height: 105px; }
.font-options p { margin: 0; color: var(--color-text-secondary); font-size: var(--font-size-xs); }
.font-preview { overflow-wrap: anywhere; line-height: 1.6; }
.font-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 6px; }
</style>
