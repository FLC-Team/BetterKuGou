const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const vue = require('vue')
const { parse, compileTemplate } = require('@vue/compiler-sfc')
const { loadAnimatedSlider } = require('./helpers/animatedSliderHarness.cjs')

const root = path.join(__dirname, '..')
const quietLogger = Object.fromEntries(['trace', 'info', 'warn', 'error'].map(level => [level, () => {}]))
const quietConsole = Object.fromEntries(['log', 'info', 'warn', 'error'].map(level => [level, () => {}]))

function stripImports(source) {
  return source.replace(/^import\b[\s\S]*?from\s+['"][^'"]+['"]\s*;?\s*$/gm, '')
}

function loadModule(relativePath, globals, exports) {
  const source = stripImports(fs.readFileSync(path.join(root, relativePath), 'utf8'))
    .replace(/^export default .*$/gm, '')
    .replace(/^export \{.*\}\s*$/gm, '')
    .replace(/\bexport (?=(?:async )?function|const|class)/g, '')
  const sandbox = vm.createContext({ console: quietConsole, logger: quietLogger, ...globals })
  return vm.runInContext(`${source}\n;({ ${exports.join(', ')} })`, sandbox)
}

function loadUtils() {
  return loadModule('src/utils/objectUtils.js', { ...vue, structuredClone }, ['cloneDeep', 'mergeDeep', 'replaceReactive'])
}

const keyboardShortcuts = loadModule('src/utils/keyboardShortcuts.js', {}, ['normalizeShortcut', 'shortcutFromEvent'])

function loadStore(settingsAPI) {
  const memory = new Map()
  const localStorage = {
    getItem: key => memory.get(key) ?? null,
    setItem: (key, value) => memory.set(key, value)
  }
  return loadModule('src/stores/settingsStore.js', {
    ...vue,
    ...loadUtils(),
    window: { settingsAPI },
    localStorage,
    applyTheme() {}
  }, ['initSettings', 'useSettingsStore'])
}

async function queuedSettingsFixture() {
  let initializing = true
  let current = null
  let listener
  let readHook = null
  const requests = []
  const bridge = {
    get: async () => readHook ? readHook() : current,
    set: payload => {
      if (initializing) {
        current = payload
        return Promise.resolve(payload)
      }
      const gate = deferred()
      requests.push({ payload, ...gate })
      return gate.promise
    },
    onUpdate: callback => { listener = callback; return () => {} }
  }
  const loaded = loadStore(bridge)
  await loaded.initSettings()
  initializing = false
  const clone = value => JSON.parse(JSON.stringify(value))
  return {
    store: loaded.useSettingsStore(),
    requests,
    current: () => clone(current),
    setReadHook: callback => { readHook = callback },
    commit(index, transform = snapshot => snapshot, broadcast = true) {
      current = transform(clone(requests[index].payload))
      if (broadcast) listener(clone(current))
      requests[index].resolve(clone(current))
    },
    publish(snapshot) {
      current = clone(snapshot)
      listener(clone(current))
    },
    flush: () => new Promise(resolve => setImmediate(resolve))
  }
}

function loadSettingsView(store, applyTheme = () => {}, options = {}) {
  const component = fs.readFileSync(path.join(root, 'src/views/SettingsView.vue'), 'utf8')
  const script = stripImports(component.match(/<script setup>([\s\S]*?)<\/script>/)[1])
  const unmountCallbacks = []
  const listeners = new Map()
  const browserWindow = {}
  let exposed
  const sandbox = vm.createContext({
    ...vue,
    ...loadUtils(),
    console: quietConsole,
    logger: quietLogger,
    window: browserWindow,
    ...keyboardShortcuts,
    document: {
      addEventListener: (name, callback) => listeners.set(name, callback),
      removeEventListener: (name, callback) => { if (listeners.get(name) === callback) listeners.delete(name) }
    },
    setTimeout: options.clock?.setTimeout || setTimeout,
    clearTimeout: options.clock?.clearTimeout || clearTimeout,
    useSettingsStore: () => store,
    applyTheme,
    defineProps: () => ({}),
    defineEmits: () => () => {},
    defineExpose: api => { exposed = api },
    onMounted() {},
    onBeforeUnmount: callback => unmountCallbacks.push(callback)
  })
  const scope = vue.effectScope()
  const names = [
    'localSettings', 'syncFromStore', 'persistEditableSettings', 'flushEditableSettings', 'prepareThemeRecovery',
    'audioEffectsRef', 'audioVisualizerRef',
    'handleExportSettings', 'handleImportSettings', 'settingsSaveError', 'actionMessage', 'saveState',
    'activeSection', 'scrollToSection', 'isSectionVisible', 'searchQuery', 'searchResults', 'sectionRefs',
    'settingsMain', 'startEditingShortcut', 'editingShortcut', 'lyricSettingsRef', 'openSearchResult', 'playbackOptions'
  ]
  const view = scope.run(() => vm.runInContext(`${script}\n;({ ${names.join(', ')} })`, sandbox))
  return {
    ...view,
    exposed, listeners, browserWindow,
    dispose() {
      scope.stop()
      unmountCallbacks.forEach(callback => callback())
    }
  }
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

/** Browser motion remains controllable while the real search navigation decides when to focus. */
function settingsSearchMotionFixture(view) {
  const frames = [], opened = [], calls = []
  const currentAnimations = { outer: [], inner: [] }
  const container = vue.markRaw({ scrollTo() {} })
  view.settingsMain.value = container
  view.browserWindow.requestAnimationFrame = callback => { frames.push(callback); return frames.length }
  const disclosure = (name, parentElement) => vue.markRaw({
    open: false, parentElement,
    matches: selector => selector === 'details',
    querySelector: selector => selector === 'summary' ? { click() { opened.push(name) } } : null,
    getAnimations: () => currentAnimations[name]
  })
  const outer = disclosure('outer', container)
  const inner = disclosure('inner', outer)
  const control = { focus: () => calls.push('focus') }
  const target = vue.markRaw({
    parentElement: inner, isConnected: true,
    scrollIntoView: () => calls.push('scroll'), getAttribute: () => null,
    closest: selector => selector === 'label' ? { querySelector: () => control } : null
  })
  function animate(name) {
    const gate = deferred()
    const animation = {
      finished: gate.promise, playState: 'running',
      finish() { this.playState = 'finished'; gate.resolve() },
      cancel() { this.playState = 'idle'; gate.reject(new Error('Animation replaced after resize')) }
    }
    currentAnimations[name] = [animation]
    return animation
  }
  return { frames, opened, calls, animate, result: { id: 'custom', matches: [{ element: target }] } }
}

function sessionClock() {
  let now = 0
  let nextId = 0
  const timers = new Map()
  return {
    setTimeout(callback, delay) {
      const id = ++nextId
      timers.set(id, { callback, due: now + delay })
      return id
    },
    clearTimeout: id => timers.delete(id),
    pending: () => timers.size,
    async advance(milliseconds) {
      const target = now + milliseconds
      while (true) {
        const next = [...timers].filter(([, timer]) => timer.due <= target).sort((a, b) => a[1].due - b[1].due)[0]
        if (!next) break
        const [id, timer] = next
        now = timer.due
        timers.delete(id)
        await timer.callback()
        await vue.nextTick()
      }
      now = target
    }
  }
}

function sessionPlayer(song, state = {}) {
  let confirmedSong = song
  let snapshotAvailable = true
  const audio = { currentTime: state.currentTime ?? 42, duration: state.duration ?? 180 }
  const player = vue.reactive({
    isPlaying: state.isPlaying ?? true,
    volume: state.volume ?? 65,
    playMode: state.playMode ?? 'loop',
    getPlaybackSnapshot() {
      if (!snapshotAvailable) return null
      return {
        currentSong: confirmedSong,
        playbackState: { ...audio, isPlaying: this.isPlaying, volume: this.volume, playMode: this.playMode }
      }
    }
  })
  return {
    player,
    audio,
    confirm: song => { confirmedSong = song },
    setSnapshotAvailable: value => { snapshotAvailable = value }
  }
}

function loadApp(electronAPI = {}, overrides = {}) {
  const settings = vue.reactive({ shortcuts: { enableGlobal: true, keys: {} }, software: {}, playback: {}, ...overrides.settings })
  const mounted = []
  const unmounted = []
  const windowListeners = new Map()
  const appWindow = { electronAPI,
    addEventListener(name, callback) {
      if (!windowListeners.has(name)) windowListeners.set(name, new Set())
      windowListeners.get(name).add(callback)
    },
    removeEventListener(name, callback) { windowListeners.get(name)?.delete(callback) }
  }
  const cacheHelpers = loadModule('src/utils/playlistCache.js', { window: appWindow },
    ['initializePlaylistCacheSession', 'getPlaylistCacheAPI', 'callPlaylistCache'])
  const localStorage = overrides.localStorage || { getItem: () => null, setItem() {}, removeItem() {} }
  const songMetadata = loadModule('src/utils/songMetadata.js', {}, ['getSongSearchKeyword', 'getSongArtists', 'getSongDurationMs', 'formatSongDuration'])
  const libraryMetadata = loadModule('src/utils/libraryMetadata.js', songMetadata,
    ['extractLibraryList', 'normalizePlaylistResource', 'librarySongKey', 'findQueueSongIndex', 'normalizeLibrarySong'])
  const rooms = loadModule('src/utils/listenTogether.js', libraryMetadata, [
    'findGroupId', 'matchRoomSong', 'roomAudio', 'roomId', 'roomInfo', 'roomList', 'roomMember',
    'roomMessages', 'roomPlayback', 'roomSong', 'roomSongs'
  ])
  const unexpectedLibraryCall = async () => { throw new Error('This test must provide an explicit library API response') }
  // Keep the real account controller; only HTTP boundaries are supplied by each scenario.
  const libraryApi = {
    async getAllUserPlaylists() {
      const response = await (overrides.getUserPlaylists || (async () => ({ status: 1, data: { info: [] } })))(1, 100)
      if (response.status !== 1 || !response.data) throw new Error('获取用户歌单失败')
      return libraryMetadata.extractLibraryList(response).map(item => libraryMetadata.normalizePlaylistResource(item,
        { userId: localStorage.getItem('kugou_userid'), source: 'owned' }))
    },
    getAllPlaylistTracks: unexpectedLibraryCall,
    addPlaylistSongs: unexpectedLibraryCall,
    removePlaylistSongs: unexpectedLibraryCall,
    ...overrides.libraryApi,
  }
  const provided = new Map()
  const sandbox = vm.createContext({
    PageLoadingView: { name: 'PageLoadingView', render: () => vue.h('div', 'loading') },
    ...vue,
    ...loadUtils(),
    console: quietConsole,
    logger: quietLogger,
    process: { env: { NODE_ENV: 'production' } },
    ...songMetadata,
    ...keyboardShortcuts,
    ...loadModule('src/utils/searchHistory.js', { localStorage }, ['normalizeSearchHistory', 'readSearchHistory', 'writeSearchHistory']),
    ...loadModule('src/utils/musicLibrary.js', { AbortController }, ['createMusicLibrary']),
    ...loadModule('src/stores/listenTogether.js', {
      ...rooms, reactive: vue.reactive, AbortController, clearTogetherLogin() {},
      listenTogetherRequest: overrides.roomRequest || unexpectedLibraryCall,
      setTimeout: overrides.setTimeout || setTimeout, clearTimeout: overrides.clearTimeout || clearTimeout
    }, ['createListenTogether']),
    ...loadModule('src/api/musicReads.js', { AbortController, localStorage },
      ['prioritizeAccountMusicRead', 'resetAccountMusicReads', 'scheduleMusicRead']),
    libraryApi,
    librarySongKey: libraryMetadata.librarySongKey,
    findQueueSongIndex: libraryMetadata.findQueueSongIndex,
    ...loadModule('src/utils/musicSharing.js', { ...songMetadata, URL }, ['buildSongShareText']),
    navigator: { onLine: true },
    AbortController,
    ...loadModule('electron/backgroundImage.mjs', {}, ['backgroundImageUrl']),
    loadBackgroundSample: overrides.loadBackgroundSample || (async () => null),
    setMainBackgroundVisible: overrides.setMainBackgroundVisible || (() => {}),
    resolveTheme: overrides.resolveTheme || (() => ({ base: 'dark' })),
    createWallpaperThemePatch: overrides.createWallpaperThemePatch,
    provide: (key, value) => provided.set(key, value),
    window: appWindow,
    ...cacheHelpers,
    document: { addEventListener() {}, removeEventListener() {}, querySelectorAll: () => [] },
    localStorage,
    setTimeout: overrides.setTimeout || setTimeout,
    clearTimeout: overrides.clearTimeout || clearTimeout,
    onMounted: callback => mounted.push(callback),
    onBeforeUnmount: callback => unmounted.push(callback),
    isLoggedIn: overrides.isLoggedIn || (() => false),
    getLoginInfo: overrides.getLoginInfo || (() => null),
    clearLoginInfo() {},
    KUGOU_AUTH_EXPIRED_EVENT: 'expired',
    useSettingsStore: () => ({
      settings,
      ready: vue.ref(Boolean(overrides.settingsReady)),
      defaults: () => ({ session: { playbackState: { isPlaying: false, currentTime: 0, duration: 0, volume: 80, playMode: 'loop' } } }),
      updateSettings: overrides.updateSettings || (async patch => Object.assign(settings.custom, patch.custom)),
      getSessionSnapshot: overrides.getSessionSnapshot || (() => settings.session || {}),
      saveSessionSnapshot: overrides.saveSessionSnapshot || (async () => {}),
      flushPendingSettings: overrides.flushPendingSettings || (async () => {})
    })
  })
  const script = stripImports(fs.readFileSync(path.join(root, 'src/App.vue'), 'utf8')
    .match(/<script setup>([\s\S]*?)<\/script>/)[1])
  const scope = vue.effectScope()
  const app = scope.run(() => vm.runInContext(`${script}\n;({
    settings, registeredGlobalShortcuts, registerGlobalShortcuts, handleClearPlaylist, handlePlayAll,
    handlePlaylistUpdated, handleKeyDown, currentSong, playlist, playlistIndex, musicPlayerRef, together, playingSong, appDialog,
    fetchUserPlaylists, userPlaylists, userPlaylistsLoaded, userLoggedIn, userInfo,
    handleShowLogin, handleLoginSuccess, handleLogout, handleAuthExpired, handleNavigate,
    pageSessionKey, pageSessionVersion, selectedPlaylistId, showLogin, currentView,
    performMemoryCleanup, createLazyView, cachedPageNames, drain: () => shortcutUpdateQueue,
    windowVisible, resetAutoLyricTimer, handleLyricViewChanged,
    handleInstallPreparation, preparingInstall, settingsViewRef, sameInstallSession,
    collectSessionSnapshot, queueSessionPersist, restoredPlaybackState, handleSongChanged,
    handleSearch, handleSearchRequest, searchQuery, searchDraft, searchHistory, searchHistoryError, clearSearchHistory, retrySearchHistory,
    handleEditProfile, handleProfileUpdated, profileEditorOpen,
    handleGoBack, handleBackToMain, handleShowSettings, handleCloseSettings, handleOpenAudioEffects, requestedSettingsSection,
    navigationHistory, navigationPending, canGoBack, artistData, albumData, rankData,
    selectedPlaylistData, getPageKey, rememberPageScroll, restorePageScroll, setInstallPreparation,
    playlistCacheState, musicLibrary, cacheTask: () => playlistCacheTask,
    handlePlay, handlePlayNext, handleShareSong, libraryNotice, handleSongDetails, detailsVisible, detailsSong, detailsPanelMounted,
    handlePlaylistDirectoryChanged, mainBackgroundUrl, mainBackgroundVisible, setMainBackgroundLoaded
  })`, sandbox))
  return {
    ...app,
    provided,
    dispatchWindowEvent: name => [...(windowListeners.get(name) || [])].forEach(callback => callback()),
    mount: () => mounted.forEach(callback => callback()),
    async dispose() {
      scope.stop()
      unmounted.forEach(callback => callback())
      await app.drain()
    }
  }
}

/** Exercise the production App, room state and field adapters. Only the HTTP boundary and clock are fixtures. */
function roomApp(t, responses = {}) {
  const timers = sessionClock()
  const calls = []
  const id = '1234567890123456789'
  const first = { hash: 'a'.repeat(32), album_audio_id: 12, songname: '第一首' }
  const second = { hash: 'b'.repeat(32), album_audio_id: 13, songname: '第二首', genting_hash: 'c'.repeat(32),
    genting_album_audio_id: 14, singername: '歌手', duration: 134, album_info: { album_id: 16 } }
  const queue = { songs_info: [first, second], quantity: 2, list_version: '1' }
  const defaults = {
    list: { list: [{ roomid: id, room_theme: '房间', user_info: { userid: 99, nick_name: '房主' } }], is_end: 1 },
    create: { groupid: id }, join: { groupid: id, heartbeat_interval: 30 }, playlist: queue, recent_playlist: queue,
    sync_player: { progress_info: { cur_song: second.genting_hash, progress: 23, album_audio_id: '14' },
      pause: '2', list_version: '1', play_mode: 1, song_info: [first, second] },
    members: { list: [{ user_info: { userid: 7, nick_name: '公开昵称' } }] },
    history: { list: [{ msgid: 1, uid: '7', message: '{"msgtype":801,"alert":"测试","nickname":"公开昵称"}' },
      { msgid: 2, uid: '7', message: { msgtype: 3001, alert: '系统' } }] },
    song_order_list: { list: [{ song_info: first, user_info: { userid: 99, nick_name: '听众' } }] }
  }
  const app = loadApp({}, { ...timers, settingsReady: true, settings: { software: { restorePlaylist: true, restorePlaybackState: true } },
    roomRequest: async (domain, operation, body, { signal }) => {
      calls.push({ domain, operation, body, signal })
      const value = responses[operation] ?? defaults[operation] ?? {}
      return typeof value === 'function' ? value(body) : value
    } })
  t.after(() => app.dispose())
  app.userLoggedIn.value = true
  app.userInfo.value = { userid: 7, username: 'private-name' }
  return { app, session: app.together, timers, calls, first, second, id, called: op => calls.filter(item => item.operation === op) }
}

test('together joins with intact group IDs, follows the room cursor, protects the personal queue and ends timers', async t => {
  const { app, session, id, called, first, second, timers } = roomApp(t)
  app.handlePlay(first)
  app.musicPlayerRef.value = sessionPlayer(first).player
  await app.handleNavigate('together')
  assert.equal(app.currentView.value, 'together')
  assert.ok(await session.load())
  assert.equal(session.rooms[0].id, id)
  assert.equal(session.rooms[0].host, '房主')
  assert.ok(await session.join(id))
  await new Promise(setImmediate)
  assert.equal(called('join')[0].body.room_id, id)
  assert.equal(called('join')[0].body.biz, '1009')
  assert.equal(session.song.hash, second.hash)
  assert.equal(session.song.timelen, 134000)
  assert.equal(session.song.album_id, '16')
  assert.equal(session.playbackState().currentTime, 23)
  assert.equal(session.playbackState().isPlaying, false)
  assert.equal(session.messages.length, 1)
  assert.ok(session.messages[0].mine)
  assert.equal(session.messages[0].text, '测试')
  assert.ok(await session.send(' 测试 '))
  assert.equal(called('send')[0].body.nickname, '公开昵称')
  assert.equal(called('send')[0].body.message, '测试')
  const updates = []
  app.musicPlayerRef.value = { together: session, followRoom: value => updates.push(value), volume: 39 }
  app.handleSongChanged(second)
  assert.equal(app.playingSong.value.hash, second.hash)
  assert.equal(app.currentSong.value.hash, first.hash)
  const saved = app.collectSessionSnapshot()
  assert.equal(saved.currentSong.hash, first.hash)
  assert.equal(saved.playlist.length, 1)
  assert.equal(saved.playbackState.currentTime, 42)
  assert.equal(saved.playbackState.volume, 39)
  assert.equal(saved.playbackState.isPlaying, false)
  assert.equal(JSON.stringify(saved).includes(id), false)
  await app.handleNavigate('home')
  session.togglePause()
  assert.ok(session.localPaused)
  assert.equal(session.seek(10), false)
  assert.equal(session.advance(1), false)
  assert.equal(called('player_operation').length, 0)
  app.appDialog.value = { ask: () => ({ action: 'order' }) }
  assert.ok(await app.handlePlay(first))
  assert.equal(called('order_song')[0].body.hash, first.hash)
  assert.equal(await session.leave(true), false)
  await timers.advance(28000)
  assert.equal(called('heartbeat').length, 1)
  assert.equal(called('recent_playlist').length, 1)
  assert.ok(updates.length > 1)
  assert.ok(await session.leave())
  assert.equal(session.room, null)
  assert.equal(app.restoredPlaybackState.value.isPlaying, false)
  assert.equal(app.restoredPlaybackState.value.currentTime, 42)
  assert.equal(app.playingSong.value.hash, first.hash)
  const count = called('sync_player').length
  await timers.advance(60000)
  assert.equal(called('sync_player').length, count)
  assert.equal(called('heartbeat').length, 1)
})

test('together host initializes a private room, accepts orders and publishes acknowledged playback controls', async t => {
  const { session, first, called } = roomApp(t)
  assert.equal(session.canOrder({ ...first, source: 'cloud' }), false)
  assert.equal(session.canOrder({ hash: first.hash }), false)
  assert.ok(await session.create('私密房间', { ...first, url: 'private', token: 'private' }))
  await new Promise(setImmediate)
  assert.equal(called('join').length, 0)
  assert.equal(called('create')[0].body.room_privacy, 2)
  assert.equal(called('create')[0].body.capacity, 5)
  const seed = called('initialize')[0].body
  assert.deepEqual(JSON.parse(JSON.stringify(seed.audios)), [{ hash: first.hash, mixsongid: '12' }])
  assert.equal(JSON.stringify(seed).includes('private'), false)
  assert.equal(session.room.owner, true)
  assert.equal(session.orders.length, 1)
  assert.ok(await session.accept(session.orders[0]))
  assert.equal(called('music_add')[0].body.order_userid, '99')
  assert.equal(called('music_add')[0].body.action, 4)
  assert.ok(await session.order(first))
  assert.equal(called('music_add')[1].body.action, 1)
  assert.ok(await session.switchSong(session.songs[0]))
  assert.equal(called('switch_song')[0].body.list_version, '1')
  assert.equal(session.song.hash, first.hash)
  await session.togglePause()
  await session.seek(44.8)
  await session.setMode('single')
  assert.deepEqual(called('player_operation').map(item => item.body.action), [3, 2, 1])
  assert.equal(called('player_operation')[0].body.pause, 2)
  assert.equal(called('player_operation')[1].body.progress, 44)
  assert.equal(called('player_operation')[2].body.play_mode, 2)
  assert.ok(await session.advance(1, true))
  assert.equal(called('switch_song')[1].body.is_auto, 1)
  assert.ok(await session.leave(true))
  assert.equal(called('dismiss').length, 1)
})

test('together keeps the initial queue version for controls issued before the first sync', async t => {
  const gate = deferred()
  const { session, first, called } = roomApp(t, { initialize: { list_version: 42 }, sync_player: () => gate.promise })
  assert.ok(await session.create('测试房间', first))
  assert.ok(await session.advance(1))
  assert.equal(called('switch_song')[0].body.list_version, '42')
  gate.resolve({ hash: first.hash, pause: 2, progress: 50 })
  await new Promise(setImmediate)
  assert.equal(session.paused, false)
})

test('together queues rapid host intentions, discards an old poll and never sends queued controls after leaving', async t => {
  const stale = deferred()
  const replies = {}
  const { session, first, second, called, timers } = roomApp(t, replies)
  await session.create('测试房间', first)
  await new Promise(setImmediate)
  assert.equal(session.paused, true)
  replies.sync_player = () => stale.promise
  const polling = timers.advance(3000)
  await new Promise(setImmediate)
  const a = session.togglePause()
  const b = session.togglePause()
  await Promise.all([a, b])
  assert.deepEqual(called('player_operation').map(item => item.body.pause), [1, 2])
  await Promise.all([session.advance(1), session.advance(1)])
  assert.deepEqual(called('switch_song').map(item => item.body.hash), [first.hash, second.hash])
  stale.resolve({ hash: first.hash, pause: 2, progress: 34 })
  await polling
  assert.equal(session.song.hash, second.hash)
  assert.equal(session.paused, false)
  const queued = session.seek(43)
  assert.ok(await session.leave())
  assert.equal(await queued, false)
  assert.equal(called('player_operation').length, 2)
  assert.equal(session.room, null)
})

test('together preserves the latest lobby request and releases local playback on a failed network leave', async t => {
  const slow = deferred()
  const replies = { list: ({ page }) => page === 2 ? slow.promise : { list: [{ room_id: '1' }], is_end: 1 } }
  const { app, session, id } = roomApp(t, replies)
  const old = session.load('music', 2)
  await session.load('study', 1)
  slow.resolve({ list: [{ roomid: '2' }] })
  assert.equal(await old, false)
  assert.equal(session.rooms[0].id, '1')
  await session.join(id)
  await new Promise(setImmediate)
  replies.leave = () => { throw Object.assign(new Error('offline'), { code: 'TOGETHER_NETWORK' }) }
  assert.ok(await session.leave())
  assert.equal(session.room, null)
  assert.match(app.libraryNotice.value, /尚未确认离房/)
})

test('together initialization failure cleans only its new room, recovery avoids duplicate join and stale sync cannot cross accounts', async t => {
  const gate = deferred()
  const replies = { initialize: () => { throw new Error('private') }, sync_player: () => gate.promise }
  const { app, session, first, called, id } = roomApp(t, replies)
  assert.equal(await session.create('房间', first), false)
  assert.equal(called('dismiss')[0].body.room_id, id)
  assert.equal(session.room, null)
  assert.doesNotMatch(app.libraryNotice.value, /private/)
  replies.status = { groupid: id, is_owner: 1, room_state: 1 }
  assert.equal(await session.join('999'), false)
  assert.equal(session.existingId, id)
  assert.ok(await session.join(id))
  assert.equal(called('join').length, 0)
  assert.equal(session.room.owner, true)
  app.handleAuthExpired()
  gate.resolve({ hash: first.hash })
  await new Promise(setImmediate)
  assert.equal(called('sync_player')[0].signal.aborted, true)
  assert.equal(session.song, null)
  assert.equal(session.messages.length, 0)
  assert.equal(session.existingId, '')
})

test('together study uses its own group, honors chat policy and releases on room closure', async t => {
  const replies = { detail: { allow_chat: 0 }, status: { room_state: 0, groupid: '1234' } }
  const { session, first, called, id, timers } = roomApp(t, replies)
  await session.load('study')
  await session.join(id)
  await new Promise(setImmediate)
  assert.equal(called('join')[0].body.biz, '1000')
  assert.equal(called('sync_player')[0].domain, 'study')
  assert.equal(called('playlist')[0].domain, 'study')
  assert.equal(await session.order(first), false)
  assert.equal(await session.send('不可发送'), false)
  replies.sync_player = () => { throw Object.assign(new Error('房间不存在'), { code: 'TOGETHER_FAILED', businessCode: 55006 }) }
  await timers.advance(3000)
  assert.equal(session.room, null)
  assert.equal(session.song, null)
})

test('main wallpaper waits for its own generated theme and later manual selection is preserved', async () => {
  const first = 'a'.repeat(64)
  const second = 'b'.repeat(64)
  const requests = new Map([[first, deferred()], [second, deferred()]])
  const created = []
  const sampledImages = []
  let wallpaperVisible = false
  const app = loadApp({}, {
    settingsReady: true,
    settings: { custom: { theme: 'dark', backgroundImage: first, backgroundPaletteEnabled: true } },
    loadBackgroundSample: id => { sampledImages.push(id); return requests.get(id).promise },
    createWallpaperThemePatch: (custom, id, sample) => {
      created.push(sample.accent)
      return { theme: 'wallpaper-two', backgroundThemeSource: id }
    },
    setMainBackgroundVisible: visible => { wallpaperVisible = visible }
  })
  const imageEvent = url => ({ currentTarget: { getAttribute: () => url } })
  try {
    const firstUrl = app.mainBackgroundUrl.value
    app.setMainBackgroundLoaded(imageEvent(firstUrl), true)
    await vue.nextTick()
    assert.equal(app.mainBackgroundVisible.value, false)
    app.settings.custom.backgroundImage = second
    await vue.nextTick()
    const secondUrl = app.mainBackgroundUrl.value
    app.setMainBackgroundLoaded(imageEvent(firstUrl), true)
    requests.get(second).resolve({ accent: '#123456' })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(app.mainBackgroundVisible.value, false)
    app.setMainBackgroundLoaded(imageEvent(secondUrl), true)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(app.mainBackgroundVisible.value, true)
    assert.deepEqual(created, ['#123456'])
    assert.equal(app.settings.custom.theme, 'wallpaper-two')
    assert.equal(app.settings.custom.backgroundThemeSource, second)
    requests.get(first).resolve({ accent: '#abcdef' })
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(created, ['#123456'])
    app.settings.custom.theme = 'light'
    await vue.nextTick()
    assert.equal(app.mainBackgroundVisible.value, true)
    assert.equal(wallpaperVisible, true)
    app.setMainBackgroundLoaded(imageEvent(secondUrl), false)
    assert.equal(app.mainBackgroundVisible.value, false)
    await vue.nextTick()
    assert.equal(wallpaperVisible, false)
    app.provided.get('reloadMainBackground')(second)
    await vue.nextTick()
    app.setMainBackgroundLoaded(imageEvent(secondUrl), true)
    await vue.nextTick()
    assert.equal(app.mainBackgroundVisible.value, true)
    assert.equal(app.settings.custom.theme, 'light')
    assert.deepEqual(sampledImages, [first, second])
  } finally {
    await app.dispose()
  }
})

test('manual theme changes during wallpaper analysis win and consume that generation opportunity', async () => {
  const backgroundImage = 'a'.repeat(64)
  const sample = deferred()
  const app = loadApp({}, {
    settingsReady: true,
    settings: { custom: { theme: 'dark', backgroundImage, backgroundPaletteEnabled: true } },
    loadBackgroundSample: () => sample.promise,
    createWallpaperThemePatch: () => assert.fail('An older wallpaper request cannot replace the manual theme')
  })
  try {
    app.setMainBackgroundLoaded({ currentTarget: { getAttribute: () => app.mainBackgroundUrl.value } }, true)
    await vue.nextTick()
    app.settings.custom.theme = 'light'
    sample.resolve({ accent: '#125634' })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(app.settings.custom.backgroundThemeSource, backgroundImage)
    assert.equal(app.settings.custom.theme, 'light')
    assert.equal(app.mainBackgroundVisible.value, true)
  } finally {
    await app.dispose()
  }
})

test('renderer keeps a legacy wallpaper manual and remembers explicit background color mode', async () => {
  const backgroundImage = 'a'.repeat(64)
  const legacy = loadStore({ get: async () => ({ custom: { backgroundImage } }) })
  await legacy.initSettings()
  assert.equal(legacy.useSettingsStore().settings.custom.backgroundPaletteEnabled, false)
  const updated = loadStore({ get: async () => ({ custom: { backgroundImage, backgroundPaletteEnabled: true } }) })
  await updated.initSettings()
  assert.equal(updated.useSettingsStore().settings.custom.backgroundPaletteEnabled, true)
})

test('only committed searches enter persistent account history and blocked navigation does not create records', async t => {
  const stored = new Map()
  const localStorage = { getItem: key => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value), removeItem: key => stored.delete(key) }
  const app = loadApp({}, { localStorage }); t.after(() => app.dispose())
  app.searchDraft.value = 'unsubmitted'
  assert.equal(app.searchHistory.value.length, 0)
  await app.handleSearchRequest(' First ')
  await app.handleSearch({ filename: 'Singer - Second.mp3', singername: 'Singer' })
  await app.handleSearchRequest('First')
  assert.deepEqual([...app.searchHistory.value], ['First', 'Second'])
  app.currentView.value = 'settings'
  app.settingsViewRef.value = { flushEditableSettings: async () => false }
  assert.equal(await app.handleSearchRequest('blocked'), false)
  assert.deepEqual([...app.searchHistory.value], ['First', 'Second'])
  app.userInfo.value = { userid: 'account-a' }; app.userLoggedIn.value = true
  assert.deepEqual([...app.searchHistory.value], [])
  app.currentView.value = 'home'
  await app.handleSearchRequest('Private search')
  const reopened = loadApp({}, { localStorage }); t.after(() => reopened.dispose())
  assert.deepEqual([...reopened.searchHistory.value], ['First', 'Second'])
  reopened.userInfo.value = { userid: 'account-a' }; reopened.userLoggedIn.value = true
  assert.deepEqual([...reopened.searchHistory.value], ['Private search'])
  reopened.clearSearchHistory()
  assert.deepEqual([...reopened.searchHistory.value], [])
  reopened.userLoggedIn.value = false
  assert.deepEqual([...reopened.searchHistory.value], ['First', 'Second'])
})

test('history write errors keep searching usable and retry persists the latest keywords', async t => {
  let denied = true
  const stored = new Map()
  const localStorage = { getItem: key => stored.get(key) ?? null, removeItem: key => stored.delete(key),
    setItem(key, value) { if (denied) throw new Error('storage denied'); stored.set(key, value) } }
  const app = loadApp({}, { localStorage }); t.after(() => app.dispose())
  assert.equal(await app.handleSearchRequest('Song'), true)
  assert.equal(app.currentView.value, 'search')
  assert.deepEqual([...app.searchHistory.value], ['Song'])
  assert.ok(app.searchHistoryError.value)
  denied = false
  app.retrySearchHistory()
  assert.equal(app.searchHistoryError.value, '')
  assert.equal(stored.size, 1)
})

test('profile menus share the real editor, preserve failed settings and accept only current-account updates', async t => {
  const stored = new Map([['kugou_token', 'placeholder-token']])
  const localStorage = { getItem: key => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value), removeItem: key => stored.delete(key) }
  const app = loadApp({}, { localStorage }); t.after(() => app.dispose())
  await app.handleEditProfile()
  assert.equal(app.showLogin.value, true)
  assert.equal(app.profileEditorOpen.value, false)
  app.showLogin.value = false
  app.userInfo.value = { userid: 'account-a', username: 'Old', avatar: 'avatar', vip_type: 1 }
  app.userLoggedIn.value = true
  app.currentView.value = 'settings'
  app.settingsViewRef.value = { flushEditableSettings: async () => false }
  assert.equal(await app.handleEditProfile(), false)
  assert.equal(app.profileEditorOpen.value, false)
  app.currentView.value = 'home'
  assert.equal(await app.handleEditProfile(), true)
  assert.equal(app.profileEditorOpen.value, true)
  assert.equal(app.handleProfileUpdated({ userid: 'other', username: 'Wrong' }), false)
  assert.equal(app.userInfo.value.username, 'Old')
  assert.equal(app.handleProfileUpdated({ userid: 'account-a', username: 'New' }), true)
  assert.equal(app.userInfo.value.avatar, 'avatar')
  assert.equal(app.userInfo.value.vip_type, 1)
  assert.equal(JSON.parse(stored.get('kugou_userinfo')).username, 'New')
  assert.equal(stored.get('kugou_token'), 'placeholder-token')
  assert.equal(app.profileEditorOpen.value, true, 'the editor owns its close animation')
  app.handleLogout()
  assert.equal(app.profileEditorOpen.value, false)
})

test('detail navigation closes the overlay only after the requested navigation commits', async t => {
  const app = loadApp(); t.after(() => app.dispose())
  const confirmed = { hash: 'confirmed', name: 'Confirmed' }
  app.handlePlay(confirmed)
  app.handleSongDetails({ hash: 'version', name: 'Version' })
  assert.equal(app.detailsPanelMounted.value, true)
  await app.handleSearchRequest('Version')
  assert.equal(app.currentView.value, 'search')
  assert.equal(app.detailsVisible.value, false)
  assert.equal(app.detailsPanelMounted.value, true, 'the component survives to finish its own leave transition')
  assert.equal(app.currentSong.value.hash, confirmed.hash)
  app.handleSongDetails(confirmed)
  await app.handleNavigate('artist', { id: 7, name: 'Artist' })
  assert.equal(app.detailsVisible.value, false)
  app.currentView.value = 'settings'
  app.settingsViewRef.value = { flushEditableSettings: async () => false }
  app.handleSongDetails(confirmed)
  assert.equal(await app.handleNavigate('album', { id: 8, name: 'Album' }), false)
  assert.equal(app.detailsVisible.value, true, 'a failed save cannot discard the current overlay')
  app.handleAuthExpired()
  assert.equal(app.detailsPanelMounted.value, false, 'account cleanup also releases hidden private panel state')
  assert.equal(app.detailsSong.value, null)
})

test('play-next starts an empty queue and preserves a second selection during player mounting', async t => {
  const app = loadApp(); t.after(() => app.dispose())
  const first = { hash: 'first', name: 'First' }, second = { hash: 'second', name: 'Second' }
  assert.equal(await app.handlePlayNext(first), true)
  assert.equal(app.currentSong.value.hash, 'first')
  assert.deepEqual([...app.playlist.value.map(song => song.hash)], ['first'])
  const queued = []
  const adding = app.handlePlayNext(second)
  app.musicPlayerRef.value = { addToPlayNextQueue: song => queued.push(song.hash) }
  assert.equal(await adding, true)
  assert.deepEqual(queued, ['second'])
  assert.deepEqual([...app.playlist.value.map(song => song.hash)], ['first', 'second'])
  assert.equal(app.currentSong.value.hash, 'first')
  assert.equal(await app.handlePlayNext({ name: 'Invalid' }), false)
})

test('clearing a just-created queue cancels a late play-next mount callback', async t => {
  const app = loadApp(); t.after(() => app.dispose())
  await app.handlePlayNext({ hash: 'first', name: 'First' })
  const adding = app.handlePlayNext({ hash: 'second', name: 'Second' })
  app.handleClearPlaylist()
  const calls = []
  app.musicPlayerRef.value = { addToPlayNextQueue: song => calls.push(song.hash) }
  assert.equal(await adding, false)
  assert.equal(app.playlist.value.length, 0)
  assert.deepEqual(calls, [])
})

test('three synchronous play-next choices preserve every mounting priority and replacement cancels old choices', async t => {
  const app = loadApp(); t.after(() => app.dispose())
  const songs = ['first', 'second', 'third'].map(hash => ({ hash, name: hash }))
  const first = app.handlePlayNext(songs[0])
  const second = app.handlePlayNext(songs[1])
  const third = app.handlePlayNext(songs[2])
  const calls = []
  app.musicPlayerRef.value = { addToPlayNextQueue: song => calls.push(song.hash) }
  assert.deepEqual(await Promise.all([first, second, third]), [true, true, true])
  assert.deepEqual(calls, ['second', 'third'])
  assert.deepEqual([...app.playlist.value.map(song => song.hash)], ['first', 'second', 'third'])
  app.musicPlayerRef.value = null
  const old = app.handlePlayNext({ hash: 'obsolete', name: 'Obsolete' })
  await app.handlePlayAll(songs)
  app.musicPlayerRef.value = { addToPlayNextQueue: song => calls.push(song.hash) }
  assert.equal(await old, false)
  assert.deepEqual(calls, ['second', 'third'])
})

test('keyboard events already consumed by menus cannot trigger playback shortcuts', async t => {
  const app = loadApp({}, { settings: { shortcuts: { keys: { playPause: 'Space' } } } }); t.after(() => app.dispose())
  let toggles = 0
  app.musicPlayerRef.value = { togglePlay() { toggles++ } }
  const event = { key: ' ', defaultPrevented: true, target: { tagName: 'DIV', closest: () => null }, preventDefault() {} }
  app.handleKeyDown(event)
  assert.equal(toggles, 0)
  app.handleKeyDown({ ...event, defaultPrevented: false })
  assert.equal(toggles, 1)
})

test('the player audio-effects shortcut navigates immediately and focuses the section after lazy mounting', async t => {
  const app = loadApp(); t.after(() => app.dispose())
  app.currentSong.value = { hash: 'playing' }; app.playlist.value = [app.currentSong.value]
  const queue = app.playlist.value, song = app.currentSong.value, sections = []
  await app.handleOpenAudioEffects()
  assert.equal(app.currentView.value, 'settings')
  assert.equal(app.requestedSettingsSection.value, 'audioEffects')
  assert.equal(app.navigationHistory.value.length, 1)
  app.settingsViewRef.value = { scrollToSection: section => sections.push(section), flushEditableSettings: async () => true }
  await vue.nextTick()
  assert.deepEqual(sections, ['audioEffects'])
  assert.equal(app.requestedSettingsSection.value, '')
  assert.equal(app.currentSong.value, song); assert.equal(app.playlist.value, queue)
  await app.handleOpenAudioEffects()
  assert.equal(sections.at(-1), 'audioEffects')
  assert.equal(app.navigationHistory.value.length, 1, 'reopening the same section does not add duplicate history')
})

test('the audio-effects shortcut preserves failed settings drafts and cancels section focus when navigation is blocked', async t => {
  const app = loadApp(); t.after(() => app.dispose())
  const sections = []
  app.currentView.value = 'settings'
  app.settingsViewRef.value = { scrollToSection: section => sections.push(section), flushEditableSettings: async () => false }
  await vue.nextTick()
  await app.handleOpenAudioEffects()
  assert.deepEqual(sections, [])
  assert.equal(app.requestedSettingsSection.value, '')
  app.currentView.value = 'home'
  app.setInstallPreparation(true)
  await app.handleOpenAudioEffects()
  assert.equal(app.currentView.value, 'home')
  assert.equal(app.requestedSettingsSection.value, '')
  assert.deepEqual(sections, [])
})

test('song searches expose results and refill even an identical submitted query without changing playback', async t => {
  const app = loadApp()
  t.after(() => app.dispose())
  const playing = { hash: 'playing', name: 'Current Song' }
  app.currentSong.value = playing
  app.playlist.value = [playing, { hash: 'queued', name: 'Queued Song' }]
  app.playlistIndex.value = 0
  const queue = app.playlist.value
  let closed = 0
  app.musicPlayerRef.value = { closeLyrics() { closed++ }, showPlaylist: true }
  app.showLogin.value = true
  app.handleSearch({ FileName: 'Singer - New Song.mp3', SingerName: 'Singer' })
  assert.equal(app.searchQuery.value, 'New Song')
  assert.equal(app.searchDraft.value, 'New Song')
  assert.equal(app.currentView.value, 'search')
  assert.equal(app.showLogin.value, false)
  assert.equal(app.musicPlayerRef.value.showPlaylist, false)
  assert.equal(closed, 1)
  app.searchDraft.value = 'Unsubmitted edits'
  app.currentView.value = 'home'
  app.handleSearch({ OriSongName: 'New Song', SingerName: 'Different Singer' })
  assert.equal(app.searchDraft.value, 'New Song')
  assert.equal(app.searchQuery.value, 'New Song')
  assert.equal(app.currentSong.value.hash, 'playing')
  assert.equal(app.playlist.value, queue)
  assert.equal(app.playlistIndex.value, 0)
})

test('search drafts do not navigate until submitted and empty queries leave navigation unchanged', async t => {
  const app = loadApp()
  t.after(() => app.dispose())
  const initialView = app.currentView.value
  app.searchDraft.value = 'draft'
  assert.equal(app.currentView.value, initialView)
  assert.equal(app.searchQuery.value, '')
  for (const song of [null, {}, { singername: 'Artist' }]) app.handleSearch(song)
  for (const keyword of ['', '  ', null, {}]) app.handleSearchRequest(keyword)
  assert.equal(app.currentView.value, initialView)
  assert.equal(app.searchDraft.value, 'draft')
  app.handleSearchRequest('  Manual query  ')
  assert.equal(app.searchDraft.value, 'Manual query')
  assert.equal(app.searchQuery.value, 'Manual query')
  assert.equal(app.currentView.value, 'search')
})

test('page history unwinds artist and album browsing to the original search draft without touching playback', async t => {
  const app = loadApp()
  t.after(() => app.dispose())
  const playing = { hash: 'playing', name: 'Playing song' }
  app.currentSong.value = playing
  app.playlist.value = [playing]
  const queue = app.playlist.value
  app.handleSearchRequest('original query')
  app.searchDraft.value = 'unsubmitted search edits'
  const artist = { id: 10, name: 'Artist A' }
  app.handleNavigate('artist', artist)
  artist.name = 'caller changed this object'
  app.handleNavigate('album', { id: 20, name: 'Album B' })
  app.handleNavigate('artist', { id: 30, name: 'Artist C' })
  assert.equal(app.navigationHistory.value.length, 4)
  assert.equal(app.handleGoBack(), true)
  assert.equal(app.currentView.value, 'album')
  assert.equal(app.albumData.value.id, 20)
  app.handleGoBack()
  assert.equal(app.artistData.value.id, 10)
  assert.equal(app.artistData.value.name, 'Artist A', 'route parameters are copied from the caller')
  app.handleGoBack()
  assert.equal(app.currentView.value, 'search')
  assert.equal(app.searchQuery.value, 'original query')
  assert.equal(app.searchDraft.value, 'unsubmitted search edits')
  app.handleGoBack()
  assert.equal(app.currentView.value, 'home')
  assert.equal(app.canGoBack.value, false)
  assert.equal(app.handleGoBack(), false)
  assert.equal(app.playlist.value, queue)
  assert.equal(app.currentSong.value.hash, 'playing')
})

test('history restores the selected playlist and rank parameters after traversing other resources', async t => {
  const app = loadApp()
  t.after(() => app.dispose())
  app.handleLoginSuccess({ userid: 'example-account' })
  app.handleNavigate('playlist', { id: 'one', name: 'First playlist' })
  app.handleNavigate('artist', { id: 10, name: 'Artist' })
  app.handleNavigate('playlist', { id: 'two', name: 'Second playlist' })
  app.handleNavigate('rank', { rankid: 40, rankname: 'Chart' })
  app.handleGoBack()
  assert.equal(app.selectedPlaylistId.value, 'two')
  assert.equal(app.selectedPlaylistData.value.name, 'Second playlist')
  app.handleGoBack()
  assert.equal(app.currentView.value, 'artist')
  app.handleGoBack()
  assert.equal(app.currentView.value, 'playlist')
  assert.equal(app.selectedPlaylistId.value, 'one')
  assert.equal(app.selectedPlaylistData.value.name, 'First playlist')
  app.handleNavigate('rank', { rankid: 40, rankname: 'Chart' })
  app.handleNavigate('album', { id: 50, name: 'Album' })
  app.handleGoBack()
  assert.equal(app.currentView.value, 'rank')
  assert.equal(app.rankData.value.rankid, 40)
})

test('history and cache keys deduplicate only consecutive identical resources and submitted queries', async t => {
  const app = loadApp()
  t.after(() => app.dispose())
  app.handleNavigate('artist', { id: 10, name: 'Artist' })
  app.handleNavigate('artist', { id: '10', name: 'Updated artist label' })
  assert.equal(app.navigationHistory.value.length, 1)
  assert.equal(app.getPageKey('artist', { id: 0, name: 'First name' }), app.getPageKey('artist', { id: '', name: 'First name' }))
  assert.notEqual(app.getPageKey('artist', { id: null, name: 'First name' }), app.getPageKey('artist', { id: null, name: 'Second name' }))
  app.handleNavigate('album', { id: 20, name: 'Album' })
  app.handleNavigate('artist', { id: 10, name: 'Artist' })
  assert.equal(app.navigationHistory.value.length, 3, 'A to B to A remains a real browsing path')
  app.handleSearchRequest('query')
  const count = app.navigationHistory.value.length
  app.searchDraft.value = 'edited draft'
  app.handleSearchRequest(' query ')
  assert.equal(app.navigationHistory.value.length, count)
  assert.equal(app.searchDraft.value, 'query')
  for (const [view, data] of [['missing'], ['artist'], ['album'], ['rank'], ['playlist']]) {
    assert.equal(app.handleNavigate(view, data), false)
  }
  assert.equal(app.navigationHistory.value.length, count)
})

test('login back closes only its overlay while account changes discard content history', async t => {
  const app = loadApp()
  t.after(() => app.dispose())
  app.handleNavigate('artist', { id: 10, name: 'Artist' })
  app.handleShowLogin()
  assert.equal(app.navigationHistory.value.length, 1)
  app.handleGoBack()
  assert.equal(app.showLogin.value, false)
  assert.equal(app.currentView.value, 'artist')
  assert.equal(app.navigationHistory.value.length, 1)
  app.handleShowLogin()
  app.handleBackToMain()
  assert.equal(app.navigationHistory.value.length, 1)
  app.handleLoginSuccess({ userid: 'example-account' })
  assert.equal(app.navigationHistory.value.length, 0)
  assert.equal(app.canGoBack.value, false)
  app.handleNavigate('album', { id: 20, name: 'Album' })
  app.handleLogout()
  assert.equal(app.navigationHistory.value.length, 0)
  assert.equal(app.canGoBack.value, true, 'the login overlay can still close without history')
  app.handleGoBack()
  assert.equal(app.canGoBack.value, false)
  assert.equal(app.currentView.value, 'home')
  app.handleNavigate('artist', { id: 10, name: 'Artist' })
  app.handleAuthExpired()
  assert.equal(app.navigationHistory.value.length, 0)
  assert.equal(app.currentView.value, 'home')
})

const settingsExits = [
  ['back', app => app.handleGoBack(), 'home'],
  ['sidebar', app => app.handleNavigate('home'), 'home'],
  ['search', app => app.handleSearchRequest('next query'), 'search'],
  ['login', app => app.handleShowLogin(), 'settings'],
  ['close', app => app.handleCloseSettings(), 'home']
]

for (const [name, leave, target] of settingsExits) {
  test(`leaving settings through ${name} waits for saving, ignores repeated actions and retains failed drafts`, async t => {
    const app = loadApp()
    t.after(() => app.dispose())
    app.handleShowSettings()
    let saved = deferred()
    let saves = 0
    let closes = 0
    app.settingsViewRef.value = { flushEditableSettings: () => { saves++; return saved.promise } }
    app.musicPlayerRef.value = { closeLyrics() { closes++ }, showPlaylist: true }
    const first = leave(app)
    assert.equal(app.navigationPending.value, true)
    assert.equal(app.canGoBack.value, false)
    assert.equal(leave(app), false)
    assert.equal(app.handleNavigate('artist', { id: 10, name: 'Artist' }), false)
    await vue.nextTick()
    assert.equal(saves, 1)
    assert.equal(app.currentView.value, 'settings')
    assert.equal(app.navigationHistory.value.length, 1)
    saved.resolve(false)
    assert.equal(await first, false)
    assert.equal(app.currentView.value, 'settings')
    assert.equal(app.navigationHistory.value.length, 1)
    assert.equal(app.showLogin.value, false)
    assert.equal(app.musicPlayerRef.value.showPlaylist, true)
    assert.equal(closes, 0, 'a failed save does not close playback overlays')

    saved = deferred()
    const second = leave(app)
    await vue.nextTick()
    saved.resolve(true)
    assert.equal(await second, true)
    assert.equal(app.currentView.value, target)
    assert.equal(app.navigationPending.value, false)
    assert.equal(app.showLogin.value, name === 'login')
    if (name === 'search') {
      assert.equal(app.searchQuery.value, 'next query')
      assert.equal(app.searchDraft.value, 'next query')
      assert.equal(app.musicPlayerRef.value.showPlaylist, false)
      assert.equal(closes, 1)
    }
  })
}

test('unexpected setting-save rejections leave both the page and navigation history intact', async t => {
  const app = loadApp()
  t.after(() => app.dispose())
  app.handleShowSettings()
  app.settingsViewRef.value = { flushEditableSettings: async () => { throw new Error('storage unavailable') } }
  assert.equal(await app.handleGoBack(), false)
  assert.equal(app.currentView.value, 'settings')
  assert.equal(app.navigationHistory.value.length, 1)
  assert.equal(app.navigationPending.value, false)
})

test('navigation captures the latest search draft after a settings save finishes', async t => {
  const app = loadApp()
  t.after(() => app.dispose())
  app.handleShowSettings()
  const saving = deferred()
  app.settingsViewRef.value = { flushEditableSettings: () => saving.promise }
  const navigation = app.handleNavigate('artist', { id: 10, name: 'Artist' })
  app.searchDraft.value = 'edited while waiting'
  await vue.nextTick()
  saving.resolve(true)
  assert.equal(await navigation, true)
  assert.equal(app.searchDraft.value, 'edited while waiting')
  app.handleGoBack()
  assert.equal(app.currentView.value, 'settings')
  assert.equal(app.searchDraft.value, 'edited while waiting')
})

test('starting and canceling installation invalidates an earlier pending navigation', async t => {
  const app = loadApp()
  t.after(() => app.dispose())
  app.handleShowSettings()
  const saving = deferred()
  app.settingsViewRef.value = { flushEditableSettings: () => saving.promise }
  const navigation = app.handleSearchRequest('stale destination')
  await vue.nextTick()
  app.setInstallPreparation(true)
  assert.equal(app.canGoBack.value, false)
  assert.equal(app.handleNavigate('home'), false)
  app.setInstallPreparation(false)
  saving.resolve(true)
  assert.equal(await navigation, false)
  assert.equal(app.currentView.value, 'settings')
  assert.equal(app.navigationHistory.value.length, 1)
})

for (const action of ['login', 'logout', 'expired', 'unmount']) {
  test(`${action} invalidates a navigation waiting for settings to save`, async () => {
    const app = loadApp()
    app.handleShowSettings()
    const saving = deferred()
    app.settingsViewRef.value = { flushEditableSettings: () => saving.promise }
    const navigation = app.handleSearchRequest('stale destination')
    await vue.nextTick()
    if (action === 'login') app.handleLoginSuccess({ userid: 'new-account' })
    if (action === 'logout') app.handleLogout()
    if (action === 'expired') app.handleAuthExpired()
    if (action === 'unmount') await app.dispose()
    saving.resolve(true)
    assert.equal(await navigation, false)
    assert.notEqual(app.currentView.value, 'search')
    assert.notEqual(app.searchDraft.value, 'stale destination')
    if (action !== 'unmount') {
      assert.equal(app.navigationHistory.value.length, 0)
      await app.dispose()
    }
  })
}

test('cached page scroll restoration remains independent from navigation snapshots', async t => {
  const app = loadApp()
  t.after(() => app.dispose())
  const element = { scrollTop: 480, inert: false, isConnected: true }
  app.rememberPageScroll(element)
  assert.equal(element.inert, true)
  element.scrollTop = 0
  app.restorePageScroll(element)
  await vue.nextTick()
  assert.equal(element.inert, false)
  assert.equal(element.scrollTop, 480)
  const uncached = { scrollTop: 0, inert: true, isConnected: true }
  app.restorePageScroll(uncached)
  await vue.nextTick()
  assert.equal(uncached.scrollTop, 0)
  app.handleNavigate('artist', { id: 1, name: 'Artist 1' })
  for (let id = 2; id <= 15; id++) app.handleNavigate('artist', { id, name: `Artist ${id}` })
  for (let id = 14; id >= 1; id--) {
    app.handleGoBack()
    assert.equal(app.artistData.value.id, id, 'history still addresses resources beyond the cache capacity')
  }
})

test('titlebar renders an accessible back button that follows history availability and hides behind lyrics', t => {
  const filename = path.join(root, 'src/components/layout/TitleBar.vue')
  const { descriptor } = parse(fs.readFileSync(filename, 'utf8'), { filename })
  const sandbox = vm.createContext({
    logger: quietLogger, window: {}, module: { exports: {} },
    minimizeIcon: '', maximizeIcon: '', restoreIcon: '', closeIcon: '',
    UserMenu: { render: () => null }
  })
  vm.runInContext(stripImports(descriptor.script.content).replace('export default', 'module.exports ='), sandbox)
  const compiled = compileTemplate({
    source: descriptor.template.content, filename, id: 'titlebar-navigation',
    compilerOptions: { mode: 'function', hoistStatic: false }
  })
  assert.deepEqual(compiled.errors, [])
  const render = new Function('Vue', compiled.code)({ ...vue, Transition: { setup(_props, { slots }) { return () => slots.default?.()[0] } }, vModelText: {} })
  const makeNode = (type, text = '') => ({ type, text, props: {}, children: [], parent: null })
  const renderer = vue.createRenderer({
    createElement: makeNode,
    createText: text => makeNode('text', text), createComment: text => makeNode('comment', text),
    setText: (node, text) => { node.text = text }, setElementText: (node, text) => { node.text = text },
    patchProp: (node, key, _previous, value) => { node.props[key] = value },
    insert(node, parent, anchor) {
      if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1)
      node.parent = parent
      const index = anchor ? parent.children.indexOf(anchor) : -1
      parent.children.splice(index < 0 ? parent.children.length : index, 0, node)
    },
    remove(node) { if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1) },
    parentNode: node => node.parent,
    nextSibling: node => node.parent?.children[node.parent.children.indexOf(node) + 1] || null
  })
  let backs = 0
  const canGoBack = vue.ref(false)
  const lyrics = vue.ref(false)
  const component = { ...sandbox.module.exports, render }
  const ui = renderer.createApp({ render: () => vue.h(component, {
    canGoBack: canGoBack.value, isLyricViewVisible: lyrics.value, onBack: () => backs++
  }) })
  const container = makeNode('root')
  ui.mount(container)
  t.after(() => ui.unmount())
  const findBack = node => node.props['aria-label'] === '返回上一页' ? node : node.children.map(findBack).find(Boolean)
  assert.equal(findBack(container).props.disabled, true)
  assert.equal(findBack(container).props.type, 'button')
  canGoBack.value = true
  return vue.nextTick().then(() => {
    const back = findBack(container)
    assert.equal(back.props.disabled, false)
    back.props.onClick()
    assert.equal(backs, 1)
    lyrics.value = true
    return vue.nextTick()
  }).then(() => { assert.equal(findBack(container), undefined) })
})

test('fullscreen switching feedback updates and clears without replacing the confirmed title or lyrics', async t => {
  const filename = path.join(root, 'src/components/player/LyricView.vue')
  const { descriptor } = parse(fs.readFileSync(filename, 'utf8'), { filename })
  const stub = { inheritAttrs: false, render: () => null }
  const logic = vm.runInNewContext(stripImports(fs.readFileSync(path.join(root, 'src/components/player/LyricView.js'), 'utf8'))
    .replace('export default', 'const component =') + '\ncomponent', {
    logger: quietLogger, process: { env: { NODE_ENV: 'test' } },
    window: { innerWidth: 1200, innerHeight: 800 }, useSettingsStore: () => ({ settings: { playback: {} } }),
    ContextMenu: stub, ArtistLinks: stub, ArtworkCover: stub, VolumeControl: stub, LibraryActions: stub, AnimatedSlider: loadAnimatedSlider(), LyricTimingControl: stub,
    ...loadModule('src/utils/songMetadata.js', {}, ['getSongSearchKeyword']),
    repeatAllIcon: '', repeatOneIcon: '', shuffleIcon: ''
  })
  const compiled = compileTemplate({ source: descriptor.template.content, filename, id: 'lyric-switch-feedback',
    compilerOptions: { mode: 'function', hoistStatic: false } })
  assert.deepEqual(compiled.errors, [])
  const render = new Function('Vue', compiled.code)({ ...vue,
    Transition: { inheritAttrs: false, setup(_props, { slots }) { return () => slots.default?.() } } })
  // Audio timing and layout are covered by player tests; this mounts the production template and props.
  const component = { ...logic, render, watch: {}, mounted() {}, beforeUnmount() {},
    data() { return { ...logic.data.call(this), parsedLyrics: [{ time: 0, text: '仍在播放的歌词' }] } },
    methods: { ...logic.methods, getLyricLineStyle: () => ({}), createLyricLineRef: () => () => {} }
  }
  const makeNode = (type, text = '') => ({ type, text, props: {}, children: [], parent: null })
  const renderer = vue.createRenderer({
    createElement: makeNode, createText: text => makeNode('text', text), createComment: text => makeNode('comment', text),
    setText: (node, text) => { node.text = text }, setElementText: (node, text) => { node.text = text; node.children = [] },
    patchProp: (node, key, _previous, value) => { node.props[key] = value },
    insert(node, parent, anchor) {
      if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1)
      node.parent = parent
      const index = anchor ? parent.children.indexOf(anchor) : -1
      parent.children.splice(index < 0 ? parent.children.length : index, 0, node)
    },
    remove(node) { if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1); node.parent = null },
    parentNode: node => node.parent,
    nextSibling: node => node.parent?.children[node.parent.children.indexOf(node) + 1] || null
  })
  const state = vue.reactive({ song: { hash: 'A', name: '当前已确认歌曲' }, switchingTrackName: '' })
  const app = renderer.createApp({ render: () => vue.h(component, { ...state, visible: true,
    lyrics: '[00:00.00]仍在播放的歌词', currentPlayTime: 30, duration: 180 }) })
  const container = makeNode('root')
  app.mount(container)
  t.after(() => app.unmount())
  const all = node => [node, ...node.children.flatMap(all)]
  const byClass = name => all(container).filter(node => String(node.props.class || '').split(' ').includes(name))
  const title = byClass('song-title-search')[0]
  const lyricLine = byClass('lyric-line')[0]
  const text = node => node.type === 'comment' ? '' : node.text + node.children.map(text).join('')
  assert.equal(logic.props.switchingTrackName.default, '')
  assert.equal(byClass('track-switch-status').length, 0)
  const liveRegion = byClass('track-switch-status-stage')[0]
  assert.equal(liveRegion.props.role, 'status')
  assert.equal(liveRegion.props['aria-live'], 'polite')
  for (const target of ['待播歌曲 B', '最新歌曲 C']) {
    state.switchingTrackName = target
    await vue.nextTick()
    assert.equal(byClass('track-switch-status').length, 1)
    assert.equal(text(byClass('track-switch-status')[0]), `正在切换到 ${target}…`)
    assert.equal(byClass('song-title-search')[0], title)
    assert.equal(text(title), '当前已确认歌曲')
    assert.equal(byClass('lyric-line')[0], lyricLine)
    assert.equal(text(lyricLine), '仍在播放的歌词')
  }
  state.switchingTrackName = ''
  await vue.nextTick()
  assert.equal(byClass('track-switch-status').length, 0)
  assert.equal(byClass('song-title-search')[0], title)
  assert.equal(byClass('lyric-line')[0], lyricLine)
})

test('renderer settings normalize independent track transition preferences and retain disabled values', async () => {
  const keys = ['smoothTrackSwitch', 'preloadNextTrack', 'skipTrailingSilence']
  for (const value of [undefined, true, false, 'true', 'false', 1, 0, null, {}, []]) {
    const playback = value === undefined ? {} : Object.fromEntries(keys.map(key => [key, value]))
    const loaded = loadStore({ get: async () => ({ schemaVersion: 1, playback }) })
    await loaded.initSettings()
    const store = loaded.useSettingsStore()
    for (const key of keys) {
      assert.equal(store.defaults().playback[key], true)
      assert.equal(store.settings.playback[key], typeof value === 'boolean' ? value : true)
    }
    await store.updateSettings({ playback: { smoothTrackSwitch: false, preloadNextTrack: true, skipTrailingSilence: false } })
    await store.updateSettings({ playback: { quality: '320' } })
    for (const key of keys) assert.equal(store.settings.playback[key], key === 'preloadNextTrack')
    assert.equal(store.settings.schemaVersion, 1)
  }
})

test('track transition settings remain searchable and preserve failed drafts before an independent retry', async () => {
  const keys = ['smoothTrackSwitch', 'preloadNextTrack', 'skipTrailingSilence']
  const fixture = await queuedSettingsFixture()
  const view = loadSettingsView(fixture.store)
  try {
    const options = view.playbackOptions.filter(option => keys.includes(option.id))
    assert.equal(options.length, 3)
    view.sectionRefs.playback.value = {
      querySelectorAll: () => options.map(option => ({ textContent: option.label }))
    }
    for (const option of options) {
      view.searchQuery.value = option.label
      assert.equal(view.searchResults.value.length, 1)
      assert.equal(view.searchResults.value[0].id, 'playback')
      assert.equal(view.searchResults.value[0].matches[0].label, option.label)
    }
    for (const key of keys) view.localSettings.playback[key] = false
    const failed = view.flushEditableSettings()
    await fixture.flush()
    fixture.requests[0].reject(new Error('Disk full'))
    assert.equal(await failed, false)
    for (const key of keys) {
      assert.equal(view.localSettings.playback[key], false)
      assert.equal(fixture.store.settings.playback[key], true)
    }
    assert.equal(view.saveState.value, 'error')
    view.localSettings.playback.preloadNextTrack = true
    const retry = view.flushEditableSettings()
    await fixture.flush()
    fixture.commit(1)
    assert.equal(await retry, true)
    for (const key of keys) assert.equal(fixture.current().playback[key], key === 'preloadNextTrack')
  } finally { view.dispose() }
})

test('renderer close preferences migrate old data, reject invalid values and survive partial updates and reopening', async () => {
  for (const value of [undefined, true, false, 'true', 'false', 1, 0, null, {}, []]) {
    let current = { schemaVersion: 1, software: { minimizeToTray: value, promptBeforeClose: value } }
    const bridge = {
      get: async () => current,
      set: async snapshot => { current = JSON.parse(JSON.stringify(snapshot)); return current }
    }
    const loaded = loadStore(bridge)
    await loaded.initSettings()
    const store = loaded.useSettingsStore()
    assert.equal(store.defaults().software.promptBeforeClose, true)
    assert.equal(store.defaults().software.minimizeToTray, false)
    assert.equal(store.settings.software.promptBeforeClose, typeof value === 'boolean' ? value : true)
    assert.equal(store.settings.software.minimizeToTray, value === true)
    for (const minimizeToTray of [true, false]) {
      await store.updateSettings({ software: { minimizeToTray, promptBeforeClose: false } })
      await store.updateSettings({ software: { defaultPage: 'favorites' } })
      const reopened = loadStore(bridge)
      await reopened.initSettings()
      assert.equal(reopened.useSettingsStore().settings.software.minimizeToTray, minimizeToTray)
      assert.equal(reopened.useSettingsStore().settings.software.promptBeforeClose, false)
      assert.equal(reopened.useSettingsStore().settings.software.defaultPage, 'favorites')
    }
  }
})

test('close settings retain both failed preferences and can restore the prompt after retrying', async () => {
  const fixture = await queuedSettingsFixture()
  const view = loadSettingsView(fixture.store, undefined, { clock: sessionClock() })
  try {
    view.localSettings.software.minimizeToTray = true
    view.localSettings.software.promptBeforeClose = false
    const failed = view.flushEditableSettings()
    await fixture.flush()
    fixture.requests[0].reject(new Error('Disk full'))
    assert.equal(await failed, false)
    assert.equal(view.localSettings.software.minimizeToTray, true)
    assert.equal(view.localSettings.software.promptBeforeClose, false)
    assert.equal(fixture.store.settings.software.minimizeToTray, false)
    assert.equal(fixture.store.settings.software.promptBeforeClose, true)
    assert.equal(view.saveState.value, 'error')
    const retry = view.flushEditableSettings()
    await fixture.flush()
    fixture.commit(1)
    assert.equal(await retry, true)
    assert.equal(fixture.current().software.minimizeToTray, true)
    assert.equal(fixture.current().software.promptBeforeClose, false)

    view.localSettings.software.minimizeToTray = false
    view.localSettings.software.promptBeforeClose = true
    const restoring = view.flushEditableSettings()
    await fixture.flush()
    fixture.commit(2)
    assert.equal(await restoring, true)
    assert.equal(fixture.current().software.minimizeToTray, false)
    assert.equal(fixture.current().software.promptBeforeClose, true)
  } finally { view.dispose() }
})

test('remembering a close choice outside settings updates its controls without losing an unrelated draft', async () => {
  const fixture = await queuedSettingsFixture()
  const view = loadSettingsView(fixture.store, undefined, { clock: sessionClock() })
  try {
    view.localSettings.software.defaultPage = 'favorites'
    const external = fixture.current()
    external.software.minimizeToTray = true
    external.software.promptBeforeClose = false
    fixture.publish(external)
    await vue.nextTick()
    assert.equal(view.localSettings.software.minimizeToTray, true)
    assert.equal(view.localSettings.software.promptBeforeClose, false)
    assert.equal(view.localSettings.software.defaultPage, 'favorites')
    const saved = view.flushEditableSettings()
    await fixture.flush()
    fixture.commit(0)
    assert.equal(await saved, true)
    assert.equal(fixture.current().software.minimizeToTray, true)
    assert.equal(fixture.current().software.promptBeforeClose, false)
    assert.equal(fixture.current().software.defaultPage, 'favorites')
  } finally { view.dispose() }
})

test('the volume curve is opt-in, searchable and saved independently of the slider percentage', async () => {
  for (const value of [undefined, 'true', 1, false, true]) {
    const loaded = loadStore({ get: async () => ({ playback: { volumeCurveEnabled: value } }) })
    await loaded.initSettings()
    const store = loaded.useSettingsStore()
    assert.equal(store.defaults().playback.volumeCurveEnabled, false)
    assert.equal(store.settings.playback.volumeCurveEnabled, value === true)
  }
  const fixture = await queuedSettingsFixture()
  const view = loadSettingsView(fixture.store)
  try {
    const option = view.playbackOptions.find(option => option.id === 'volumeCurveEnabled')
    assert.match(option.label, /音量曲线/)
    view.sectionRefs.playback.value = { querySelectorAll: () => [{ textContent: option.label }] }
    view.searchQuery.value = '音量曲线'
    assert.equal(view.searchResults.value[0].id, 'playback')
    for (const enabled of [true, false]) {
      view.localSettings.playback.volumeCurveEnabled = enabled
      const saving = view.flushEditableSettings()
      await fixture.flush()
      fixture.commit(fixture.requests.length - 1)
      assert.equal(await saving, true)
      assert.equal(fixture.current().playback.volumeCurveEnabled, enabled)
      assert.equal(fixture.current().session.playbackState.volume, 80)
    }
  } finally { view.dispose() }
})

test('renderer settings migrate the previous restart preference and preserve explicit toggles', async () => {
  for (const value of [undefined, true, false, 'true', 'false', 1, 0, null, {}, []]) {
    const playback = value === undefined ? {} : { restartOnPreviousNearEnd: value }
    const loaded = loadStore({ get: async () => ({ schemaVersion: 1, playback }) })
    await loaded.initSettings()
    const store = loaded.useSettingsStore()
    assert.equal(store.defaults().playback.restartOnPreviousNearEnd, false)
    assert.equal(store.settings.playback.restartOnPreviousNearEnd, value === true)
    for (const enabled of [true, false]) {
      await store.updateSettings({ playback: { restartOnPreviousNearEnd: enabled } })
      await store.updateSettings({ playback: { quality: '320' } })
      assert.equal(store.settings.playback.restartOnPreviousNearEnd, enabled)
    }
  }
})

test('previous restart settings retain a failed draft and save both toggles through the existing queue', async () => {
  const fixture = await queuedSettingsFixture()
  const view = loadSettingsView(fixture.store)
  try {
    assert.equal(view.localSettings.playback.restartOnPreviousNearEnd, false)
    view.localSettings.playback.restartOnPreviousNearEnd = true
    const failed = view.flushEditableSettings()
    await fixture.flush()
    fixture.requests[0].reject(new Error('Disk full'))
    assert.equal(await failed, false)
    assert.equal(view.localSettings.playback.restartOnPreviousNearEnd, true)
    assert.equal(fixture.store.settings.playback.restartOnPreviousNearEnd, false)
    assert.equal(view.saveState.value, 'error')
    const retry = view.flushEditableSettings()
    await fixture.flush()
    fixture.commit(1)
    assert.equal(await retry, true)
    assert.equal(fixture.current().playback.restartOnPreviousNearEnd, true)
    view.localSettings.playback.restartOnPreviousNearEnd = false
    const disabling = view.flushEditableSettings()
    await fixture.flush()
    fixture.commit(2)
    assert.equal(await disabling, true)
    assert.equal(fixture.current().playback.restartOnPreviousNearEnd, false)
  } finally { view.dispose() }
})

test('settings initialization writes once and leaves browser paths unset', async () => {
  let writes = 0
  const storeModule = loadStore({ get: async () => null, set: async () => { writes++ } })
  await storeModule.initSettings()
  const store = storeModule.useSettingsStore()
  assert.equal(writes, 1)
  assert.equal(store.settings.download.downloadPath, '')
  assert.equal(store.settings.download.cachePath, '')
})

test('startup settings reads begin together and apply persisted choices before becoming ready', async () => {
  const defaults = deferred()
  const paths = deferred()
  const saved = deferred()
  const reads = []
  let onUpdate
  let writes = 0
  const loaded = loadStore({
    getDefaults() { reads.push('defaults'); return defaults.promise },
    getDefaultPaths() { reads.push('paths'); return paths.promise },
    get() { reads.push('settings'); return saved.promise },
    set() { writes++; return Promise.resolve() },
    onUpdate(callback) { onUpdate = callback; return () => {} }
  })
  const initialization = loaded.initSettings()
  const store = loaded.useSettingsStore()
  assert.deepEqual(reads, ['defaults', 'paths', 'settings'])
  assert.equal(store.ready.value, false)
  saved.resolve({ schemaVersion: 1, custom: { theme: 'light' }, download: { downloadPath: '/saved/music' } })
  defaults.resolve({ software: { defaultPage: 'favorites' } })
  await Promise.resolve()
  assert.equal(store.ready.value, false, 'the initial snapshot waits for all required defaults')
  paths.resolve({ downloadPath: '/default/music', cachePath: '/default/cache' })
  await initialization
  assert.equal(store.ready.value, true)
  assert.equal(store.settings.custom.theme, 'light')
  assert.equal(store.settings.software.defaultPage, 'favorites')
  assert.equal(store.settings.download.downloadPath, '/saved/music')
  assert.equal(store.settings.download.cachePath, '/default/cache')
  assert.equal(writes, 0, 'an existing snapshot is not written back during initialization')
  onUpdate({ schemaVersion: 1, custom: { theme: 'dark' } })
  assert.equal(store.settings.custom.theme, 'dark')
  assert.equal(store.settings.download.cachePath, '/default/cache', 'later broadcasts reuse resolved defaults')
})

test('startup settings keep the saved snapshot when parallel default reads fail', async () => {
  const reads = []
  let writes = 0
  const loaded = loadStore({
    getDefaults: async () => { reads.push('defaults'); throw new Error('defaults unavailable') },
    getDefaultPaths: async () => { reads.push('paths'); throw new Error('paths unavailable') },
    get: async () => { reads.push('settings'); return { schemaVersion: 1, custom: { theme: 'light' } } },
    set: async () => { writes++ }
  })
  await loaded.initSettings()
  const store = loaded.useSettingsStore()
  assert.deepEqual(reads, ['defaults', 'paths', 'settings'])
  assert.equal(store.settings.custom.theme, 'light')
  assert.equal(store.settings.download.downloadPath, '')
  assert.equal(store.ready.value, true)
  assert.equal(writes, 0)
})

test('lazy pages load on first navigation and retain their KeepAlive state and component refs', async t => {
  const sourceApp = loadApp()
  t.after(() => sourceApp.dispose())
  const gate = deferred()
  let loads = 0
  let mounts = 0
  const FavoritePage = sourceApp.createLazyView('收藏', () => { loads++; return gate.promise })
  const makeNode = (type, text = '') => ({ type, text, children: [], parent: null })
  const renderer = vue.createRenderer({
    createElement: makeNode,
    createText: text => makeNode('text', text),
    createComment: text => makeNode('comment', text),
    setText: (node, text) => { node.text = text },
    setElementText: (node, text) => { node.text = text; node.children = [] },
    patchProp() {},
    insert(node, parent, anchor) {
      if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1)
      node.parent = parent
      const index = anchor ? parent.children.indexOf(anchor) : -1
      parent.children.splice(index < 0 ? parent.children.length : index, 0, node)
    },
    remove(node) {
      if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1)
      node.parent = null
    },
    parentNode: node => node.parent,
    nextSibling: node => node.parent?.children[node.parent.children.indexOf(node) + 1] || null
  })
  const page = vue.ref('home')
  const activePage = vue.ref(null)
  const HomePage = { name: 'HomeView', render: () => vue.h('div', 'home') }
  const ui = renderer.createApp({
    render: () => vue.h(vue.KeepAlive, { include: sourceApp.cachedPageNames, max: 12 }, {
      default: () => [vue.h(page.value === 'home' ? HomePage : FavoritePage, { key: page.value, ref: activePage })]
    })
  })
  ui.mount(makeNode('root'))
  t.after(() => ui.unmount())
  assert.equal(loads, 0, 'the initial home page must not load other views')
  page.value = 'favorite'
  await vue.nextTick()
  assert.equal(loads, 1)
  gate.resolve({
    name: 'FavoriteView',
    setup(_props, { expose }) {
      const query = vue.ref('')
      expose({ query })
      vue.onMounted(() => { mounts++ })
      return () => vue.h('div', query.value)
    }
  })
  await new Promise(resolve => setImmediate(resolve))
  await vue.nextTick()
  assert.ok(activePage.value, 'async components forward refs to the resolved view')
  activePage.value.query = 'remembered search'
  page.value = 'home'
  await vue.nextTick()
  page.value = 'favorite'
  await vue.nextTick()
  assert.equal(activePage.value.query, 'remembered search')
  assert.equal(loads, 1)
  assert.equal(mounts, 1, 'the cached resolved view is reactivated without remounting')
})

test('settings initialization handles a rejected persistence operation', async () => {
  let writes = 0
  const storeModule = loadStore({
    get: async () => null,
    set: async () => { writes++; throw new Error('disk unavailable') }
  })
  await storeModule.initSettings()
  assert.equal(writes, 1)
  assert.equal(storeModule.useSettingsStore().ready.value, true)
  assert.ok(storeModule.useSettingsStore().error.value)
})

test('a patch with no snapshot reply commits only the sent volume and rolls back a failed later edit', async () => {
  const gate = deferred()
  const started = deferred()
  let calls = 0
  const loaded = loadStore({
    get: async () => calls ? null : { session: { playlist: [{ hash: 'A' }] } },
    async patch() {
      if (++calls === 1) { started.resolve(); return gate.promise }
      throw new Error('Later write failed')
    }
  })
  await loaded.initSettings()
  const store = loaded.useSettingsStore()
  const volume = store.saveSessionSnapshot({ playbackState: { volume: 17 } })
  await started.promise
  const later = assert.rejects(store.updateSettings({ playback: { volumeCurveEnabled: true } }), /Later write failed/)
  gate.resolve()
  await volume
  await later
  assert.equal(store.settings.session.playlist[0].hash, 'A')
  assert.equal(store.settings.session.playbackState.volume, 17)
  assert.equal(store.settings.playback.volumeCurveEnabled, false)
})

test('an earlier settings broadcast cannot erase a pending session when another edit is queued', async () => {
  const fixture = await queuedSettingsFixture()
  const { store, requests } = fixture
  const first = store.updateSettings({ custom: { theme: 'light' } })
  await fixture.flush()
  assert.equal(requests.length, 1)
  const session = store.saveSessionSnapshot({ playbackState: { currentTime: 99 } })
  assert.equal(requests.length, 1, 'only one snapshot can be in flight')
  fixture.commit(0)
  assert.equal(store.settings.session.playbackState.currentTime, 99, 'old broadcast preserves optimistic progress')
  const third = store.updateSettings({ software: { defaultPage: 'favorites' } })
  await first
  await fixture.flush()
  assert.equal(requests.length, 2)
  assert.equal(requests[1].payload.session.playbackState.currentTime, 99)
  assert.equal(requests[1].payload.software.defaultPage, 'favorites')
  fixture.commit(1)
  await Promise.all([session, third])
  assert.equal(requests.length, 2, 'later queued edits already included in the successful snapshot need no extra write')
  assert.equal(store.settings.session.playbackState.currentTime, 99)
  assert.equal(fixture.current().session.playbackState.currentTime, 99)
})

test('current-schema settings also fill missing sections without overwriting stored choices', async () => {
  const loaded = loadStore({
    get: async () => ({ schemaVersion: 1, custom: { theme: 'light' }, software: { minimizeToTray: true } })
  })
  await loaded.initSettings()
  const { settings } = loaded.useSettingsStore()
  assert.equal(settings.custom.theme, 'light')
  assert.equal(settings.software.minimizeToTray, true)
  assert.equal(settings.shortcuts.keys.playPause, 'Space')
  assert.equal(settings.session.playbackState.currentTime, 0)
})

test('artist pagination failures are diagnosed and release the loading guard', async () => {
  const script = stripImports(fs.readFileSync(path.join(root, 'src/views/logic/ArtistView.js'), 'utf8'))
    .replace('export default', 'module.exports =')
  const diagnostics = []
  const sandbox = vm.createContext({
    module: { exports: {} }, ContextMenu: {}, ArtworkCover: {}, SongBadges: {}, SongTitle: {}, ArtistLinks: {}, LibraryActions: {}, nextplayIcon: '',
    ...loadModule('src/utils/songMetadata.js', {}, ['getSongArtists']),
    logger: { error: (...args) => diagnostics.push(args) },
    getArtistAudios: async () => { throw new Error('Network unavailable') }
  })
  vm.runInContext(script, sandbox)
  const view = {
    hasMore: true, loadingMore: false, id: 1, page: 2, pagesize: 30, songs: [],
    $nextTick: callback => callback(), patchMissingCovers() {}, patchSongCoversFromAlbum() {}
  }
  await assert.doesNotReject(sandbox.module.exports.methods.loadMore.call(view))
  assert.equal(view.loadingMore, false)
  assert.equal(view.page, 2)
  assert.equal(diagnostics[0][2].message, 'Network unavailable')
})

test('a failed commit rolls back its own changes while later edits still persist', async () => {
  const fixture = await queuedSettingsFixture()
  const { store, requests } = fixture
  const first = store.updateSettings({ custom: { theme: 'light' } })
  const failed = assert.rejects(first, /disk unavailable/)
  await fixture.flush()
  const session = store.saveSessionSnapshot({ playbackState: { currentTime: 99 } })
  const third = store.updateSettings({ software: { defaultPage: 'favorites' } })
  requests[0].reject(new Error('disk unavailable'))
  await failed
  await fixture.flush()
  assert.equal(requests.length, 2)
  assert.equal(requests[1].payload.custom.theme, 'dark')
  assert.equal(requests[1].payload.session.playbackState.currentTime, 99)
  assert.equal(requests[1].payload.software.defaultPage, 'favorites')
  fixture.commit(1)
  await Promise.all([session, third])
  assert.equal(store.settings.custom.theme, 'dark')
  assert.equal(store.settings.session.playbackState.currentTime, 99)
  assert.equal(store.settings.software.defaultPage, 'favorites')
  assert.equal(store.error.value, null)
})

test('edits made during an asynchronous rollback remain queued and are saved', async () => {
  const fixture = await queuedSettingsFixture()
  const { store, requests } = fixture
  const first = store.updateSettings({ custom: { theme: 'light' } })
  const failed = assert.rejects(first, /disk unavailable/)
  await fixture.flush()
  const rollback = deferred()
  fixture.setReadHook(() => rollback.promise)
  requests[0].reject(new Error('disk unavailable'))
  await fixture.flush()
  const later = store.saveSessionSnapshot({ playbackState: { currentTime: 75 } })
  rollback.resolve(fixture.current())
  await failed
  await fixture.flush()
  assert.equal(requests[1].payload.session.playbackState.currentTime, 75)
  fixture.setReadHook(null)
  fixture.commit(1)
  await later
  assert.equal(store.settings.session.playbackState.currentTime, 75)
})

test('normalized commit results and idle external updates are accepted without feedback writes', async () => {
  const fixture = await queuedSettingsFixture()
  const { store, requests } = fixture
  const update = store.updateSettings({ software: { autoLaunch: true } })
  await fixture.flush()
  fixture.commit(0, snapshot => {
    snapshot.software.autoLaunch = false
    return snapshot
  }, false)
  await update
  assert.equal(store.settings.software.autoLaunch, false)
  const external = fixture.current()
  external.custom.theme = 'light'
  external.session.playbackState.currentTime = 30
  fixture.publish(external)
  await fixture.flush()
  assert.equal(store.settings.custom.theme, 'light')
  assert.equal(store.settings.session.playbackState.currentTime, 30)
  assert.equal(requests.length, 1)
})

test('settings categories preserve the shared draft and do not schedule or submit preference changes', async t => {
  const loaded = loadStore()
  await loaded.initSettings()
  const store = loaded.useSettingsStore()
  const clock = sessionClock()
  const updates = []
  const update = store.updateSettings
  store.updateSettings = patch => { updates.push(patch); return update(patch) }
  const view = loadSettingsView(store, undefined, { clock })
  t.after(() => view.dispose())
  const scrolls = []
  view.settingsMain.value = { scrollTo: position => scrolls.push(position.top) }
  const sharedDraft = view.localSettings

  for (const id of ['lyrics', 'desktop', 'island', 'taskbar', 'about', 'playback', 'audioEffects']) {
    view.scrollToSection(id)
    await vue.nextTick()
    assert.equal(view.activeSection.value, id)
    assert.deepEqual(Object.keys(view.sectionRefs).filter(candidate => view.isSectionVisible(candidate)), [id])
  }
  assert.equal(clock.pending(), 0)
  assert.equal(updates.length, 0)
  assert.ok(scrolls.every(top => top === 0))

  view.localSettings.playback.showTranslation = false
  view.localSettings.desktopLyrics.fontSize = 'large'
  await vue.nextTick()
  assert.equal(clock.pending(), 1)
  view.scrollToSection('download')
  view.scrollToSection('lyrics')
  await vue.nextTick()
  assert.equal(view.localSettings, sharedDraft)
  assert.equal(view.localSettings.playback.showTranslation, false)
  assert.equal(view.localSettings.desktopLyrics.fontSize, 'large')
  assert.equal(clock.pending(), 1, 'navigation leaves the existing autosave pending without adding work')
  assert.equal(updates.length, 0)
  assert.equal(await view.flushEditableSettings(), true)
  assert.equal(updates.length, 1)
  assert.equal(store.settings.playback.showTranslation, false)
  assert.equal(store.settings.desktopLyrics.fontSize, 'large')
  assert.equal(clock.pending(), 0)
})

test('category and search navigation release shortcut capture while invalid categories preserve the current panel', async t => {
  const loaded = loadStore()
  await loaded.initSettings()
  const view = loadSettingsView(loaded.useSettingsStore())
  t.after(() => view.dispose())
  view.scrollToSection('shortcuts')
  view.startEditingShortcut('playPause')
  assert.equal(view.browserWindow.__editingShortcut, true)
  assert.ok(view.listeners.has('keydown'))
  view.scrollToSection('unknown-category')
  await vue.nextTick()
  assert.equal(view.activeSection.value, 'shortcuts')
  assert.equal(view.editingShortcut.value, 'playPause')

  view.scrollToSection('custom')
  await vue.nextTick()
  assert.equal(view.editingShortcut.value, null)
  assert.equal(view.browserWindow.__editingShortcut, false)
  assert.equal(view.listeners.has('keydown'), false)

  view.scrollToSection('shortcuts')
  view.startEditingShortcut('nextTrack')
  view.searchQuery.value = '音质'
  await vue.nextTick()
  assert.equal(view.editingShortcut.value, null)
  assert.equal(view.listeners.has('keydown'), false)
  assert.equal(view.isSectionVisible('shortcuts'), false)
  view.scrollToSection('__proto__')
  await vue.nextTick()
  assert.equal(view.activeSection.value, 'shortcuts')
  assert.equal(view.searchQuery.value, '音质')
})

test('settings search indexes current labels including collapsed controls without inspecting user values or lyric text', async t => {
  const loaded = loadStore()
  await loaded.initSettings()
  const view = loadSettingsView(loaded.useSettingsStore())
  t.after(() => view.dispose())
  const label = vue.markRaw({ selector: 'label[for]', textContent: ' 字体 Font Family ' })
  const renderedNodes = [
    label,
    { selector: 'label[for]', get textContent() { return label.textContent } },
    { selector: 'label[for]', textContent: '' },
    { selector: 'input', textContent: '', get value() { assert.fail('search must never read saved input values') } },
    { selector: 'textarea', get textContent() { assert.fail('search must never index lyric editor content') } }
  ]
  const panelFor = nodes => vue.markRaw({
    get textContent() { assert.fail('search must index labels instead of the whole panel') },
    querySelectorAll(selector) {
      const selectors = selector.split(',').map(value => value.trim())
      return nodes.filter(node => selectors.includes('*') || selectors.includes(node.selector))
    }
  })
  view.sectionRefs.taskbar.value = panelFor(renderedNodes)
  view.sectionRefs.shortcuts.value = panelFor([{ selector: '.shortcut-label', textContent: '老板键' }])
  view.sectionRefs.custom.value = panelFor([
    { selector: '.token-field > span:first-child', textContent: '焦点边框--color-focus', childNodes: [{ textContent: '焦点边框' }, { textContent: '--color-focus' }] },
    { selector: '.radio-option__display', textContent: '悬浮胶囊网易云样式', childNodes: [{ textContent: '悬浮胶囊' }, { textContent: '网易云样式' }] }
  ])
  view.searchQuery.value = '任务栏 FONT'
  await vue.nextTick()
  assert.equal(view.searchResults.value.length, 1)
  assert.equal(view.searchResults.value[0].id, 'taskbar')
  assert.equal(view.searchResults.value[0].matches.length, 1, 'duplicate labels appear only once')
  assert.equal(view.searchResults.value[0].matches[0].label, '字体 Font Family')

  label.textContent = '独立颜色'
  view.searchQuery.value = '独立颜色'
  await vue.nextTick()
  assert.equal(view.searchResults.value[0].matches[0].label, '独立颜色', 'querying refreshes the rendered labels')
  for (const [query, id] of [['老板键', 'shortcuts'], ['焦点边框', 'custom'], ['悬浮胶囊', 'custom']]) {
    view.searchQuery.value = query
    await vue.nextTick()
    assert.equal(view.searchResults.value.length, 1)
    assert.equal(view.searchResults.value[0].id, id)
    assert.equal(view.searchResults.value[0].matches[0].label, query)
  }
  view.searchQuery.value = '--color-focus'
  await vue.nextTick()
  assert.equal(view.searchResults.value.length, 0, 'visual parameter codes do not leak into preference labels')
  view.searchQuery.value = 'private-value-not-a-setting'
  await vue.nextTick()
  assert.equal(view.searchResults.value.length, 0)
  view.searchQuery.value = '   '
  await vue.nextTick()
  assert.equal(view.isSectionVisible('playback'), true)
})

test('settings search waits for replacement disclosure animations before scrolling and focusing', async t => {
  const loaded = loadStore()
  await loaded.initSettings()
  const view = loadSettingsView(loaded.useSettingsStore())
  t.after(() => view.dispose())
  const motion = settingsSearchMotionFixture(view)
  const outer = motion.animate('outer')
  const inner = motion.animate('inner')
  const opening = view.openSearchResult(motion.result)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(motion.opened, ['outer', 'inner'])

  const replacement = motion.animate('outer')
  outer.cancel()
  inner.finish()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(motion.frames.length, 1)
  assert.deepEqual(motion.calls, [])
  motion.frames.shift()(0)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(motion.calls, [], 'cancellation of the original animation does not imply stable layout')
  assert.equal(motion.frames.length, 0, 'the replacement animation must finish before another layout frame')

  replacement.finish()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(motion.calls, [])
  assert.equal(motion.frames.length, 1)
  motion.frames.shift()(16)
  await opening
  assert.deepEqual(motion.calls, ['scroll', 'focus'])
})

test('returning to the same category cannot revive an earlier search focus request', async t => {
  const loaded = loadStore()
  await loaded.initSettings()
  const view = loadSettingsView(loaded.useSettingsStore())
  t.after(() => view.dispose())
  const motion = settingsSearchMotionFixture(view)
  const animation = motion.animate('outer')
  const opening = view.openSearchResult(motion.result)
  await new Promise(resolve => setImmediate(resolve))

  view.scrollToSection('software')
  view.scrollToSection('custom')
  await vue.nextTick()
  assert.equal(view.activeSection.value, 'custom')
  animation.finish()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(motion.frames.length, 1)
  motion.frames.shift()(16)
  await opening
  assert.deepEqual(motion.calls, [], 'the retired result must not steal focus even when its category is visible again')
})

test('leaving settings and importing or exporting waits for audio drafts and reveals the failed panel', async t => {
  const loaded = loadStore()
  await loaded.initSettings()
  const view = loadSettingsView(loaded.useSettingsStore(), undefined, { clock: sessionClock() })
  t.after(() => view.dispose())
  let dirty = 'effects'
  const focused = []
  for (const [name, panel] of [['effects', view.audioEffectsRef], ['visualizer', view.audioVisualizerRef]]) {
    panel.value = { flushPending: async () => dirty !== name, focusPending: () => focused.push(name) }
  }
  view.scrollToSection('about')
  assert.equal(await view.exposed.flushEditableSettings(), false)
  assert.equal(view.activeSection.value, 'audioEffects')
  dirty = 'visualizer'
  for (const action of [view.handleImportSettings, view.handleExportSettings]) {
    view.scrollToSection('about')
    await action()
    assert.equal(view.activeSection.value, 'audioEffects')
  }
  assert.deepEqual(focused, ['effects', 'visualizer', 'visualizer'])
  dirty = null
  assert.equal(await view.exposed.flushEditableSettings(), true)
})

test('blocked settings leave reveals the lyric editor and preserves its unsaved body across categories', async t => {
  const loaded = loadStore()
  await loaded.initSettings()
  const store = loaded.useSettingsStore()
  let saves = 0
  const update = store.updateSettings
  store.updateSettings = patch => { saves++; return update(patch) }
  const view = loadSettingsView(store, undefined, { clock: sessionClock() })
  t.after(() => view.dispose())
  let dirty = true
  const lyricEditor = vue.markRaw({ draft: '[00:01] 未保存的正文', prepareLeave: () => !dirty })
  view.lyricSettingsRef.value = lyricEditor
  view.localSettings.playback.showTranslation = false
  view.scrollToSection('about')
  view.searchQuery.value = '备份'
  await vue.nextTick()
  assert.equal(await view.exposed.flushEditableSettings(), false)
  await vue.nextTick()
  assert.equal(view.activeSection.value, 'lyrics')
  assert.equal(view.searchQuery.value, '')
  assert.equal(view.isSectionVisible('lyrics'), true)
  assert.equal(view.lyricSettingsRef.value, lyricEditor)
  assert.equal(lyricEditor.draft, '[00:01] 未保存的正文')
  assert.equal(view.localSettings.playback.showTranslation, false)
  assert.equal(saves, 0)

  dirty = false
  assert.equal(await view.exposed.flushEditableSettings(), true)
  assert.equal(saves, 1)
  assert.equal(store.settings.playback.showTranslation, false)
})

test('a failed settings save remains retryable after changing categories and searching', async () => {
  const fixture = await queuedSettingsFixture()
  const view = loadSettingsView(fixture.store, undefined, { clock: sessionClock() })
  try {
    view.localSettings.desktopLyrics.fontSize = 'large'
    const failed = view.flushEditableSettings()
    await fixture.flush()
    fixture.requests[0].reject(new Error('Disk full'))
    assert.equal(await failed, false)
    view.scrollToSection('about')
    view.searchQuery.value = '字体'
    await vue.nextTick()
    assert.equal(view.saveState.value, 'error')
    assert.match(view.settingsSaveError.value, /修改仍保留/)
    assert.equal(view.localSettings.desktopLyrics.fontSize, 'large')
    assert.equal(fixture.requests.length, 1)
    view.scrollToSection('desktop')
    const retry = view.flushEditableSettings()
    await fixture.flush()
    fixture.commit(1)
    assert.equal(await retry, true)
    assert.equal(fixture.store.settings.desktopLyrics.fontSize, 'large')
    assert.equal(view.saveState.value, 'saved')
  } finally { view.dispose() }
})

test('editing settings preserves live playback sessions and external fields', async () => {
  const storeModule = loadStore()
  await storeModule.initSettings()
  const store = storeModule.useSettingsStore()
  const view = loadSettingsView(store)
  try {
    view.localSettings.playback.fullscreenLyrics = false
    await store.saveSessionSnapshot({ currentSong: { hash: 'new-song' }, playbackState: { currentTime: 42 } })
    await store.updateSettings({ playback: { showTranslation: false } })
    await vue.nextTick()
    await view.persistEditableSettings()
    assert.equal(store.settings.session.currentSong.hash, 'new-song')
    assert.equal(store.settings.session.playbackState.currentTime, 42)
    assert.equal(store.settings.playback.fullscreenLyrics, false)
    assert.equal(store.settings.playback.showTranslation, false)
    assert.equal(view.localSettings.session, undefined)
  } finally {
    view.dispose()
  }
})

test('failed settings saves keep the draft and a retry commits it without overwriting playback', async () => {
  const fixture = await queuedSettingsFixture()
  const view = loadSettingsView(fixture.store)
  try {
    view.localSettings.playback.fullscreenLyrics = false
    const failed = view.flushEditableSettings()
    await fixture.flush()
    fixture.requests[0].reject(new Error('Disk full'))
    assert.equal(await failed, false)
    assert.equal(view.localSettings.playback.fullscreenLyrics, false)
    assert.equal(fixture.store.settings.playback.fullscreenLyrics, true)
    assert.equal(view.saveState.value, 'error')
    assert.match(view.settingsSaveError.value, /修改仍保留/)
    const external = fixture.current()
    external.session.playbackState.currentTime = 42
    fixture.publish(external)
    await vue.nextTick()
    const retry = view.flushEditableSettings()
    await fixture.flush()
    fixture.commit(1)
    assert.equal(await retry, true)
    assert.equal(fixture.store.settings.playback.fullscreenLyrics, false)
    assert.equal(fixture.store.settings.session.playbackState.currentTime, 42)
    assert.equal(view.saveState.value, 'saved')
  } finally { view.dispose() }
})

test('settings flush drains edits made during a slow save and accepts normalized server values', async () => {
  const fixture = await queuedSettingsFixture()
  const view = loadSettingsView(fixture.store)
  try {
    view.localSettings.playback.fullscreenLyrics = false
    const saving = view.flushEditableSettings()
    await fixture.flush()
    view.localSettings.desktopLyrics.fontSize = 'large'
    await new Promise(resolve => setTimeout(resolve, 540))
    fixture.commit(0, snapshot => {
      snapshot.software.defaultPage = 'favorites'
      snapshot.session.playbackState.currentTime = 64
      return snapshot
    })
    await fixture.flush()
    assert.equal(fixture.requests.length, 2)
    fixture.commit(1)
    assert.equal(await saving, true)
    assert.equal(fixture.store.settings.desktopLyrics.fontSize, 'large')
    assert.equal(view.localSettings.software.defaultPage, 'favorites')
    assert.equal(fixture.store.settings.session.playbackState.currentTime, 64)
    assert.equal(view.localSettings.session, undefined)
  } finally { view.dispose() }
})

test('settings export flushes pending drafts and import/export failures are visible', async () => {
  const loaded = loadStore()
  await loaded.initSettings()
  const store = loaded.useSettingsStore()
  let exported
  store.exportSettings = async () => { exported = store.settings.playback.showTranslation; return { path: '/placeholder/settings.json' } }
  store.importSettings = async () => ({ canceled: true, error: new Error('Invalid JSON') })
  const view = loadSettingsView(store)
  try {
    view.localSettings.playback.showTranslation = false
    await view.handleExportSettings()
    assert.equal(exported, false)
    assert.match(view.actionMessage.value, /已导出/)
    await view.handleImportSettings()
    assert.match(view.actionMessage.value, /导入失败/)
    assert.equal(store.settings.playback.showTranslation, false)
    view.localSettings.playback.showTranslation = true
    view.localSettings.playback.showTranslation = false
    await vue.nextTick()
    await view.flushEditableSettings()
    assert.equal(view.saveState.value, 'saved')
  } finally { view.dispose() }
  store.exportSettings = async () => ({ canceled: true, error: new Error('Permission denied') })
  const errorView = loadSettingsView(store)
  try {
    await errorView.handleExportSettings()
    assert.match(errorView.actionMessage.value, /导出失败/)
  } finally { errorView.dispose() }
})

test('unsaved theme preview survives playback session revisions without committing the theme', async () => {
  const storeModule = loadStore()
  await storeModule.initSettings()
  const store = storeModule.useSettingsStore()
  const previews = []
  const view = loadSettingsView(store, settings => previews.push(settings.custom.theme))
  try {
    assert.equal(store.settings.custom.theme, 'dark')
    view.localSettings.custom.theme = 'light'
    await vue.nextTick()
    assert.equal(previews.at(-1), 'light')
    assert.equal(store.settings.custom.theme, 'dark')

    const previewCount = previews.length
    const initialRevision = store.revision.value
    await store.saveSessionSnapshot({ playbackState: { currentTime: 42 } })
    await vue.nextTick()

    assert.ok(store.revision.value > initialRevision)
    assert.equal(store.settings.session.playbackState.currentTime, 42)
    assert.equal(store.settings.custom.theme, 'dark')
    assert.equal(view.localSettings.custom.theme, 'light')
    assert.ok(previews.length > previewCount, 'a session commit must restore the pending preview')
    assert.equal(previews.at(-1), 'light')
  } finally {
    view.dispose()
    await vue.nextTick()
  }
})

test('appearance recovery discards pending theme drafts while preserving unrelated settings edits', async () => {
  const fixture = await queuedSettingsFixture()
  const view = loadSettingsView(fixture.store)
  try {
    view.localSettings.custom.theme = 'light'
    view.localSettings.custom.themePackages = [{ id: 'unsaved-appearance' }]
    view.localSettings.custom.themeAdjustmentId = 'unsaved-appearance'
    view.localSettings.custom.customTheme.primary = '#123abc'
    view.localSettings.custom.playerStyle = 'netease'
    view.localSettings.playback.showTranslation = false
    await vue.nextTick()
    const release = await view.prepareThemeRecovery('dark')
    assert.equal(fixture.requests.length, 0, 'preparing recovery cancels the pending appearance debounce')
    const restoring = fixture.store.updateSettings({ custom: { theme: 'dark' } })
    await fixture.flush()
    fixture.commit(0)
    await restoring
    await release()
    assert.equal(view.localSettings.custom.theme, 'dark')
    assert.equal(view.localSettings.custom.themePackages.length, 0)
    assert.equal(view.localSettings.custom.themeAdjustmentId, fixture.store.settings.custom.themeAdjustmentId)
    assert.equal(view.localSettings.custom.customTheme.primary, fixture.store.settings.custom.customTheme.primary)
    assert.equal(view.localSettings.custom.playerStyle, 'netease')
    assert.equal(view.localSettings.playback.showTranslation, false)
    const savingOthers = view.flushEditableSettings()
    await fixture.flush()
    assert.equal(fixture.requests[1].payload.custom.theme, 'dark', 'the next autosave must not reselect the discarded appearance')
    assert.equal(fixture.requests[1].payload.custom.themePackages.length, 0)
    assert.equal(fixture.requests[1].payload.custom.playerStyle, 'netease')
    assert.equal(fixture.requests[1].payload.playback.showTranslation, false)
    fixture.commit(1)
    assert.equal(await savingOthers, true)
    assert.equal(fixture.store.settings.custom.theme, 'dark')
  } finally { view.dispose() }
})

test('appearance recovery waits for an in-flight save and supersedes theme edits made while it drains', async () => {
  const fixture = await queuedSettingsFixture()
  const view = loadSettingsView(fixture.store)
  try {
    view.localSettings.custom.theme = 'light'
    const earlierSave = view.flushEditableSettings()
    await fixture.flush()
    let prepared = false
    const preparing = view.prepareThemeRecovery('dark').then(release => { prepared = true; return release })
    view.localSettings.custom.theme = 'another-unsaved-appearance'
    view.localSettings.custom.playerStyle = 'netease'
    await fixture.flush()
    assert.equal(prepared, false)
    assert.equal(fixture.requests.length, 1, 'recovery must queue behind the captured settings transaction')
    fixture.commit(0)
    const release = await preparing
    await earlierSave
    assert.equal(view.localSettings.custom.theme, 'dark')
    assert.equal(view.localSettings.custom.playerStyle, 'netease')
    const restoring = fixture.store.updateSettings({ custom: { theme: 'dark' } })
    await fixture.flush()
    fixture.commit(1)
    await restoring
    await release()
    const savingOthers = view.flushEditableSettings()
    await fixture.flush()
    assert.equal(fixture.requests[2].payload.custom.theme, 'dark')
    assert.equal(fixture.requests[2].payload.custom.playerStyle, 'netease')
    fixture.commit(2)
    assert.equal(await savingOthers, true)
    assert.equal(fixture.store.settings.custom.theme, 'dark')
  } finally { view.dispose() }
})

test('failed appearance recovery releases the settings editor without replaying the discarded theme', async () => {
  const fixture = await queuedSettingsFixture()
  const view = loadSettingsView(fixture.store)
  try {
    view.localSettings.custom.theme = 'light'
    view.localSettings.custom.playerStyle = 'netease'
    await vue.nextTick()
    const release = await view.prepareThemeRecovery('dark')
    const restoring = fixture.store.updateSettings({ custom: { theme: 'dark' } })
    const rejection = assert.rejects(restoring, /Disk full/)
    await fixture.flush()
    fixture.requests[0].reject(new Error('Disk full'))
    await rejection
    await release()
    assert.equal(view.localSettings.custom.theme, 'dark')
    assert.equal(view.localSettings.custom.playerStyle, 'netease')
    const savingOthers = view.flushEditableSettings()
    await fixture.flush()
    assert.equal(fixture.requests[1].payload.custom.theme, 'dark', 'rollback cannot resurrect the old theme draft in a later save')
    assert.equal(fixture.requests[1].payload.custom.playerStyle, 'netease')
    fixture.commit(1)
    assert.equal(await savingOthers, true)
    assert.equal(fixture.store.settings.custom.theme, 'dark')
  } finally { view.dispose() }
})

test('leaving settings flushes pending edits', async () => {
  const storeModule = loadStore()
  await storeModule.initSettings()
  const store = storeModule.useSettingsStore()
  const view = loadSettingsView(store)
  view.localSettings.software.defaultPage = 'favorites'
  view.dispose()
  await vue.nextTick()
  assert.equal(store.settings.software.defaultPage, 'favorites')
})

test('focused controls retain native Space activation while page shortcuts still work', async () => {
  const app = loadApp()
  let toggles = 0
  let prevented = 0
  app.musicPlayerRef.value = { togglePlay: () => toggles++ }
  app.settings.shortcuts.keys = { playPause: 'Space' }
  const event = target => ({ key: ' ', target, preventDefault: () => prevented++, stopPropagation() {} })
  try {
    app.handleKeyDown(event({ tagName: 'BUTTON', closest: () => ({ tagName: 'BUTTON' }) }))
    assert.equal(toggles, 0)
    assert.equal(prevented, 0)
    app.handleKeyDown(event({ tagName: 'BODY', closest: () => null }))
    assert.equal(toggles, 1)
    assert.equal(prevented, 1)
  } finally {
    await app.dispose()
  }
})

test('letter shortcuts honor saved case, native text editing and one toggle per key press', async t => {
  const calls = []
  const app = loadApp({ toggleFullscreen: () => calls.push('fullscreen') })
  t.after(() => app.dispose())
  app.settings.shortcuts.keys = { toggleLyrics: 'L', toggleFullscreen: 'f' }
  app.musicPlayerRef.value = { toggleLyrics: () => calls.push('lyrics') }
  const key = (key, tagName = 'BODY', extras = {}) => ({ key, target: { tagName }, preventDefault() {}, ...extras })
  for (const letter of ['f', 'l']) app.handleKeyDown(key(letter, 'INPUT'))
  app.handleKeyDown(key('l', 'BODY', { isComposing: true }))
  app.handleKeyDown(key('F', 'BODY', { shiftKey: true }))
  assert.deepEqual(calls, [])
  for (const letter of ['l', 'f', 'L', 'F']) {
    app.handleKeyDown(key(letter))
    app.handleKeyDown(key(letter, 'BODY', { repeat: true }))
  }
  assert.deepEqual(calls, ['lyrics', 'fullscreen', 'lyrics', 'fullscreen'])
})

test('shortcut recording detects an older lowercase binding and stores new letters consistently', async t => {
  const fixture = loadStore()
  await fixture.initSettings()
  const view = loadSettingsView(fixture.useSettingsStore())
  t.after(() => view.dispose())
  view.localSettings.shortcuts.keys.toggleLyrics = 'Control+l'
  const key = letter => ({ key: letter, ctrlKey: true, preventDefault() {}, stopPropagation() {} })
  view.startEditingShortcut('toggleFullscreen')
  await view.listeners.get('keydown')(key('L'))
  assert.equal(view.localSettings.shortcuts.keys.toggleFullscreen, 'F')
  view.startEditingShortcut('toggleFullscreen')
  await view.listeners.get('keydown')(key('b'))
  assert.equal(view.localSettings.shortcuts.keys.toggleFullscreen, 'Control+B')
})

test('local and global volume shortcuts call the audio update entry and leave typed volume drafts alone', async t => {
  let globalShortcut
  const app = loadApp({ onGlobalShortcut(callback) { globalShortcut = callback; return () => {} } })
  t.after(() => app.dispose())
  app.mount()
  const changes = []
  app.musicPlayerRef.value = {
    volume: 98,
    handleVolumeChange(value) { changes.push(value); this.volume = value }
  }
  app.settings.shortcuts.keys = { volumeUp: 'Up', volumeDown: 'Down' }
  const event = (key, tagName = 'BODY') => ({ key, target: { tagName, closest: () => null },
    preventDefault() {}, stopPropagation() {} })
  app.handleKeyDown(event('ArrowUp'))
  app.handleKeyDown(event('ArrowDown'))
  app.musicPlayerRef.value.volume = 2
  globalShortcut('volumeDown')
  globalShortcut('volumeUp')
  assert.deepEqual(changes, [100, 95, 0, 5])
  app.handleKeyDown(event('ArrowUp', 'INPUT'))
  assert.deepEqual(changes, [100, 95, 0, 5], 'the numeric editor keeps its native input behavior')
})

test('corrupt and non-object authentication caches fall back safely', () => {
  const storage = new Map()
  const logs = []
  const auth = loadModule('src/api/auth.js', {
    axios: { create: () => ({ interceptors: { request: { use() {} }, response: { use() {} } } }) },
    localStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: key => storage.delete(key)
    },
    logger: { ...quietLogger, warn: (...args) => logs.push(args) }
  }, ['getLoginInfo', 'isLoggedIn', 'saveLoginInfo'])
  for (const raw of ['broken-private-value', 'null', '[]', '123']) {
    storage.set('kugou_token', 'secret-token')
    storage.set('kugou_userinfo', raw)
    storage.set('kugou_vip_type', '1')
    assert.equal(auth.getLoginInfo(), null)
    assert.equal(auth.isLoggedIn(), false)
    assert.equal(storage.has('kugou_vip_type'), false)
  }
  auth.saveLoginInfo({ token: 'valid-token', userid: 123, username: 'example' })
  assert.equal(auth.isLoggedIn(), true)
  assert.equal(auth.getLoginInfo().userInfo.userid, 123)
  assert.equal(JSON.stringify(logs).includes('private-value'), false)
  assert.equal(JSON.stringify(logs).includes('secret-token'), false)
})

test('out-of-order search responses and errors cannot replace newer results', async () => {
  const pending = []
  const component = fs.readFileSync(path.join(root, 'src/views/SearchView.vue'), 'utf8')
  const script = stripImports(component.match(/<script>([\s\S]*?)<\/script>/)[1])
    .replace('export default', 'module.exports =')
  const sandbox = vm.createContext({
    module: { exports: {} },
    console: quietConsole,
    logger: quietLogger,
    ContextMenu: {},
    ArtworkCover: {},
    SongBadges: {}, SongTitle: {},
    ArtistLinks: {},
    LibraryActions: {},
    ...loadModule('src/utils/songMetadata.js', {}, ['getSongArtists']),
    nextplayIcon: '',
    searchMusic: () => {
      const request = deferred()
      pending.push(request)
      return request.promise
    }
  })
  vm.runInContext(script, sandbox)
  const options = sandbox.module.exports
  const view = options.data()
  view.searchKeyword = 'new'
  const oldSearch = options.methods.performSearch.call(view, 'old')
  const newSearch = options.methods.performSearch.call(view, 'new')
  pending[1].resolve({ status: 1, data: { lists: [{ hash: 'new' }] } })
  await newSearch
  pending[0].resolve({ status: 1, data: { lists: [{ hash: 'old' }] } })
  await oldSearch
  assert.equal(view.searchResults.lists[0].hash, 'new')
  assert.equal(view.loading, false)

  const failingOldSearch = options.methods.performSearch.call(view, 'old-error')
  const newerSearch = options.methods.performSearch.call(view, 'newer')
  pending[2].reject(new Error('old request failed'))
  await failingOldSearch
  assert.equal(view.loading, true)
  assert.equal(view.searchResults.lists[0].hash, 'new')
  pending[3].resolve({ status: 1, data: { lists: [{ hash: 'newer' }] } })
  await newerSearch

  const afterUnmount = options.methods.performSearch.call(view, 'later')
  options.beforeUnmount.call(view)
  pending[4].resolve({ status: 1, data: { lists: [{ hash: 'later' }] } })
  await afterUnmount
  assert.equal(view.searchResults.lists[0].hash, 'newer')
})

test('global shortcut registration uses resolved results and handles rejection', async () => {
  const app = loadApp({
    registerGlobalShortcut: async key => {
      if (key === 'B') throw new Error('unavailable')
      return { success: key === 'C' }
    },
    unregisterGlobalShortcut: async () => true
  })
  app.settings.shortcuts.keys = { playPause: 'A', nextTrack: 'B', prevTrack: 'C' }
  await app.registerGlobalShortcuts()
  assert.deepEqual([...app.registeredGlobalShortcuts.value], ['C'])
  await app.dispose()
  assert.equal(app.registeredGlobalShortcuts.value.size, 0)
})

test('disabling shortcuts during an in-flight registration removes the stale key', async () => {
  const registration = deferred()
  const unregistered = []
  const app = loadApp({
    registerGlobalShortcut: () => registration.promise,
    unregisterGlobalShortcut: async key => { unregistered.push(key); return true }
  })
  app.settings.shortcuts.keys = { playPause: 'A' }
  const first = app.registerGlobalShortcuts()
  await Promise.resolve()
  await Promise.resolve()
  app.settings.shortcuts.enableGlobal = false
  const second = app.registerGlobalShortcuts()
  registration.resolve(true)
  await first
  await second
  assert.deepEqual(unregistered, ['A'])
  assert.equal(app.registeredGlobalShortcuts.value.size, 0)
  await app.dispose()
})

test('hidden playback cannot auto-open full-screen lyrics and restores the idle delay on show', async () => {
  let report
  let opened = 0
  const timers = new Map()
  const app = loadApp({
    onWindowVisibility(callback) { report = callback; return () => { report = null } }
  }, {
    settings: { playback: { fullscreenLyrics: true } },
    setTimeout(callback, ms) { timers.set(callback, ms); return callback },
    clearTimeout(callback) { timers.delete(callback) }
  })
  const idleTimers = () => [...timers].filter(([, ms]) => ms === 60000).map(([callback]) => callback)
  app.mount()
  app.currentSong.value = { hash: 'current' }
  app.musicPlayerRef.value = { isPlaying: true, showLyrics() { opened++ } }
  app.resetAutoLyricTimer()
  const [stale] = idleTimers()
  report(false)
  assert.equal(app.windowVisible.value, false)
  stale()
  app.resetAutoLyricTimer()
  assert.equal(idleTimers().length, 0)
  assert.equal(opened, 0)
  app.setInstallPreparation(true)
  report(true)
  assert.equal(idleTimers().length, 0, 'restoring a blocked install window must not arm automatic lyrics')
  report(false)
  app.setInstallPreparation(false)
  report(true)
  assert.equal(app.windowVisible.value, true)
  assert.equal(idleTimers().length, 1)
  idleTimers()[0]()
  assert.equal(opened, 1)
  app.handleLyricViewChanged(true)
  report(false)
  report(true)
  assert.equal(idleTimers().length, 0)
  await app.dispose()
  assert.equal(report, null)
})

test('root unmount releases IPC listeners and paused audio remains resumable', async () => {
  const released = []
  const app = loadApp({
    onGlobalShortcut: () => () => released.push('shortcut'),
    onMemoryCleanup: () => () => released.push('memory')
  })
  app.mount()
  const audio = { paused: true, src: 'song-url', currentTime: 42, load() { throw new Error('must retain audio') } }
  app.musicPlayerRef.value = { $refs: { audioPlayer: audio } }
  app.performMemoryCleanup()
  assert.equal(audio.src, 'song-url')
  assert.equal(audio.currentTime, 42)
  await app.dispose()
  assert.deepEqual(released, ['shortcut', 'memory'])
})

test('a large queue publishes completely and cannot append stale batches to a newer selection', async () => {
  const app = loadApp()
  const songs = Array.from({ length: 1000 }, (_, index) => ({ hash: `old-${index}` }))
  const first = app.handlePlayAll(songs)
  assert.equal(app.playlist.value.length, 1000)
  const latest = [{ hash: 'latest-a' }, { hash: 'latest-b' }]
  const second = app.handlePlayAll(latest)
  await Promise.all([first, second])
  assert.deepEqual(Array.from(app.playlist.value, song => song.hash), ['latest-a', 'latest-b'])
  assert.equal(app.currentSong.value.hash, 'latest-a')
  assert.equal(app.playlistIndex.value, 0)
  assert.equal(songs.length, 1000)
  await app.dispose()
})

test('queue updates align current index and clearing cannot erase a newly selected song', async () => {
  const app = loadApp()
  app.currentSong.value = { hash: 'current' }
  app.handlePlaylistUpdated([{ hash: 'other' }, { hash: 'current' }])
  assert.equal(app.playlistIndex.value, 1)
  app.handlePlaylistUpdated([])
  assert.equal(app.currentSong.value, null)
  app.handleClearPlaylist()
  app.currentSong.value = { hash: 'new' }
  await vue.nextTick()
  assert.equal(app.currentSong.value.hash, 'new')
  await app.dispose()
})

test('playlist directory requests are shared and late account results cannot replace the new directory', async () => {
  const values = new Map([['kugou_token', 'token-a'], ['kugou_userid', 'A']])
  const requests = []
  const app = loadApp({}, {
    localStorage: { getItem: key => values.get(key) ?? null },
    getUserPlaylists: () => { const task = deferred(); requests.push(task); return task.promise }
  })
  app.userLoggedIn.value = true
  const first = app.fetchUserPlaylists()
  assert.equal(app.fetchUserPlaylists(), first)
  await vue.nextTick()
  assert.equal(requests.length, 1)
  values.set('kugou_token', 'token-b')
  values.set('kugou_userid', 'B')
  app.handleLoginSuccess({ userid: 'B' })
  const second = app.fetchUserPlaylists()
  await vue.nextTick()
  assert.equal(requests.length, 2)
  requests[1].resolve({ status: 1, data: { lists: [{ globalCollectionId: 'b-list', name: 'B' }] } })
  await second
  requests[0].resolve({ status: 1, data: { info: [{ global_collection_id: 'a-list', name: 'A' }] } })
  await first
  assert.equal(app.userPlaylists.value[0].id, 'b-list')
  assert.equal(app.userPlaylistsLoaded.value, true)
  await app.dispose()
})

test('failed directory reads recover on user refresh without readiness watchers causing retry loops', async () => {
  const values = new Map([['kugou_token', 'token-a'], ['kugou_userid', 'A']])
  let reads = 0, available = false, readinessCallbacks = 0
  const recovered = deferred()
  const app = loadApp({}, {
    localStorage: { getItem: key => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) },
    getUserPlaylists: async () => { reads++; if (!available) throw new Error('directory offline'); return recovered.promise },
    libraryApi: { getAllPlaylistTracks: async () => [{ hash: 'fresh', fileid: 9 }] }
  })
  app.userLoggedIn.value = true
  const stop = vue.watch(app.userPlaylistsLoaded, ready => {
    // Bound the probe so a regression fails rather than hanging in an infinite watcher loop.
    if (ready && ++readinessCallbacks < 5) app.musicLibrary.refreshFavorites().catch(() => {})
  })
  try {
    await app.fetchUserPlaylists()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(reads, 1)
    await assert.rejects(app.musicLibrary.refreshFavorites({ retryDirectory: true }), /directory offline/)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(reads, 2, 'a failed user retry must not trigger automatic repeated requests')
    available = true
    const retry = app.musicLibrary.refreshFavorites({ retryDirectory: true })
    assert.equal(app.musicLibrary.refreshFavorites({ retryDirectory: true }), retry)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(reads, 3)
    recovered.resolve({ status: 1, data: { info: [{ id: 'favorites-a', listid: 7, is_favorite: 1, userid: 'A', name: '我喜欢的音乐' }] } })
    await retry
    assert.equal(app.musicLibrary.state.loaded, true)
    assert.equal(app.musicLibrary.state.favorites[0].hash, 'fresh')
    assert.equal(app.userPlaylists.value[0].name, '我喜欢')
    assert.equal(reads, 3)
  } finally { stop(); await app.dispose() }
})

test('a rate-limited startup favorites read also cools down a refresh from the favorites page', async () => {
  const values = new Map([['kugou_token', 'token-a'], ['kugou_userid', 'A']])
  let reads = 0
  const app = loadApp({}, {
    localStorage: { getItem: key => values.get(key) ?? null },
    isLoggedIn: () => true,
    getLoginInfo: () => ({ userInfo: { userid: 'A' } }),
    getUserPlaylists: async () => ({ status: 1, data: { info: [{ id: 'favorites-a', listid: 7, is_favorite: 1, userid: 'A' }] } }),
    libraryApi: { async getAllPlaylistTracks() {
      reads++
      throw Object.assign(new Error('rate limited'), { response: { status: 429, headers: { 'retry-after': '15' } } })
    } }
  })
  try {
    await app.fetchUserPlaylists()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(reads, 1)
    await assert.rejects(app.musicLibrary.refreshFavorites({ retryDirectory: true }), { code: 'BK_READ_COOLDOWN' })
    assert.equal(reads, 1)
  } finally { await app.dispose() }
})

test('startup restores cached playlist entries before online directory validation and retains offline-only entries', async () => {
  const initialization = deferred()
  const online = deferred()
  const calls = []
  let publishState
  const app = loadApp({ playlistCache: {
    setSession(identity) { calls.push(['session', identity?.userId]); return initialization.promise },
    onState: callback => { publishState = callback; return () => {} }
  } }, {
    localStorage: { getItem: name => ({ kugou_userid: 'A', kugou_token: 'example-a' })[name] ?? null },
    isLoggedIn: () => true,
    getLoginInfo: () => ({ userInfo: { userid: 'A' } }),
    getUserPlaylists() { calls.push(['directory']); return online.promise }
  })
  assert.equal(app.userLoggedIn.value, true)
  await vue.nextTick()
  assert.equal(calls.some(([name]) => name === 'directory'), false)
  initialization.resolve({ userId: 'A', generation: 1, revision: 1, playlists: [
    { id: 'shared', name: '缓存旧名称', total: 2 }, { id: 'offline-only', name: '我喜欢的音乐', total: 1, isFavorite: true }
  ] })
  await app.cacheTask()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(app.userPlaylists.value.length, 2)
  assert.equal(app.userPlaylists.value[1].name, '我喜欢')
  assert.equal(app.userPlaylists.value[1].isFavorite, true)
  assert.equal(app.userPlaylistsLoaded.value, false)
  online.resolve({ status: 1, data: { info: [{ id: 'shared', name: '云端新名称' }] } })
  await app.fetchUserPlaylists()
  assert.equal(app.userPlaylists.value.map(item => item.id).join(','), 'shared,offline-only')
  assert.equal(app.userPlaylists.value[0].name, '云端新名称')
  assert.equal(app.userPlaylistsLoaded.value, true)
  publishState({ userId: 'A', generation: 1, revision: 2, playlists: [] })
  assert.equal(app.userPlaylists.value.map(item => item.id).join(','), 'shared', 'clearing snapshots removes only offline-only directory entries')
  await app.dispose()
})

test('playlist cache expiration rejects previous account generations and unsubscribes on unmount', async () => {
  let generation = 0
  let onAuth
  let onState
  let unsubscribed = 0
  const values = new Map([['kugou_userid', 'A'], ['kugou_token', 'example-a']])
  const app = loadApp({ playlistCache: {
    setSession: async identity => ({ userId: identity?.userId ?? null, generation: ++generation, revision: generation, playlists: [] }),
    onState: callback => { onState = callback; return () => { unsubscribed++ } },
    onAuthExpired: callback => { onAuth = callback; return () => { unsubscribed++ } }
  } }, { localStorage: { getItem: key => values.get(key) ?? null } })
  await app.cacheTask()
  app.handleLoginSuccess({ userid: 'A' })
  await app.cacheTask()
  const oldGeneration = app.playlistCacheState.value.generation
  values.set('kugou_token', 'example-refreshed-a')
  app.handleLoginSuccess({ userid: 'A' })
  await app.cacheTask()
  const currentGeneration = app.playlistCacheState.value.generation
  assert.notEqual(currentGeneration, oldGeneration)
  onAuth({ userId: 'A', generation: oldGeneration })
  onState({ userId: 'A', generation: oldGeneration, revision: 999, authExpired: true })
  assert.equal(app.userLoggedIn.value, true)
  onAuth({ userId: 'other', generation: currentGeneration })
  assert.equal(app.userLoggedIn.value, true)
  onAuth({ userId: 'A', generation: currentGeneration })
  assert.equal(app.userLoggedIn.value, false)
  assert.equal(app.playlistCacheState.value, null)
  await app.dispose()
  assert.equal(unsubscribed, 2)
})

test('network restoration waits for the cache account and only requests bounded network retries', async () => {
  const initialization = deferred()
  const calls = []
  const app = loadApp({ playlistCache: {
    setSession: () => initialization.promise,
    retryNetwork: async () => { calls.push('network') },
    resume: async () => { calls.push('resume') },
    retry: async () => { calls.push('retry') }
  } }, {
    localStorage: { getItem: name => ({ kugou_userid: 'A', kugou_token: 'example-a' })[name] ?? null },
    isLoggedIn: () => true,
    getLoginInfo: () => ({ userInfo: { userid: 'A' } })
  })
  app.mount()
  app.dispatchWindowEvent('online')
  await vue.nextTick()
  assert.deepEqual(calls, [])
  initialization.resolve({ userId: 'A', generation: 1, revision: 1, playlists: [] })
  await app.cacheTask()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls, ['network'])
  await app.dispose()
  app.dispatchWindowEvent('online')
  await vue.nextTick()
  assert.deepEqual(calls, ['network'], 'unmount detaches the network listener')
})

test('opening login preserves cached page identity while actual login and logout invalidate it', async () => {
  const app = loadApp()
  const guestKey = app.pageSessionKey.value
  app.handleShowLogin()
  assert.equal(app.pageSessionKey.value, guestKey)
  app.handleLoginSuccess({ userid: 'A' })
  const accountKey = app.pageSessionKey.value
  assert.notEqual(accountKey, guestKey)
  app.handleNavigate('playlist', { id: 'one', name: 'One' })
  assert.equal(app.selectedPlaylistId.value, 'one')
  app.handleNavigate('playlist', { id: 'two', name: 'Two' })
  assert.equal(app.selectedPlaylistId.value, 'two')
  app.handleLogout()
  assert.notEqual(app.pageSessionKey.value, accountKey)
  assert.equal(app.selectedPlaylistId.value, null)
  assert.equal(app.userPlaylists.value.length, 0)
  await app.dispose()
})

test('an expired response from a previous account does not log out the current account', async () => {
  const values = new Map([['kugou_token', 'token-a'], ['kugou_userid', 'A']])
  let requestHandler
  let successHandler
  let failureHandler
  let expirations = 0
  loadModule('src/api/music.js', {
    axios: { create: () => ({ interceptors: {
      request: { use: handler => { requestHandler = handler } },
      response: { use: (success, failure) => { successHandler = success; failureHandler = failure } }
    } }) },
    localStorage: { getItem: key => values.get(key) ?? null },
    window: { dispatchEvent: () => expirations++ },
    CustomEvent: class { constructor(type) { this.type = type } }
  }, [])
  const oldConfig = requestHandler({ params: {} })
  values.set('kugou_token', 'token-b')
  values.set('kugou_userid', 'B')
  await assert.rejects(successHandler({ data: { error_code: 20017 }, config: oldConfig }), { code: 'KUGOU_AUTH_EXPIRED' })
  await assert.rejects(failureHandler({ response: { data: { error_code: 20017 } }, config: oldConfig }), { code: 'KUGOU_AUTH_EXPIRED' })
  assert.equal(expirations, 0)
  const currentConfig = requestHandler({ params: {} })
  await assert.rejects(successHandler({ data: { error_code: 20017 }, config: currentConfig }), { code: 'KUGOU_AUTH_EXPIRED' })
  assert.equal(expirations, 1)
})

test('restoring a session keeps the saved song and position until the player confirms its source', async t => {
  const clock = sessionClock()
  const writes = []
  let reads = 0
  const saved = {
    playlist: [{ hash: 'A' }, { hash: 'B' }],
    playlistIndex: 0,
    currentSong: { hash: 'B' },
    playbackState: { isPlaying: false, currentTime: 99, duration: 240, volume: 35, playMode: 'shuffle' }
  }
  const app = loadApp({}, {
    ...clock,
    settingsReady: true,
    settings: { software: { restorePlaylist: true, restorePlaybackState: true }, session: saved },
    getSessionSnapshot: () => { reads++; return saved },
    saveSessionSnapshot: async snapshot => { writes.push(snapshot) }
  })
  t.after(() => app.dispose())
  app.mount()
  await vue.nextTick()
  assert.equal(app.currentSong.value.hash, 'B')
  assert.equal(app.playlistIndex.value, 1, 'the saved song identity takes precedence over a stale index')
  assert.equal(app.restoredPlaybackState.value.songHash, 'B')
  assert.equal(app.restoredPlaybackState.value.currentTime, 99)
  assert.equal(app.restoredPlaybackState.value.isPlaying, false)
  assert.equal(app.restoredPlaybackState.value.volume, 35)
  assert.equal(app.restoredPlaybackState.value.playMode, 'shuffle')
  await clock.advance(10000)
  assert.equal(writes.length, 0, 'initial watchers and checkpoints cannot replace the session with an unready player at zero')
  app.settings.session = { ...saved, currentSong: { hash: 'A' } }
  await vue.nextTick()
  assert.equal(reads, 1, 'settings broadcasts cannot start a second restoration')
  assert.equal(app.currentSong.value.hash, 'B')
})

test('a restored playback request is consumed on confirmation or discarded when its target changes', async t => {
  for (const action of ['confirmed', 'changed', 'cleared']) {
    const app = loadApp({}, {
      settingsReady: true,
      settings: {
        software: { restorePlaylist: true, restorePlaybackState: true },
        session: {
          playlist: [{ hash: 'A' }, { hash: 'B' }],
          currentSong: { hash: 'A' },
          playbackState: { currentTime: 99, isPlaying: false }
        }
      }
    })
    t.after(() => app.dispose())
    assert.equal(app.restoredPlaybackState.value.songHash, 'A')
    if (action === 'confirmed') app.handleSongChanged({ hash: 'A' })
    else if (action === 'changed') app.currentSong.value = { hash: 'B' }
    else app.handleClearPlaylist()
    await vue.nextTick()
    assert.equal(app.restoredPlaybackState.value, null, `${action} must not leave a restore request for a later player mount`)
  }
})

test('session persistence uses the confirmed audio song and skips an unconfirmed replacement queue', async t => {
  const writes = []
  const app = loadApp({}, {
    settingsReady: true,
    settings: { software: { restorePlaylist: true, restorePlaybackState: true } },
    saveSessionSnapshot: async snapshot => { writes.push(snapshot) }
  })
  t.after(() => app.dispose())
  writes.length = 0
  const playing = sessionPlayer({ hash: 'A' })
  app.playlist.value = [{ hash: 'A' }, { hash: 'B' }]
  app.currentSong.value = { hash: 'B' }
  app.playlistIndex.value = 1
  app.musicPlayerRef.value = playing.player
  await vue.nextTick()
  assert.ok(writes.length > 0)
  for (const snapshot of writes) {
    assert.equal(snapshot.currentSong.hash, 'A', 'the pending parent target must not take the old audio progress')
    assert.equal(snapshot.playlistIndex, 0)
    assert.equal(snapshot.playbackState.currentTime, 42)
  }

  writes.length = 0
  playing.setSnapshotAvailable(false)
  await app.queueSessionPersist({ immediate: true })
  assert.equal(writes.length, 0, 'a temporary audio source is not a persisted playback session')
  playing.setSnapshotAvailable(true)
  app.playlist.value = [{ hash: 'C' }]
  app.currentSong.value = { hash: 'C' }
  app.playlistIndex.value = 0
  await vue.nextTick()
  await app.queueSessionPersist({ immediate: true })
  assert.equal(writes.length, 0, 'an old confirmed source outside the new queue preserves the last good session')

  playing.confirm({ hash: 'C' })
  playing.audio.currentTime = 0
  app.handleSongChanged({ hash: 'C' })
  await vue.nextTick()
  assert.equal(writes.length, 1, 'confirmation of the same parent hash still saves the newly playable song')
  assert.equal(writes[0].currentSong.hash, 'C')
  assert.equal(writes[0].playlistIndex, 0)
})

test('continuous playback saves fresh positions at checkpoints without another user action', async t => {
  const clock = sessionClock()
  const writes = []
  const app = loadApp({}, {
    ...clock,
    settingsReady: true,
    settings: { software: { restorePlaylist: true, restorePlaybackState: true } },
    saveSessionSnapshot: async snapshot => { writes.push(snapshot) }
  })
  t.after(() => app.dispose())
  const playing = sessionPlayer({ hash: 'A' })
  app.playlist.value = [{ hash: 'A' }]
  app.currentSong.value = { hash: 'A' }
  app.musicPlayerRef.value = playing.player
  await vue.nextTick()
  writes.length = 0
  app.mount()
  await clock.advance(4999)
  assert.equal(writes.length, 0)
  playing.audio.currentTime = 47
  await clock.advance(1)
  assert.equal(writes.length, 1)
  assert.equal(writes[0].currentSong.hash, 'A')
  assert.equal(writes[0].playbackState.currentTime, 47)
  playing.audio.currentTime = 52
  await clock.advance(5000)
  assert.equal(writes.length, 2)
  assert.equal(writes[1].playbackState.currentTime, 52)
})

test('pause and mode still save immediately while a volume drag sends only the final percentage', async t => {
  const clock = sessionClock()
  const writes = []
  const app = loadApp({}, {
    ...clock,
    settingsReady: true,
    settings: { software: { restorePlaylist: true, restorePlaybackState: true } },
    saveSessionSnapshot: async snapshot => { writes.push(snapshot) }
  })
  t.after(() => app.dispose())
  const playing = sessionPlayer({ hash: 'A' })
  app.playlist.value = [{ hash: 'A' }]
  app.currentSong.value = { hash: 'A' }
  app.musicPlayerRef.value = playing.player
  await vue.nextTick()
  writes.length = 0
  app.queueSessionPersist()
  assert.equal(clock.pending(), 1)
  playing.player.isPlaying = false
  await vue.nextTick()
  assert.equal(writes.length, 1)
  assert.equal(writes[0].playbackState.isPlaying, false)
  assert.equal(writes[0].playbackState.currentTime, 42)
  assert.equal(clock.pending(), 0, 'the immediate pause save cancels an older debounced save')
  for (const volume of [20, 45, 80, 0, 25]) {
    playing.player.volume = volume
    await vue.nextTick()
    await clock.advance(100)
  }
  await clock.advance(199)
  assert.equal(writes.length, 1, 'input events must not collect and save a full session')
  await clock.advance(1)
  assert.equal(writes.length, 2)
  assert.deepEqual(JSON.parse(JSON.stringify(writes[1])), { playbackState: { volume: 25 } })
  playing.player.volume = 35
  await vue.nextTick()
  playing.player.playMode = 'single'
  await vue.nextTick()
  assert.equal(writes.length, 3)
  assert.equal(writes[2].playbackState.playMode, 'single')
  assert.equal(writes[2].playbackState.volume, 35)
  assert.equal(clock.pending(), 0)

  app.handleClearPlaylist()
  await vue.nextTick()
  const cleared = writes.at(-1)
  assert.equal(cleared.playlist.length, 0)
  assert.equal(cleared.currentSong, null, 'a stale player ref during unmount cannot resurrect the old song')
  assert.equal(cleared.playlistIndex, 0)
  assert.equal(cleared.playbackState.currentTime, 0)
  assert.equal(cleared.playbackState.isPlaying, false)
})

test('a volume drag defers the checkpoint and preserves pending edits, unload and recovery preferences', async t => {
  const clock = sessionClock()
  const writes = []
  const app = loadApp({}, {
    ...clock, settingsReady: true,
    settings: { software: { restorePlaylist: true, restorePlaybackState: true } },
    saveSessionSnapshot: async snapshot => { writes.push(snapshot) }
  })
  t.after(() => app.dispose())
  const { player, audio } = sessionPlayer({ hash: 'A' })
  app.playlist.value = Array.from({ length: 1000 }, (_, i) => ({ hash: i ? String(i) : 'A' }))
  app.currentSong.value = app.playlist.value[0]
  app.musicPlayerRef.value = player
  await vue.nextTick()
  app.mount()
  await clock.advance(4900)
  writes.length = 0
  let samples = 0
  const read = player.getPlaybackSnapshot
  player.getPlaybackSnapshot = () => { samples++; return read.call(player) }
  for (let i = 0; i < 360; i++) {
    player.volume = 25 + i % 24
    await vue.nextTick()
    await clock.advance(16)
  }
  assert.equal(samples, 0, 'crossing two five-second checkpoints must not capture the queue during the drag')
  audio.currentTime = 55
  await clock.advance(300)
  assert.equal(samples, 1)
  assert.equal(writes[0].playlist.length, 1000)
  assert.equal(writes[0].playbackState.currentTime, 55)
  assert.equal(writes[0].playbackState.volume, 48)
  app.playlist.value.push({ hash: 'new' })
  await vue.nextTick()
  player.volume = 50
  await vue.nextTick()
  await clock.advance(300)
  assert.equal(writes[1].playlist.length, 1001)
  assert.equal(writes[1].playbackState.volume, 50)
  player.volume = 60
  await vue.nextTick()
  app.dispatchWindowEvent('beforeunload')
  assert.equal(writes[2].playbackState.volume, 60)
  await clock.advance(300)
  assert.equal(writes.length, 3)
  player.volume = 75
  await vue.nextTick()
  app.settings.software.restorePlaybackState = false
  await vue.nextTick()
  writes.length = 0
  await clock.advance(300)
  player.volume = 65
  await vue.nextTick()
  await clock.advance(300)
  assert.equal(writes.length, 0, 'playlist-only recovery must not save a volume patch')
})

test('failed checkpoint persistence is retried with the next actual playback position', async t => {
  const clock = sessionClock()
  const writes = []
  let fail = false
  const app = loadApp({}, {
    ...clock,
    settingsReady: true,
    settings: { software: { restorePlaylist: true, restorePlaybackState: true } },
    saveSessionSnapshot: async snapshot => {
      writes.push(snapshot)
      if (fail) throw new Error('disk temporarily unavailable')
    }
  })
  t.after(() => app.dispose())
  const playing = sessionPlayer({ hash: 'A' })
  app.playlist.value = [{ hash: 'A' }]
  app.currentSong.value = { hash: 'A' }
  app.musicPlayerRef.value = playing.player
  await vue.nextTick()
  writes.length = 0
  fail = true
  app.mount()
  await clock.advance(5000)
  assert.equal(writes.length, 1)
  assert.equal(clock.pending(), 1, 'a failed write must not stop future checkpoints')
  fail = false
  playing.audio.currentTime = 55
  await clock.advance(5000)
  assert.equal(writes.length, 2)
  assert.equal(writes[1].playbackState.currentTime, 55)
})

test('an immediate session save can be awaited and cancels the older debounced write', async t => {
  const clock = sessionClock()
  const pendingWrite = deferred()
  let held = false
  let writes = 0
  const app = loadApp({}, {
    ...clock,
    settingsReady: true,
    settings: { software: { restorePlaylist: true, restorePlaybackState: true } },
    saveSessionSnapshot: () => { writes++; return held ? pendingWrite.promise : Promise.resolve() }
  })
  t.after(() => app.dispose())
  const playing = sessionPlayer({ hash: 'A' })
  app.playlist.value = [{ hash: 'A' }]
  app.currentSong.value = { hash: 'A' }
  app.musicPlayerRef.value = playing.player
  await vue.nextTick()
  held = true
  writes = 0
  app.queueSessionPersist()
  assert.equal(clock.pending(), 1)
  const saving = app.queueSessionPersist({ immediate: true })
  assert.equal(typeof saving?.then, 'function', 'the caller must be able to wait for persistence')
  assert.equal(clock.pending(), 0)
  let settled = false
  saving.then(() => { settled = true })
  await vue.nextTick()
  assert.equal(settled, false, 'the returned promise waits for the actual disk write')
  pendingWrite.resolve()
  await saving
  await clock.advance(300)
  assert.equal(settled, true)
  assert.equal(writes, 1, 'the canceled debounce cannot write a duplicate snapshot')
})

test('checkpoint persistence waits for slow disk and cannot restart after unmount', async () => {
  const clock = sessionClock()
  const pendingWrite = deferred()
  let held = false
  let writes = 0
  const app = loadApp({}, {
    ...clock,
    settingsReady: true,
    settings: { software: { restorePlaylist: true, restorePlaybackState: true } },
    saveSessionSnapshot: () => { writes++; return held ? pendingWrite.promise : Promise.resolve() }
  })
  const playing = sessionPlayer({ hash: 'A' })
  app.playlist.value = [{ hash: 'A' }]
  app.currentSong.value = { hash: 'A' }
  app.musicPlayerRef.value = playing.player
  await vue.nextTick()
  writes = 0
  held = true
  app.mount()
  const checkpoint = clock.advance(5000)
  await vue.nextTick()
  assert.equal(writes, 1)
  assert.equal(clock.pending(), 0, 'a second checkpoint waits until the current write settles')
  await app.dispose()
  pendingWrite.resolve()
  await checkpoint
  assert.equal(clock.pending(), 0, 'late disk completion cannot restart the checkpoint timer')
  await app.queueSessionPersist({ immediate: true })
  await clock.advance(15000)
  assert.equal(writes, 1, 'an unmounted app must not start another session write')
})

test('unmount cancels both a pending checkpoint and a debounced session save', async () => {
  const clock = sessionClock()
  let writes = 0
  const app = loadApp({}, {
    ...clock,
    settingsReady: true,
    settings: { software: { restorePlaylist: true, restorePlaybackState: true } },
    saveSessionSnapshot: async () => { writes++ }
  })
  const playing = sessionPlayer({ hash: 'A' })
  app.playlist.value = [{ hash: 'A' }]
  app.currentSong.value = { hash: 'A' }
  app.musicPlayerRef.value = playing.player
  await vue.nextTick()
  app.mount()
  app.queueSessionPersist()
  writes = 0
  assert.equal(clock.pending(), 2)
  await app.dispose()
  assert.equal(clock.pending(), 0)
  await clock.advance(15000)
  assert.equal(writes, 0)
})

test('installation preparation waits for draft, final session and persistence before acknowledging', async () => {
  const draft = deferred()
  const saved = deferred()
  const drained = deferred()
  const calls = []
  const replies = []
  const app = loadApp({ updates: { completePrepareForInstall: async (...args) => { replies.push(args); return { accepted: true } } } }, {
    settingsReady: true,
    saveSessionSnapshot: snapshot => { calls.push(['session', snapshot]); return saved.promise },
    flushPendingSettings: () => { calls.push(['drain']); return drained.promise }
  })
  calls.length = 0 // Initial session migration is separate from the installation request.
  app.settings.software.restorePlaylist = true
  app.settings.software.restorePlaybackState = true
  app.settingsViewRef.value = { flushEditableSettings: () => { calls.push(['draft']); return draft.promise } }
  app.currentSong.value = { hash: 'current' }
  app.playlist.value = [{ hash: 'current' }]
  app.musicPlayerRef.value = sessionPlayer({ hash: 'current' }).player
  const preparation = app.handleInstallPreparation({ requestId: 'install-1', phase: 'prepare' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(app.preparingInstall.value, true)
  assert.equal(calls[0][0], 'draft')
  assert.equal(replies.length, 0)
  draft.resolve(true)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls[1][0], 'session')
  assert.equal(calls[1][1].playbackState.currentTime, 42)
  assert.equal(calls[1][1].playbackState.isPlaying, true)
  assert.equal(calls[1][1].playlist[0].hash, 'current')
  saved.resolve()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls[2][0], 'drain')
  assert.equal(replies.length, 0)
  drained.resolve()
  await preparation
  assert.equal(replies[0][0], 'install-1')
  assert.equal(replies[0][1].success, true)
  assert.equal(app.preparingInstall.value, true)
  await app.dispose()
})

test('installation preparation refuses to acknowledge an unconfirmed playback session', async t => {
  const replies = []
  let writes = 0
  let drains = 0
  const app = loadApp({ updates: { completePrepareForInstall: async (...args) => { replies.push(args) } } }, {
    settingsReady: true,
    settings: { software: { restorePlaylist: true, restorePlaybackState: true } },
    saveSessionSnapshot: async () => { writes++ },
    flushPendingSettings: async () => { drains++ }
  })
  t.after(() => app.dispose())
  writes = 0
  const playing = sessionPlayer({ hash: 'old-source' })
  playing.setSnapshotAvailable(false)
  app.playlist.value = [{ hash: 'pending-song' }]
  app.currentSong.value = { hash: 'pending-song' }
  app.musicPlayerRef.value = playing.player
  await app.handleInstallPreparation({ requestId: 'unconfirmed-playback', phase: 'prepare' })
  assert.equal(writes, 0, 'an unready source must preserve the previous saved session')
  assert.equal(drains, 0)
  assert.equal(replies.length, 1)
  assert.equal(replies[0][0], 'unconfirmed-playback')
  assert.equal(replies[0][1].success, false, 'the installer must not proceed as if the current session was saved')
  assert.equal(replies[0][1].errorCode, 'SAVE_FAILED')
  assert.equal(app.preparingInstall.value, false)
})

test('failed drafts block installation and restore controls without saving a replacement session', async () => {
  const replies = []
  let sessionWrites = 0
  const app = loadApp({ updates: { completePrepareForInstall: async (...args) => { replies.push(args) } } }, {
    settingsReady: true,
    saveSessionSnapshot: async () => { sessionWrites++ }
  })
  sessionWrites = 0
  app.settingsViewRef.value = { flushEditableSettings: async () => false }
  await app.handleInstallPreparation({ requestId: 'failed-draft', phase: 'prepare' })
  assert.equal(sessionWrites, 0)
  assert.equal(replies[0][1].success, false)
  assert.equal(replies[0][1].errorCode, 'SAVE_FAILED')
  assert.equal(app.preparingInstall.value, false)
  await app.dispose()
})

test('canceled installation preparation ignores a late successful draft flush', async () => {
  const draft = deferred()
  const replies = []
  let drained = 0
  const app = loadApp({ updates: { completePrepareForInstall: async (...args) => { replies.push(args) } } }, {
    settingsReady: true,
    flushPendingSettings: async () => { drained++ }
  })
  app.settingsViewRef.value = { flushEditableSettings: () => draft.promise }
  const preparation = app.handleInstallPreparation({ requestId: 'canceled-install', phase: 'prepare' })
  await vue.nextTick()
  await app.handleInstallPreparation({ requestId: 'unrelated-request', phase: 'canceled' })
  assert.equal(app.preparingInstall.value, true)
  await app.handleInstallPreparation({ requestId: 'canceled-install', phase: 'canceled' })
  draft.resolve(true)
  await preparation
  assert.equal(replies.length, 0)
  assert.equal(drained, 0)
  assert.equal(app.preparingInstall.value, false)
  await app.dispose()
})

test('a rejected preparation acknowledgement unblocks the application', async () => {
  const app = loadApp({ updates: { completePrepareForInstall: async () => ({ accepted: false }) } }, { settingsReady: true })
  await app.handleInstallPreparation({ requestId: 'stale-at-main', phase: 'prepare' })
  assert.equal(app.preparingInstall.value, false)
  await app.dispose()
})

test('a song change during installation saving is persisted again before acknowledging', async () => {
  const firstSave = deferred()
  const snapshots = []
  const replies = []
  let recording = false
  const app = loadApp({ updates: { completePrepareForInstall: async (...args) => { replies.push(args); return { success: true } } } }, {
    settingsReady: true,
    saveSessionSnapshot: snapshot => {
      if (!recording) return Promise.resolve()
      snapshots.push(snapshot)
      return snapshots.length === 1 ? firstSave.promise : Promise.resolve()
    }
  })
  app.settings.software.restorePlaylist = true
  app.currentSong.value = { hash: 'A' }
  app.playlist.value = [{ hash: 'A' }, { hash: 'B' }]
  const playing = sessionPlayer({ hash: 'A' })
  app.musicPlayerRef.value = playing.player
  recording = true
  const preparation = app.handleInstallPreparation({ requestId: 'switch-during-save', phase: 'prepare' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(snapshots[0].currentSong.hash, 'A')
  app.currentSong.value = { hash: 'B' }
  app.playlistIndex.value = 1
  playing.confirm({ hash: 'B' })
  firstSave.resolve()
  await preparation
  assert.equal(snapshots.length, 2)
  assert.equal(snapshots[1].currentSong.hash, 'B')
  assert.equal(snapshots[1].playlistIndex, 1)
  assert.equal(replies.length, 1)
  assert.equal(replies[0][1].success, true)
  await app.dispose()
})

test('shuffle checkpoints require both restore options and install checks ignore only advancing listening time', async t => {
  const writes = []
  const app = loadApp({}, { settingsReady: true,
    settings: { software: { restorePlaylist: true, restorePlaybackState: true } },
    saveSessionSnapshot: async value => writes.push(value) })
  t.after(() => app.dispose())
  const currentSong = { hash: 'A' }
  const shuffle = { remaining: [1], cursor: 0, listening: { elapsed: 2 } }
  app.playlist.value = [currentSong, { hash: 'B' }]
  app.currentSong.value = currentSong
  app.musicPlayerRef.value = { getPlaybackSnapshot: () => ({
    currentSong, playbackState: { playMode: 'shuffle', currentTime: 2, isPlaying: true, shuffle }
  }) }
  await vue.nextTick()
  const before = app.collectSessionSnapshot()
  shuffle.listening.elapsed = 3
  assert.equal(before.playbackState.shuffle.listening.elapsed, 2)
  assert.equal(app.sameInstallSession(before, app.collectSessionSnapshot(), Date.now()), true)
  shuffle.remaining = []
  assert.equal(app.sameInstallSession(before, app.collectSessionSnapshot(), Date.now()), false)
  app.settings.software.restorePlaylist = false
  await vue.nextTick()
  assert.equal(app.collectSessionSnapshot().playbackState.shuffle, null)
  assert.equal(writes.at(-1).playbackState.shuffle, null)
  app.settings.software.restorePlaybackState = false
  await vue.nextTick()
  assert.equal(writes.at(-1).playbackState.shuffle, null)
})

test('buffering during a slow installation save is stable while a real seek requires another snapshot', async () => {
  const app = loadApp()
  const snapshot = { playbackState: { isPlaying: true, currentTime: 42, duration: 180 } }
  assert.equal(app.sameInstallSession(snapshot, snapshot, Date.now() - 5000), true)
  assert.equal(app.sameInstallSession(snapshot, { playbackState: { ...snapshot.playbackState, currentTime: 120 } }, Date.now()), false)
  assert.equal(app.sameInstallSession(snapshot, { playbackState: { ...snapshot.playbackState, currentTime: 10 } }, Date.now()), false)
  await app.dispose()
})

test('settings drain waits for queued commits and exposes a failed write until a successful retry', async () => {
  const fixture = await queuedSettingsFixture()
  const write = fixture.store.updateSettings({ custom: { theme: 'light' } })
  const failedWrite = assert.rejects(write, /disk unavailable/)
  let drained = false
  const flush = fixture.store.flushPendingSettings().then(() => { drained = true })
  const failedFlush = assert.rejects(flush, /disk unavailable/)
  await fixture.flush()
  assert.equal(drained, false)
  fixture.requests[0].reject(new Error('disk unavailable'))
  await Promise.all([failedWrite, failedFlush])
  const retry = fixture.store.updateSettings({ custom: { theme: 'light' } })
  await fixture.flush()
  fixture.commit(1)
  await retry
  await fixture.store.flushPendingSettings()
  assert.equal(fixture.store.error.value, null)
})


test('App queue selection preserves distinct cloud and catalogue entries sharing one hash', async t => {
  const app = loadApp(); t.after(() => app.dispose())
  const catalog = { hash: 'shared', name: 'Catalog' }
  const cloud = { hash: 'shared', name: 'Cloud', source: 'cloud', sourceUserId: 'owner' }
  await app.handlePlayAll([catalog, cloud])
  app.handlePlay(cloud)
  assert.equal(app.playlist.value.length, 2)
  assert.equal(app.playlistIndex.value, 1)
  app.handleSongChanged(catalog)
  assert.equal(app.currentSong.value.source, undefined)
  assert.equal(app.playlistIndex.value, 0)
  app.handleSongChanged(cloud)
  app.handlePlaylistUpdated([cloud, catalog])
  assert.equal(app.playlistIndex.value, 0)
  assert.equal(app.currentSong.value.source, 'cloud')
})

test('direct play inserts after the current choice, while whole-list playback preserves order and resets priorities', async t => {
  const app = loadApp()
  t.after(() => app.dispose())
  const [a, b, c, d, e] = ['a', 'b', 'c', 'd', 'e'].map(hash => ({ hash }))
  const hashes = () => Array.from(app.playlist.value, song => song.hash)
  let cleared = 0
  app.musicPlayerRef.value = { clearPlayNextQueue() { cleared++ } }
  await app.handlePlayAll([a, b, c])
  app.handlePlay(d)
  assert.deepEqual(hashes(), ['a', 'd', 'b', 'c'])
  assert.equal(app.currentSong.value.hash, 'd')
  assert.equal(app.playlist.value[app.playlistIndex.value + 1].hash, 'b')
  app.handlePlay(e)
  assert.deepEqual(hashes(), ['a', 'd', 'e', 'b', 'c'])
  assert.equal(app.currentSong.value.hash, 'e')
  app.handlePlay({ ...b })
  assert.deepEqual(hashes(), ['a', 'd', 'e', 'b', 'c'])
  assert.equal(app.playlistIndex.value, 3)
  assert.equal(cleared, 1)
  await app.handlePlayAll([a, b, c], 1)
  assert.deepEqual(hashes(), ['a', 'b', 'c'])
  assert.equal(app.playlistIndex.value, 1)
  assert.equal(app.currentSong.value.hash, 'b')
  assert.equal(cleared, 2)
})

test('a same-tick play-next reads the current list, and selecting the mounted target explicitly resumes it', async t => {
  const app = loadApp()
  t.after(() => app.dispose())
  const [a, b, c, d] = ['a', 'b', 'c', 'd'].map(hash => ({ hash }))
  await app.handlePlayAll([a, b])
  const resumed = []
  app.musicPlayerRef.value = {
    song: a,
    requestSong(song) { resumed.push(song.hash) },
    addToPlayNextQueue(song, latestQueue) { app.handlePlaylistUpdated([...latestQueue, song]) }
  }
  app.handlePlay(c)
  await app.handlePlayNext(d)
  assert.deepEqual(Array.from(app.playlist.value, song => song.hash), ['a', 'c', 'b', 'd'])
  app.handlePlay({ ...a })
  assert.deepEqual(resumed, ['a'])
  assert.equal(app.currentSong.value.hash, 'a')
  assert.equal(app.playlistIndex.value, 0)
})

test('a restored list starts on the saved occurrence even when an earlier row has the same audio hash', async t => {
  const queue = [{ hash: 'same', fileid: 1 }, { hash: 'same', fileid: 2 }, { hash: 'after', fileid: 3 }]
  const saved = { playlist: queue, currentSong: { ...queue[1] }, playlistIndex: 1 }
  const app = loadApp({}, {
    settingsReady: true, settings: { software: { restorePlaylist: true } }, getSessionSnapshot: () => saved
  })
  t.after(() => app.dispose())
  assert.equal(app.currentSong.value, app.playlist.value[1])
  assert.equal(app.playlistIndex.value, 1)
  app.musicPlayerRef.value = { getPlaybackSnapshot: () => ({ currentSong: { ...queue[1] }, playbackState: {} }) }
  assert.equal(app.collectSessionSnapshot().playlistIndex, 1)
})

test('opening song details closes playback overlays without replacing the audio or queue', async t => {
  const app = loadApp(); t.after(() => app.dispose())
  const song = { hash: 'playing' }; await app.handlePlayAll([song])
  const queue = app.playlist.value, current = app.currentSong.value
  let closed = 0
  app.musicPlayerRef.value = { closeLyrics() { closed++ }, showPlaylist: true }
  app.handleSongDetails({ hash: 'other' })
  assert.equal(closed, 1)
  assert.equal(app.musicPlayerRef.value.showPlaylist, false)
  assert.equal(app.detailsVisible.value, true)
  assert.equal(app.detailsSong.value.hash, 'other')
  assert.equal(app.currentSong.value, current)
  assert.equal(app.playlist.value, queue)
})

test('sharing reports success only after the clipboard confirms its write', async t => {
  const pending = deferred(); const copied = []
  const app = loadApp({ writeClipboardText(text) { copied.push(text); return pending.promise } })
  t.after(() => app.dispose())
  const operation = app.handleShareSong({ name: 'Song', singername: 'Artist' })
  assert.equal(app.libraryNotice.value, '')
  assert.equal(copied.length, 1)
  pending.reject(new Error('clipboard unavailable'))
  await operation
  assert.match(app.libraryNotice.value, /复制失败/)
})
