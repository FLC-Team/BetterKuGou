const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const vue = require('vue')
const { compileScript, parse } = require('@vue/compiler-sfc')

const filename = path.join(__dirname, '../src/components/common/NetworkProxySettings.vue')
const { descriptor } = parse(fs.readFileSync(filename, 'utf8'), { filename })
const compiled = compileScript(descriptor, { id: 'network-proxy-settings-test', inlineTemplate: true,
  templateOptions: { compilerOptions: { hoistStatic: false } } }).content
  .replace(/^import\s*\{([^}]+)\}\s*from\s*['"]vue['"]\s*;?\s*$/gm,
    (_match, names) => `const { ${names.replace(/\bas\b/g, ':')} } = Vue`)
  .replace('export default', 'return')
const loadComponent = new Function('Vue', 'window', compiled)
const flush = () => new Promise(resolve => setImmediate(resolve))

function deferred() {
  let resolve
  let reject
  const promise = new Promise((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

/** Render the actual template, including the native input's Vue v-model directive. */
function mountSettings(t, { active = true, browser = false, mode = 'auto', server = '', snapshot, refresh, save } = {}) {
  const calls = []
  const committed = { mode, server }
  const draft = vue.reactive({ mode, server })
  const panelActive = vue.ref(active)
  const api = {
    async getState() { calls.push(['snapshot']); return snapshot ? snapshot() : { music: 'direct', updates: 'direct' } },
    async refresh(detect) {
      calls.push(['refresh', detect, { ...committed }])
      return refresh ? refresh(detect) : { music: 'direct', updates: 'direct' }
    }
  }
  const component = loadComponent(vue, { electronAPI: { networkProxy: browser ? undefined : api } })
  const documentStub = { activeElement: null }
  const savedDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  Object.defineProperty(globalThis, 'document', { configurable: true, value: documentStub })

  function node(type, text = '') {
    const listeners = new Map()
    return vue.markRaw({ type, text, children: [], props: {}, parent: null, listeners,
      addEventListener(name, callback) {
        listeners.set(name, [...(listeners.get(name) || []), callback])
      },
      focus() { documentStub.activeElement = this }
    })
  }
  const renderer = vue.createRenderer({
    createElement: node, createText: value => node('text', value), createComment: () => node('comment'),
    setText(item, value) { item.text = value },
    setElementText(item, value) { item.text = value; item.children = [] },
    patchProp(item, key, _previous, value) {
      item.props[key] = value
      if (key === 'value') item.value = value
    },
    insert(item, parent, anchor) {
      if (item.parent) item.parent.children.splice(item.parent.children.indexOf(item), 1)
      item.parent = parent
      const index = anchor ? parent.children.indexOf(anchor) : parent.children.length
      parent.children.splice(index, 0, item)
    },
    remove(item) {
      if (item.parent) item.parent.children.splice(item.parent.children.indexOf(item), 1)
      item.parent = null
    },
    parentNode: item => item.parent,
    nextSibling: item => item.parent?.children[item.parent.children.indexOf(item) + 1] || null
  })
  const root = node('root')
  const app = renderer.createApp({ render: () => vue.h(component, {
    modelValue: draft, active: panelActive.value,
    'onUpdate:modelValue': value => { calls.push(['draft', { ...value }]); Object.assign(draft, value) },
    beforeAction: async () => {
      const next = { ...draft }
      calls.push(['save', next])
      const saved = save ? await save(next) : true
      if (saved) Object.assign(committed, next)
      return saved
    }
  }) })
  t.after(() => {
    app.unmount()
    if (savedDocument) Object.defineProperty(globalThis, 'document', savedDocument)
    else delete globalThis.document
  })
  app.mount(root)
  const nodes = item => [item, ...item.children.flatMap(nodes)]
  const text = item => String(item.text || '') + item.children.map(text).join('')
  const byId = id => nodes(root).find(item => item.props.id === id)
  const button = label => nodes(root).find(item => item.type === 'button' && text(item) === label)
  const form = () => nodes(root).find(item => item.type === 'form')
  const fieldset = () => nodes(root).find(item => item.type === 'fieldset')

  return { calls, draft, panelActive, byId, button, form, fieldset, text: () => text(root),
    focused: () => documentStub.activeElement,
    routes: () => nodes(root).filter(item => item.type === 'dt').map(item => [text(item), text(item.parent.children.find(child => child.type === 'dd'))]),
    choose(value) {
      assert.equal(fieldset().props.disabled, false)
      return byId(`network-proxy-${value}`).props.onChange()
    },
    input(address) {
      const input = byId('network-proxy-server')
      input.value = address
      for (const listener of input.listeners.get('input')) listener({ target: input })
      input.props.onInput({ target: input })
    },
    submit() { return form().props.onSubmit({ preventDefault() {} }) },
    click(label) {
      const control = button(label)
      assert.ok(control, `button '${label}' exists`)
      assert.equal(control.props.disabled, false)
      return control.props.onClick()
    }
  }
}

test('the status panel reads each time it opens and ignores a late snapshot from an earlier visit', async t => {
  const oldRead = deferred()
  let reads = 0
  const ui = mountSettings(t, { active: false, snapshot: () => ++reads === 1 ? oldRead.promise : {
    music: 'system', updates: 'system', directCountry: 'JP', proxyCountry: 'CN',
    musicProxyCountry: 'CN', updatesProxyCountry: 'US'
  } })
  await flush()
  assert.deepEqual(ui.calls, [])
  ui.panelActive.value = true
  await flush()
  assert.deepEqual(ui.calls, [['snapshot']])
  ui.panelActive.value = false
  await flush()
  ui.panelActive.value = true
  await flush()
  assert.deepEqual(ui.calls, [['snapshot'], ['snapshot']])
  assert.deepEqual(ui.routes(), [['酷狗服务与媒体', '系统代理出口 中国大陆'], ['应用更新', '系统代理出口 美国']])
  oldRead.resolve({ music: 'direct', updates: 'direct', directCountry: 'JP' })
  await flush()
  assert.deepEqual(ui.routes(), [['酷狗服务与媒体', '系统代理出口 中国大陆'], ['应用更新', '系统代理出口 美国']])
})

test('custom addresses stay in draft, validate in place, and apply only after the parent save', async t => {
  const persistence = deferred()
  const ui = mountSettings(t, { mode: 'system', save: () => persistence.promise,
    refresh: detect => ({ music: 'custom', updates: 'custom',
      ...(detect && { proxyConnection: 'reachable', proxyCountry: 'JP' }) }) })
  await flush()
  await ui.choose('custom')
  await flush()
  assert.deepEqual(ui.calls, [['snapshot']])
  assert.equal(ui.form().props.novalidate, '')
  assert.equal(ui.button('测试代理连接').props.disabled, true)

  ui.input('https://username@localhost:8790/')
  await flush()
  await ui.submit()
  await flush()
  assert.match(ui.text(), /请输入有效的代理地址/)
  assert.equal(ui.byId('network-proxy-server').props['aria-invalid'], true)
  assert.equal(ui.focused(), ui.byId('network-proxy-server'))
  assert.deepEqual(ui.calls, [['snapshot']])

  ui.input('  HTTPS://proxy.example.org:8790/  ')
  await flush()
  const apply = ui.submit()
  await flush()
  const expected = { mode: 'custom', server: 'https://proxy.example.org:8790' }
  assert.deepEqual(ui.calls, [['snapshot'], ['draft', expected], ['save', expected]])
  assert.match(ui.text(), /正在应用代理设置/)
  assert.equal(ui.byId('network-proxy-server').props.disabled, true)

  persistence.resolve(true)
  await apply
  await flush()
  assert.deepEqual(ui.calls.at(-1), ['refresh', false, expected])
  assert.equal(ui.button('应用代理').props.disabled, true)
  assert.equal(ui.button('测试代理连接').props.disabled, false)
  assert.deepEqual(ui.routes(), [['酷狗服务与媒体', '自定义代理'], ['应用更新', '自定义代理']])
  assert.doesNotMatch(ui.text(), /代理可以访问/)
  await ui.click('测试代理连接')
  await flush()
  assert.deepEqual(ui.calls.at(-1), ['refresh', true, expected])
  assert.deepEqual(ui.routes(), [['酷狗服务与媒体', '自定义代理出口 日本'], ['应用更新', '自定义代理出口 日本']])
  assert.match(ui.text(), /代理可以访问出口检测服务/)

  ui.draft.server = 'http://proxy.example.org:8890'
  await flush()
  assert.equal(ui.byId('network-proxy-server').value, ui.draft.server)
  ui.draft.mode = 'direct'
  await flush()
  assert.equal(ui.form(), undefined)
  assert.equal(ui.byId('network-proxy-direct').props.checked, true)
})

test('manual application failures can retry and detection reports its own pending and error states', async t => {
  const routeCheck = deferred()
  let allowSave = false
  let detections = 0
  const ui = mountSettings(t, { save: () => allowSave,
    refresh: detect => detect && ++detections === 1 ? routeCheck.promise : { music: 'direct', updates: 'direct' } })
  await flush()
  await ui.choose('direct')
  await flush()
  const expected = { mode: 'direct', server: '' }
  assert.deepEqual(ui.calls, [['snapshot'], ['draft', expected], ['save', expected]])
  assert.match(ui.text(), /代理设置保存失败/)
  allowSave = true
  await ui.click('重试应用')
  await flush()
  assert.deepEqual(ui.calls.at(-1), ['refresh', false, expected])
  assert.doesNotMatch(ui.text(), /代理设置保存失败/)

  const check = ui.click('检测线路')
  await flush()
  assert.deepEqual(ui.calls.at(-1), ['refresh', true, expected])
  assert.match(ui.text(), /正在检测线路/)
  assert.equal(ui.button('检测中…').props.disabled, true)
  assert.equal(ui.fieldset().props.disabled, true)
  routeCheck.reject(new Error('fixture connection failed'))
  await check
  await flush()
  assert.match(ui.text(), /线路检测失败，请重试/)
  assert.equal(ui.button('重试应用'), undefined)
  await ui.click('检测线路')
  await flush()
  assert.doesNotMatch(ui.text(), /线路检测失败/)
  assert.match(ui.text(), /线路状态已更新/)
  assert.equal(ui.fieldset().props.disabled, false)
})

test('unsupported system proxy feedback survives IPC without exposing arbitrary error text', async t => {
  const warning = '当前系统代理线路不支持酷狗服务与媒体，请启用 HTTP/HTTPS 代理，或选择直连、自定义代理。'
  let attempt = 0
  const ui = mountSettings(t, { mode: 'system',
    snapshot() { throw new Error('IPC wrapper: ' + warning) },
    refresh() {
      if (++attempt === 1) throw Object.assign(new Error('private detail'), { code: 'UNSUPPORTED_MUSIC_PROXY' })
      throw new Error('private detail')
    } })
  await flush()
  assert.ok(ui.text().includes(warning))
  assert.doesNotMatch(ui.text(), /IPC wrapper/)
  await ui.click('检测线路')
  await flush()
  assert.ok(ui.text().includes(warning))
  assert.doesNotMatch(ui.text(), /private detail/)
  await ui.click('检测线路')
  await flush()
  assert.match(ui.text(), /线路检测失败，请重试/)
  assert.doesNotMatch(ui.text(), /private detail|不支持酷狗服务/)
})

test('browser preview explains why desktop proxy controls are disabled', async t => {
  const ui = mountSettings(t, { browser: true, mode: 'custom', server: 'http://localhost:8790' })
  await flush()
  assert.equal(ui.fieldset().props.disabled, true)
  assert.equal(ui.form(), undefined)
  assert.deepEqual(ui.calls, [])
  assert.match(ui.text(), /请在 BetterKuGou 桌面客户端修改代理设置/)
})
