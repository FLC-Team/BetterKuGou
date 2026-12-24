<template>
  <div class="setting-item">
    <div class="setting-info">
      <label class="setting-label" for="audio-output-device">音频输出设备</label>
      <p id="audio-output-status" class="setting-desc" role="status">{{ status }}</p>
    </div>
    <AnimatedSelect id="audio-output-device" class="setting-select" :model-value="preference.deviceId"
      label="音频输出设备" :options="sharedOptions" :busy="output?.busy" :disabled="disabled"
      aria-describedby="audio-output-status" @update:model-value="edit({ deviceId: $event })" />
  </div>
  <div v-if="output?.canDiscover" class="setting-item">
    <button type="button" class="outline-btn" :disabled="disabled || discovering" :aria-busy="discovering" @click="discover">
      {{ discovering ? '正在查找设备…' : '选择其他输出设备' }}
    </button>
  </div>
  <div v-if="output?.error" class="setting-item">
    <button type="button" class="outline-btn" :disabled="disabled || output.busy" @click="retry">重新检测输出设备</button>
  </div>
  <template v-if="output?.exclusiveSupported">
    <div class="setting-item">
      <div class="setting-info">
        <label class="setting-label" for="audio-output-exclusive">独占输出（WASAPI）</label>
        <p id="audio-output-exclusive-desc" class="setting-desc">播放时独占所选设备，其他应用暂时无法使用该设备。</p>
      </div>
      <label class="setting-switch">
        <input id="audio-output-exclusive" type="checkbox" :checked="preference.exclusive" :disabled="disabled"
          aria-describedby="audio-output-exclusive-desc" @change="edit({ exclusive: $event.target.checked })">
        <span class="slider"></span>
      </label>
    </div>
    <div v-if="preference.exclusive" class="setting-item">
      <div class="setting-info"><label class="setting-label" for="audio-output-exclusive-device">独占设备</label></div>
      <AnimatedSelect id="audio-output-exclusive-device" class="setting-select" :model-value="preference.exclusiveDeviceId"
        label="独占设备" :options="exclusiveOptions" :disabled="disabled"
        @update:model-value="edit({ exclusiveDeviceId: $event })" />
    </div>
  </template>
  <AppNotice :message="discoveryError" type="error" title="音频输出设备" />
</template>

<script setup>
import { computed, shallowRef, ref, watch } from 'vue'
import AnimatedSelect from './AnimatedSelect.vue'
import { audioOutput } from '../../utils/audioOutput.js'
import { logger } from '../../utils/logger.js'

const props = defineProps({ modelValue: Object, active: Boolean, disabled: Boolean })
const emit = defineEmits(['update:modelValue'])
const output = shallowRef(null)
const discovering = ref(false)
const discoveryError = ref('')
const defaultOption = { value: '', label: '跟随系统' }
const preference = computed(() => props.modelValue || { deviceId: '', exclusiveDeviceId: '', exclusive: false })

function optionsFor(devices, selected) {
  const options = devices?.map(({ id, label }) => ({ value: id, label })) || [defaultOption]
  if (selected && !options.some(item => item.value === selected)) options.push({ value: selected, label: '上次选择的设备（未连接）' })
  return options
}

const sharedOptions = computed(() => optionsFor(output.value?.devices, preference.value.deviceId))
const exclusiveOptions = computed(() => optionsFor(output.value?.nativeDevices, preference.value.exclusiveDeviceId))
const status = computed(() => {
  const current = output.value
  if (!current?.bound) return '开始播放后应用所选设备'
  if (current?.busy) return '正在切换音频输出…'
  if (current?.mode === 'unavailable') return '音频输出不可用'
  const exclusive = current?.mode === 'exclusive'
  const devices = exclusive ? exclusiveOptions.value : sharedOptions.value
  const device = devices.find(item => item.value === (current?.outputId || ''))
  return `当前${exclusive ? '独占' : '共享'}输出 · ${device?.label || '已选设备'}`
})

function edit(patch) { emit('update:modelValue', { ...preference.value, ...patch }) }
async function retry() {
  await audioOutput.refresh({ route: false })
  await audioOutput.apply()
}

watch(() => props.active, (active, prior, cleanup) => {
  if (active) cleanup(audioOutput.subscribe(snapshot => { output.value = snapshot }))
}, { immediate: true })

/** The speaker picker runs directly from the click so Chromium retains user activation. */
async function discover() {
  discovering.value = true
  discoveryError.value = ''
  try { edit({ deviceId: await audioOutput.discover() }) } catch (error) {
    if (error?.name !== 'NotAllowedError') {
      logger.warn('AudioOutputSettings', '选择更多输出设备失败', { name: error?.name, code: error?.code })
      discoveryError.value = '无法选择其他输出设备，请检查设备连接后重试。'
    }
  } finally { discovering.value = false }
}
</script>
