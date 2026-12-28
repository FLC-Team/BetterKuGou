const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vue = require('vue')
const { registerAppNotice } = require('./helpers/noticeHarness.cjs')
const { loadAnimatedSlider } = require('./helpers/animatedSliderHarness.cjs')
const { parse, compileScript } = require('@vue/compiler-sfc')

const motionVue = { ...vue,
  Transition: { setup(_props, { slots }) { return () => slots.default?.()[0] } },
  vModelCheckbox: {}, vModelRadio: {},
  vModelText: { mounted(element, binding) { element.props.value = binding.value }, beforeUpdate(element, binding) { element.props.value = binding.value } }
}
const AnimatedSelect = {
  props: ['modelValue', 'options', 'disabled', 'label'], emits: ['update:modelValue'],
  setup(props, { emit }) { return () => vue.h('select-stub', { ...props, 'onUpdate:modelValue': value => emit('update:modelValue', value) }) }
}
const flush = async () => { await new Promise(resolve => setImmediate(resolve)); await vue.nextTick() }
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no }); return { promise, resolve, reject } }
const sourceRecord = () => ({ hash: 'placeholder-song-hash', title: '测试曲目', artist: '测试歌手', selectedVersionId: 'online-1', updatedAt: 1,
  versions: [
    { id: 'online-1', source: 'online', createdAt: 1, data: { status: 200, decodeContent: '[00:01.00]原歌词' } },
    { id: 'online-2', source: 'online', createdAt: 2, data: { status: 200, decodeContent: '[00:01.00]另一版' } }
  ] })

function mount(t, options = {}) {
  const compile = (relative, globals) => {
    const filename = path.join(__dirname, '../src', relative)
    const descriptor = parse(fs.readFileSync(filename, 'utf8'), { filename }).descriptor
    const compiled = compileScript(descriptor, { id: 'lyric-library-ui-test', inlineTemplate: true, templateOptions: { compilerOptions: { hoistStatic: false } } }).content
      .replace(/^import\s*\{([^}]+)\}\s*from\s*['"]vue['"]\s*;?\s*$/gm, (_match, names) => `const { ${names.replace(/\bas\b/g, ':')} } = Vue`)
      .replace(/^import\b[^\n]*$/gm, '').replace('export default', 'return')
    return new Function(...Object.keys(globals), compiled)(...Object.values(globals))
  }
  let record = sourceRecord(), listener, unsubscribed = 0, closed = 0
  const calls = [], protection = []
  const api = {
    async list() { calls.push(['list']); return options.list ? options.list() : [{ hash: record.hash, title: record.title, artist: record.artist, versionCount: record.versions.length }] },
    async read(hash) { calls.push(['read', hash]); return options.read ? options.read(hash) : structuredClone(record) },
    async select(payload) { calls.push(['select', payload]); record.selectedVersionId = payload.versionId; return structuredClone(record) },
    async saveEdit(payload) {
      calls.push(['saveEdit', payload])
      if (options.saveEdit) return options.saveEdit(payload)
      record.versions.push({ id: 'edited-1', source: 'edited', createdAt: 3, data: { status: 200, decodeContent: payload.content } })
      record.selectedVersionId = 'edited-1'
      return structuredClone(record)
    },
    onChanged(callback) { listener = callback; return () => { unsubscribed++ } }
  }
  const AnimatedDetails = { setup(_props, { slots }) { return () => vue.h('details-stub', [slots.summary?.(), slots.default?.()]) } }
  const emptyComponent = { setup() { return () => vue.h('component-stub') } }
  const globals = { Vue: motionVue, window: { electronAPI: { lyricLibrary: options.browser ? undefined : api, telemetry: options.telemetry },
    getComputedStyle() { return { paddingTop: '0' } }, addEventListener() {}, removeEventListener() {} },
    document: { removeEventListener() {} }, logger: { warn() {}, info() {}, error() {} }, AnimatedSelect, AnimatedDetails,
    LyricLibrary: { setup() { return () => vue.h('library-stub') } } }
  let settings
  if (options.settingsViewMode) {
    const utilitySource = fs.readFileSync(path.join(__dirname, '../src/utils/objectUtils.js'), 'utf8')
      .replace(/^import[^\n]*$/gm, '').replace(/export (?=function)/g, '')
    Object.assign(globals, new Function('isReactive', 'toRaw', `${utilitySource}\nreturn { cloneDeep, mergeDeep, replaceReactive }`)(vue.isReactive, vue.toRaw))
    const defaults = () => ({
      playback: { lyricLibrary: { enabled: true }, fullscreenLyrics: false },
      download: {}, custom: {}, shortcuts: { keys: {} }, software: {},
      fullscreenLyrics: { blurEnabled: true, blurPercent: 25, position: 'right', alignment: 'center', backgroundMode: 'frosted', backgroundImage: '',
        lineAnimation: 'scroll', wheelOpening: null, wheelArcDegrees: 54, wheelPace: 'brisk', wheelSpacingPercent: 120 },
      desktopLyrics: {}, islandLyrics: {}, taskbarLyrics: {}
    })
    settings = vue.reactive(defaults())
    globals.useSettingsStore = () => ({ settings, ready: vue.ref(true), revision: vue.ref(0), defaults,
      async updateSettings(patch) {
        calls.push(['saveSettings'])
        await options.updateSettings?.(patch)
        globals.mergeDeep(settings, patch)
      },
      async importSettings() {
        calls.push(['importSettings'])
        if (options.importSettings) await options.importSettings()
        settings.playback.lyricLibrary.enabled = false
        return {}
      }
    })
    const BackgroundImageSetting = {
      props: ['modelValue'],
      emits: ['update:modelValue'],
      setup(props, { emit }) {
        return () => vue.h('background-image-stub', { value: props.modelValue, onChoose: image => emit('update:modelValue', image) })
      }
    }
    Object.assign(globals, { packageInfo: { version: '0.0.0' }, applyTheme() {}, ThemePackages: emptyComponent,
      ThemeAdjustments: emptyComponent, AppUpdates: emptyComponent, PlaylistCacheSettings: emptyComponent, MusicDownloadSettings: emptyComponent,
      LocalFontPicker: emptyComponent, NetworkProxySettings: emptyComponent,
      AudioEffectsSettings: emptyComponent, AudioOutputSettings: emptyComponent, AudioVisualizerSettings: emptyComponent,
      DesktopLyricSettings: emptyComponent, IslandLyricSettings: emptyComponent, TaskbarLyricSettings: emptyComponent, BackgroundImageSetting,
      AnimatedSlider: loadAnimatedSlider() })
    globals.LyricLibrary = compile('components/common/LyricLibrary.vue', globals)
    globals.LyricSettings = compile('components/common/LyricSettings.vue', globals)
    globals.LyricTimingControl = compile('components/player/LyricTimingControl.vue', globals)
  }
  const Component = compile(options.settingsViewMode ? 'views/SettingsView.vue'
    : `components/common/${options.settingsMode ? 'LyricSettings' : 'LyricLibrary'}.vue`, globals)
  const node = (type, text = '') => ({ type, text, props: {}, children: [], parent: null, focus() {},
    addEventListener() {}, removeEventListener() {}, getBoundingClientRect() { return { top: 0 } } })
  const renderer = vue.createRenderer({
    createElement: node, createText: value => node('text', value), createComment: () => node('comment'),
    setText: (item, text) => { item.text = text }, setElementText: (item, text) => { item.text = text; item.children = [] },
    patchProp(item, key, _previous, value) { item.props[key] = value },
    insert(item, parent, anchor) {
      if (item.parent) item.parent.children = item.parent.children.filter(child => child !== item)
      item.parent = parent
      const index = parent.children.indexOf(anchor)
      if (index < 0) parent.children.push(item)
      else parent.children.splice(index, 0, item)
    },
    remove(item) { if (item.parent) item.parent.children = item.parent.children.filter(child => child !== item) },
    parentNode: item => item.parent, nextSibling: item => item.parent?.children[item.parent.children.indexOf(item) + 1]
  })
  const root = node('root')
  const componentRef = vue.ref(null)
  const lyricTiming = vue.shallowRef(null)
  const preferences = vue.ref({ quality: 'flac', fullscreenLyrics: true, showTranslation: false, lyricLibrary: { enabled: true, autoSave: true, minMatch: 'high', autoUpdate: true }, romanization: 'off', preferSimplifiedChinese: true, segmentLyrics: false, showProfanity: false })
  const app = renderer.createApp({ render: () => vue.h(Component, {
    ref: componentRef,
    ...(options.settingsMode ? { modelValue: preferences.value, 'onUpdate:modelValue': value => { preferences.value = value } } : {}),
    ...(options.settingsViewMode ? {
      lyricTiming: lyricTiming.value,
      onChangeLyricTiming: value => calls.push(['changeLyricTiming', value]),
      onRetryLyricTiming: key => calls.push(['retryLyricTiming', key])
    } : {}),
    beforeAction: async () => { calls.push(['saveSettings']); return options.beforeAction ? options.beforeAction() : true },
    onClose: () => { closed++ }, 'onProtected-state': value => protection.push(value)
  }) })
  const notices = registerAppNotice(app)
  app.mount(root)
  let mounted = true
  const unmount = () => { if (mounted) { mounted = false; app.unmount() } }
  t.after(unmount)
  const nodes = item => [item, ...item.children.flatMap(nodes)]
  const text = item => item.text + item.children.map(text).join('')
  const find = predicate => nodes(root).find(predicate)
  return { calls, protection, preferences, settings, lyricTiming, unmount, prepareLeave: () => componentRef.value.prepareLeave(), publish: event => listener(event), closed: () => closed, unsubscribed: () => unsubscribed,
    notices, flushSettings: () => componentRef.value.flushEditableSettings(),
    text: () => text(root), button: label => find(item => item.type === 'button' && text(item).includes(label)),
    field: type => find(item => item.type === type), byId: id => find(item => item.props.id === id),
    inputFor: label => {
      const id = find(item => item.type === 'label' && text(item) === label)?.props.for
      return id ? find(item => item.type === 'input' && item.props.id === id) : undefined
    },
    lyricSettings: () => find(item => item.type === 'div' && String(item.props.class).split(' ').includes('lyric-settings')),
    async openSong() { await flush(); await find(item => item.type === 'button' && text(item).includes('测试曲目')).props.onClick(); await flush() },
    async edit(content) { find(item => item.type === 'textarea').props['onUpdate:modelValue'](content); await flush() }
  }
}

test('library reads wait for persisted settings, failed persistence stops reads and supports retry', async t => {
  let allow = false
  const ui = mount(t, { beforeAction: async () => allow })
  await flush()
  assert.deepEqual(ui.calls, [['saveSettings']])
  assert.match(ui.text(), /请先重试保存设置/)
  allow = true
  await ui.button('刷新').props.onClick()
  await flush()
  assert.deepEqual(ui.calls.slice(-2), [['saveSettings'], ['list']])
  assert.match(ui.text(), /测试曲目/)
})

test('privacy settings persist explicit consent and let the user inspect, refresh and clear queued reports', async t => {
  const report = { app_version: '1.0.1', os_arch: 'arm64', app_arch: 'x64' }
  let reports = [report], failRead = false
  const telemetry = {
    async getPending() {
      if (failRead) throw new Error('Queue unavailable')
      return reports
    },
    async clearPending() { reports = [] }
  }
  const ui = mount(t, { settingsViewMode: true, telemetry })
  ui.button('隐私与使用统计').props.onClick()
  await flush()
  assert.equal(ui.byId('privacy-section').props.hidden, false)
  const toggle = ui.byId('share-usage-statistics')
  assert.equal(toggle.props.checked, false)
  await toggle.props.onChange({ target: { checked: true } })
  assert.equal(ui.settings.software.telemetryEnabled, true)
  await ui.button('查看待发送数据').props.onClick()
  await flush()
  assert.deepEqual(JSON.parse(ui.field('pre').text), [report])
  failRead = true
  await ui.button('刷新预览').props.onClick()
  await flush()
  assert.equal(ui.field('pre'), undefined)
  assert.doesNotMatch(ui.text(), /当前没有待发送数据/)
  failRead = false
  await ui.button('重新读取待发送数据').props.onClick()
  await flush()
  await ui.button('清空待发送数据').props.onClick()
  await flush()
  assert.deepEqual(reports, [])
  assert.match(ui.text(), /当前没有待发送数据/)
  await toggle.props.onChange({ target: { checked: false } })
  assert.equal(ui.settings.software.telemetryEnabled, false)
})

test('late telemetry previews cannot restore reports after consent changes or leaving the panel', async t => {
  let response = deferred()
  const ui = mount(t, { settingsViewMode: true, telemetry: { getPending: () => response.promise, clearPending() {} } })
  ui.button('隐私与使用统计').props.onClick()
  await flush()
  const read = ui.button('查看待发送数据').props.onClick()
  ui.settings.software.telemetryEnabled = true
  await flush()
  response.resolve([{ app_version: '1.0.0' }]); await read
  assert.equal(ui.field('pre'), undefined)
  response = deferred()
  const secondRead = ui.button('查看待发送数据').props.onClick()
  ui.button('更新与备份').props.onClick()
  await flush()
  response.resolve([{ app_version: '1.0.0' }]); await secondRead
  ui.button('隐私与使用统计').props.onClick()
  await flush()
  assert.equal(ui.field('pre'), undefined)
  assert.equal(ui.button('查看待发送数据').props.disabled, false)
})

test('current song timing controls in lyric settings forward changes and retry with the confirmed version key', async t => {
  const ui = mount(t, { settingsViewMode: true })
  ui.button('歌词内容').props.onClick()
  await flush()
  assert.match(ui.text(), /当前歌曲歌词同步/)
  assert.match(ui.text(), /播放有同步歌词的歌曲后可调整/)
  const unavailableOffset = ui.inputFor('整体偏移')
  assert.equal(unavailableOffset.props.disabled, true)
  assert.doesNotMatch(ui.text(), /歌词速度/)
  assert.equal(ui.button('恢复默认').props.disabled, true)
  unavailableOffset.props.onInput({ target: { value: '150' } })
  assert.equal(ui.calls.some(([event]) => event === 'changeLyricTiming'), false)

  const snapshot = { key: 'track-a-version-1', songName: '正在播放的测试曲目', timing: { offsetMs: 100 } }
  ui.lyricTiming.value = snapshot
  await flush()
  assert.match(ui.text(), /正在播放的测试曲目/)
  const offset = ui.inputFor('整体偏移')
  assert.equal(offset.props.min, '-500')
  assert.equal(offset.props.max, '500')
  assert.equal(offset.props.step, '50')
  assert.equal(offset.props['aria-valuetext'], '提前 100 ms')
  assert.equal(offset.props.disabled, false)
  offset.props.onInput({ target: { value: '-150' } })
  assert.deepEqual(ui.calls.at(-1), ['changeLyricTiming', { key: snapshot.key, timing: { offsetMs: -150 } }])
  ui.lyricTiming.value = { ...snapshot, timing: { offsetMs: -150 } }
  await flush()
  assert.equal(offset.props['aria-valuetext'], '延后 150 ms')
  ui.button('恢复默认').props.onClick()
  assert.deepEqual(ui.calls.at(-1), ['changeLyricTiming', { key: snapshot.key, timing: { offsetMs: 0 } }])

  ui.lyricTiming.value = { ...snapshot, error: '歌词同步设置保存失败，请重试。' }
  await flush()
  await ui.button('重试').props.onClick()
  assert.deepEqual(ui.calls.at(-1), ['retryLyricTiming', snapshot.key])
  ui.lyricTiming.value = { ...snapshot, key: 'track-b-version-1' }
  await flush()
  assert.notEqual(ui.inputFor('整体偏移'), offset)
  offset.props.onInput({ target: { value: '300' } })
  assert.deepEqual(ui.calls.at(-1), ['retryLyricTiming', snapshot.key])
  assert.doesNotMatch(ui.text(), /歌词同步设置保存失败/)
})

test('dismissing a settings error still allows the next failure to offer retry and success stays silent', async t => {
  let fail = true
  const ui = mount(t, { settingsViewMode: true, updateSettings() { if (fail) throw new Error('Disk full') } })
  await flush()
  ui.byId('fullscreen-blur').props['onUpdate:modelValue'](false)
  await flush()
  assert.equal(await ui.flushSettings(), false)
  assert.equal(ui.notices.entries[0].title, '设置保存失败')
  ui.notices.api.close(ui.notices.entries[0].id)
  assert.equal(ui.notices.entries.length, 0)
  assert.equal(await ui.flushSettings(), false)
  await flush()
  assert.ok(ui.button('重试保存'))
  fail = false
  await ui.button('重试保存').props.onClick()
  await flush()
  assert.equal(ui.settings.fullscreenLyrics.blurEnabled, false)
  assert.equal(ui.notices.entries.length, 0)
})

test('fullscreen lyric options save separately from playback auto-open and retain disabled blur strength', async t => {
  const ui = mount(t, { settingsViewMode: true })
  ui.button('全屏歌词').props.onClick()
  await flush()
  assert.equal(ui.byId('fullscreen-section').props.hidden, false)
  const animation = ui.byId('fullscreen-line-animation')
  assert.deepEqual(animation.props.options.map(option => option.value), ['scroll', 'wheel'])
  assert.equal(animation.props.modelValue, 'scroll')
  assert.equal(ui.byId('fullscreen-wheel-arc'), undefined)
  assert.equal(ui.byId('fullscreen-wheel-opening'), undefined)
  assert.equal(ui.byId('fullscreen-wheel-pace'), undefined)
  assert.equal(ui.byId('fullscreen-wheel-spacing'), undefined)
  const alignment = ui.byId('fullscreen-alignment')
  assert.equal(alignment.parent.parent.props.id, 'fullscreen-section')
  assert.deepEqual(alignment.props.options.map(option => option.value), ['left', 'center', 'right'])
  assert.equal(alignment.props.modelValue, 'center')
  alignment.props['onUpdate:modelValue']('right')
  animation.props['onUpdate:modelValue']('wheel')
  await flush()
  assert.equal(ui.byId('fullscreen-alignment'), undefined)
  const arc = ui.byId('fullscreen-wheel-arc')
  assert.equal(arc.props.value, 54)
  assert.deepEqual([arc.props.min, arc.props.max, arc.props.step], ['36', '144', '6'])
  arc.props.onInput({ target: { value: '108', valueAsNumber: 108 } })
  const pace = ui.byId('fullscreen-wheel-pace')
  assert.equal(pace.props.modelValue, 'brisk')
  assert.deepEqual(pace.props.options.map(option => option.value), ['old', 'soft', 'brisk'])
  pace.props['onUpdate:modelValue']('soft')
  const spacing = ui.byId('fullscreen-wheel-spacing')
  assert.equal(spacing.props.value, 120)
  assert.deepEqual([spacing.props.min, spacing.props.max, spacing.props.step], ['100', '150', '5'])
  spacing.props.onInput({ target: { value: '135', valueAsNumber: 135 } })
  const opening = ui.byId('fullscreen-wheel-opening')
  const position = ui.byId('fullscreen-position')
  assert.deepEqual(opening.props.options.map(option => option.value), ['left', 'right'])
  assert.equal(opening.props.modelValue, 'right')
  position.props['onUpdate:modelValue']('left')
  await flush()
  assert.equal(opening.props.modelValue, 'left')
  opening.props['onUpdate:modelValue']('left')
  position.props['onUpdate:modelValue']('right')
  await flush()
  assert.equal(opening.props.modelValue, 'left')

  animation.props['onUpdate:modelValue']('scroll')
  await flush()
  assert.equal(ui.byId('fullscreen-wheel-arc'), undefined)
  assert.equal(ui.byId('fullscreen-wheel-opening'), undefined)
  assert.equal(ui.byId('fullscreen-wheel-pace'), undefined)
  assert.equal(ui.byId('fullscreen-wheel-spacing'), undefined)
  assert.equal(ui.byId('fullscreen-alignment').props.modelValue, 'right')
  animation.props['onUpdate:modelValue']('wheel')
  await flush()
  assert.equal(ui.byId('fullscreen-wheel-arc').props.value, 108)
  assert.equal(ui.byId('fullscreen-wheel-opening').props.modelValue, 'left')
  assert.equal(ui.byId('fullscreen-wheel-pace').props.modelValue, 'soft')
  assert.equal(ui.byId('fullscreen-wheel-spacing').props.value, 135)
  assert.equal(ui.byId('fullscreen-wheel-spacing').props['aria-valuetext'], '135%')

  const slider = ui.byId('fullscreen-blur-percent')
  slider.props.onInput({ target: { value: '65', valueAsNumber: 65 } })
  ui.byId('fullscreen-blur').props['onUpdate:modelValue'](false)
  ui.byId('fullscreen-background-image').props.onChoose('placeholder-managed-image')
  await flush()
  assert.equal(slider.props.disabled, true)
  assert.equal(slider.props.value, 65)
  assert.equal(await ui.flushSettings(), true)
  await flush()
  assert.equal(ui.field('notification-outlet').children.length, 0, 'saving preferences should be silent')
  assert.equal(ui.settings.playback.fullscreenLyrics, false)
  assert.deepEqual(ui.settings.fullscreenLyrics, {
    blurEnabled: false, blurPercent: 65, position: 'right', alignment: 'right', backgroundMode: 'custom', backgroundImage: 'placeholder-managed-image',
    lineAnimation: 'wheel', wheelOpening: 'left', wheelArcDegrees: 108, wheelPace: 'soft', wheelSpacingPercent: 135
  })
})

test('previewing a version does not select it until explicitly used', async t => {
  const ui = mount(t)
  await ui.openSong()
  ui.field('select-stub').props['onUpdate:modelValue']('online-2')
  await flush()
  assert.equal(ui.field('textarea').props.value, '[00:01.00]另一版')
  assert.equal(ui.calls.filter(call => call[0] === 'select').length, 0)
  await ui.button('使用此版本').props.onClick()
  await flush()
  assert.deepEqual(ui.calls.slice(-2), [['saveSettings'], ['select', { hash: 'placeholder-song-hash', versionId: 'online-2' }]])
  assert.match(ui.text(), /已切换歌词版本/)
})

test('saving creates an edited version, retains the original and deduplicates in-flight actions', async t => {
  const pending = deferred()
  const ui = mount(t, { saveEdit: () => pending.promise })
  await ui.openSong()
  await ui.edit('[00:01.00]修正歌词')
  const saving = ui.button('保存为本地版本').props.onClick()
  await flush()
  await ui.button('保存中').props.onClick()
  assert.equal(ui.calls.filter(call => call[0] === 'saveEdit').length, 1)
  assert.equal(ui.protection.at(-1), true)
  const record = sourceRecord()
  record.versions.push({ id: 'edited-1', source: 'edited', languageReset: true, data: { status: 200, decodeContent: '[00:01.00]修正歌词' } })
  record.selectedVersionId = 'edited-1'
  pending.resolve(record)
  await saving
  await flush()
  assert.equal(ui.field('select-stub').props.options.length, 3)
  assert.equal(ui.field('select-stub').props.modelValue, 'edited-1')
  assert.equal(ui.button('保存为本地版本').props.disabled, true)
  assert.equal(ui.protection.at(-1), false)
  assert.match(ui.text(), /此副本已移除原翻译和读音/)
})

test('failed save and external changes preserve edits; close requires an explicit discard', async t => {
  const ui = mount(t, { saveEdit: async () => { throw new Error('磁盘写入失败') } })
  await ui.openSong()
  await ui.edit('[00:01.00]待保存草稿')
  assert.equal(ui.prepareLeave(), false)
  await flush()
  assert.match(ui.text(), /歌词编辑尚未保存/)
  ui.publish({ hash: 'placeholder-song-hash', revision: 4 })
  await ui.button('保存为本地版本').props.onClick()
  await flush()
  assert.equal(ui.field('textarea').props.value, '[00:01.00]待保存草稿')
  assert.match(ui.text(), /磁盘写入失败/)
  assert.match(ui.text(), /请先保存或撤销当前编辑/)
  assert.equal(ui.button('刷新').props.disabled, true)
  await ui.button('关闭').props.onClick()
  await flush()
  assert.equal(ui.closed(), 0)
  await ui.button('继续编辑').props.onClick()
  await flush()
  assert.equal(ui.closed(), 0)
  await ui.button('关闭').props.onClick()
  await flush()
  await ui.button('放弃编辑并关闭').props.onClick()
  assert.equal(ui.closed(), 1)
})

test('clean records allow settings navigation and reverting edits releases the navigation guard', async t => {
  const ui = mount(t)
  await ui.openSong()
  assert.equal(ui.prepareLeave(), true)
  await ui.edit('[00:01.00]待保存内容')
  assert.equal(ui.prepareLeave(), false)
  await ui.button('撤销编辑').props.onClick()
  await flush()
  assert.equal(ui.prepareLeave(), true)
})

test('unmount releases notifications and ignores late reads', async t => {
  const pending = deferred()
  const ui = mount(t, { list: () => pending.promise })
  await flush()
  ui.unmount()
  assert.equal(ui.unsubscribed(), 1)
  pending.resolve([{ hash: 'late', title: '不应出现', versionCount: 1 }])
  await flush()
  assert.equal(ui.calls.some(call => call[0] === 'read'), false)
  assert.equal(ui.protection.at(-1), false)
})

test('lyric preferences preserve playback fields and independently update the library controls', async t => {
  const ui = mount(t, { settingsMode: true })
  await flush()
  ui.byId('lyric-translation').props.onChange({ target: { checked: true } })
  await flush()
  ui.byId('lyric-auto-save').props.onChange({ target: { checked: false } })
  await flush()
  ui.byId('lyric-romanization').props['onUpdate:modelValue']('on')
  await flush()
  assert.equal(ui.preferences.value.quality, 'flac')
  assert.equal(ui.preferences.value.fullscreenLyrics, true)
  assert.equal(ui.preferences.value.showTranslation, true)
  assert.equal(ui.preferences.value.romanization, 'on')
  assert.deepEqual(ui.preferences.value.lyricLibrary, { enabled: true, autoSave: false, minMatch: 'high', autoUpdate: true })
  assert.equal(ui.byId('lyric-min-match').props.disabled, true)
})

test('library opening is blocked by a failed settings save and desktop controls are disabled in a browser', async t => {
  const desktop = mount(t, { settingsMode: true, beforeAction: async () => false })
  await flush()
  await desktop.button('打开').props.onClick()
  await flush()
  assert.match(desktop.text(), /请先重试保存设置/)
  assert.equal(desktop.field('library-stub'), undefined)
  const browser = mount(t, { settingsMode: true, browser: true })
  await flush()
  assert.equal(browser.byId('lyric-library-enabled').props.disabled, true)
  assert.equal(browser.field('fieldset').props.disabled, true)
  assert.equal(browser.byId('lyric-translation').props.disabled, undefined)
})

test('settings import preserves unsaved lyrics and permits retry only after explicit discard', async t => {
  const ui = mount(t, { settingsViewMode: true })
  await flush()
  await ui.button('打开').props.onClick()
  await ui.openSong()
  await ui.edit('[00:01.00]导入前的未保存歌词')
  await ui.button('导入设置').props.onClick()
  await flush()
  assert.equal(ui.calls.filter(call => call[0] === 'importSettings').length, 0)
  assert.equal(ui.settings.playback.lyricLibrary.enabled, true)
  assert.equal(ui.field('textarea').props.value, '[00:01.00]导入前的未保存歌词')
  assert.match(ui.text(), /歌词编辑尚未保存/)
  await ui.button('撤销编辑').props.onClick()
  await flush()
  await ui.button('导入设置').props.onClick()
  await flush()
  assert.equal(ui.calls.filter(call => call[0] === 'importSettings').length, 1)
  assert.equal(ui.settings.playback.lyricLibrary.enabled, false)
  assert.equal(ui.field('textarea'), undefined)
})

test('settings import waits for lyric operations and does not discard a failed-save draft', async t => {
  const pending = deferred()
  const ui = mount(t, { settingsViewMode: true, saveEdit: () => pending.promise })
  await flush()
  await ui.button('打开').props.onClick()
  await ui.openSong()
  await ui.edit('[00:01.00]仍在保存的歌词')
  const saving = ui.button('保存为本地版本').props.onClick()
  await flush()
  await ui.button('导入设置').props.onClick()
  await flush()
  assert.equal(ui.calls.filter(call => call[0] === 'importSettings').length, 0)
  assert.match(ui.text(), /歌词操作尚未完成/)
  pending.reject(new Error('磁盘写入失败'))
  await saving
  await flush()
  assert.equal(ui.field('textarea').props.value, '[00:01.00]仍在保存的歌词')
  await ui.button('导入设置').props.onClick()
  assert.equal(ui.calls.filter(call => call[0] === 'importSettings').length, 0)
})

test('pending settings import retires lyric editing and a failed import restores access', async t => {
  const pending = deferred()
  const ui = mount(t, { settingsViewMode: true, importSettings: () => pending.promise })
  await flush()
  await ui.button('打开').props.onClick()
  await ui.openSong()
  const importing = ui.button('导入设置').props.onClick()
  await flush()
  assert.equal(ui.calls.filter(call => call[0] === 'importSettings').length, 1)
  assert.equal(ui.lyricSettings().props.inert, true)
  pending.reject(new Error('导入文件无效'))
  await importing
  await flush()
  assert.equal(ui.lyricSettings().props.inert, false)
  assert.equal(ui.settings.playback.lyricLibrary.enabled, true)
  assert.equal(ui.field('textarea').props.value, '[00:01.00]原歌词')
  assert.match(ui.text(), /导入失败，原设置已保留/)
})
