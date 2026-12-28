const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const vue = require('vue')
const { parse, compileTemplate } = require('@vue/compiler-sfc')
const { loadSongTitle } = require('./helpers/songTitleHarness.cjs')

function deferred() {
  let resolve
  let reject
  const promise = new Promise((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

function page(songs, count = songs.length) {
  return { status: 1, data: { songs, count } }
}

function loadFavorites({ props = {}, api = {}, cache = {}, reactiveView = false, desktopCache = false } = {}) {
  const storage = new Map(Object.entries({ kugou_userid: 'account-a', kugou_token: 'example-token-a', ...cache }))
  const writes = []
  const emitted = []
  const calls = { directory: [], tracks: [] }
  const timers = new Map()
  let timerId = 0
  const menuManager = {
    active: null,
    closeActiveMenu() { this.active?.(); this.active = null },
    registerMenu(callback) { this.active = callback },
    unregisterMenu(callback) { if (this.active === callback) this.active = null }
  }
  const logger = { trace() {}, info() {}, warn() {}, error() {} }
  const metadata = vm.createContext({})
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/utils/songMetadata.js'), 'utf8').replace(/^export /gm, ''), metadata)
  const librarySource = fs.readFileSync(path.join(__dirname, '../src/utils/libraryMetadata.js'), 'utf8')
    .replace(/^import\b[^\n]+$/gm, '').replace(/^export /gm, '')
  const findQueueSongIndex = vm.runInContext(`${librarySource}\nfindQueueSongIndex`, vm.createContext({}))
  const source = fs.readFileSync(path.join(__dirname, '../src/views/logic/FavoriteView.js'), 'utf8')
    .replace(/^import\b[^\n]+$/gm, '')
    .replace('export default', 'module.exports =')
  const sandbox = vm.createContext({ listMotion: {}, setListMotionActive() {}, contentSize: {}, freezeGridLeave() {}, clearGridLeave() {}, setContentSizeActive() {},
    module: { exports: {} }, AbortController,
    ContextMenu: {},
    WindowedList: {},
    ArtworkCover: {}, LibraryActions: {}, PlaylistOverview: {},
    SongBadges: {}, SongTitle: {},
    ArtistLinks: {},
    getSongArtists: metadata.getSongArtists,
    filterSongs: metadata.filterSongs,
    getSongSearchKeyword: metadata.getSongSearchKeyword,
    findQueueSongIndex,
    nextplayIcon: 'nextplay.svg',
    contextMenuManager: menuManager,
    logger,
    window: desktopCache ? { electronAPI: { playlistCache: {} } } : undefined,
    callPlaylistCache: (...args) => api.callPlaylistCache?.(...args) ?? Promise.resolve(null),
    localStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem(key, value) { storage.set(key, String(value)); writes.push(['set', key]) },
      removeItem(key) { storage.delete(key); writes.push(['remove', key]) }
    },
    getUserPlaylists(...args) {
      calls.directory.push(args)
      return api.getUserPlaylists?.(...args) ?? Promise.resolve({ status: 1, data: { info: [{ name: '我喜欢的音乐', global_collection_id: 10 }] } })
    },
    getPlaylistTracks(...args) {
      calls.tracks.push(args)
      return api.getPlaylistTracks?.(...args) ?? Promise.resolve(page([{ hash: 'song-a', name: '示例歌曲' }]))
    },
    getAllPlaylistTracks(...args) {
      calls.tracks.push(args)
      return api.getAllPlaylistTracks?.(...args) ?? Promise.resolve([{ hash: 'song-a' }])
    },
    setTimeout(callback, delay) { const id = ++timerId; timers.set(id, { callback, delay }); return id },
    clearTimeout(id) { timers.delete(id) }
  })
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/utils/songSelectionPress.js'), 'utf8').replace(/^export /gm, ''), sandbox)
  vm.runInContext(source, sandbox)
  const options = sandbox.module.exports
  const values = {
    ...options.data(),
    currentSong: null,
    playlistId: null,
    playlistName: '',
    userPlaylists: null,
    playlistsLoaded: true,
    settings: { playback: {} },
    ...props,
    $emit: (...args) => emitted.push(args),
    $nextTick: callback => Promise.resolve().then(callback)
  }
  const view = reactiveView ? vue.reactive(values) : values
  for (const [name, method] of Object.entries(options.methods)) view[name] = method.bind(view)
  for (const [name, getter] of Object.entries(options.computed)) Object.defineProperty(view, name, { get: () => getter.call(view) })
  const stopRevisionWatch = !reactiveView ? () => {} : options.watch.playlistRevision
    ? vue.watch(() => view.playlistRevision, options.watch.playlistRevision.bind(view))
    : vue.watch(() => view.musicLibrary.state.playlistRevisions,
      options.watch['musicLibrary.state.playlistRevisions'].handler.bind(view), { deep: true })
  return {
    view, storage, writes, emitted, calls, timers, menuManager, options,
    activate() { options.activated.call(view); return view.loadPromise || Promise.resolve() },
    deactivate() { options.deactivated.call(view) },
    unmount() { stopRevisionWatch(); options.beforeUnmount.call(view) },
    ready(playlists) {
      view.userPlaylists = playlists
      view.playlistsLoaded = true
      options.watch.playlistsLoaded.call(view, true)
      return view.loadPromise
    }
  }
}

/** Render production controls and event methods while isolating layout and remote data loading. */
function mountFavoriteActions(t, ordinaryPlaylist) {
  const songs = Array.from({ length: 3 }, (_, index) => ({ hash: `fixture-${index}`, name: `Fixture song ${index}`,
    index: index + 1, fileid: index + 10 }))
  const refreshes = []
  const songJumps = []
  const library = { canWrite: true, state: { loaded: true, favorites: songs, favoriteCandidates: [],
    resource: { id: 23, listId: 23 }, playlistRevisions: {} },
    isFavorite: () => true,
    async refreshFavorites(options) { refreshes.push(options) }
  }
  const f = loadFavorites({ api: { getAllPlaylistTracks: async () => songs } })
  const filename = path.join(__dirname, '../src/views/FavoriteView.vue')
  const { descriptor } = parse(fs.readFileSync(filename, 'utf8'), { filename })
  const template = compileTemplate({ source: descriptor.template.content, filename, id: 'favorite-actions',
    compilerOptions: { mode: 'function', hoistStatic: false } })
  assert.deepEqual(template.errors, [])
  const leaf = { render: () => vue.h('span') }
  const contextMenu = { props: ['visible', 'items'], render() {
    return this.visible ? vue.h('div', (this.items || []).filter(item => item.label).map(item =>
      vue.h('button', { onClick: item.action }, item.label))) : null
  } }
  const windowedList = { props: ['items'], methods: { scrollToIndex: (...args) => songJumps.push(args) }, render() { return vue.h('div', [this.$slots.header?.(),
    ...(this.items || []).flatMap((item, index) => this.$slots.default?.({ item, index }) || [])]) } }
  const render = new Function('Vue', template.code)({ ...vue, vModelText: {}, vModelCheckbox: {},
    Transition: { setup(_props, { slots }) { return () => slots.default?.()[0] } } })
  const viewport = new EventTarget()
  const node = (type, text = '') => {
    const events = new EventTarget()
    return { type, text, props: {}, children: [], parent: null, focus() {}, closest: () => null, querySelector: () => null,
      get isConnected() { return !!this.parent }, ownerDocument: { defaultView: viewport },
      addEventListener: events.addEventListener.bind(events) }
  }
  const renderer = vue.createRenderer({
    createElement: type => node(type), createText: text => node('text', text), createComment: text => node('comment', text),
    setText: (item, text) => { item.text = text },
    setElementText: (item, text) => { item.text = text; item.children = [] },
    patchProp: (item, key, _old, value) => { item.props[key] = value },
    insert(item, parent, anchor) {
      if (item.parent) item.parent.children.splice(item.parent.children.indexOf(item), 1)
      item.parent = parent
      const index = anchor ? parent.children.indexOf(anchor) : -1
      parent.children.splice(index < 0 ? parent.children.length : index, 0, item)
    },
    remove(item) { if (item.parent) item.parent.children.splice(item.parent.children.indexOf(item), 1); item.parent = null },
    parentNode: item => item.parent,
    nextSibling: item => item.parent?.children[item.parent.children.indexOf(item) + 1] || null
  })
  const emitted = []
  const Page = {
    components: { ...f.options.components, ContextMenu: contextMenu, WindowedList: windowedList,
      ArtworkCover: leaf, SongBadges: leaf, SongTitle: loadSongTitle(), ArtistLinks: leaf, LibraryActions: leaf, PlaylistOverview: leaf },
    directives: f.options.directives, methods: f.options.methods, computed: f.options.computed, emits: f.options.emits,
    watch: Object.fromEntries(['favoriteList', 'searchQuery', 'sortOrder'].map(key => [key, f.options.watch[key]])),
    data: () => ({ ...f.options.data(), favoriteList: songs, currentSong: null, musicLibrary: library,
      playlistId: ordinaryPlaylist ? 23 : null, playlistName: 'Fixture playlist', userPlaylists: [], playlistsLoaded: true,
      playlistResource: ordinaryPlaylist ? { id: 23, listId: 23, source: 'owned', isOwned: true } : null,
      settings: { playback: {} } }),
    render
  }
  const listeners = Object.fromEntries(f.options.emits.map(event => [
    `on${event[0].toUpperCase()}${event.slice(1).replace(/-([a-z])/g, (_match, letter) => letter.toUpperCase())}`,
    (...args) => emitted.push([event, ...args])
  ]))
  const root = node('root')
  const componentRef = vue.ref(null)
  const app = renderer.createApp({ render: () => vue.h(Page, { ...listeners, ref: componentRef }) })
  app.component('AppNotice', leaf)
  app.mount(root)
  t.after(() => app.unmount())
  const allNodes = item => [item, ...item.children.flatMap(allNodes)]
  const nodeText = item => item.type === 'comment' ? '' : item.text + item.children.map(nodeText).join('')
  return { ...f, root, emitted, refreshes, songJumps, instance: componentRef.value,
    rows: () => allNodes(root).filter(item => String(item.props.class || '').split(' ').includes('song-item')),
    buttons: () => allNodes(root).filter(item => item.type === 'button'),
    checkboxes: () => allNodes(root).filter(item => item.type === 'input' && item.props.type === 'checkbox'), nodeText }
}

test('playlist scroll actions follow the visible confirmed song and the page scroll position', async t => {
  const f = mountFavoriteActions(t, true)
  const { instance } = f
  const button = label => f.buttons().find(element => element.props['aria-label'] === label)
  assert.equal(button('定位当前歌曲'), undefined)
  assert.equal(button('返回顶部'), undefined)

  const duplicate = { ...instance.favoriteList[0], index: 4, fileid: 40 }
  instance.favoriteList = [...instance.favoriteList, duplicate]
  instance.currentSong = instance.favoriteList[3]
  await vue.nextTick()
  assert.deepEqual(f.rows().map(row => row.props['aria-current']), [undefined, undefined, undefined, 'true'])
  instance.sortOrder = 'desc'
  await vue.nextTick()
  button('定位当前歌曲').props.onClick({ detail: 0 })
  assert.equal(f.songJumps[0][0], 0)
  assert.equal(f.songJumps[0][1].focus, true)
  instance.searchQuery = 'Fixture song 1'
  await vue.nextTick()
  assert.equal(button('定位当前歌曲'), undefined)

  const page = instance.$el
  page.scrollTop = 601
  page.props.onScrollPassive()
  await vue.nextTick()
  instance.searchQuery = ''
  await vue.nextTick()
  for (const [label, icon] of [['返回顶部', 'back-to-top'], ['定位当前歌曲', 'locate-song']]) {
    const control = button(label)
    assert.equal(control.props.title, label)
    assert.equal(f.nodeText(control), '')
    assert.ok(control.children.some(child => child.props['aria-hidden'] === 'true' && child.props.class.split(' ').includes(icon)))
  }
  const scrolls = []
  page.scrollTo = options => { scrolls.push(options); page.scrollTop = 0; page.props.onScrollPassive() }
  page.ownerDocument.defaultView.matchMedia = () => ({ matches: true })
  let headingFocused = false
  instance.$refs.playlistHeading.focus = () => { headingFocused = true }
  button('返回顶部').props.onClick({ detail: 0 })
  assert.equal(scrolls[0].top, 0)
  assert.equal(scrolls[0].behavior, 'instant')
  assert.equal(headingFocused, true)
  await vue.nextTick()
  assert.equal(button('返回顶部'), undefined)
})

/** Deliver the press to the rendered row and the subsequent events to its window. */
function pressFavoriteRow(f, index, pointer = {}) {
  const row = f.rows()[index]
  const viewport = row.ownerDocument.defaultView
  const event = { type: 'pointerdown', currentTarget: row, target: row, isPrimary: true, button: 0, pointerId: 1,
    pointerType: 'mouse', clientX: 120, clientY: 150, preventDefault() {}, ...pointer }
  if (event.type === 'keydown') row.props.onKeydown(event)
  else row.props.onPointerdown(event)
  return {
    wait() {
      for (const [id, timer] of [...f.timers]) {
        f.timers.delete(id)
        timer.callback()
      }
    },
    send(type, props = {}) {
      return viewport.dispatchEvent(Object.assign(new Event(type, { cancelable: true }),
        { pointerId: event.pointerId, clientX: event.clientX, clientY: event.clientY, ...props }))
    }
  }
}

async function holdFavoriteRow(f, index) {
  const press = pressFavoriteRow(f, index)
  press.wait()
  press.send('pointerup')
  await vue.nextTick()
}

for (const ordinaryPlaylist of [false, true]) test(`collection actions omit bulk shortcuts while keeping playback, refresh and chosen downloads (playlist: ${ordinaryPlaylist})`, async t => {
  const f = mountFavoriteActions(t, ordinaryPlaylist)
  const button = label => f.buttons().find(item => f.nodeText(item).trim() === label)
  assert.equal(button('下载歌单'), undefined)
  assert.equal(button('清空收藏'), undefined)
  assert.equal(f.instance.clearAll, undefined)
  assert.deepEqual(f.emitted, [], 'rendering a collection must not trigger downloads or mutations')

  button('播放全部').props.onClick()
  assert.deepEqual(f.emitted.filter(event => event[0] === 'play-all').map(event => event[1].length), [3])
  await button('刷新歌单').props.onClick()
  await vue.nextTick()
  assert.equal(ordinaryPlaylist ? f.calls.tracks.length : f.refreshes.length, 1)
  if (!ordinaryPlaylist) assert.equal(f.refreshes[0].retryDirectory, true)

  assert.equal(button('下载所选'), undefined, 'no download shortcut is shown before explicit selection')
  assert.equal(f.checkboxes().length, 0, 'ordinary browsing shows song indices without checkboxes')
  assert.equal(button('批量操作'), undefined)
  await holdFavoriteRow(f, 0)
  assert.equal(f.checkboxes().length, 4, 'explicit batch mode shows select-all and each visible song')
  assert.equal(f.checkboxes()[1].props.checked, true, 'the held song starts checked')
  f.checkboxes()[3].props.onChange({ target: { checked: true } })
  await vue.nextTick()
  button('下载所选').props.onClick()
  const selected = f.emitted.find(event => event[0] === 'download')[1]
  assert.equal(selected.length, 2)
  assert.deepEqual(Array.from(selected, song => song.hash), ['fixture-0', 'fixture-2'])

  f.instance.currentContextSong = f.instance.favoriteList[1]
  f.instance.contextMenuVisible = true
  await vue.nextTick()
  const singleDownload = button('下载歌曲') || button('下载')
  assert.ok(singleDownload, 'the existing per-song context menu still offers downloading')
  singleDownload.props.onClick()
  const downloads = f.emitted.filter(event => event[0] === 'download')
  assert.equal(downloads.length, 2)
  assert.equal(downloads[1][1].hash, 'fixture-1')
  assert.equal(Array.isArray(downloads[1][1]), false)
  assert.equal(button('下载歌单'), undefined)
  assert.equal(button('清空收藏'), undefined)
  button('完成').props.onClick()
  await vue.nextTick()
  assert.equal(f.checkboxes().length, 0)
  assert.equal(f.instance.selectedSongs.length, 0)
})

test('short clicks, scrolling, cancelled pointers and right clicks leave playlist rows in browsing mode', async t => {
  const f = mountFavoriteActions(t, true)
  for (const [options, cancelledBy, position] of [
    [{}, 'pointerup'],
    [{ pointerType: 'touch' }, 'pointermove', { clientY: 185 }],
    [{ pointerType: 'touch' }, 'pointercancel'],
    [{ button: 2 }],
    [{ isPrimary: false }]
  ]) {
    const press = pressFavoriteRow(f, 1, options)
    if (cancelledBy) press.send(cancelledBy, position)
    press.wait()
    await vue.nextTick()
    assert.equal(f.instance.selectionMode, false)
    assert.equal(f.checkboxes().length, 0)
    assert.deepEqual(f.emitted, [])
  }
  const touch = pressFavoriteRow(f, 2, { pointerType: 'touch' })
  touch.wait()
  touch.send('pointerup')
  assert.equal(touch.send('click'), false, 'touch release cannot also activate the row or title')
  await vue.nextTick()
  assert.equal(f.checkboxes()[3].props.checked, true)
  const otherRow = f.rows()[1]
  const rowEvent = { target: otherRow, type: 'click', detail: 1, preventDefault() {}, stopPropagation() {} }
  otherRow.props.onClickCapture(rowEvent)
  otherRow.props.onDblclickCapture({ ...rowEvent, type: 'dblclick', detail: 2 })
  await vue.nextTick()
  assert.deepEqual(Array.from(f.instance.selectedSongs, song => song.hash), ['fixture-1', 'fixture-2'])
})

test('holding Space on a playlist title selects it once while tapping Space keeps its regular activation', async t => {
  const f = mountFavoriteActions(t, false)
  const title = f.buttons().find(item => item.props.class === 'song-name')
  const keydown = { type: 'keydown', key: ' ', target: title }
  const tap = pressFavoriteRow(f, 0, keydown)
  assert.equal(tap.send('keyup', { key: ' ' }), true)
  tap.wait()
  assert.equal(f.instance.selectionMode, false)
  title.props.onClick({ detail: 0, stopPropagation() {} })
  assert.equal(f.emitted.at(-1)[0], 'search')
  const held = pressFavoriteRow(f, 0, keydown)
  held.wait()
  assert.equal(held.send('keyup', { key: ' ' }), false)
  await vue.nextTick()
  assert.equal(f.checkboxes()[1].props.checked, true)
  assert.equal(f.emitted.length, 1)
})

test('favorite batch selections cannot leak across searches, reordered results or replaced rows', async t => {
  const f = mountFavoriteActions(t, false)
  const view = f.instance
  const selectFirst = async () => {
    await holdFavoriteRow(f, 0)
    await vue.nextTick()
    assert.equal(view.selectedSongs.length, 1)
  }
  await selectFirst()
  const staleCheckbox = f.checkboxes()[1]
  view.searchQuery = 'Fixture song 2'
  assert.equal(view.selectionMode, false)
  staleCheckbox.props.onChange({ target: { checked: true } })
  assert.equal(view.selectedSongs.length, 0, 'an old row event cannot reselect a hidden result')
  await vue.nextTick()
  assert.equal(f.checkboxes().length, 0)

  await holdFavoriteRow(f, 0)
  view.selectAll(true)
  assert.deepEqual(Array.from(view.selectedSongs, song => song.hash), ['fixture-2'])
  view.sortOrder = 'desc'
  assert.equal(view.selectionMode, false)
  await selectFirst()
  view.favoriteList = view.favoriteList.map(song => ({ ...song, hash: `${song.hash}-new` }))
  assert.equal(view.selectedSongs.length, 0)
  assert.equal(view.selectionMode, false)
  await vue.nextTick()
  const pending = pressFavoriteRow(f, 0)
  view.searchQuery = 'no matching songs'
  pending.wait()
  assert.equal(view.selectionMode, false)
})

test('favorite song labels remove filename extensions while preserving meaningful title text and playback identity', async t => {
  const f = mountFavoriteActions(t, false)
  const songs = [
    { hash: 'file-song', index: 1, name: 'Artist - Track (Live).MP3', singername: 'Artist', fileid: 11 },
    { hash: 'title-song', index: 2, name: 'Wrong filename.mp3', songname: 'Track - Part Two', singername: 'Artist', fileid: 12 }
  ]
  f.instance.favoriteList = songs
  await vue.nextTick()
  const titles = f.buttons().filter(item => item.props.class === 'song-name')
  assert.deepEqual(titles.map(item => f.nodeText(item).trim()), ['Track (Live)', 'Track - Part Two'])
  titles[0].props.onClick({ detail: 0, stopPropagation() {} })
  const searched = f.emitted.find(event => event[0] === 'search')[1]
  assert.equal(searched.hash, 'file-song')
  assert.equal(searched.name, 'Artist - Track (Live).MP3')
  assert.equal(searched.fileid, 11)
})

function revisionFixture(t, request, desktopCache = false) {
  const library = vue.reactive({ state: { playlistRevisions: {} } })
  const favorites = loadFavorites({ reactiveView: true, desktopCache,
    props: { playlistId: 'playlist-a', playlistResource: { id: 'playlist-a', listId: 7, source: 'owned' }, musicLibrary: library },
    api: { getAllPlaylistTracks: request }
  })
  const saved = []
  favorites.view.persistPlaylistSnapshot = () => saved.push(favorites.view.favoriteList.map(song => song.hash))
  t.after(() => favorites.unmount())
  return { ...favorites, library, saved }
}
const flushRevision = () => new Promise(resolve => setImmediate(resolve))

for (const desktopCache of [false, true]) test(`cached playlists refresh their own hidden edits without unrelated reloads (desktop cache: ${desktopCache})`, async t => {
  let reads = 0
  const f = revisionFixture(t, async () => [{ hash: ++reads === 1 ? 'old' : 'updated' }], desktopCache)
  await f.view.loadFavorites()
  f.view.searchQuery = 'retained search'
  f.deactivate()
  f.library.state.playlistRevisions['playlist-a'] = 1
  await flushRevision()
  assert.equal(reads, 1)
  await f.activate()
  assert.equal(reads, 2)
  assert.equal(f.view.favoriteList[0].hash, 'updated')
  assert.equal(f.view.searchQuery, 'retained search')
  f.library.state.playlistRevisions['playlist-b'] = 1
  await flushRevision()
  assert.equal(reads, 2)
  f.deactivate(); await f.activate()
  assert.equal(reads, 2)
})

test('the favorites refresh button authorizes a directory retry while automatic loading does not', async () => {
  const retryOptions = []
  const favorites = loadFavorites({ props: { musicLibrary: { state: { loaded: false },
    async refreshFavorites(options) { retryOptions.push(options.retryDirectory); throw new Error('directory failed') }
  } } })
  await favorites.view.loadFavorites()
  await favorites.view.loadFavorites(true)
  assert.deepEqual(retryOptions, [false, true])
  assert.match(favorites.view.errorMessage, /directory failed/)
})

test('playlist edits arriving during a read coalesce into one follow-up and never publish the outdated read', async t => {
  const stale = deferred(), latest = deferred()
  let reads = 0
  const f = revisionFixture(t, () => ++reads === 1 ? Promise.resolve([{ hash: 'old' }]) : reads === 2 ? stale.promise : latest.promise)
  await f.view.loadFavorites()
  f.library.state.playlistRevisions['playlist-a'] = 1
  await flushRevision()
  f.library.state.playlistRevisions['playlist-a'] = 2
  await flushRevision()
  f.library.state.playlistRevisions['playlist-a'] = 3
  await flushRevision()
  assert.equal(reads, 2)
  stale.resolve([{ hash: 'stale' }])
  await flushRevision()
  assert.equal(reads, 3)
  assert.equal(f.view.favoriteList[0].hash, 'old')
  assert.deepEqual(f.saved, [['old']])
  latest.resolve([{ hash: 'latest' }])
  await flushRevision()
  assert.equal(f.view.favoriteList[0].hash, 'latest')
  assert.deepEqual(f.saved, [['old'], ['latest']])
  assert.equal(reads, 3)
})

test('failed playlist invalidation retains old rows and waits for an explicit retry or later activation', async t => {
  let reads = 0, fail = true
  const f = revisionFixture(t, async () => {
    if (++reads > 1 && fail) throw new Error('temporary refresh failure')
    return [{ hash: reads === 1 ? 'old' : 'recovered' }]
  })
  await f.view.loadFavorites()
  f.library.state.playlistRevisions['playlist-a'] = 1
  await flushRevision(); await flushRevision()
  assert.equal(reads, 2)
  assert.equal(f.view.favoriteList[0].hash, 'old')
  assert.match(f.view.errorMessage, /temporary/)
  fail = false
  f.deactivate(); await f.activate()
  assert.equal(reads, 3)
  assert.equal(f.view.favoriteList[0].hash, 'recovered')
})

test('a hidden in-flight invalidation remains dirty until activation and account changes reject its result', async t => {
  const stale = deferred(), foreign = deferred()
  let reads = 0
  const f = revisionFixture(t, () => {
    reads++
    return reads === 2 ? stale.promise : reads === 4 ? foreign.promise : Promise.resolve([{ hash: `song-${reads}` }])
  })
  await f.view.loadFavorites()
  f.library.state.playlistRevisions['playlist-a'] = 1
  await flushRevision()
  f.deactivate()
  f.library.state.playlistRevisions['playlist-a'] = 2
  stale.resolve([{ hash: 'stale' }])
  await flushRevision()
  assert.equal(reads, 2)
  assert.equal(f.view.favoriteList[0].hash, 'song-1')
  await f.activate()
  assert.equal(f.view.favoriteList[0].hash, 'song-3')
  f.library.state.playlistRevisions['playlist-a'] = 3
  await flushRevision()
  f.storage.set('kugou_userid', 'account-b')
  foreign.resolve([{ hash: 'foreign' }])
  await flushRevision()
  assert.equal(f.view.favoriteList[0].hash, 'song-3')
  assert.deepEqual(f.saved, [['song-1'], ['song-3']])
})

test('favorites reuse the supplied directory, wait for readiness, and share an in-flight request', async () => {
  const response = deferred()
  const favorites = loadFavorites({
    props: { userPlaylists: [], playlistsLoaded: false },
    api: { getPlaylistTracks: () => response.promise }
  })
  await favorites.view.loadFavorites()
  assert.equal(favorites.calls.directory.length, 0)
  assert.equal(favorites.calls.tracks.length, 0)
  assert.equal(favorites.view.loading, true)
  const request = favorites.ready([{ id: 41, name: '喜欢的民谣' }, { id: 42, name: '我喜欢' }])
  assert.equal(favorites.view.loadFavorites(), request)
  assert.equal(favorites.activate(), request)
  assert.equal(favorites.calls.tracks.length, 1)
  assert.equal(favorites.calls.tracks[0][0], 42)
  response.resolve(page([{ hash: 'favorite-a' }]))
  await request
  assert.equal(favorites.view.loaded, true)
  assert.equal(favorites.storage.get('favorite_songs_userid'), 'account-a')
  await favorites.activate()
  assert.equal(favorites.calls.directory.length, 0)
  assert.equal(favorites.calls.tracks.length, 1)
})

test('ordinary playlists load only their own tracks and expose shared favorites without local writes', async () => {
  const favorites = loadFavorites({ props: { playlistId: 87, playlistName: '晚间歌单', playlistsLoaded: false } })
  await favorites.view.loadFavorites()
  assert.equal(favorites.view.pageTitle, '晚间歌单')
  assert.equal(favorites.calls.directory.length, 0)
  assert.equal(favorites.calls.tracks[0][0], 87)
  assert.equal(favorites.writes.length, 0)
  favorites.view.currentContextSong = favorites.view.favoriteList[0]
  assert.equal(favorites.view.contextMenuItems.some(item => item.favoriteAction), true)
  favorites.view.removeFavorite(favorites.view.favoriteList[0])
  favorites.view.addFavorite({ hash: 'extra-song' })
  assert.equal(favorites.view.favoriteList.length, 1)
  assert.equal(favorites.emitted.length, 0)
})

test('force refresh retains old rows while loading and skips the known directory', async () => {
  const refreshed = deferred()
  let requests = 0
  const favorites = loadFavorites({
    api: { getPlaylistTracks: () => ++requests === 1 ? Promise.resolve(page([{ hash: 'old-song' }])) : refreshed.promise }
  })
  await favorites.view.loadFavorites()
  const oldList = favorites.view.favoriteList
  const request = favorites.view.loadFavorites(true)
  assert.equal(favorites.view.favoriteList, oldList)
  assert.equal(favorites.view.loading, true)
  assert.equal(favorites.calls.directory.length, 1)
  assert.equal(favorites.view.loadFavorites(true), request)
  refreshed.resolve(page([{ hash: 'new-song' }]))
  await request
  assert.notEqual(favorites.view.favoriteList, oldList)
  assert.equal(favorites.view.favoriteList[0].hash, 'new-song')
  assert.equal(favorites.view.loading, false)
  assert.equal(favorites.calls.directory.length, 1)
})

test('any failed page preserves the previous complete list and cache, then allows retry', async () => {
  let refreshing = false
  const favorites = loadFavorites({
    api: {
      getPlaylistTracks(id, number) {
        if (!refreshing) return Promise.resolve(page([{ hash: 'complete-old-song' }]))
        if (number === 1) return Promise.resolve(page(Array.from({ length: 300 }, (_, index) => ({ hash: `partial-${index}` })), 301))
        return Promise.resolve({ status: 0, error: '第二页失败' })
      }
    }
  })
  await favorites.view.loadFavorites()
  const oldList = favorites.view.favoriteList
  const oldCache = favorites.storage.get('favorite_songs')
  refreshing = true
  await favorites.view.loadFavorites(true)
  assert.equal(favorites.calls.tracks.at(-1)[1], 2)
  assert.equal(favorites.view.favoriteList, oldList)
  assert.equal(favorites.storage.get('favorite_songs'), oldCache)
  assert.match(favorites.view.errorMessage, /第二页失败/)
  assert.equal(favorites.view.loading, false)
  refreshing = false
  await favorites.view.loadFavorites(true)
  assert.equal(favorites.view.errorMessage, '')
  assert.equal(favorites.calls.directory.length, 1)
})

test('an empty supplied directory reports a retryable error and manual refresh can resolve it', async () => {
  const favorites = loadFavorites({ props: { userPlaylists: [] } })
  await favorites.view.loadFavorites()
  assert.equal(favorites.view.loaded, false)
  assert.match(favorites.view.errorMessage, /收藏歌单/)
  assert.equal(favorites.calls.directory.length, 0)
  await favorites.view.loadFavorites(true)
  assert.equal(favorites.view.loaded, true)
  assert.equal(favorites.calls.directory.length, 1)
  assert.equal(favorites.calls.tracks.length, 1)
})

for (const credentials of [
  { kugou_userid: 'account-b', kugou_token: 'example-token-b' },
  { kugou_userid: 'account-a', kugou_token: 'example-refreshed-token' }
]) {
  test(`late responses cannot overwrite a new ${credentials.kugou_userid === 'account-a' ? 'token' : 'account'} request`, async () => {
    const oldResponse = deferred()
    const newResponse = deferred()
    let count = 0
    const favorites = loadFavorites({
      props: { userPlaylists: [{ name: '我喜欢', id: 10 }] },
      api: { getPlaylistTracks: () => ++count === 1 ? oldResponse.promise : newResponse.promise }
    })
    const oldRequest = favorites.view.loadFavorites()
    for (const [key, value] of Object.entries(credentials)) favorites.storage.set(key, value)
    const newRequest = favorites.view.loadFavorites()
    newResponse.resolve(page([{ hash: 'new-identity-song' }]))
    await newRequest
    const list = favorites.view.favoriteList
    const writes = favorites.writes.length
    oldResponse.resolve(page([{ hash: 'old-identity-song' }]))
    await oldRequest
    assert.equal(favorites.view.favoriteList, list)
    assert.equal(favorites.writes.length, writes)
    assert.equal(favorites.storage.get('favorite_songs_userid'), credentials.kugou_userid)
    assert.equal(JSON.parse(favorites.storage.get('favorite_songs'))[0].hash, 'new-identity-song')
  })
}

test('unmount ignores pending success and clears the play timer and menu registration', async () => {
  const response = deferred()
  const favorites = loadFavorites({
    props: { playlistId: 11 },
    api: { getPlaylistTracks: () => response.promise }
  })
  const request = favorites.view.loadFavorites()
  favorites.view.playSong({ hash: 'played-song' })
  favorites.view.showContextMenu({ clientX: 10, clientY: 20 }, { hash: 'menu-song' })
  await Promise.resolve()
  assert.equal(favorites.timers.size, 1)
  assert.ok(favorites.menuManager.active)
  favorites.unmount()
  assert.equal(favorites.timers.size, 0)
  assert.equal(favorites.menuManager.active, null)
  response.resolve(page([{ hash: 'late-song' }]))
  await request
  assert.equal(favorites.view.favoriteList.length, 0)
  assert.equal(favorites.writes.length, 0)
})

test('deactivation closes queued menus while retaining an in-flight load for reactivation', async () => {
  const response = deferred()
  const favorites = loadFavorites({ api: { getPlaylistTracks: () => response.promise } })
  const request = favorites.view.loadFavorites()
  await Promise.resolve()
  favorites.view.showContextMenu({ clientX: 10, clientY: 20 }, { hash: 'menu-song' })
  favorites.deactivate()
  await Promise.resolve()
  assert.equal(favorites.view.contextMenuVisible, false)
  assert.equal(favorites.menuManager.active, null)
  assert.equal(favorites.view.isDisposed, false)
  assert.equal(favorites.view.loadPromise, request)
  response.resolve(page([{ hash: 'loaded-while-away' }]))
  await request
  await favorites.activate()
  assert.equal(favorites.view.favoriteList[0].hash, 'loaded-while-away')
  assert.equal(favorites.calls.tracks.length, 1)
})

for (const owner of [null, 'another-account', 'account-a']) {
  test(`fallback accepts only the current cache owner (${owner || 'unknown owner'})`, async () => {
    const cache = { favorite_songs: JSON.stringify([{ hash: 'cached-song' }]) }
    if (owner) cache.favorite_songs_userid = owner
    const favorites = loadFavorites({
      props: { userPlaylists: [{ id: 10, name: '我喜欢' }] },
      cache,
      api: { getPlaylistTracks: async () => { throw new Error('请求失败') } }
    })
    await favorites.view.loadFavorites()
    assert.equal(favorites.view.favoriteList.length, owner === 'account-a' ? 1 : 0)
    assert.equal(favorites.view.loaded, false)
    assert.match(favorites.view.errorMessage, /请求失败/)
    assert.equal(favorites.writes.length, 0)
  })
}

function attachCloudLibrary(favorites, waitForWrite) {
  const context = vm.createContext({ AbortController })
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/utils/musicLibrary.js'), 'utf8').replace('export function', 'function'), context)
  let songs = [{ hash: 'first', fileid: 1 }, { hash: 'second', fileid: 2 }]
  const remoteWrites = []
  const library = context.createMusicLibrary({
    getIdentity: () => ({ userId: favorites.storage.get('kugou_userid'), token: favorites.storage.get('kugou_token') }),
    getDirectory: async () => [{ id: 'favorites-global', listId: 7, isFavorite: true }],
    onFavorites: () => favorites.view.applyCloudFavorites(),
    api: {
      getAllPlaylistTracks: async () => songs.map(song => ({ ...song })),
      removePlaylistSongs: async (id, ids) => { remoteWrites.push({ id, ids: [...ids] }); await waitForWrite; songs = songs.filter(song => !ids.includes(song.fileid)) },
      addPlaylistSongs: async (_id, values) => { songs.push(...values.map(song => ({ ...song, fileid: 3 }))) }
    }
  })
  favorites.view.musicLibrary = library
  return { library, remoteWrites }
}

test('binding uses one selection while removal confirmation respects the original account and resource', async () => {
  const playlist = { id: 23, name: 'Fixture playlist' }
  const songs = [{ hash: 'song-a' }]
  const changes = []
  const requests = []
  const library = {
    state: { resource: playlist },
    bindFavorites: resource => changes.push(['bind', resource]),
    removeSongs: (resource, selection) => changes.push(['remove', resource, selection])
  }
  let answer
  const { view, storage } = loadFavorites({ props: {
    musicLibrary: library,
    askAppDialog(options) { requests.push(options); return answer.promise }
  } })
  view.requestScope = { ...view.readIdentity(), playlistKey: view.playlistKey }

  assert.equal(view.pageTitle, '我喜欢')
  await view.bindFavoritePlaylist(playlist)
  assert.equal(requests.length, 0)
  assert.deepEqual(changes, [['bind', playlist]])

  answer = deferred()
  const canceled = view.removeSelectedSongs(songs)
  assert.equal(requests.at(-1).tone, 'danger')
  answer.resolve({ action: null })
  await canceled
  assert.deepEqual(changes, [['bind', playlist]])

  answer = deferred()
  const staleResource = view.removeSelectedSongs(songs)
  library.state.resource = { id: 29, name: 'Another playlist' }
  answer.resolve({ action: 'remove' })
  await staleResource
  assert.deepEqual(changes, [['bind', playlist]])

  answer = deferred()
  const removal = view.removeSelectedSongs(songs)
  answer.resolve({ action: 'remove' })
  await removal
  assert.deepEqual(changes, [['bind', playlist], ['remove', library.state.resource, songs]])

  answer = deferred()
  const staleAccount = view.removeSelectedSongs(songs)
  storage.set('kugou_userid', 'account-b')
  answer.resolve({ action: 'remove' })
  await staleAccount
  await view.bindFavoritePlaylist(playlist)
  assert.equal(changes.length, 2)
})

test('favorite edits keep the displayed list until cloud confirmation and use account entry IDs', async () => {
  const response = deferred()
  const favorites = loadFavorites()
  const { remoteWrites } = attachCloudLibrary(favorites, response.promise)
  await favorites.view.loadFavorites()
  const pending = favorites.view.removeFavorite(favorites.view.favoriteList[0])
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(favorites.view.favoriteList.length, 2, 'a waiting request must not optimistically remove a row')
  response.resolve()
  await pending
  assert.deepEqual(remoteWrites, [{ id: 7, ids: [1] }])
  assert.equal(favorites.view.favoriteList[0].hash, 'second')
  await favorites.view.addFavorite({ hash: 'third' })
  assert.equal(favorites.view.favoriteList.map(song => song.hash).join(','), 'second,third')
  assert.equal(favorites.emitted.filter(([name]) => name === 'favorites-changed').length, 0, 'the App-owned controller publishes changes, not a second local writer')
})

test('a late cloud edit cannot mutate a view after its account changes', async () => {
  const response = deferred()
  const favorites = loadFavorites()
  const { library, remoteWrites } = attachCloudLibrary(favorites, response.promise)
  await favorites.view.loadFavorites()
  const pending = favorites.view.removeFavorite(favorites.view.favoriteList[0])
  await Promise.resolve()
  await Promise.resolve()
  favorites.storage.set('kugou_token', 'example-new-token')
  library.reset()
  response.resolve()
  await pending
  assert.equal(remoteWrites.length, 1)
  assert.equal(favorites.view.favoriteList.length, 2, 'late completion cannot apply old account rows')
  assert.equal(library.state.favorites.length, 0)
})

test('complete cloud loads notify linked pages only when favorite song seeds change', async () => {
  let songs = [{ hash: 'seed-a', name: 'original' }, { album_audio_id: 22 }]
  const favorites = loadFavorites({ api: { getPlaylistTracks: async () => page(songs) } })
  await favorites.view.loadFavorites()
  const changes = () => favorites.emitted.filter(([name]) => name === 'favorites-changed')
  assert.equal(changes().length, 1, 'the initial owned cache must notify an already cached Home page')
  assert.equal(favorites.storage.get('favorite_songs_userid'), 'account-a')
  songs = [{ hash: 'seed-a', name: 'metadata changed' }, { album_audio_id: 22 }]
  await favorites.view.loadFavorites(true)
  assert.equal(changes().length, 1, 'metadata-only refreshes retain the same seeds')
  songs = [{ hash: 'seed-b' }, { album_audio_id: 22 }]
  await favorites.view.loadFavorites(true)
  assert.equal(changes().length, 2)
  songs = [{ hash: 'seed-b' }, { album_audio_id: 23 }]
  await favorites.view.loadFavorites(true)
  assert.equal(changes().length, 3, 'legacy audio IDs participate when hashes are absent')
  assert.equal(favorites.calls.directory.length, 1)
})

test('matching owned cloud cache causes no redundant notification and foreign cache is ignored', async () => {
  for (const owner of ['account-a', 'another-account']) {
    const favorites = loadFavorites({
      cache: { favorite_songs: JSON.stringify([{ hash: 'same-song' }]), favorite_songs_userid: owner },
      api: { getPlaylistTracks: async () => page([{ hash: 'same-song' }]) }
    })
    await favorites.view.loadFavorites()
    assert.equal(favorites.emitted.filter(([name]) => name === 'favorites-changed').length, owner === 'account-a' ? 0 : 1)
    await favorites.view.loadFavorites(true)
    assert.equal(favorites.emitted.filter(([name]) => name === 'favorites-changed').length, owner === 'account-a' ? 0 : 1)
  }
})

test('a 925-song playlist loads every page and searches names, artists and albums beyond the first page', async () => {
  const tracks = Array.from({ length: 925 }, (_, index) => ({ hash: `song-${index}`, name: `Song ${index}` }))
  tracks[902] = { ...tracks[902], name: 'Late Night', singerinfo: [{ name: 'The Artist' }], albuminfo: { name: 'Night Album' } }
  const favorites = loadFavorites({
    props: { playlistId: 91 },
    api: { getPlaylistTracks: async (_id, number, size) => page(tracks.slice((number - 1) * size, number * size), tracks.length) }
  })
  await favorites.view.loadFavorites()
  assert.equal(favorites.view.favoriteList.length, 925)
  assert.deepEqual(favorites.calls.tracks.map(call => call[1]), [1, 2, 3, 4])
  const complete = favorites.view.favoriteList
  const row = complete[902]
  for (const keyword of ['late NIGHT', 'the ARTIST', 'night ALBUM']) {
    favorites.view.searchQuery = keyword
    assert.equal(favorites.view.filteredFavoriteList.length, 1)
    assert.equal(favorites.view.filteredFavoriteList[0], row)
    assert.equal(favorites.view.filteredFavoriteList[0].index, 903)
  }
  favorites.view.searchQuery = 'not-in-this-playlist'
  assert.equal(favorites.view.filteredFavoriteList.length, 0)
  assert.equal(favorites.view.favoriteList, complete)
  favorites.view.searchQuery = '  '
  assert.equal(favorites.view.filteredFavoriteList, complete)
  favorites.view.searchQuery = ''
  assert.equal(favorites.view.hasSearchQuery, false)
  assert.equal(favorites.calls.tracks.length, 4, 'local searches never refetch or trim the playlist')
})

test('search and sorting keep row identity, whole-playlist playback and right-click operations', async () => {
  const favorites = loadFavorites({
    props: { playlistId: 91 },
    api: { getPlaylistTracks: async () => page([{ hash: 'a', name: 'A' }, { hash: 'b', name: 'Matched B' }, { hash: 'c', name: 'Matched C' }]) }
  })
  await favorites.view.loadFavorites()
  const complete = favorites.view.favoriteList
  favorites.view.searchQuery = 'matched'
  favorites.view.sortOrder = 'desc'
  assert.equal(favorites.view.filteredFavoriteList.map(song => song.hash).join(','), 'c,b')
  assert.equal(complete.map(song => song.hash).join(','), 'a,b,c')
  favorites.view.playAll()
  assert.equal(favorites.emitted.at(-1)[1], complete)
  favorites.view.settings.playback.enqueueFullPlaylist = true
  const selected = favorites.view.filteredFavoriteList[0]
  favorites.view.playSong(selected)
  assert.equal(favorites.emitted.at(-1)[0], 'play-all')
  assert.equal(favorites.emitted.at(-1)[1], complete)
  assert.equal(favorites.emitted.at(-1)[2], 2)
  favorites.view.playSong(complete[1])
  assert.equal(favorites.emitted.at(-1)[2], 1, 'an immediate selection of another row wins')
  favorites.view.showContextMenu({ clientX: 12, clientY: 24 }, selected)
  await Promise.resolve()
  favorites.view.contextMenuItems.find(item => item.label === '下一首播放').action()
  assert.equal(favorites.emitted.at(-1)[1], selected)
  assert.equal(favorites.view.favoriteList, complete)
  favorites.unmount()
})

test('the chosen song order survives reopening and stays separate for each account, playlist and favorites', async () => {
  const api = { getPlaylistTracks: async () => page([{ hash: 'first' }, { hash: 'second' }]) }
  const first = loadFavorites({ props: { playlistId: 12 }, api })
  await first.view.loadFavorites()
  first.view.toggleSortOrder()
  first.view.toggleSortOrder()
  assert.equal(first.view.sortOrder, 'desc')
  first.unmount()

  const reopened = loadFavorites({ props: { playlistId: 12 }, api, cache: Object.fromEntries(first.storage) })
  const { view, storage } = reopened
  await view.loadFavorites()
  assert.equal(view.sortOrder, 'desc')
  assert.deepEqual(Array.from(view.filteredFavoriteList, song => song.hash), ['second', 'first'])
  assert.deepEqual(Array.from(view.favoriteList, song => song.hash), ['first', 'second'])

  view.playlistId = 13
  await view.loadFavorites()
  assert.equal(view.sortOrder, 'none')
  view.toggleSortOrder()
  view.playlistId = null
  await view.loadFavorites()
  assert.equal(view.sortOrder, 'none')
  view.playlistId = 12
  await view.loadFavorites()
  assert.equal(view.sortOrder, 'desc')
  storage.set('kugou_userid', 'account-b')
  await view.loadFavorites()
  assert.equal(view.sortOrder, 'none')
  storage.set('kugou_userid', 'account-a')
  storage.set('kugou_token', 'example-renewed-token')
  await view.loadFavorites()
  assert.equal(view.sortOrder, 'desc')
  view.toggleSortOrder()
  await view.loadFavorites(true)
  assert.equal(view.sortOrder, 'none')
  view.playlistId = 13
  await view.loadFavorites()
  assert.equal(view.sortOrder, 'asc')
  view.playlistId = 12
  await view.loadFavorites()
  assert.equal(view.sortOrder, 'none')
  reopened.unmount()
})

test('sort preferences identify shared and favorite playlists across entry points and isolate private IDs and guests', async () => {
  const { view, storage } = loadFavorites({ props: { playlistId: 15 } })
  const open = async (playlistId, playlistResource) => {
    view.playlistId = playlistId
    view.playlistResource = playlistResource
    await view.loadFavorites()
    return view.sortOrder
  }
  await open(15, { source: 'public', globalCollectionId: 15 })
  view.toggleSortOrder()
  assert.equal(await open(8, { source: 'owned', globalCollectionId: 15, listId: 8 }), 'asc')
  assert.equal(await open(15, { source: 'owned', listId: 15 }), 'none')
  assert.equal(await open(null, null), 'none')
  view.toggleSortOrder()
  view.toggleSortOrder()
  assert.equal(await open(9, { source: 'owned', listId: 9, isFavorite: true }), 'desc')
  storage.delete('kugou_userid')
  storage.delete('kugou_token')
  assert.equal(await open(15, { source: 'public', globalCollectionId: 15 }), 'none')
  view.toggleSortOrder()
  view.toggleSortOrder()
  storage.set('kugou_userid', 'account-a')
  storage.set('kugou_token', 'example-new-token')
  assert.equal(await open(15, { source: 'public', globalCollectionId: 15 }), 'asc')
})

test('cached playlists retain separate search text on reactivation, refresh, and reset it on identity changes', async () => {
  const first = loadFavorites({ props: { playlistId: 1 } })
  const second = loadFavorites({ props: { playlistId: 2 } })
  await first.view.loadFavorites()
  await second.view.loadFavorites()
  first.view.searchQuery = 'first query'
  second.view.searchQuery = 'second query'
  first.deactivate()
  await first.activate()
  await first.view.loadFavorites(true)
  assert.equal(first.view.searchQuery, 'first query')
  assert.equal(second.view.searchQuery, 'second query')
  first.view.playlistId = 3
  await first.view.loadFavorites()
  assert.equal(first.view.searchQuery, '')
  first.view.searchQuery = 'private query'
  first.storage.set('kugou_userid', 'account-b')
  await first.view.loadFavorites()
  assert.equal(first.view.searchQuery, '')
})

test('server page-size caps do not skip playlist rows and incomplete pages preserve the old complete list', async () => {
  const tracks = Array.from({ length: 925 }, (_, index) => ({ hash: `song-${index}` }))
  let truncated = false
  const favorites = loadFavorites({
    props: { playlistId: 91 },
    api: { getPlaylistTracks: async (_id, number, size) => page(tracks.slice((number - 1) * size, (number - 1) * size + (truncated && number === 2 ? 0 : Math.min(size, 100))), tracks.length) }
  })
  await favorites.view.loadFavorites()
  assert.equal(favorites.view.favoriteList.length, 925)
  assert.equal(new Set(favorites.view.favoriteList.map(song => song.hash)).size, 925)
  assert.equal(favorites.calls.tracks[0][2], 300)
  assert.equal(favorites.calls.tracks[1][2], 100)
  const complete = favorites.view.favoriteList
  truncated = true
  await favorites.view.loadFavorites(true)
  assert.equal(favorites.view.favoriteList, complete)
  assert.match(favorites.view.errorMessage, /未加载完整/)
})

test('missing playlist totals keep loading full pages until the actual final page', async () => {
  for (const length of [925, 900]) {
    const tracks = Array.from({ length }, (_, index) => ({ hash: `song-${index}` }))
    const favorites = loadFavorites({
      props: { playlistId: 91 },
      api: { getPlaylistTracks: async (_id, number, size) => ({ status: 1, data: { songs: tracks.slice((number - 1) * size, number * size) } }) }
    })
    await favorites.view.loadFavorites()
    assert.equal(favorites.view.favoriteList.length, length)
    assert.equal(favorites.calls.tracks.length, 4, 'exact full-page totals need the empty next page to establish completion')
    assert.equal(favorites.view.loaded, true)
  }
})

test('missing totals combined with a server page-size cap still load the playlist tail', async () => {
  for (const length of [925, 900, 25]) {
    const tracks = Array.from({ length }, (_, index) => ({ hash: `song-${index}`, name: `Track ${index}` }))
    const favorites = loadFavorites({
      props: { playlistId: 91 },
      api: { getPlaylistTracks: async (_id, number, size) => ({ status: 1, data: {
        songs: tracks.slice((number - 1) * size, (number - 1) * size + Math.min(size, 100))
      } }) }
    })
    await favorites.view.loadFavorites()
    assert.equal(favorites.view.favoriteList.length, length)
    assert.equal(new Set(favorites.view.favoriteList.map(song => song.hash)).size, length)
    assert.equal(favorites.calls.tracks[0][2], 300)
    assert.equal(favorites.calls.tracks[1][2], Math.min(length, 100))
    assert.equal(favorites.calls.tracks.length, length === 25 ? 2 : 10)
    favorites.view.searchQuery = `Track ${length - 1}`
    assert.equal(favorites.view.filteredFavoriteList.at(-1).hash, `song-${length - 1}`)
    assert.equal(favorites.view.loaded, true)
    assert.equal(favorites.view.errorMessage, '')
  }
})

test('a repeated full page without totals stops the load and preserves the last complete playlist', async () => {
  const repeatedPage = Array.from({ length: 100 }, (_, index) => ({ hash: `repeated-${index}` }))
  let refreshing = false
  const favorites = loadFavorites({
    props: { playlistId: 91 },
    api: { getPlaylistTracks: async () => refreshing ? { status: 1, data: { songs: repeatedPage } } : page([{ hash: 'complete-old-song' }]) }
  })
  await favorites.view.loadFavorites()
  const complete = favorites.view.favoriteList
  refreshing = true
  await favorites.view.loadFavorites(true)
  assert.equal(favorites.calls.tracks.length, 3, 'a repeated full page must not trigger an unbounded third refresh request')
  assert.equal(favorites.view.favoriteList, complete)
  assert.equal(favorites.view.favoriteList[0].hash, 'complete-old-song')
  assert.match(favorites.view.errorMessage, /分页未前进/)
  assert.equal(favorites.view.loading, false)
})

test('repeated songs across distinct pages remain in the complete playlist', async () => {
  const tracks = [{ hash: 'repeat' }, { hash: 'a' }, { hash: 'repeat' }, { hash: 'b' }]
  const favorites = loadFavorites({
    props: { playlistId: 91 },
    api: { getPlaylistTracks: async (_id, number, size) => ({ status: 1, data: {
      songs: tracks.slice((number - 1) * size, (number - 1) * size + Math.min(size, 2))
    } }) }
  })
  await favorites.view.loadFavorites()
  assert.equal(favorites.view.favoriteList.map(song => song.hash).join(','), 'repeat,a,repeat,b')
  assert.equal(favorites.view.favoriteList.map(song => song.index).join(','), '1,2,3,4')
  assert.equal(favorites.calls.tracks.length, 3)
  assert.equal(favorites.view.errorMessage, '')
})
