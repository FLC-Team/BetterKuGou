const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const test = require('node:test')
const { createRenderer, h, reactive, nextTick } = require('vue')

const playerDirectory = path.join(__dirname, '..', 'src', 'components', 'player')
const quietLogger = Object.fromEntries(['log', 'trace', 'debug', 'info', 'warn', 'error'].map(level => [level, () => {}]))
const flush = async () => {
  for (let count = 0; count < 4; count++) await new Promise(resolve => setImmediate(resolve))
}
const finishPlaybackFade = async player => {
  const deadline = performance.now() + 1000
  while (player.playbackFade?.active && performance.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 16))
  }
  assert.ok(!player.playbackFade?.active, 'the transport fade completed')
}
const song = hash => ({ hash, name: hash, album_audio_id: 1 })
// Fix only the random draw, keeping production selection, history and retry behavior.
const fixedDraw = value => Object.assign(Object.create(Math), { random: () => value })
let lyricConversion
test.before(async () => {
  const [core, simplified, traditional] = await Promise.all([
    import('opencc-js/core'), import('opencc-js/to/cn'), import('opencc-js/from/cn')
  ])
  lyricConversion = { ConverterFactory: core.ConverterFactory, simplifiedDictionaries: simplified.default, traditionalDictionaries: traditional.default }
})

function deferred() {
  let resolve
  let reject
  const promise = new Promise((accept, fail) => { resolve = accept; reject = fail })
  return { promise, resolve, reject }
}

/** Evaluate the production Options API methods with browser and API boundaries mocked. */
function loadComponent(filename, overrides = {}) {
  const actions = new Map()
  const listeners = new Map()
  const events = {
    addEventListener(name, callback) {
      if (!listeners.has(name)) listeners.set(name, new Set())
      listeners.get(name).add(callback)
    },
    removeEventListener(name, callback) { listeners.get(name)?.delete(callback) }
  }
  const menuManager = {
    activeMenuCloser: null,
    registerMenu(callback) { this.activeMenuCloser = callback },
    unregisterMenu(callback) { if (this.activeMenuCloser === callback) this.activeMenuCloser = null },
    closeActiveMenu() { this.activeMenuCloser?.(); this.activeMenuCloser = null }
  }
  const sandbox = {
    console: quietLogger, logger: quietLogger,
    process: { env: { NODE_ENV: 'test' } }, performance,
    setTimeout, clearTimeout, setInterval, clearInterval, structuredClone, AbortController, atob, btoa, TextDecoder, TextEncoder,
    ...lyricConversion,
    requestAnimationFrame: () => 1, cancelAnimationFrame: () => {},
    computed: () => null,
    navigator: { mediaSession: { setActionHandler: (name, callback) => actions.set(name, callback) } },
    window: { ...events, innerWidth: 1200, innerHeight: 800 },
    document: { ...events, body: { style: { overflow: 'auto' } } },
    localStorage: { getItem: () => null, setItem: () => {} },
    getSongDetail: async () => ({ status: 1, data: [] }),
    getShuffleGenres: async () => new Map(),
    getSongUrl: async hash => ({ status: 1, url: `https://example.test/${hash}.mp3` }),
    getCloudSongUrl: async () => { throw new Error('Cloud playback tests must provide a URL response') },
    uploadPlayHistory: async () => ({ status: 1 }),
    getLyric: async hash => ({ status: 1, decodeContent: `[00:00.00]${hash}` }),
    getPlaylistCacheAPI: () => sandbox.window.electronAPI?.playlistCache || null,
    waitForPlaylistCacheSession: async () => sandbox.window.electronAPI?.playlistCache || null,
    getPlaylistCacheSessionVersion: () => 0,
    PlaylistDrawer: {}, ContextMenu: {}, AnimatedSelect: {}, LyricView: {}, VolumeControl: {}, ArtworkCover: {}, TransitionGroup: {}, SongBadges: {}, SongTitle: {}, ArtistLinks: {}, LibraryActions: {}, AnimatedSlider: {}, LyricTimingControl: {},
    contextMenuManager: menuManager,
    useSettingsStore: () => ({ settings: { playback: { quality: '128', preloadNextTrack: false, smoothTrackSwitch: false, skipTrailingSilence: false }, custom: {} }, async updateSettings() {} }),
    ...Object.fromEntries(['playlistIcon', 'repeatAllIcon', 'repeatOneIcon', 'shuffleIcon',
      'sound0Icon', 'sound1Icon', 'sound2Icon', 'sound3Icon'].map(name => [name, ''])),
    ...overrides
  }
  let source = fs.readFileSync(path.join(playerDirectory, filename), 'utf8')
  if (filename.endsWith('.vue')) source = source.split('<script>')[1].split('</script>')[0]
  source = source.replace(/^import[^\n]*\n/gm, '').replace('export default {', 'globalThis.component = {')
  vm.createContext(sandbox)
  const objectSource = fs.readFileSync(path.join(playerDirectory, '..', '..', 'utils', 'objectUtils.js'), 'utf8')
    .replace(/^import[^\n]*\n/gm, '').replace(/\bexport (?=(?:function|const))/g, '')
  vm.runInContext(objectSource, sandbox)
  const qualitySource = fs.readFileSync(path.join(playerDirectory, '..', '..', 'utils', 'playbackQuality.js'), 'utf8')
    .replace(/\bexport (?=(?:function|const))/g, '')
  vm.runInContext(qualitySource, sandbox)
  for (const filename of ['songMetadata.js', 'desktopLyrics.js', 'lyricTiming.js', 'lyricProcessing.js', 'listeningHistory.js',
    'shuffleListening.js', 'shufflePreferences.js', 'shufflePlayback.js', 'playbackTransition.js', 'trailingSilence.js', 'audioOutput.js']) {
    const utility = fs.readFileSync(path.join(playerDirectory, '..', '..', 'utils', filename), 'utf8')
      .replace(/^import[^\n]*\n/gm, '')
      .replace(/\bexport (?=(?:async |function|const))/g, '')
    vm.runInContext(utility, sandbox)
  }
  const metadataSource = fs.readFileSync(path.join(playerDirectory, '..', '..', 'utils', 'libraryMetadata.js'), 'utf8')
    .replace(/^import[^\n]*\n/gm, '').replace(/\bexport (?=(?:function|const))/g, '')
  Object.assign(sandbox, vm.runInContext(`(function () { ${metadataSource}; return { librarySongKey, findQueueSongIndex } })()`, sandbox))
  vm.runInContext(source, sandbox, { filename })
  return { component: sandbox.component, sandbox, actions, listeners, menuManager }
}

/** Two physical media elements, with a control facade for the currently prepared/active media in legacy scenarios.
 * New transition assertions inspect decks directly, so candidate events cannot masquerade as active events.
 */
function createAudioDecks(getPlayer, hostNodes = null) {
  let invoking = null
  let playOverride = null
  const decks = hostNodes || [{}, {}]
  const pick = () => invoking || (() => {
    const player = getPlayer()
    const candidate = player?.candidateAudioSlot === null ? null : decks[player?.candidateAudioSlot]
    return candidate?.src ? candidate : decks[player?.activeAudioSlot || 0]
  })()
  const listeners = decks.map(() => new Map())
  const basePlay = async function () {
    const deck = invoking || pick()
    if (!deck.src) return
    deck.playCount++
    deck.paused = false
    deck.ended = false
    deck.emit('play')
    deck.emit('playing')
  }
  decks.forEach((deck, slot) => {
    let source = ''
    Object.assign(deck, { __listeners: listeners[slot], paused: true, ended: false, currentTime: 0, duration: 180, readyState: 4,
      muted: false, volume: 0.8, playCount: 0, pauseCount: 0, manualReady: false,
      getAttribute(name) { return name === 'src' ? this.src || null : null },
      removeAttribute(name) { if (name === 'src') this.src = '' },
      addEventListener(name, callback) { if (!listeners[slot].has(name)) listeners[slot].set(name, new Set()); listeners[slot].get(name).add(callback) },
      removeEventListener(name, callback) { listeners[slot].get(name)?.delete(callback) },
      emit(name) {
        const event = { type: name, target: this }
        for (const listener of [...(listeners[slot].get(name) || [])]) listener(event)
        getPlayer()?.handleDeckEvent(event)
      },
      load() {
        const player = getPlayer()
        const waitForTest = this.manualReady && (player.currentSong || player.loadingSongOptions?.restoreState)
        if (this.src && !waitForTest) queueMicrotask(() => { this.readyState = 4; this.emit('canplay') })
      },
      pause() { if (!this.paused) this.pauseCount++; this.paused = true; this.emit('pause') },
      play() {
        const previous = invoking
        invoking = this
        try { return Promise.resolve(playOverride ? playOverride.call(this) : basePlay.call(this)) }
        finally { invoking = previous }
      }
    })
    Object.defineProperty(deck, 'src', { configurable: true, get: () => source, set(value) {
      source = value; deck.currentTime = 0; deck.readyState = 0; deck.paused = true; deck.ended = false
    } })
  })
  const audio = new Proxy({}, {
    get(_, name) {
      if (name === 'decks') return decks
      if (name === 'play') return playOverride || basePlay
      if (name === 'playCount' || name === 'pauseCount') return decks.reduce((sum, deck) => sum + deck[name], 0)
      const value = pick()[name]
      return typeof value === 'function' ? value.bind(pick()) : value
    },
    set(_, name, value) { if (name === 'play') playOverride = value; else pick()[name] = value; return true },
    defineProperty(_, name, descriptor) { Object.defineProperty(pick(), name, descriptor); return true }
  })
  const combinedListeners = { get: name => new Set(listeners.flatMap(map => [...(map.get(name) || [])])) }
  return { audio, decks, listeners: combinedListeners }
}

function createPlayer(t, overrides = {}) {
  const loaded = loadComponent('MusicPlayer.js', overrides)
  const { component } = loaded
  const emitted = []
  let player
  const media = createAudioDecks(() => player)
  player = {
    ...component.data(), playlist: [], windowVisible: component.props.windowVisible.default, together: component.props.together.default,
    isComponentReady: true, settingsStore: loaded.sandbox.useSettingsStore(),
    $refs: { audioPlayer: media.decks[0], audioStandby: media.decks[1] },
    $nextTick: callback => Promise.resolve().then(() => callback?.()),
    $emit(name, value) {
      emitted.push({ name, value })
      if (name === 'playlist-updated') player.playlist = value
    }
  }
  for (const [name, method] of Object.entries(component.methods)) player[name] = method.bind(player)
  for (const [name, getter] of Object.entries(component.computed)) Object.defineProperty(player, name, { get: () => getter.call(player) })
  player.updateMediaSession = () => {}
  player.sendLyricsToDesktop = () => {}
  t.after(() => component.beforeUnmount.call(player))
  return { ...loaded, player, audio: media.audio, decks: media.decks, emitted, media }
}

function qualityStore() {
  return {
    settings: { playback: { quality: '128', preloadNextTrack: false, smoothTrackSwitch: false, skipTrailingSilence: false }, custom: {} },
    async updateSettings(patch) { Object.assign(this.settings.playback, patch.playback) }
  }
}

/** Native graph/IPC boundaries are controlled while the actual player transactions and media decks run. */
function effectsBoundary(options = {}) {
  const calls = [], leases = [], released = [], attached = new Set()
  let listener, activeAudio, enabled = false, nextLease = 0, disposed = 0, unsubscribed = 0
  let state = { revision: 1, supported: true, enabled: true, running: true, chain: [{ instanceId: 'effect-a', bypassed: false }], ...options.state }
  const engine = {
    graphReady: false,
    async init() { calls.push(['init']); if (options.init) await options.init(); this.graphReady = true; return this },
    async attach(audio) { calls.push(['attach', audio]); assert.equal(audio.crossOrigin, 'anonymous'); attached.add(audio); audio.volume = 1; audio.muted = false },
    hasDeck: audio => attached.has(audio),
    setDeckGain(audio, gain) { if (!attached.has(audio)) return false; calls.push(['gain', audio, gain]); audio.volume = 1; audio.muted = false; return true },
    setMaster: (volume, muted) => calls.push(['master', volume, muted]),
    setEnabled(value) { enabled = value; calls.push(['enabled', value]) },
    setTempo: value => calls.push(['tempo', value]),
    setActiveTrack(value) { activeAudio = value.audio; calls.push(['track', value]); return true },
    clearActiveTrack() { activeAudio = null; calls.push(['clear']) },
    transport: value => calls.push(['transport', value]),
    getPresentationTime: (audio, raw) => audio === activeAudio && enabled ? Math.max(0, raw - 0.25) : raw,
    async dispose() { disposed++; this.graphReady = false; calls.push(['dispose']) }
  }
  const api = {
    async getStatus() { return state },
    connectAudio() {},
    onStatus(callback) { listener = callback; return () => { unsubscribed++ } },
    async acquireMedia(request) {
      leases.push(request)
      if (options.acquireMedia) return options.acquireMedia(request)
      const leaseId = `media-${++nextLease}`
      return { leaseId, url: `bk-audio://media/${leaseId}` }
    },
    async releaseMedia(leaseId) { released.push(leaseId) }
  }
  return { calls, leases, released, engine, api, disposed: () => disposed, unsubscribed: () => unsubscribed,
    overrides: { window: { addEventListener() {}, removeEventListener() {}, electronAPI: { audioEffects: api } },
      createAudioEffectsEngine: ({ nativeEffects }) => { calls.push(['create', nativeEffects]); return engine } },
    publish(value) { state = value; listener?.(value) } }
}

/** Model the media load reset and readiness events used when replacing a paused source. */
function qualityAudio(audio, player, { manualReady = false } = {}) {
  for (const deck of audio.decks) deck.manualReady = manualReady
  return { get(name) { return new Set(audio.decks.flatMap(deck => [...(deck.__listeners.get(name) || [])])) } }
}

function createFrameClock() {
  let nextId = 0
  const callbacks = new Map()
  return {
    callbacks,
    request(callback) { const id = ++nextId; callbacks.set(id, callback); return id },
    cancel(id) { callbacks.delete(id) },
    step() {
      const frame = [...callbacks.values()]
      callbacks.clear()
      frame.forEach(callback => callback(performance.now()))
    }
  }
}

test('desktop playback waits for one shared graph and acquires a CORS-safe online media lease before play', async t => {
  const initialization = deferred()
  const boundary = effectsBoundary({ init: () => initialization.promise })
  const { player, decks } = createPlayer(t, boundary.overrides)
  const loading = player.loadSong(song('A'))
  await flush()
  assert.equal(decks[0].playCount, 0)
  assert.equal(boundary.leases.length, 0)
  initialization.resolve()
  assert.equal(await loading, true)
  assert.equal(boundary.calls.filter(call => call[0] === 'init').length, 1)
  assert.equal(boundary.calls.filter(call => call[0] === 'attach').length, 2)
  assert.match(player.getActiveAudio().src, /^bk-audio:\/\/media\//)
  assert.equal(player.getActiveAudio().crossOrigin, 'anonymous')
  assert.equal(boundary.leases[0].url, 'https://example.test/A.mp3')
  assert.match(boundary.leases[0].identity, /^guest:/)
  assert.equal(boundary.calls.filter(call => call[0] === 'track').length, 1)
  await player.loadSong(song('B'))
  await flush()
  assert.equal(boundary.calls.filter(call => call[0] === 'init').length, 1)
  assert.equal(boundary.calls.filter(call => call[0] === 'attach').length, 2)
  assert.deepEqual(boundary.released, ['media-1'])
})

test('deleting a stalled candidate aborts its wait immediately and retains a paused confirmed source', async t => {
  const held = deferred()
  const { player, audio } = createPlayer(t, { getSongUrl: hash => hash === 'B' ? held.promise : Promise.resolve({ status: 1, url: `https://example.test/${hash}.mp3` }) })
  player.playlist = [song('A'), song('B'), song('C')]
  await player.requestSong(player.playlist[0])
  const loading = player.requestSong(player.playlist[1])
  await flush()
  player.togglePlay()
  const controller = player.songAbortController
  await player.handleRemoveSong(1)
  await loading; await flush()
  await finishPlaybackFade(player)
  assert.equal(controller.signal.aborted, true)
  assert.equal(player.isLoadingSong, false)
  assert.equal(player.currentSong.hash, 'A')
  assert.equal(audio.paused, true)
  assert.equal(player.pendingSong, null)
  assert.deepEqual(player.playlist.map(value => value.hash), ['A', 'C'])
  held.resolve({ status: 1, url: 'https://example.test/B.mp3' })
  await flush()
  assert.equal(player.currentSong.hash, 'A')
  assert.equal(audio.paused, true)
})

test('display titles preserve real hyphens and remove only the identified artist prefix', t => {
  const { player } = createPlayer(t)
  const lyric = loadComponent('LyricView.js').component
  const drawer = loadComponent('PlaylistDrawer.vue').component
  for (const item of [
    { name: 'Title - Live', singername: 'Singer' },
    { name: 'Singer - Title - Live.flac', singername: 'Singer' },
    { songname: 'Title - Live', singername: 'Singer' }
  ]) {
    assert.equal(player.getSongName(item), 'Title - Live')
    assert.equal(lyric.methods.getSongName(item), 'Title - Live')
    assert.equal(drawer.methods.getSongName(item), 'Title - Live')
  }
})

test('delayed output keeps lyrics, desktop identity and checkpoints with the audible source across rapid changes', async t => {
  const boundary = effectsBoundary()
  let token = 0, inputAudio = null, inputTrack = '', presented = null
  const original = boundary.engine.setActiveTrack.bind(boundary.engine)
  boundary.engine.setActiveTrack = value => {
    if (value.audio !== inputAudio || value.trackId !== inputTrack || value.continuous) token++
    inputAudio = value.audio; inputTrack = value.trackId
    original(value)
    if (!presented) presented = { token, trackId: value.trackId, position: 0, advancing: true }
    return true
  }
  Object.defineProperty(boundary.engine, 'activePresentationToken', { get: () => token })
  boundary.engine.getPresentedPlayback = () => presented
  const tracks = [], lyrics = [], times = []
  boundary.api.updateTrack = () => {}
  boundary.overrides.window.electronAPI.updateTrack = value => tracks.push(value)
  boundary.overrides.window.electronAPI.updateLyrics = (value, trackId) => lyrics.push({ value, trackId })
  boundary.overrides.window.electronAPI.updatePlaybackTime = (time, details) => times.push({ time, ...details })
  const fixture = createPlayer(t, boundary.overrides)
  const { player, component } = fixture
  player.sendLyricsToDesktop = component.methods.sendLyricsToDesktop.bind(player)
  player.playlist = [song('A'), song('B'), song('C')]
  await player.requestSong(player.playlist[0]); await flush()
  const aToken = token
  presented = { token: aToken, trackId: inputTrack, position: 39.25, advancing: true }
  await player.requestSong(player.playlist[1]); await flush()
  const bToken = token
  assert.equal(player.currentSong.hash, 'B', 'the audio transaction commits without waiting for visual presentation')
  assert.equal(player.presentedSong.hash, 'A')
  assert.match(player.displayLyric.content, /A/)
  assert.equal(player.getAnimationPlaybackTime(), 39.25)
  assert.equal(player.getPlaybackSnapshot().currentSong.hash, 'A')
  assert.equal(player.getPlaybackSnapshot().playbackState.currentTime, 39.25)
  assert.equal(tracks.at(-1).trackId, 'A')
  assert.equal(lyrics.at(-1).trackId, 'A')
  assert.equal(times.at(-1).trackId, 'A')
  const historyStarts = []
  player.listeningHistory = { begin: item => historyStarts.push(item.hash), sample() {}, discontinuity() {}, reset() {}, dispose() {} }
  await player.requestSong(player.playlist[2]); await flush()
  presented = { token: bToken, trackId: 'guest:catalog:b', position: 0.1, advancing: true }
  player.refreshPresentedPlayback()
  assert.equal(player.presentedSong.hash, 'B')
  assert.match(player.displayLyric.content, /B/)
  assert.equal(player.getPlaybackSnapshot().currentSong.hash, 'B')
  presented = { token, trackId: inputTrack, position: 0.2, advancing: true }
  player.refreshPresentedPlayback()
  assert.equal(player.presentedSong.hash, 'C')
  assert.equal(player.presentedPlaybackSnapshots.size, 0)
  assert.equal(tracks.at(-1).trackId, 'C')
  assert.equal(lyrics.at(-1).trackId, 'C')
  assert.deepEqual(historyStarts, ['B', 'C'], 'history instances switch with audible identities, not speculative decoded input')
  presented = { token: bToken, trackId: 'guest:catalog:b', position: 0.3, advancing: true }
  player.presentedPlaybackSnapshot = { token: bToken, song: song('B'), lyrics: '[00:00.00]B', duration: 180, playbackInstanceId: 2 }
  player.handleSeek(20)
  assert.equal(player.presentedPlaybackSnapshot, null)
  assert.equal(tracks.at(-1).trackId, 'C')
  assert.equal(lyrics.at(-1).trackId, 'C')
  assert.equal(player.getActiveAudio().currentTime, 20)
})

test('manual reselection from pause resets buffered output only when a different track commits', async t => {
  const boundary = effectsBoundary()
  const { player } = createPlayer(t, { ...boundary.overrides, getSongUrl: async hash => hash === 'unavailable' ? { status: 0 }
    : { status: 1, url: `https://example.test/${hash}.mp3` } })
  player.playlist = [song('A'), song('unavailable'), song('B'), song('C'), song('D')]
  const trackChanges = () => boundary.calls.filter(call => call[0] === 'track').map(call => call[1])
  await player.requestSong(player.playlist[0])
  const firstDeck = player.getActiveAudio()
  firstDeck.currentTime = 40
  player.togglePlay()
  await finishPlaybackFade(player)
  assert.equal(await player.handlePlaylistPlay(player.playlist[0]), true)
  assert.equal(firstDeck.currentTime, 40)
  assert.equal(trackChanges().length, 1)

  player.togglePlay()
  await finishPlaybackFade(player)
  assert.equal(await player.handlePlaylistPlay(player.playlist[1]), false)
  assert.equal(trackChanges().length, 1)
  assert.equal(firstDeck.paused, true)
  assert.equal(firstDeck.playCount, 2)

  assert.equal(await player.handlePlaylistPlay(player.playlist[2]), true)
  assert.equal(player.currentSong.hash, 'B')
  assert.equal(trackChanges().at(-1).resetBufferedAudio, true)
  assert.equal(firstDeck.playCount, 2)
  assert.equal(firstDeck.src, '')

  assert.equal(await player.handlePlaylistPlay(player.playlist[3]), true)
  assert.equal(trackChanges().at(-1).resetBufferedAudio, false)
  const currentDeck = player.getActiveAudio()
  currentDeck.ended = true
  currentDeck.paused = true
  assert.equal(await player.requestSong(player.playlist[4], 'auto'), true)
  assert.equal(trackChanges().at(-1).resetBufferedAudio, false)
})

test('natural repeats preserve the effects queue while a subsequent explicit seek still flushes it', async t => {
  const boundary = effectsBoundary()
  const { player, audio, decks } = createPlayer(t, boundary.overrides)
  player.playlist = [song('A')]
  await player.requestSong(player.playlist[0])
  player.playMode = 'single'
  const active = player.getActiveAudio()
  active.currentTime = active.duration; active.ended = true; active.paused = true
  player.handleEnded({ type: 'ended', target: active })
  await flush()
  assert.equal(boundary.calls.filter(value => value[0] === 'track').at(-1)[1].continuous, true)
  const count = boundary.calls.filter(value => value[0] === 'transport' && value[1].seeking).length
  active.emit('seeking')
  assert.equal(boundary.calls.filter(value => value[0] === 'transport' && value[1].seeking).length, count)
  player.handleSeek(25)
  active.emit('seeking'); active.emit('seeked')
  assert.equal(player.naturalLoopSeek, null)
  assert.ok(boundary.calls.filter(value => value[0] === 'transport' && value[1].seeking).length > count)
  assert.equal(active.currentTime, 25)
  assert.equal(decks.length, 2)
  assert.equal(audio.paused, false)
})

test('plugin volume is applied after the chain and bypass status does not reset the bridge on every snapshot', async t => {
  const boundary = effectsBoundary()
  const { player, decks } = createPlayer(t, boundary.overrides)
  await player.loadSong(song('A'))
  player.handleVolumeChange(25)
  player.toggleMute()
  assert.equal(decks[0].volume, 1)
  assert.equal(decks[0].muted, false)
  assert.deepEqual(boundary.calls.filter(call => call[0] === 'master').at(-1), ['master', 0.25, true])
  const enabledCalls = () => boundary.calls.filter(call => call[0] === 'enabled')
  assert.deepEqual(enabledCalls(), [['enabled', true]])
  boundary.publish({ revision: 2, supported: true, enabled: true, running: true, chain: [{ bypassed: false }], tempo: { trackId: player.audioEffectsTrack, bpm: 120, manualBpm: 120 } })
  assert.equal(enabledCalls().length, 1)
  assert.equal(boundary.calls.filter(call => call[0] === 'tempo').at(-1)[1].bpm, 120)
  boundary.publish({ revision: 3, supported: true, enabled: false, running: true, chain: [{ bypassed: false }] })
  assert.deepEqual(enabledCalls().at(-1), ['enabled', false])
  assert.equal(player.getActiveAudio().paused, false)
})

test('unapplied effect drafts preserve the last successful wet chain until the service confirms application', async t => {
  const boundary = effectsBoundary()
  const { player } = createPlayer(t, boundary.overrides)
  await player.loadSong(song('A'))
  const enabledCalls = () => boundary.calls.filter(call => call[0] === 'enabled')
  boundary.publish({ revision: 2, supported: true, running: true, enabled: false, chain: [],
    appliedEnabled: true, appliedChain: [{ bypassed: false }], pendingChanges: true, saveError: 'disk unavailable' })
  assert.deepEqual(enabledCalls(), [['enabled', true]])
  boundary.publish({ revision: 3, supported: true, running: true, enabled: false, chain: [],
    appliedEnabled: false, appliedChain: [], pendingChanges: false })
  assert.deepEqual(enabledCalls(), [['enabled', true], ['enabled', false]])
})

test('partial deck attachment failure restores the bound deck gain and keeps playback audible', async t => {
  const boundary = effectsBoundary()
  const attach = boundary.engine.attach.bind(boundary.engine)
  let count = 0
  boundary.engine.attach = async audio => {
    if (++count === 2) throw new Error('second deck unavailable')
    return attach(audio)
  }
  const { player } = createPlayer(t, boundary.overrides)
  assert.equal(await player.loadSong(song('A')), true)
  assert.equal(player.getActiveAudio().paused, false)
  assert.match(player.audioEffectsError, /second deck unavailable/)
  assert.ok(boundary.calls.some(call => call[0] === 'gain' && call[1] === player.getActiveAudio() && call[2] === 1))
  assert.equal(boundary.disposed(), 0)
})

test('natural media end is distinguished from user pause when synchronizing the effects transport', async t => {
  const boundary = effectsBoundary()
  const { player } = createPlayer(t, boundary.overrides)
  await player.loadSong(song('A'))
  const audio = player.getActiveAudio()
  audio.paused = true; audio.ended = false
  player.handlePause()
  assert.equal(boundary.calls.filter(call => call[0] === 'transport').at(-1)[1].ended, false)
  audio.ended = true
  player.handleEnded({ target: audio })
  const transport = boundary.calls.filter(call => call[0] === 'transport').at(-1)[1]
  assert.equal(transport.playing, false); assert.equal(transport.ended, true)
})

test('presentation clocks drive lyrics, desktop and checkpoints while seeking retains the raw source position', async t => {
  const boundary = effectsBoundary()
  const times = []
  boundary.overrides.window.electronAPI.updatePlaybackTime = value => times.push(value)
  const { player } = createPlayer(t, boundary.overrides)
  await player.loadSong(song('A'))
  const audio = player.getActiveAudio()
  audio.currentTime = 25
  player.handleTimeUpdate()
  player.syncDesktopTime(true)
  assert.equal(player.currentTime, 24.75)
  assert.equal(player.getAnimationPlaybackTime(), 24.75)
  assert.equal(player.getPlaybackSnapshot().playbackState.currentTime, 24.75)
  assert.equal(times.at(-1), 24750)
  player.handleSeek(40)
  assert.equal(audio.currentTime, 40)
  assert.equal(boundary.calls.filter(call => call[0] === 'transport').at(-1)[1].seeking, true)
  player.togglePlay()
  await finishPlaybackFade(player)
  assert.equal(boundary.calls.filter(call => call[0] === 'transport').at(-1)[1].playing, false)
})

test('paused startup and speculative next audio never become the plugin tempo source', async t => {
  const boundary = effectsBoundary()
  const { player } = createPlayer(t, boundary.overrides)
  player.playlist = [song('A'), song('B')]
  player.settingsStore.settings.playback.preloadNextTrack = true
  await player.loadSong(song('A'), 'select', { restoreState: { songHash: 'A', currentTime: 10, isPlaying: false } })
  assert.equal(boundary.calls.filter(call => call[0] === 'track').length, 0)
  player.togglePlay()
  await flush()
  assert.equal(boundary.calls.filter(call => call[0] === 'track').length, 1)
  assert.equal(player.preparedNext?.song.hash, 'B')
  assert.equal(boundary.calls.filter(call => call[0] === 'track').length, 1)
  player.stopPlayback()
  assert.ok(boundary.calls.some(call => call[0] === 'clear'))
  await flush()
  assert.equal(new Set(boundary.released).size, boundary.leases.length)
})

test('native init failure and unsupported platforms keep the selected media playable', async t => {
  for (const options of [{ init: async () => { throw new Error('宿主暂不可用') } }, { state: { supported: false } }]) {
    const boundary = effectsBoundary(options)
    const { player } = createPlayer(t, boundary.overrides)
    assert.equal(await player.loadSong(song('A')), true)
    assert.equal(player.getActiveAudio().paused, false)
    if (options.state) {
      assert.deepEqual(boundary.calls.find(call => call[0] === 'create'), ['create', false])
      assert.equal(player.getActiveAudio().volume, 1)
      assert.deepEqual(boundary.calls.filter(call => call[0] === 'master').at(-1), ['master', 0.8, false])
    } else {
      await finishPlaybackFade(player)
      assert.equal(player.getActiveAudio().volume, 0.8)
      assert.match(player.audioEffectsError, /宿主暂不可用/)
    }
  }
})

test('a late media grant is released after cancellation without installing or leaking its source', async t => {
  const grant = deferred()
  const boundary = effectsBoundary({ acquireMedia: () => grant.promise })
  const { player, decks } = createPlayer(t, boundary.overrides)
  const loading = player.loadSong(song('A'))
  await flush()
  player.stopPlayback()
  await loading
  grant.resolve({ leaseId: 'late-media', url: 'bk-audio://media/late-media' })
  await flush()
  assert.deepEqual(boundary.released, ['late-media'])
  assert.equal(player.currentSong, null)
  assert.ok(decks.every(audio => !audio.src && audio.paused))
})

test('cancellation after a media grant settles cannot overwrite a newly reused deck', async t => {
  const boundary = effectsBoundary()
  const { player, sandbox, decks } = createPlayer(t, boundary.overrides)
  const controller = new AbortController()
  const wait = sandbox.waitForPlaybackOperation
  sandbox.waitForPlaybackOperation = (operation, options) => wait(operation, options).then(value => {
    if (value?.leaseId === 'media-1') {
      controller.abort()
      player.deckVersions[0]++
      decks[0].src = 'newer-source'
    }
    return value
  })
  const preparation = player.createSongPreparation(song('A'), '128', 0, {}, controller)
  await assert.rejects(preparation.promise, /取消/)
  player.releasePreparation(preparation)
  await flush()
  assert.equal(decks[0].src, 'newer-source')
  assert.deepEqual(boundary.released, ['media-1'])
})

test('native media leases remain alive across overlap and the injected envelope never changes plugin input master volume', async t => {
  const boundary = effectsBoundary()
  const store = qualityStore()
  store.settings.playback.smoothTrackSwitch = true
  const { player, decks, sandbox } = createPlayer(t, { ...boundary.overrides, useSettingsStore: () => store })
  let clock = 0
  player.audioTransition = sandbox.createPlaybackTransition({ getVolume: () => player.volume / 100,
    getMuted: () => player.isMuted, setGain: (audio, amount) => player.setDeckGain(audio, amount),
    release: audio => player.releaseAudioDeck(audio), now: () => clock, schedule: () => 1, cancelSchedule() {} })
  await player.loadSong(song('A'))
  await player.loadSong(song('B'))
  await flush()
  assert.deepEqual(boundary.released, [])
  assert.equal(boundary.calls.filter(call => call[0] === 'clear').length, 0)
  clock = 75
  player.audioTransition.refresh()
  assert.ok(boundary.calls.filter(call => call[0] === 'gain').slice(-2).every(call => call[2] === 0.5))
  assert.ok(decks.every(audio => audio.volume === 1 && !audio.muted))
  player.audioTransition.settle()
  await flush()
  assert.deepEqual(boundary.released, ['media-1'])
  player.stopPlayback()
  await flush()
  assert.deepEqual(boundary.released, ['media-1', 'media-2'])
})

test('offline media keeps its cache lease and paused quality replacement clears the former analysis deck', async t => {
  const boundary = effectsBoundary()
  boundary.overrides.window.electronAPI.playlistCache = {
    getSource: async request => cachedSource(request.hash, request.quality), releaseSource: async () => {}
  }
  const { player } = createPlayer(t, boundary.overrides)
  await player.loadSong(song('A'))
  assert.match(player.getActiveAudio().src, /^bk-cache:/)
  assert.equal(boundary.leases.length, 0)
  player.togglePlay()
  await player.changeQuality('flac')
  assert.equal(player.getActiveAudio().paused, true)
  assert.equal(player.audioEffectsDeck, null)
  assert.ok(boundary.calls.some(call => call[0] === 'clear'))
  player.togglePlay()
  await flush()
  assert.equal(player.audioEffectsDeck, player.getActiveAudio())
})

test('unmount during native initialization closes the eventual engine and cannot start playback', async t => {
  const initialization = deferred()
  const boundary = effectsBoundary({ init: () => initialization.promise })
  const { player, component, decks } = createPlayer(t, boundary.overrides)
  const loading = player.loadSong(song('A'))
  await flush()
  component.beforeUnmount.call(player)
  await loading
  assert.equal(boundary.disposed(), 1, 'closing the player must abort an in-flight graph handshake immediately')
  initialization.resolve()
  await flush()
  assert.equal(boundary.disposed(), 1)
  assert.equal(boundary.unsubscribed(), 1)
  assert.equal(boundary.calls.filter(call => call[0] === 'attach').length, 0)
  assert.ok(decks.every(audio => audio.playCount === 0 && !audio.src))
})

test('a recovered ready engine clears its former playback warning', async t => {
  const boundary = effectsBoundary()
  let notify
  boundary.overrides.createAudioEffectsEngine = options => { notify = options.onStatus; return boundary.engine }
  const { player } = createPlayer(t, boundary.overrides)
  await player.loadSong(song('A'))
  notify({ ready: true, error: 'host disconnected' })
  assert.equal(player.audioEffectsError, 'host disconnected')
  notify({ ready: true, running: true, error: '' })
  assert.equal(player.audioEffectsError, '')
})

test('history sync preference toggles keep the current play deduplicated through pause and quality replacement', async t => {
  let clock = 0
  const requests = []
  const store = qualityStore()
  const { player, audio, component } = createPlayer(t, {
    performance: { now: () => clock },
    useSettingsStore: () => store,
    localStorage: { getItem: name => ({ kugou_userid: 'A', kugou_token: 'placeholder' })[name] || null, setItem() {} },
    uploadPlayHistory: async (...args) => { requests.push(args); return { status: 1 } },
  })
  await player.loadSong(song('history'))
  audio.readyState = 4
  player.sampleListeningHistory()
  const advance = seconds => {
    for (let n = 0; n < seconds; n++) {
      clock += 1000; audio.currentTime++; player.sampleListeningHistory()
    }
  }
  const toggle = enabled => {
    store.settings.playback.syncPlayHistory = enabled
    component.watch['settingsStore.settings.playback.syncPlayHistory'].call(player)
  }
  advance(30)
  await flush()
  assert.equal(requests.length, 1)
  const tracker = player.listeningHistory
  toggle(false)
  advance(40)
  toggle(true)
  assert.equal(player.listeningHistory, tracker)
  audio.pause()
  advance(20)
  await audio.play()
  player.sampleListeningHistory()
  advance(40)
  assert.equal(requests.length, 1)
  qualityAudio(audio, player)
  assert.equal(await player.changeQuality('320'), true)
  player.sampleListeningHistory()
  advance(40)
  assert.equal(requests.length, 1)
})

test('cloud playback skips public metadata and ordinary URLs, carries ownership and disables quality changes', async t => {
  const requests = []
  const store = qualityStore()
  const { player, audio } = createPlayer(t, {
    useSettingsStore: () => store,
    getSongDetail: async () => { throw new Error('Cloud originals must not depend on public catalogue metadata') },
    getSongUrl: async () => { throw new Error('Cloud originals must use their dedicated address') },
    getCloudSongUrl: async (song, options) => { requests.push({ song, options }); return { status: 1, url: 'https://example.test/original.flac', extname: 'flac' } },
  })
  const cloud = { hash: 'cloud-a', source: 'cloud', sourceUserId: 'A', originalName: 'Private, original.flac', name: 'Private' }
  assert.equal(await player.loadSong(cloud), true)
  assert.equal(audio.src, 'https://example.test/original.flac')
  assert.equal(requests[0].song.originalName, cloud.originalName)
  assert.ok(requests[0].options.signal)
  assert.equal(player.loadedQualityPreference, 'original')
  assert.equal(player.qualitySwitchAvailable, false)
  assert.match(player.qualityStatus, /云盘原文件/)
  assert.equal(await player.changeQuality('320'), false)
  assert.equal(store.settings.playback.quality, '128')
  assert.equal(requests.length, 1)
})

test('navigation keeps catalogue and cloud copies at their own queue indexes and retries each source independently', async t => {
  const cloudRequests = []
  const { player } = createPlayer(t, {
    getCloudSongUrl: async item => { cloudRequests.push(item.sourceUserId); return { status: 1, url: 'https://example.test/cloud.mp3' } }
  })
  const catalog = song('shared')
  const cloud = { ...catalog, source: 'cloud', sourceUserId: 'owner-a' }
  player.playlist = [catalog, cloud]
  await player.loadSong(cloud)
  assert.equal(player.currentIndex, 1)
  await player.playNext()
  assert.equal(player.currentSong.source, undefined)
  assert.equal(player.currentIndex, 0)
  await player.playPrevious()
  assert.equal(player.currentSong.source, 'cloud')
  assert.equal(player.currentIndex, 1)
  assert.deepEqual(cloudRequests, ['owner-a', 'owner-a'])

  const failed = createPlayer(t, { getCloudSongUrl: async () => { throw new Error('cloud unavailable') } })
  failed.player.playlist = [song('start'), cloud, catalog]
  await failed.player.loadSong(failed.player.playlist[0])
  await failed.player.playNext()
  assert.equal(failed.player.currentSong.hash, 'shared')
  assert.equal(failed.player.currentSong.source, undefined)
  assert.equal(failed.player.currentIndex, 2)
})

test('removing or queueing a same-hash source leaves the other source and cloud owner intact', async t => {
  const { player, audio } = createPlayer(t, { getCloudSongUrl: async () => ({ status: 1, url: 'https://example.test/cloud.mp3' }) })
  const catalog = song('shared')
  const cloud = { ...catalog, source: 'cloud', sourceUserId: 'owner-a' }
  const anotherOwner = { ...cloud, sourceUserId: 'owner-b' }
  player.playlist = [catalog, cloud, anotherOwner]
  await player.loadSong(cloud)
  player.addToPlayNextQueue(catalog)
  player.addToPlayNextQueue(cloud)
  player.addToPlayNextQueue(anotherOwner)
  player.addToPlayNextQueue(cloud)
  assert.equal(player.playNextQueue.length, 3)
  const plays = audio.playCount
  await player.handleRemoveSong(0)
  assert.equal(player.currentSong.source, 'cloud')
  assert.equal(player.currentSong.sourceUserId, 'owner-a')
  assert.equal(player.currentIndex, 0)
  assert.equal(audio.playCount, plays)
  assert.equal(player.playNextQueue.length, 2)
  assert.equal(player.playNextQueue[0].sourceUserId, 'owner-a')
  await player.removeFromPlaylist(anotherOwner)
  assert.equal(player.playlist.length, 1)
  assert.equal(player.playNextQueue.length, 1)
  assert.equal(player.playNextQueue[0].sourceUserId, 'owner-a')
  assert.equal(audio.playCount, plays)
})

test('adjacent occurrences of one recording advance through both rows and then the following recording', async t => {
  const { player, audio, emitted } = createPlayer(t)
  const first = { ...song('A'), fileid: 1 }, second = { ...song('A'), fileid: 2 }, third = song('B')
  player.playlist = [first, second, third]
  await player.requestSong(first)
  audio.paused = audio.ended = true
  player.handleEnded()
  await flush()
  assert.equal(player.currentSong, second)
  assert.equal(player.currentIndex, 1)
  assert.equal(emitted.filter(event => event.name === 'song-changed').at(-1).value, second)
  audio.paused = audio.ended = true
  player.handleEnded()
  await flush()
  assert.equal(player.currentSong, third)
  assert.equal(player.currentIndex, 2)
  await player.handlePlaylistPlay(second)
  await player.handleRemoveSong(0)
  assert.equal(player.currentSong, second)
  assert.equal(player.currentIndex, 0)
  await player.playNext()
  assert.equal(player.currentSong, third)
})

test('catalogue and cloud copies sharing one hash still resolve distinct sources and cache descriptors', async t => {
  const calls = [], cacheCalls = []
  const { player } = createPlayer(t, {
    window: { electronAPI: { playlistCache: { getSource: async payload => { cacheCalls.push(payload); return null } } } },
    getCloudSongUrl: async song => { calls.push(song); return { status: 1, url: 'https://example.test/cloud.mp3' } },
  })
  await player.loadSong(song('same'))
  await player.loadSong({ ...song('same'), source: 'cloud', sourceUserId: 'A', originalName: 'same.mp3' })
  assert.equal(calls.length, 1)
  assert.equal(player.currentSong.source, 'cloud')
  assert.equal(cacheCalls[1].source, 'cloud')
  assert.equal(cacheCalls[1].sourceUserId, 'A')
  assert.equal(cacheCalls[1].quality, 'original')
})

test('a failed cloud source restores the confirmed song and never queues the failed private file', async t => {
  const { player, audio } = createPlayer(t, { getCloudSongUrl: async () => { throw new Error('unavailable') } })
  await player.loadSong(song('confirmed'))
  audio.currentTime = 42
  const previousSource = audio.src
  assert.equal(await player.loadSong({ hash: 'private', source: 'cloud', sourceUserId: 'A' }), false)
  assert.equal(player.currentSong.hash, 'confirmed')
  assert.equal(audio.src, previousSource)
  assert.equal(audio.currentTime, 42)
})

test('the real player credits advancing confirmed audio once and preserves that instance across quality replacement', async t => {
  let now = 0
  const uploads = []
  const { player, audio } = createPlayer(t, {
    performance: { now: () => now },
    localStorage: { getItem: key => ({ kugou_userid: 'A', kugou_token: 'placeholder' })[key] ?? null, setItem() {} },
    uploadPlayHistory: async (song, options) => { uploads.push({ song, options }); return { status: 1 } },
  })
  qualityAudio(audio, player)
  await player.loadSong(song('A'))
  audio.readyState = 4
  player.handleDesktopClockChange({ type: 'playing' })
  for (let n = 0; n < 20; n++) { now += 1000; audio.currentTime++; player.handleTimeUpdate() }
  assert.equal(uploads.length, 0)
  await player.changeQuality('320')
  player.handleDesktopClockChange({ type: 'playing' })
  for (let n = 0; n < 10; n++) { now += 1000; audio.currentTime++; player.handleTimeUpdate() }
  assert.equal(uploads.length, 1)
  player.handleDesktopClockChange({ type: 'seeking' })
  audio.currentTime = 140
  player.handleSeeked()
  for (let n = 0; n < 35; n++) { now += 1000; audio.currentTime++; player.handleTimeUpdate() }
  assert.equal(uploads.length, 1)
  await player.loadSong(song('B'))
  audio.readyState = 4
  player.handleDesktopClockChange({ type: 'playing' })
  for (let n = 0; n < 30; n++) { now += 1000; audio.currentTime++; player.handleTimeUpdate() }
  assert.equal(uploads.length, 2)
})

test('startup restores a paused track only after readiness without briefly playing or publishing zero', async t => {
  const { component, player, audio, emitted } = createPlayer(t)
  const listeners = qualityAudio(audio, player, { manualReady: true })
  player.playlist = [song('A'), song('B')]
  player.initialPlaybackState = { songHash: 'B', currentTime: 42, volume: 35, playMode: 'shuffle', isPlaying: false }
  component.watch.song.handler.call(player, player.playlist[1])
  await flush()
  assert.equal(player.getPlaybackSnapshot(), null)
  assert.equal(audio.playCount, 0)
  assert.equal(emitted.filter(event => event.name === 'song-changed').length, 0)
  audio.readyState = 4
  audio.emit('canplay')
  await flush()
  assert.equal(player.currentSong.hash, 'B')
  assert.equal(player.loadedSongHash, 'B')
  assert.equal(player.currentIndex, 1)
  assert.equal(audio.currentTime, 42)
  assert.equal(audio.paused, true)
  assert.equal(audio.playCount, 0)
  assert.equal(audio.volume, .35)
  assert.equal(player.getPlaybackSnapshot().playbackState.currentTime, 42)
  assert.equal(player.getPlaybackSnapshot().playbackState.isPlaying, false)
  assert.equal(player.playMode, 'shuffle')
  assert.equal(listeners.get('canplay').size, 0)
})

test('room playback starts at the latest clock, seeks without echo and delegates controls and natural endings', async t => {
  const { component, player, audio } = createPlayer(t)
  qualityAudio(audio, player, { manualReady: true })
  const commands = []
  let clock = { songHash: 'A', currentTime: 18, isPlaying: true }
  player.together = {
    room: { owner: true }, mode: 'single', playbackState: () => clock,
    togglePause: () => commands.push('pause'), setPlaying: value => commands.push(['intent', value]),
    seek: time => commands.push(['seek', time]), advance: (...args) => commands.push(['step', ...args]),
    setMode: mode => commands.push(['mode', mode])
  }
  player.playlist = [song('A'), song('B')]
  component.watch.song.handler.call(player, player.playlist[0])
  await flush()
  clock = { ...clock, isPlaying: false, currentTime: 25 }
  audio.readyState = 4
  audio.emit('canplay')
  await flush()
  assert.equal(audio.playCount, 0)
  assert.equal(audio.currentTime, 25)
  player.followRoom({ ...clock, currentTime: 40, isPlaying: true })
  await flush()
  assert.equal(audio.currentTime, 40)
  assert.equal(audio.paused, false)
  player.followRoom({ ...clock, currentTime: 41, isPlaying: true })
  assert.equal(audio.currentTime, 40, 'small drift does not interrupt playback')
  player.followRoom({ ...clock, songHash: 'B' })
  assert.deepEqual(commands, [])
  player.handleSeek(13)
  player.togglePlay()
  player.setPlaybackIntent(false)
  player.playPrevious()
  player.togglePlayMode()
  assert.equal(audio.currentTime, 40)
  player.maybeAdvanceAutomatically(true)
  player.maybeAdvanceAutomatically(true)
  assert.deepEqual(commands, [['seek', 13], 'pause', ['intent', false], ['step', -1], ['mode', 'shuffle'], ['step', 1, true]])
  assert.equal(player.preparedNext, null)
  clock = { songHash: 'B', currentTime: 0, isPlaying: true }
  component.watch.song.handler.call(player, player.playlist[1])
  assert.equal(audio.paused, true, 'the previous room track stops before the new source becomes available')
  component.beforeUnmount.call(player)
  await flush()
})

test('startup seeks before the first play and consumes its state only for the initial matching song', async t => {
  const { component, player, audio } = createPlayer(t)
  qualityAudio(audio, player)
  const playedAt = []
  const play = audio.play.bind(audio)
  audio.play = async () => { playedAt.push(audio.currentTime); await play() }
  player.playlist = [song('A'), song('B')]
  player.initialPlaybackState = { songHash: 'A', currentTime: 27, isPlaying: true }
  component.watch.song.handler.call(player, player.playlist[0])
  await flush()
  assert.deepEqual(playedAt, [27])
  assert.equal(player.getPlaybackSnapshot().playbackState.isPlaying, true)
  component.watch.song.handler.call(player, player.playlist[1])
  await flush()
  component.watch.song.handler.call(player, player.playlist[0])
  await flush()
  assert.deepEqual(playedAt, [27, 0, 0])
})

test('a new selection, stop or unmount cancels startup readiness without leaking the old resume position', async t => {
  for (const action of ['selection', 'stop', 'unmount']) {
    const { component, player, audio, emitted } = createPlayer(t)
    const listeners = qualityAudio(audio, player, { manualReady: true })
    player.playlist = [song('A'), song('B')]
    player.initialPlaybackState = { songHash: 'A', currentTime: 72, isPlaying: true }
    component.watch.song.handler.call(player, player.playlist[0])
    await flush()
    if (action === 'selection') component.watch.song.handler.call(player, player.playlist[1])
    else if (action === 'stop') player.stopPlayback()
    else component.beforeUnmount.call(player)
    await flush()
    audio.readyState = 4
    audio.emit('canplay')
    await flush()
    assert.equal(listeners.get('canplay').size, 0, action)
    assert.equal(player.pendingTimers.size, 0, action)
    assert.equal(emitted.some(event => event.name === 'song-changed' && event.value.hash === 'A'), false, action)
    if (action === 'selection') {
      assert.equal(player.currentSong.hash, 'B')
      assert.equal(audio.currentTime, 0)
    } else assert.equal(audio.src, '')
  }
})

test('checkpoints retain the confirmed song and position through pending selection and temporary sources', async t => {
  const nextUrl = deferred()
  const nextPlay = deferred()
  const { player, audio } = createPlayer(t, {
    getSongUrl: hash => hash === 'B' ? nextUrl.promise : Promise.resolve({ status: 1, url: 'https://example.test/A.wav' })
  })
  qualityAudio(audio, player)
  player.playlist = [song('A'), song('B')]
  await player.requestSong(player.playlist[0])
  audio.currentTime = 31
  const pending = player.requestSong(player.playlist[1])
  audio.currentTime = 34
  assert.equal(player.getPlaybackSnapshot().currentSong.hash, 'A')
  assert.equal(player.getPlaybackSnapshot().playbackState.currentTime, 34)
  const play = audio.play.bind(audio)
  audio.play = () => nextPlay.promise.then(play)
  nextUrl.resolve({ status: 1, url: 'https://example.test/B.wav' })
  await flush()
  assert.equal(audio.currentTime, 0)
  assert.equal(player.getPlaybackSnapshot().currentSong.hash, 'A')
  assert.equal(player.getPlaybackSnapshot().playbackState.currentTime, 34)
  assert.equal(player.getPlaybackSnapshot().playbackState.isPlaying, true)
  nextPlay.resolve()
  await pending
  assert.equal(player.getPlaybackSnapshot().currentSong.hash, 'B')
  assert.equal(player.getPlaybackSnapshot().playbackState.currentTime, 0)
})

test('native seek completion publishes a checkpoint for media controls and keeps confirmed-deck checkpoints during candidate loading', async t => {
  const { player, audio, emitted } = createPlayer(t)
  await player.requestSong(song('A'))
  audio.currentTime = 57
  player.handleSeeked()
  assert.equal(player.currentTime, 57)
  assert.equal(emitted.filter(event => event.name === 'playback-state-changed').length, 1)
  player.isLoadingSong = true
  audio.currentTime = 0
  player.handleSeeked()
  assert.equal(emitted.filter(event => event.name === 'playback-state-changed').length, 2)
})

/** Exercise lyric state against controllable animation frames and measurable text nodes. */
function createLyric(t) {
  const frames = createFrameClock()
  const loaded = loadComponent('LyricView.js', {
    requestAnimationFrame: callback => frames.request(callback),
    cancelAnimationFrame: id => frames.cancel(id)
  })
  const { component } = loaded
  const emitted = []
  const charactersByLine = new Map()
  const lyric = {
    ...component.data(), visible: true, isPlaying: false, pauseUpdates: false,
    duration: 120, currentPlayTime: 0, previewTime: null, playMode: 'loop', song: song('A'),
    settingsStore: { settings: { playback: { showTranslation: true } } },
    $nextTick: callback => Promise.resolve().then(() => callback?.()),
    $emit: (name, value) => emitted.push({ name, value }),
    $refs: {
      lyricsContainer: {
        querySelectorAll(selector) {
          const index = Number(selector.match(/data-line-index="(\d+)"/)?.[1])
          return charactersByLine.get(index) || []
        }
      }
    }
  }
  for (const [name, method] of Object.entries(component.methods)) lyric[name] = method.bind(lyric)
  for (const [name, getter] of Object.entries(component.computed)) {
    Object.defineProperty(lyric, name, { get: () => getter.call(lyric) })
  }
  function setLine(index, text, textWidth = 100, viewportWidth = 300) {
    const characters = [...text].map((_, charIndex) => ({
      dataset: { charIndex: String(charIndex) },
      classList: { contains: () => false }, style: { setProperty(name, value) { this[name] = value } }
    }))
    const innerText = { scrollWidth: textWidth, style: {} }
    const viewport = { clientWidth: viewportWidth }
    const element = {
      // An outer line fills its container even when the text itself is short.
      scrollWidth: viewportWidth,
      style: { transform: 'translate(-50%, -50%) translateY(0px)' },
      querySelector(selector) {
        return selector === '.lyric-text' ? innerText : selector === '.main-lyric' ? viewport : null
      }
    }
    charactersByLine.set(index, characters)
    lyric.lyricLineRefs[index] = element
    return { characters, innerText, viewport, element }
  }
  t.after(() => component.beforeUnmount.call(lyric))
  return { ...loaded, lyric, emitted, frames, setLine }
}

/** Run Vue's real mount, prop watchers and parent event updates with a fake audio host. */
function mountPlayer(t, initialSongs, overrides = {}) {
  const loaded = loadComponent('MusicPlayer.js', overrides)
  const audioElements = []
  let player
  let media
  const makeNode = type => {
    const node = { type, children: [], parent: null }
    if (type === 'audio') {
      audioElements.push(node)
      if (audioElements.length === 2) media = createAudioDecks(() => player, audioElements)
    }
    return node
  }
  const renderer = createRenderer({
    createElement: makeNode, createText: () => makeNode('text'), createComment: () => makeNode('comment'),
    patchProp: (node, name, oldValue, value) => { node[name] = value },
    insert(node, parent) { node.parent = parent; parent.children.push(node) },
    remove(node) { if (node.parent) node.parent.children = node.parent.children.filter(child => child !== node) },
    setText() {}, setElementText() {}, parentNode: node => node.parent, nextSibling: () => null
  })
  loaded.component.render = function () {
    return h('div', [h('audio', { ref: 'audioPlayer' }), h('audio', { ref: 'audioStandby' })])
  }
  loaded.component.methods.updateMediaSession = () => {}
  loaded.component.methods.sendLyricsToDesktop = () => {}
  const state = reactive({ song: initialSongs[0], playlist: initialSongs })
  const app = renderer.createApp({
    render: () => h(loaded.component, {
      ref: value => { player = value }, song: state.song, playlist: state.playlist, windowVisible: state.windowVisible,
      onSongChanged: value => { state.song = value },
      onPlaylistUpdated: value => { state.playlist = value },
      onClearPlaylist: () => { state.playlist = []; state.song = null }
    })
  })
  app.mount(makeNode('root'))
  t.after(() => app.unmount())
  return { ...loaded, app, state, getPlayer: () => player, audioElements: [media.audio, ...media.decks] }
}

test('hidden main windows stop visual frames while playback, track switches and media time continue', async t => {
  const clock = createFrameClock()
  const { state, getPlayer } = mountPlayer(t, [song('A'), song('B')], {
    requestAnimationFrame: callback => clock.request(callback),
    cancelAnimationFrame: id => clock.cancel(id)
  })
  await flush()
  const player = getPlayer()
  assert.equal(player.windowVisible, true)
  assert.equal(clock.callbacks.size, 1)
  state.windowVisible = false
  await nextTick()
  player.startTimeUpdate()
  assert.equal(clock.callbacks.size, 0)
  await player.playNext()
  assert.equal(player.currentSong.hash, 'B')
  const deck = player.getActiveAudio()
  deck.currentTime = 25
  deck.emit('timeupdate')
  assert.equal(player.currentTime, 25)
  assert.equal(deck.paused, false)
  assert.equal(clock.callbacks.size, 0)
  deck.currentTime = 25.08
  state.windowVisible = true
  await nextTick()
  assert.equal(player.currentTime, 25.08, 'restore immediately samples between timeupdate events')
  player.startTimeUpdate()
  clock.step()
  assert.equal(clock.callbacks.size, 1)
})

test('fullscreen lyrics clear hidden frames and resume at the latest line without scrolling through old lines', t => {
  const { lyric, component, frames, setLine } = createLyric(t)
  lyric.parsedLyrics = [{ time: 0, text: '甲乙' }, { time: 5, text: '丙丁' }, { time: 10, text: '戊己' }]
  const first = setLine(0, '甲乙', 500, 300)
  const second = setLine(1, '丙丁')
  lyric.currentPlayTime = 2.5
  lyric.startUpdateLoop()
  frames.step()
  assert.equal(first.innerText.style.transform, 'translateX(-100px)')
  lyric.pauseUpdates = true
  component.watch.pauseUpdates.call(lyric, true)
  assert.equal(frames.callbacks.size, 0)
  assert.equal(first.innerText.style.transform, '')
  lyric.currentPlayTime = 6.25
  component.watch.currentPlayTime.call(lyric)
  assert.equal(lyric.internalPlayTime, 2.5)
  lyric.pauseUpdates = false
  component.watch.pauseUpdates.call(lyric, false)
  assert.equal(lyric.currentLyricIndex, 1)
  assert.equal(lyric.lineTransitionDuration, 0)
  assert.equal(second.characters[0].style['--fill-progress'], '50%')
  assert.equal(frames.callbacks.size, 1)
})

test('same-tick priority additions survive real Vue parent prop batching with source identity intact', async t => {
  const { state, getPlayer } = mountPlayer(t, [song('A')])
  await flush()
  const b = song('B'), c = song('C'), cloud = { ...song('B'), source: 'cloud', sourceUserId: 'fixture' }
  getPlayer().addToPlayNextQueue(b)
  getPlayer().addToPlayNextQueue(c)
  getPlayer().addToPlayNextQueue(b)
  getPlayer().addToPlayNextQueue(cloud)
  await nextTick()
  assert.deepEqual(Array.from(state.playlist, item => [item.hash, item.source || 'catalog']), [
    ['A', 'catalog'], ['B', 'catalog'], ['C', 'catalog'], ['B', 'cloud']
  ])
  assert.deepEqual(Array.from(getPlayer().playNextQueue, item => item.hash), ['B', 'C', 'B'])
  assert.equal(getPlayer().currentSong.hash, 'A')
})

test('audible animation sampling bypasses Vue computed caching while raw media time is stationary', async t => {
  const { getPlayer } = mountPlayer(t, [song('A')])
  await flush()
  const player = getPlayer()
  let position = 39.2
  player.audioEffectsEngine = { ...effectsBoundary().engine, getPresentedPlayback: () => ({ token: 1, position }),
    getPresentationTime: (_audio, raw) => raw }
  player.presentedPlaybackSnapshot = { token: 1, song: song('A'), duration: 180 }
  const raw = player.currentTime
  assert.equal(player.presentedTime, 39.2)
  assert.equal(player.getAnimationPlaybackTime(), 39.2)
  position = 39.6
  assert.equal(player.currentTime, raw)
  assert.equal(player.presentedTime, 39.2, 'UI values may remain at their existing throttled cadence')
  assert.equal(player.getAnimationPlaybackTime(), 39.6, 'RAF samples the live output clock without a reactive progress write')
  assert.equal(player.getPlaybackSnapshot().playbackState.currentTime, 39.6)
})

test('initial selection waits for mount and retains only the latest song without polling', async t => {
  const { component, player, audio } = createPlayer(t)
  player.isComponentReady = false
  player.playlist = [song('A'), song('B')]
  component.watch.song.handler.call(player, player.playlist[0])
  component.watch.song.handler.call(player, player.playlist[1])
  assert.equal(player.pendingSong.hash, 'B')
  assert.equal(player.pendingTimers.size, 0)
  assert.equal(audio.playCount, 0)
  player.isComponentReady = true
  await player.drainPendingSong()
  assert.equal(player.currentSong.hash, 'B')
})

test('selection during loading invalidates A and eventually plays B', async t => {
  const first = deferred()
  const { component, player, audio, emitted } = createPlayer(t, {
    getSongUrl: hash => hash === 'A' ? first.promise : Promise.resolve({ status: 1, url: 'https://example.test/B.mp3' })
  })
  player.playlist = [song('A'), song('B')]
  const pending = player.requestSong(player.playlist[0])
  component.watch.song.handler.call(player, player.playlist[1])
  first.resolve({ status: 1, url: 'https://example.test/A.mp3' })
  await pending
  await flush()
  assert.equal(player.currentSong.hash, 'B')
  assert.equal(audio.playCount, 1)
  assert.deepEqual(emitted.filter(event => event.name === 'song-changed').map(event => event.value.hash), ['B'])
})

test('Vue mount and real prop watchers keep the last parent selection during an outstanding load', async t => {
  const first = deferred()
  const { state, getPlayer } = mountPlayer(t, [song('A'), song('B')], {
    getSongUrl: hash => hash === 'A' ? first.promise : Promise.resolve({ status: 1, url: 'https://example.test/B.mp3' })
  })
  await nextTick()
  state.song = state.playlist[1]
  await nextTick()
  first.resolve({ status: 1, url: 'https://example.test/A.mp3' })
  await flush()
  assert.equal(getPlayer().currentSong.hash, 'B')
  assert.equal(state.song.hash, 'B')
  assert.equal(getPlayer().currentIndex, 1)
})

test('Vue event flow removes the current tail song and updates parent queue before loading the fallback', async t => {
  const { state, getPlayer } = mountPlayer(t, ['A', 'B', 'C'].map(song))
  await flush()
  state.song = state.playlist[2]
  await flush()
  await getPlayer().handleRemoveSong(2)
  await flush()
  assert.equal(state.playlist.length, 2)
  assert.equal(state.song.hash, 'A')
  assert.equal(getPlayer().currentIndex, 0)
})

test('returning to the current song cancels a different song still loading', async t => {
  const loading = deferred()
  const { component, player, audio } = createPlayer(t, { getSongUrl: () => loading.promise })
  player.playlist = [song('A'), song('B')]
  player.currentSong = player.playlist[0]
  player.loadedSongHash = 'A'
  audio.src = 'https://example.test/A.mp3'
  const pending = player.requestSong(player.playlist[1])
  component.watch.song.handler.call(player, player.playlist[0])
  loading.resolve({ status: 1, url: 'https://example.test/B.mp3' })
  await pending
  await flush()
  assert.equal(player.currentSong.hash, 'A')
  assert.equal(audio.src, 'https://example.test/A.mp3')
})

test('unmount prevents an outstanding song request from changing audio or emitting state', async t => {
  const loading = deferred()
  const { component, player, audio, emitted } = createPlayer(t, { getSongUrl: () => loading.promise })
  player.playlist = [song('A')]
  const pending = player.requestSong(player.playlist[0])
  component.beforeUnmount.call(player)
  loading.resolve({ status: 1, url: 'https://example.test/A.mp3' })
  await pending
  assert.equal(audio.playCount, 0)
  assert.equal(audio.src, '')
  assert.equal(emitted.length, 0)
})

test('late lyrics and failures for A cannot overwrite current B', async t => {
  for (const failOldRequest of [false, true]) {
    const first = deferred()
    const { player } = createPlayer(t, {
      getLyric: hash => hash === 'A' ? first.promise : Promise.resolve({ status: 1, decodeContent: 'lyrics B' })
    })
    player.currentSong = song('A')
    const pending = player.loadLyric(player.currentSong)
    player.currentSong = song('B')
    await player.loadLyric(player.currentSong)
    if (failOldRequest) first.reject(new Error('old request failed'))
    else first.resolve({ status: 1, decodeContent: 'lyrics A' })
    await pending
    assert.equal(player.currentLyrics, 'lyrics B')
    assert.equal(player.pendingTimers.size, 0)
  }
})

test('external selection aligns queue index before next-track navigation', async t => {
  const { player } = createPlayer(t)
  player.playlist = ['A', 'B', 'C', 'D'].map(song)
  await player.loadSong(player.playlist[2])
  assert.equal(player.currentIndex, 2)
  await player.playNext()
  assert.equal(player.currentSong.hash, 'D')
  assert.equal(player.currentIndex, 3)
})

test('shuffle reservations, priority insertions and history share a round across paused restoration', async t => {
  const { player, audio } = createPlayer(t, { Math: fixedDraw(0) })
  const rows = player.playlist = ['A', 'B', 'C', 'D'].map(song)
  await player.requestSong(rows[0])
  player.setPlayMode('shuffle')
  const snapshot = () => JSON.parse(JSON.stringify(player.getPlaybackSnapshot().playbackState.shuffle))
  const initial = snapshot()
  for (let i = 0; i < 30; i++) assert.equal(player.peekNavigation().song, rows[1])
  assert.deepEqual(snapshot(), initial)
  player.addToPlayNextQueue(rows[3])
  await player.playNext()
  assert.equal(player.currentSong.hash, 'D')
  assert.deepEqual(snapshot().remaining, [1, 2])
  await player.playPrevious()
  assert.equal(player.currentSong.hash, 'A')
  assert.equal(player.peekNavigation().song.hash, 'D')
  audio.pause()
  const restored = createPlayer(t, { Math: fixedDraw(0) })
  restored.player.playlist = rows.map(row => ({ ...row }))
  restored.player.initialPlaybackState = JSON.parse(JSON.stringify({
    ...player.getPlaybackSnapshot().playbackState, songHash: 'A'
  }))
  restored.component.watch.song.handler.call(restored.player, restored.player.playlist[0])
  await flush()
  assert.equal(restored.audio.paused, true)
  assert.deepEqual(JSON.parse(JSON.stringify(restored.player.shuffleSession.snapshot())), snapshot())
  for (const hash of ['D', 'B', 'C', 'A']) {
    const next = restored.player.peekNavigation().song
    assert.equal(next.hash, hash)
    await restored.player.playNext()
    assert.equal(restored.player.currentSong, next)
  }
  assert.equal(restored.player.shuffleSession.snapshot().remaining.length, 3)
})

test('shuffle covers every valid occurrence across rounds and rejects stale or malformed checkpoints', () => {
  const { sandbox } = loadComponent('MusicPlayer.js')
  let seed = 12345
  const random = () => ((seed = Math.imul(1664525, seed) + 1013904223 >>> 0) / 2 ** 32)
  const queue = Array.from({ length: 1000 }, (_, i) => ({ hash: String(i), singername: 'Artist' + (i % 10) }))
  queue.push({ ...queue[0], fileid: 20 }, { ...queue[0], source: 'cloud', sourceUserId: '1' })
  const shuffle = sandbox.createShufflePlayback({ owner: '1', random })
  shuffle.sync(queue, queue[0])
  const saved = shuffle.snapshot()
  for (const change of [{ owner: '2' }, { signature: 'other' }, { remaining: [1, 1] }, { remaining: [-1] },
    { cursor: 99 }, { history: [99999] }, { history: [1] }, { version: 2 }]) {
    assert.equal(shuffle.restore({ ...saved, ...change }, queue[0]), false)
  }
  const heard = new Set([queue[0]])
  let previous = queue[0]
  const orders = []
  for (let round = 0; round < 2; round++) {
    while (heard.size < queue.length) {
      const selection = shuffle.peek()
      assert.equal(heard.has(selection.song), false)
      if (!heard.size) assert.notEqual(selection.song.hash, previous.hash)
      heard.add(selection.song)
      previous = selection.song
      shuffle.commit(previous, { selection })
    }
    orders.push([...heard].map(song => song.hash))
    heard.clear()
    assert.equal(shuffle.snapshot().remaining.length, 0)
    assert.equal(shuffle.snapshot().history.length, 200)
  }
  assert.notDeepEqual(orders[0], orders[1])
})

test('shuffle learns from returned genres, explores uniformly and ignores stale responses and cloud copies', async () => {
  const { sandbox } = loadComponent('MusicPlayer.js')
  const queue = ['A', 'B', 'C', 'D'].map((hash, index) => ({ hash, album_audio_id: index + 1 }))
  queue[3].source = 'cloud'
  async function choose(kind, explore, stale) {
    // A and C share a genre. Place the ticket just either side of the neutral 50% split.
    const draws = [explore ? 0.1 : 0.8, kind === 'early' ? 0.49 : 0.51]
    const shuffle = sandbox.createShufflePlayback({ random: () => draws.shift() })
    shuffle.sync(queue, queue[0])
    await shuffle.enrichGenres(async ids => {
      assert.deepEqual([...ids], ['1', '2', '3'])
      if (stale) shuffle.sync(queue.slice(), queue[0])
      return new Map([['1', ['摇滚']], ['3', ['摇滚']]])
    }, () => true)
    shuffle.commit(queue[1], { feedback: { key: 'catalog:a', kind } })
    return shuffle.peek().song.hash
  }
  assert.equal(await choose('early'), 'D')
  assert.equal(await choose('complete'), 'C')
  assert.equal(await choose('early', true), 'C')
  assert.equal(await choose('early', false, true), 'C')
})

test('shuffle commits only audible feedback without login, independent of history upload and volume', async t => {
  let clock = 0
  const { player, audio } = createPlayer(t, { Math: fixedDraw(0), performance: { now: () => clock } })
  player.settingsStore.settings.playback.syncPlayHistory = false
  const rows = player.playlist = ['A', 'B', 'C', 'D'].map(song)
  await player.requestSong(rows[0])
  player.setPlayMode('shuffle')
  const listen = seconds => {
    player.sampleListeningHistory()
    for (let i = 0; i < seconds; i++) {
      clock += 1000
      audio.currentTime++
      player.sampleListeningHistory()
    }
  }
  const votes = () => player.shuffleSession.snapshot().preferences.entries
  listen(3)
  assert.equal(votes().length, 0)
  await player.playNext()
  assert.equal(votes().length, 1)
  assert.ok(votes()[0][1] < 0)
  player.isMuted = true
  listen(12)
  await player.playNext()
  assert.equal(votes().length, 1)
  player.isMuted = false
  listen(170)
  audio.currentTime = audio.duration
  audio.ended = true
  audio.paused = true
  player.handleEnded()
  await flush()
  assert.equal(player.currentSong.hash, 'D')
  assert.equal(votes().length, 2)
  assert.ok(votes()[1][1] > 0)
  await player.requestSong(rows[0])
  assert.equal(player.shuffleSession.snapshot().preferences.entries.length, 2)
  assert.ok(votes().at(-1)[1] > 0, 'explicitly replaying the skipped song outweighs an isolated skip')
})

test('shuffle retains the current listening interval through a failed or reversed request and isolates account changes', async t => {
  let owner = 'one', clock = 0, pending
  const { player, audio } = createPlayer(t, {
    localStorage: { getItem: key => key === 'kugou_userid' ? owner : '', setItem() {} },
    performance: { now: () => clock }, Math: fixedDraw(0),
    getSongUrl: async hash => hash === 'A' ? { status: 1, url: 'https://example.test/A.mp3' }
      : pending ? pending.promise : { status: 0 }
  })
  player.playlist = ['A', 'B'].map(song)
  await player.requestSong(player.playlist[0])
  player.setPlayMode('shuffle')
  player.sampleListeningHistory()
  clock += 3000
  audio.currentTime = 3
  player.sampleListeningHistory()
  const before = JSON.stringify(player.shuffleSession.snapshot())
  await player.playNext()
  assert.equal(JSON.stringify(player.shuffleSession.snapshot()), before)
  pending = deferred()
  const moving = player.playNext()
  await flush()
  await player.playPrevious()
  await moving
  await flush()
  assert.equal(JSON.stringify(player.shuffleSession.snapshot()), before)
  const loading = player.playNext()
  await flush()
  owner = 'two'
  player.resetShuffleAccount()
  pending.resolve({ status: 1, url: 'https://example.test/B.mp3' })
  await loading
  assert.equal(player.currentSong.hash, 'B')
  assert.equal(player.shuffleSession.snapshot().owner, 'two')
  assert.equal(player.shuffleSession.snapshot().preferences.entries.length, 0)
})

test('shuffle skips over pending audio without consuming it, even when optional tag lookups fail', async t => {
  let clock = 0
  const stale = deferred()
  const { player, audio } = createPlayer(t, {
    Math: fixedDraw(0), performance: { now: () => clock },
    getShuffleGenres: async () => { throw Object.assign(new Error('offline'), { code: 'ERR_NETWORK' }) },
    getSongUrl: async hash => hash === 'B' ? stale.promise : { status: 1, url: 'https://example.test/' + hash }
  })
  player.playlist = ['A', 'B', 'C', 'D'].map(song)
  await player.requestSong(player.playlist[0])
  player.setPlayMode('shuffle')
  clock += 2000
  audio.currentTime = 2
  const first = player.playNext()
  await flush()
  assert.equal(player.loadingSongTarget.hash, 'B')
  await player.playNext()
  await first
  await flush()
  assert.equal(player.currentSong.hash, 'C')
  stale.resolve({ status: 1, url: 'https://example.test/B' })
  await flush()
  const state = player.shuffleSession.snapshot()
  assert.deepEqual([...state.remaining], [1, 3])
  assert.deepEqual([...state.history], [0, 2])
  assert.equal(state.preferences.entries.length, 1)
  assert.equal(state.preferences.entries[0][1], -1)
})

test('shuffle tracks edits by occurrence, removes the current row through priority and resets a whole list', async t => {
  const { player, component } = createPlayer(t, { Math: fixedDraw(0) })
  const rows = player.playlist = ['A', 'B', 'C', 'D'].map(song)
  await player.requestSong(rows[0])
  player.setPlayMode('shuffle')
  await player.playNext()
  const copy = { ...rows[0] }
  player.playlist = [rows[3], copy, rows[1], rows[0], rows[2]]
  const state = () => player.getShuffleSession().snapshot()
  assert.deepEqual([...state().remaining], [0, 1, 4])
  assert.deepEqual([...state().history], [3, 2])
  player.addToPlayNextQueue(rows[2])
  await player.handleRemoveSong(2)
  assert.equal(player.currentSong.hash, 'C')
  assert.deepEqual([...state().remaining], [0, 1])
  await player.playPrevious()
  assert.equal(player.currentSong, rows[0])
  player.replaceShuffleQueue()
  const old = player.playlist
  player.playlist = rows.slice()
  player.song = rows[3]
  component.watch.playlist.handler.call(player, player.playlist, old)
  await player.requestSong(rows[3])
  assert.equal(player.currentSong, rows[3])
  assert.deepEqual([...state().history], [3])
  assert.deepEqual([...state().remaining], [0, 1, 2])
})

test('shuffle skips a failed candidate instead of retrying it on next, previous and natural end', async t => {
  for (const direction of ['next', 'previous', 'ended']) {
    for (const failure of ['url', 'play']) {
      const urls = []
      const failedHash = direction === 'previous' ? 'D' : 'B'
      const { player, audio } = createPlayer(t, {
        Math: fixedDraw(0),
        getSongUrl: async hash => {
          urls.push(hash)
          return failure === 'url' && hash === failedHash ? { status: 0 }
            : { status: 1, url: `https://example.test/${hash}.mp3` }
        }
      })
      player.playlist = ['A', 'B', 'C', 'D'].map(song)
      await player.requestSong(player.playlist[0])
      player.playMode = 'shuffle'
      player.waitForDelay = async () => true
      const play = audio.play.bind(audio)
      audio.play = () => failure === 'play' && audio.src.endsWith(`/${failedHash}.mp3`)
        ? Promise.reject(new Error('Unavailable audio')) : play()
      if (direction === 'ended') {
        audio.ended = true
        audio.paused = true
        player.handleEnded()
        await flush()
      } else if (direction === 'previous') await player.playPrevious()
      else await player.playNext()
      assert.equal(player.currentSong.hash, 'C', `${direction}/${failure}`)
      assert.deepEqual(urls, ['A', failedHash, 'C'])
      assert.equal(player.isSwitchingSong, false)
    }
  }
})

test('a new selection cancels outstanding detail and URL waits without waiting for their response', async t => {
  for (const stage of ['detail', 'url']) {
    const stale = deferred()
    const { player, audio } = createPlayer(t, {
      getSongDetail: () => stale.promise,
      getSongUrl: hash => stage === 'url' && hash === 'A' ? stale.promise
        : Promise.resolve({ status: 1, url: `https://example.test/${hash}.mp3` })
    })
    player.playlist = [stage === 'detail' ? { hash: 'A', name: 'A' } : song('A'), song('B')]
    const loading = player.requestSong(player.playlist[0])
    player.requestSong(player.playlist[1])
    await loading
    await flush()
    assert.equal(player.currentSong.hash, 'B', stage)
    assert.equal(audio.src, 'https://example.test/B.mp3', stage)
    assert.equal(player.isLoadingSong, false)
    assert.equal(player.pendingTimers.size, 0)
    stale.reject(new Error('Late failed response'))
    await flush()
    assert.equal(player.currentSong.hash, 'B')
  }
})

test('navigation during a stalled load follows the latest target and releases the old lock', async t => {
  for (const stage of ['url', 'play']) {
    for (const direction of ['next', 'previous']) {
      const stale = deferred()
      const { player, audio } = createPlayer(t, {
        getSongUrl: hash => stage === 'url' && hash === 'B' ? stale.promise
          : Promise.resolve({ status: 1, url: `https://example.test/${hash}.mp3` })
      })
      player.playlist = ['A', 'B', 'C'].map(song)
      await player.requestSong(player.playlist[0])
      const play = audio.play.bind(audio)
      audio.play = () => stage === 'play' && audio.src.endsWith('/B.mp3') ? stale.promise.then(play) : play()
      const loading = player.requestSong(player.playlist[1])
      await flush()
      if (direction === 'next') await player.playNext()
      else await player.playPrevious()
      await loading
      await flush()
      const expected = direction === 'next' ? 'C' : 'A'
      assert.equal(player.currentSong.hash, expected, `${stage}/${direction}`)
      assert.equal(player.trackTransition, direction === 'next' ? 'next' : 'select', 'returning to the committed song keeps its transition')
      assert.equal(player.isLoadingSong, false)
      assert.equal(player.isSwitchingSong, false)
      assert.equal(player.pendingTimers.size, 0)
      stale.resolve({ status: 1, url: 'https://example.test/B.mp3' })
      await flush()
      assert.equal(audio.src, `https://example.test/${expected}.mp3`)
    }
  }
})

test('rapid navigation supersedes an unfinished next-track play and preserves priority queue intent', async t => {
  const stale = deferred()
  const { state, getPlayer, audioElements } = mountPlayer(t, ['A', 'B', 'C', 'D'].map(song))
  await flush()
  const player = getPlayer()
  const audio = audioElements[0]
  const play = audio.play.bind(audio)
  audio.play = () => audio.src.endsWith('/B.mp3') ? stale.promise.then(play) : play()
  const loading = player.playNext()
  await flush()
  player.playNextQueue = [state.playlist[3]]
  await player.playNext()
  await loading
  await flush()
  assert.equal(state.song.hash, 'D')
  assert.equal(player.currentIndex, 3)
  assert.equal(player.trackTransition, 'next')
  assert.equal(player.isSwitchingSong, false)
  assert.equal(player.isLoadingSong, false)
  stale.resolve()
  await flush()
  assert.equal(audio.src, 'https://example.test/D.mp3')
})

test('busy external priority navigation cannot override a later stop, selection or priority request', async t => {
  for (const action of ['stop', 'select', 'next']) {
    const stale = deferred()
    const { state, getPlayer, audioElements } = mountPlayer(t, ['A', 'B', 'C'].map(song), {
      getSongUrl: hash => hash === 'B' ? stale.promise
        : Promise.resolve({ status: 1, url: `https://example.test/${hash}.mp3` })
    })
    await flush()
    const player = getPlayer()
    const loading = player.requestSong(state.playlist[1])
    await flush()
    player.playNextQueue = [song('D'), song('E')]
    const next = player.playNext()
    if (action === 'stop') player.stopPlayback()
    else if (action === 'select') state.song = state.playlist[2]
    else player.playNext()
    await next
    await loading
    await flush()
    const expected = action === 'stop' ? null : action === 'select' ? 'C' : 'E'
    assert.equal(player.currentSong?.hash ?? null, expected, action)
    assert.equal(audioElements[0].src, expected ? `https://example.test/${expected}.mp3` : '')
    assert.equal(player.isLoadingSong, false)
    assert.equal(player.isSwitchingSong, false)
    stale.resolve({ status: 1, url: 'https://example.test/B.mp3' })
    await flush()
    assert.equal(player.currentSong?.hash ?? null, expected)
  }
})

test('queued navigation skips unavailable successors and keeps the index aligned with the retained song', async t => {
  for (const mode of ['loop', 'shuffle']) {
    for (const direction of ['next', 'previous']) {
      for (const playable of [true, false]) {
        const stale = deferred()
        const requests = []
        const songs = (direction === 'next' ? ['A', 'B', 'C', 'D', 'E'] : ['A', 'E', 'C', 'B', 'D']).map(song)
        const { state, getPlayer } = mountPlayer(t, songs, {
          Math: fixedDraw(0),
          getSongUrl: hash => {
            requests.push(hash)
            if (hash === 'B') return stale.promise
            return Promise.resolve(hash === 'A' || (playable && hash === 'E')
              ? { status: 1, url: `https://example.test/${hash}.mp3` } : { status: 0 })
          }
        })
        await flush()
        const player = getPlayer()
        player.playMode = mode
        state.song = songs.find(item => item.hash === 'B')
        await flush()
        if (direction === 'next') await player.playNext()
        else await player.playPrevious()
        await flush()
        assert.equal(player.currentSong.hash, playable ? 'E' : 'A', `${mode}/${direction}/${playable}`)
        assert.equal(state.song.hash, player.currentSong.hash, 'the parent session follows the song that actually survived')
        assert.equal(player.currentIndex, player.playlist.findIndex(item => item.hash === player.currentSong.hash))
        assert.equal(requests.filter(hash => hash === 'C').length, 1)
        assert.equal(requests.filter(hash => hash === 'D').length <= 1, true)
        stale.resolve({ status: 1, url: 'https://example.test/B.mp3' })
      }
    }
  }
})

test('the old source ending cannot skip a different song already selected or loading next', async t => {
  for (const source of ['selection', 'next']) {
    const stale = deferred()
    const requests = []
    const { state, getPlayer, audioElements } = mountPlayer(t, ['A', 'B', 'C'].map(song), {
      getSongUrl: hash => {
        requests.push(hash)
        return hash === 'B' ? stale.promise : Promise.resolve({ status: 1, url: `https://example.test/${hash}.mp3` })
      }
    })
    await flush()
    const player = getPlayer()
    if (source === 'selection') state.song = state.playlist[1]
    else player.playNext()
    await flush()
    audioElements[0].ended = true
    player.handleEnded()
    await flush()
    assert.deepEqual(requests, ['A', 'B'], source)
    stale.resolve({ status: 1, url: 'https://example.test/B.mp3' })
    await flush()
    assert.equal(player.currentSong.hash, 'B')
    assert.equal(state.song.hash, 'B')
  }
})

test('playback timeout restores the committed source and releases pending operations', async t => {
  const timers = new Map()
  let nextTimer = 0
  const stale = deferred()
  const { player, audio } = createPlayer(t, {
    setTimeout: (callback, milliseconds) => {
      const id = ++nextTimer
      timers.set(id, { callback, milliseconds })
      return id
    },
    clearTimeout: id => timers.delete(id)
  })
  player.playlist = ['A', 'B', 'C'].map(song)
  await player.requestSong(player.playlist[0])
  await flush()
  audio.currentTime = player.currentTime = 42
  const play = audio.play.bind(audio)
  audio.play = () => audio.src.endsWith('/B.mp3') ? stale.promise.then(play) : play()
  const loading = player.requestSong(player.playlist[1])
  await flush()
  const timeout = [...timers.values()].find(timer => timer.milliseconds === 15000)
  assert.ok(timeout, 'playback has a bounded wait')
  timeout.callback()
  assert.equal(await loading, false)
  assert.equal(player.currentSong.hash, 'A')
  assert.equal(audio.currentTime, 42)
  assert.equal(player.isLoadingSong, false)
  assert.equal(player.pendingTimers.size, 0)
  await player.requestSong(player.playlist[2])
  stale.resolve()
  await flush()
  assert.equal(player.currentSong.hash, 'C')
  assert.equal(audio.src, 'https://example.test/C.mp3')
})

test('stop and unmount release a stalled play immediately and ignore its late completion', async t => {
  for (const action of ['stop', 'unmount']) {
    const stale = deferred()
    const { player, audio, component } = createPlayer(t)
    player.playlist = ['A', 'B', 'C'].map(song)
    await player.requestSong(player.playlist[0])
    const play = audio.play.bind(audio)
    audio.play = () => audio.src.endsWith('/B.mp3') ? stale.promise.then(play) : play()
    const loading = player.playNext()
    await flush()
    if (action === 'stop') player.stopPlayback()
    else component.beforeUnmount.call(player)
    await loading
    assert.equal(player.isLoadingSong, false, action)
    assert.equal(player.isSwitchingSong, false, action)
    assert.equal(player.pendingTimers.size, 0)
    stale.resolve()
    await flush()
    assert.equal(audio.paused, true)
    assert.equal(audio.src, '')
    if (action === 'stop') {
      await player.requestSong(player.playlist[2])
      assert.equal(player.currentSong.hash, 'C')
    }
  }
})

test('direct selection and navigation commit the transition belonging to the successful operation', async t => {
  const { player } = createPlayer(t)
  player.playlist = ['A', 'B', 'C'].map(song)
  await player.requestSong(player.playlist[1])
  assert.equal(player.currentSong.hash, 'B')
  assert.equal(player.trackTransition, 'select')

  await player.playNext({ type: 'click' })
  assert.equal(player.currentSong.hash, 'C')
  assert.equal(player.trackTransition, 'next')

  await player.playPrevious()
  assert.equal(player.currentSong.hash, 'B')
  assert.equal(player.trackTransition, 'previous')

  await player.handlePlaylistPlay(player.playlist[0])
  assert.equal(player.currentSong.hash, 'A')
  assert.equal(player.trackTransition, 'select')

  await player.handleRemoveSong(0)
  assert.equal(player.currentSong.hash, 'B')
  assert.equal(player.trackTransition, 'next')
})

test('shuffle, automatic advance and priority queue playback retain their distinct transition intent', async t => {
  const { player, audio } = createPlayer(t, { Math: fixedDraw(0.99) })
  player.playlist = ['A', 'B', 'C'].map(song)
  await player.requestSong(player.playlist[0])
  player.playMode = 'shuffle'

  await player.playNext({ type: 'click' })
  assert.equal(player.currentSong.hash, 'C')
  assert.equal(player.trackTransition, 'shuffle')

  await player.playPrevious()
  assert.equal(player.currentSong.hash, 'A')
  assert.equal(player.trackTransition, 'previous')

  audio.currentTime = audio.duration
  audio.ended = true
  audio.paused = true
  player.handleEnded()
  await flush()
  assert.equal(player.currentSong.hash, 'C')
  assert.equal(player.trackTransition, 'auto')

  player.playNextQueue = [player.playlist[1]]
  await player.playNext()
  assert.equal(player.currentSong.hash, 'B')
  assert.equal(player.trackTransition, 'next')

  player.playNextQueue = [player.playlist[0]]
  audio.currentTime = audio.duration
  audio.ended = true
  audio.paused = true
  player.handleEnded()
  await flush()
  assert.equal(player.currentSong.hash, 'A')
  assert.equal(player.trackTransition, 'auto')
})

test('single-repeat holds queued songs for a manual skip and a queued repeat takes only one turn', async t => {
  const { player, audio } = createPlayer(t)
  player.playlist = ['A', 'B', 'C'].map(song)
  const [a, , c] = player.playlist
  await player.requestSong(a)
  player.addToPlayNextQueue(a)
  player.addToPlayNextQueue(c)
  player.playMode = 'single'
  const finishTrack = async () => {
    audio.currentTime = audio.duration
    audio.ended = true
    audio.paused = true
    player.handleEnded()
    await flush()
  }
  await finishTrack()
  assert.deepEqual(Array.from(player.playNextQueue, track => track.hash), ['A', 'C'])
  player.playMode = 'loop'
  await finishTrack()
  assert.equal(player.currentSong.hash, 'A')
  assert.deepEqual(Array.from(player.playNextQueue, track => track.hash), ['C'])
  await finishTrack()
  assert.equal(player.currentSong.hash, 'C')
  assert.equal(player.playNextQueue.length, 0)
})

test('playing a queued song directly fulfills the insertion only after it is available', async t => {
  let available = false
  const { player } = createPlayer(t, { getSongUrl: async hash => {
    if (hash === 'C' && !available) throw new Error('temporarily unavailable')
    return { status: 1, url: 'https://example.test/' + hash + '.mp3' }
  } })
  player.playlist = ['A', 'B', 'C'].map(song)
  const [a, b, c] = player.playlist
  await player.requestSong(a)
  player.addToPlayNextQueue(b)
  player.addToPlayNextQueue(c)
  await player.handlePlaylistPlay(c)
  assert.equal(player.currentSong.hash, 'A')
  assert.deepEqual(Array.from(player.playNextQueue, track => track.hash), ['B', 'C'])
  available = true
  await player.handlePlaylistPlay(c)
  assert.equal(player.currentSong.hash, 'C')
  assert.deepEqual(Array.from(player.playNextQueue, track => track.hash), ['B'])
  player.cancelQueuedSong(b)
  assert.equal(player.playNextQueue.length, 0)
  assert.deepEqual(player.playlist.map(track => track.hash), ['A', 'B', 'C'])
})

test('a delayed direct play cannot consume a later insertion of the same playlist row', async t => {
  const pending = deferred()
  const { state, getPlayer } = mountPlayer(t, ['A', 'B', 'C'].map(song), {
    getSongUrl: hash => hash === 'C' ? pending.promise : Promise.resolve({ status: 1, url: 'https://example.test/' + hash })
  })
  await flush()
  const player = getPlayer()
  const c = state.playlist[2]
  player.addToPlayNextQueue(c)
  const selection = player.handlePlaylistPlay(c)
  await flush()
  player.cancelQueuedSong(c)
  player.addToPlayNextQueue(c)
  pending.resolve({ status: 1, url: 'https://example.test/C' })
  await selection
  await flush()
  assert.equal(player.currentSong, c)
  assert.equal(player.playNextQueue.length, 1)
  assert.equal(player.playNextQueue[0], c)
})

test('a parent selection supersedes loading navigation together with its transition intent', async t => {
  const pendingNext = deferred()
  const { state, getPlayer } = mountPlayer(t, ['A', 'B', 'C'].map(song), {
    getSongUrl: hash => hash === 'B' ? pendingNext.promise : Promise.resolve({ status: 1, url: `https://example.test/${hash}.mp3` })
  })
  await flush()
  const player = getPlayer()
  const navigation = player.playNext()
  assert.equal(player.isLoadingSong, true)
  assert.equal(player.currentSong.hash, 'A')
  state.song = state.playlist[2]
  await nextTick()
  pendingNext.resolve({ status: 1, url: 'https://example.test/B.mp3' })
  await navigation
  await flush()
  assert.equal(player.currentSong.hash, 'C')
  assert.equal(state.song.hash, 'C')
  assert.equal(player.getActiveAudio().src, 'https://example.test/C.mp3')
  assert.equal(player.trackTransition, 'select')
})

test('a pending selection keeps its transition when a later request replaces the queued song', async t => {
  const { player } = createPlayer(t)
  player.playlist = ['A', 'B'].map(song)
  player.isComponentReady = false
  await player.requestSong(player.playlist[0], 'previous')
  await player.requestSong(player.playlist[1], 'next')
  player.isComponentReady = true
  await player.drainPendingSong()
  assert.equal(player.currentSong.hash, 'B')
  assert.equal(player.trackTransition, 'next')
})

test('failed URL and audio playback leave the visible song and its transition unchanged', async t => {
  for (const failure of ['url', 'play']) {
    const { player, audio, emitted } = createPlayer(t, {
      getSongUrl: async hash => failure === 'url' && hash === 'C'
        ? { status: 0, error_msg: 'Unavailable test song' }
        : { status: 1, url: `https://example.test/${hash}.mp3` }
    })
    player.playlist = ['A', 'B', 'C'].map(song)
    await player.requestSong(player.playlist[0])
    await player.playNext()
    const play = audio.play
    audio.play = async function () {
      if (failure === 'play' && this.src.endsWith('/C.mp3')) throw new Error('Test audio playback failure')
      return play.call(this)
    }

    assert.equal(await player.requestSong(player.playlist[2]), false)
    assert.equal(player.currentSong.hash, 'B', failure)
    assert.equal(audio.src, 'https://example.test/B.mp3', failure)
    assert.equal(player.trackTransition, 'next', failure)
    assert.deepEqual(emitted.filter(event => event.name === 'song-changed').map(event => event.value.hash), ['A', 'B'])
  }
})

test('a superseded playback restores the committed source when the latest parent selection fails', async t => {
  for (const outcome of ['resolve', 'reject']) {
    const playback = deferred()
    const { state, getPlayer, audioElements } = mountPlayer(t,
      ['A', 'B', 'C'].map(hash => ({ ...song(hash), cover: `${hash}.png` })), {
        getSongUrl: async hash => hash === 'C'
          ? { status: 0, error_code: 'TEST_UNAVAILABLE' }
          : { status: 1, url: `https://example.test/${hash}.mp3` }
      })
    await flush()
    const player = getPlayer()
    const audio = audioElements[0]
    audio.currentTime = player.currentTime = 31
    player.duration = 180
    player.trackTransition = 'previous'
    const play = audio.play.bind(audio)
    audio.play = () => audio.src.endsWith('/B.mp3') ? playback.promise.then(play) : play()
    state.song = state.playlist[1]
    await flush()
    assert.equal(audio.src, 'https://example.test/B.mp3')
    assert.equal(player.currentSong.hash, 'A')
    audio.currentTime = 0
    audio.duration = 222
    player.handleTimeUpdate()
    state.song = state.playlist[2]
    await nextTick()
    if (outcome === 'resolve') playback.resolve()
    else playback.reject(new Error('Superseded playback failed'))
    await flush()

    assert.equal(audio.src, 'https://example.test/A.mp3', outcome)
    assert.equal(player.loadedSongHash, 'A', outcome)
    assert.equal(player.currentSong.name, 'A', outcome)
    assert.equal(player.currentSong.cover, 'A.png', outcome)
    assert.equal(player.currentLyrics, '[00:00.00]A', outcome)
    assert.equal(player.trackTransition, 'previous', outcome)
    assert.equal(audio.currentTime, 31, outcome)
    assert.equal(player.currentTime, 31, outcome)
    assert.equal(player.duration, 180, outcome)
    assert.equal(state.song.hash, 'A', 'the parent session must retain the song that actually survived')
    assert.equal(audio.paused, false, outcome)
  }
})

test('a failed successor cannot use a superseded uncommitted source as its rollback song', async t => {
  const playback = deferred()
  const { player, audio, emitted } = createPlayer(t)
  player.playlist = ['A', 'B', 'C'].map(song)
  await player.requestSong(player.playlist[0])
  await flush()
  const play = audio.play.bind(audio)
  audio.play = () => {
    if (audio.src.endsWith('/B.mp3')) return playback.promise.then(play)
    if (audio.src.endsWith('/C.mp3')) return Promise.reject(new Error('Successor playback failed'))
    return play()
  }
  const loading = player.requestSong(player.playlist[1])
  await flush()
  await player.requestSong(player.playlist[2])
  playback.resolve()
  await loading
  await flush()
  assert.equal(audio.src, 'https://example.test/A.mp3')
  assert.equal(player.loadedSongHash, 'A')
  assert.equal(player.currentSong.hash, 'A')
  assert.equal(player.currentLyrics, '[00:00.00]A')
  assert.deepEqual(emitted.filter(event => event.name === 'song-changed').map(event => event.value.hash), ['A'])
})

test('selection after a candidate failure keeps the latest request and its transition', async t => {
  const restoration = deferred()
  const urls = []
  const { state, getPlayer, audioElements } = mountPlayer(t, ['A', 'B', 'C', 'D'].map(song), {
    getSongUrl: async hash => { urls.push(hash); return { status: 1, url: `https://example.test/${hash}.mp3` } }
  })
  await flush()
  const player = getPlayer()
  const audio = audioElements[0]
  const play = audio.play.bind(audio)
  audio.play = () => {
    if (audio.src.endsWith('/B.mp3')) return Promise.reject(new Error('Playback failed'))
    return audio.src.endsWith('/A.mp3') ? restoration.promise.then(play) : play()
  }
  state.song = state.playlist[1]
  await flush()
  assert.equal(audio.src, 'https://example.test/A.mp3')
  state.song = state.playlist[2]
  await nextTick()
  player.requestSong(state.playlist[3], 'next')
  restoration.resolve()
  await flush()
  assert.deepEqual(urls, ['A', 'B', 'C', 'D'])
  assert.equal(player.currentSong.hash, 'D')
  assert.equal(state.song.hash, 'D')
  assert.equal(audio.src, 'https://example.test/D.mp3')
  assert.equal(player.trackTransition, 'next')
})

test('candidate decode failure preserves the position and paused state immediately before source replacement', async t => {
  const url = deferred()
  const { player, audio } = createPlayer(t, {
    getSongUrl: hash => hash === 'B' ? url.promise : Promise.resolve({ status: 1, url: `https://example.test/${hash}.mp3` })
  })
  player.playlist = ['A', 'B'].map(song)
  await player.requestSong(player.playlist[0])
  audio.currentTime = player.currentTime = 10
  const loading = player.requestSong(player.playlist[1])
  audio.currentTime = player.currentTime = 37
  audio.pause()
  qualityAudio(audio, player, { manualReady: true })
  url.resolve({ status: 1, url: 'https://example.test/B.mp3' })
  await flush()
  audio.emit('error')
  assert.equal(await loading, false)
  assert.equal(audio.src, 'https://example.test/A.mp3')
  assert.equal(audio.currentTime, 37)
  assert.equal(player.currentTime, 37)
  assert.equal(audio.paused, true)
  assert.equal(player.isPlaying, false)
})

test('rapid next presses reach the latest song without waiting for candidate or rollback playback', async t => {
  const stale = deferred()
  const restoration = deferred()
  const urls = []
  const { state, getPlayer, audioElements } = mountPlayer(t, ['A', 'B', 'C', 'D'].map(song), {
    getSongUrl: async hash => { urls.push(hash); return { status: 1, url: `https://example.test/${hash}.mp3` } }
  })
  await flush()
  const player = getPlayer()
  const audio = audioElements[0]
  audio.currentTime = player.currentTime = 42
  const play = audio.play.bind(audio)
  audio.play = () => {
    if (audio.src.endsWith('/B.mp3')) return stale.promise.then(play)
    if (audio.src.endsWith('/A.mp3')) return restoration.promise.then(play)
    return play()
  }
  const first = player.playNext()
  await flush()
  player.playNext()
  player.playNext()
  await flush()
  assert.deepEqual(urls, ['A', 'B', 'D'])
  assert.equal(player.currentSong.hash, 'D')
  assert.equal(state.song.hash, 'D')
  assert.equal(audio.currentTime, 0, 'a new track cannot inherit an unfinished rollback seek')
  assert.equal(player.isLoadingSong, false)
  assert.equal(player.isSwitchingSong, false)
  assert.equal(player.pendingTimers.size, 0)
  await first
  restoration.resolve()
  stale.reject(new Error('Obsolete candidate failed'))
  await flush()
  assert.equal(audio.src, 'https://example.test/D.mp3')
  assert.equal(player.currentSong.hash, 'D')
})

test('a failed candidate needs no rollback wait before the next selection', async t => {
  const errors = []
  const { player, audio } = createPlayer(t, { logger: { ...quietLogger, error: (...args) => errors.push(args) } })
  player.playlist = ['A', 'B', 'C', 'D'].map(song)
  await player.requestSong(player.playlist[0])
  const play = audio.play.bind(audio)
  audio.play = () => {
    if (audio.src.endsWith('/B.mp3')) return Promise.reject(new Error('Candidate failed'))
    if (audio.src.endsWith('/A.mp3')) throw new Error('Unexpected replay of the uninterrupted source')
    return play()
  }
  const first = player.requestSong(player.playlist[1])
  await flush()
  assert.equal(player.isLoadingSong, false)
  assert.equal(audio.src, 'https://example.test/A.mp3')
  player.requestSong(player.playlist[2])
  player.requestSong(player.playlist[3], 'next')
  await flush()
  assert.equal(player.currentSong.hash, 'D')
  assert.equal(player.trackTransition, 'next')
  assert.equal(player.pendingTimers.size, 0)
  assert.equal(errors.some(args => args.includes('恢复上一首歌曲失败:')), false)
  await first
  await flush()
  assert.equal(audio.src, 'https://example.test/D.mp3')
  assert.equal(audio.paused, false)
})

test('an interrupted rollback retains confirmed time and play intent when the latest URL or media fails', async t => {
  for (const failure of ['url', 'media']) {
    for (const wasPlaying of [true, false]) {
      const stale = deferred()
      const restoration = deferred()
      const { player, audio } = createPlayer(t, {
        getSongUrl: async hash => hash === 'D' && failure === 'url' ? { status: 0 }
          : { status: 1, url: `https://example.test/${hash}.mp3` }
      })
      qualityAudio(audio, player)
      player.playlist = ['A', 'B', 'D'].map(song)
      await player.requestSong(player.playlist[0])
      await flush()
      audio.currentTime = player.currentTime = 42
      if (!wasPlaying) audio.pause()
      const play = audio.play.bind(audio)
      let restores = 0
      audio.play = () => {
        if (audio.src.endsWith('/B.mp3')) return stale.promise
        if (audio.src.endsWith('/D.mp3')) return Promise.reject(new Error('Latest candidate failed'))
        if (++restores === 1) return restoration.promise
        return play()
      }
      player.requestSong(player.playlist[1])
      await flush()
      player.requestSong(player.playlist[2])
      await flush()
      assert.equal(player.isLoadingSong, false, `${failure}/${wasPlaying}`)
      assert.equal(audio.src, 'https://example.test/A.mp3')
      assert.equal(player.currentSong.hash, 'A')
      assert.equal(audio.currentTime, 42)
      assert.equal(audio.paused, !wasPlaying)
      assert.equal(player.getPlaybackSnapshot().playbackState.isPlaying, wasPlaying)
      assert.equal(player.replacingPlaybackSnapshot, null)
      assert.equal(player.pendingTimers.size, 0)
      stale.reject(new Error('Obsolete candidate failed'))
      restoration.resolve()
      await flush()
      assert.equal(audio.src, 'https://example.test/A.mp3')
    }
  }
})

test('the untouched confirmed source keeps its latest position and user pause while a successor URL is pending', async t => {
  for (const failure of ['url', 'media']) {
    const stale = deferred()
    const restoration = deferred()
    const successor = deferred()
    const { player, audio } = createPlayer(t, {
      getSongUrl: hash => hash === 'C' ? successor.promise
        : Promise.resolve({ status: 1, url: `https://example.test/${hash}.mp3` })
    })
    qualityAudio(audio, player)
    player.playlist = ['A', 'B', 'C'].map(song)
    await player.requestSong(player.playlist[0])
    audio.currentTime = player.currentTime = 42
    const play = audio.play.bind(audio)
    audio.play = () => {
      if (audio.src.endsWith('/B.mp3')) return stale.promise
      if (audio.src.endsWith('/A.mp3')) return restoration.promise.then(play)
      return Promise.reject(new Error('Successor playback failed'))
    }
    player.requestSong(player.playlist[1])
    await flush()
    player.requestSong(player.playlist[2])
    await flush()
    assert.equal(player.getPlaybackSnapshot().playbackState.currentTime, 42)
    restoration.resolve()
    await flush()
    assert.equal(player.replacingPlaybackSnapshot, null)
    audio.currentTime = player.currentTime = 50
    player.togglePlay()
    await finishPlaybackFade(player)
    assert.equal(audio.paused, true)
    assert.equal(player.getPlaybackSnapshot().playbackState.currentTime, 50)
    assert.equal(player.getPlaybackSnapshot().playbackState.isPlaying, false)
    if (failure === 'media') qualityAudio(audio, player, { manualReady: true })
    successor.resolve(failure === 'url' ? { status: 0 } : { status: 1, url: 'https://example.test/C.mp3' })
    await flush()
    if (failure === 'media') { audio.emit('error'); await flush() }
    assert.equal(player.currentSong.hash, 'A')
    assert.equal(audio.currentTime, 50)
    assert.equal(audio.paused, true)
    assert.equal(player.pendingTimers.size, 0)
    stale.reject(new Error('Obsolete candidate failed'))
    await flush()
  }
})

test('stopping between candidate cancellation and draining releases both decks', async t => {
  const stale = deferred()
  const { player, audio } = createPlayer(t, {
    getSongUrl: async hash => hash === 'C' ? { status: 0 } : { status: 1, url: `https://example.test/${hash}.mp3` }
  })
  player.playlist = ['A', 'B', 'C'].map(song)
  await player.requestSong(player.playlist[0])
  await flush()
  audio.play = () => stale.promise
  player.requestSong(player.playlist[1])
  await flush()
  const callbacks = []
  player.$nextTick = callback => { callbacks.push(callback); return Promise.resolve() }
  player.requestSong(player.playlist[2])
  await flush()
  assert.equal(player.replacingPlaybackSnapshot, null)
  assert.equal(player.getPlaybackSnapshot().currentSong.hash, 'A')
  player.stopPlayback()
  assert.equal(player.replacingPlaybackSnapshot, null)
  await player.requestSong(player.playlist[2])
  assert.equal(audio.src, '')
  assert.equal(player.currentSong, null)
  assert.equal(player.loadedSongHash, null)
  assert.equal(player.pendingTimers.size, 0)
  callbacks.forEach(callback => callback?.())
  stale.reject(new Error('Stopped candidate failed'))
  await flush()
  assert.equal(audio.src, '')
})

test('Vue rollback snapshots release after playback resumes or a paused source is restored', async t => {
  for (const wasPlaying of [true, false]) {
    const stale = deferred()
    const successor = deferred()
    const { state, getPlayer, audioElements } = mountPlayer(t, ['A', 'B', 'C'].map(song), {
      getSongUrl: hash => hash === 'C' ? successor.promise
        : Promise.resolve({ status: 1, url: `https://example.test/${hash}.mp3` })
    })
    await flush()
    const player = getPlayer()
    const audio = audioElements[0]
    audio.currentTime = player.currentTime = 42
    if (!wasPlaying) audio.pause()
    const play = audio.play.bind(audio)
    audio.play = () => audio.src.endsWith('/B.mp3') ? stale.promise : play()
    state.song = state.playlist[1]
    await flush()
    state.song = state.playlist[2]
    await flush()
    assert.equal(player.replacingPlaybackSnapshot, null, String(wasPlaying))
    audio.currentTime = player.currentTime = 70
    if (wasPlaying) player.togglePlay()
    await finishPlaybackFade(player)
    assert.equal(player.getPlaybackSnapshot().playbackState.currentTime, 70)
    assert.equal(player.getPlaybackSnapshot().playbackState.isPlaying, false)
    successor.resolve({ status: 0 })
    await flush()
    assert.equal(audio.currentTime, 70)
    assert.equal(audio.paused, true)
    assert.equal(state.song.hash, 'A')
    stale.reject(new Error('Obsolete playback failed'))
    await flush()
  }
})

test('selection, stop and unmount abort outstanding song HTTP work at both request stages', async t => {
  for (const stage of ['detail', 'url']) {
    for (const action of ['select', 'stop', 'unmount']) {
      const stale = deferred()
      let signal
      const { component, player } = createPlayer(t, {
        getSongDetail: (hash, options) => { signal = options.signal; return stale.promise },
        getSongUrl: (hash, albumId, audioId, quality, options) => {
          if (hash === 'A') { signal = options.signal; return stale.promise }
          return Promise.resolve({ status: 1, url: `https://example.test/${hash}.mp3` })
        }
      })
      player.playlist = [stage === 'detail' ? { hash: 'A' } : song('A'), song('B')]
      const first = player.requestSong(player.playlist[0])
      assert.equal(signal.aborted, false)
      if (action === 'select') player.requestSong(player.playlist[1])
      else if (action === 'stop') player.stopPlayback()
      else component.beforeUnmount.call(player)
      assert.equal(signal.aborted, true, `${stage}/${action}`)
      await first
      await flush()
      assert.equal(player.songAbortController, null)
      assert.equal(player.pendingTimers.size, 0)
      if (action === 'select') assert.equal(player.currentSong.hash, 'B')
      stale.reject(new Error('Obsolete response failed'))
      await flush()
    }
  }
})

test('navigation skips unavailable songs without a fixed retry delay', async t => {
  for (const direction of ['next', 'previous']) {
    const delays = []
    const { player } = createPlayer(t, {
      setTimeout: (callback, delay) => { delays.push(delay); return setTimeout(callback, delay) },
      getSongUrl: async hash => ['B', 'D'].includes(hash) ? { status: 0 }
        : { status: 1, url: `https://example.test/${hash}.mp3` }
    })
    player.playlist = ['A', 'B', 'C', 'D'].map(song)
    await player.requestSong(player.playlist[0])
    if (direction === 'next') await player.playNext()
    else await player.playPrevious()
    assert.equal(player.currentSong.hash, 'C', direction)
    assert.equal(delays.some(delay => delay === 300 || delay === 500), false)
  }
})

test('unconfirmed authentication does not cascade to the rest of the playback queue', async t => {
  const calls = []
  const { player } = createPlayer(t, {
    getSongUrl: async hash => {
      calls.push(hash)
      if (hash === 'B') throw Object.assign(new Error('auth pending'), { response: {
        status: 502, data: { error_code: 'UPSTREAM_AUTH_UNCONFIRMED', msg: '暂时无法确认登录状态，请稍后重试' }
      } })
      return { status: 1, url: `https://example.test/${hash}.mp3` }
    }
  })
  player.playlist = ['A', 'B', 'C'].map(song)
  await player.requestSong(player.playlist[0])
  assert.equal(await player.playNext(), false)
  assert.deepEqual(calls, ['A', 'B'])
  assert.equal(player.failedSong.hash, 'B')
  assert.match(player.songLoadError, /暂时无法确认登录状态/)
})

test('a playback gateway reset stops navigation on the requested song and allows a manual retry', async t => {
  const calls = []
  let gatewayAvailable = false
  const { player, audio } = createPlayer(t, {
    getSongUrl: async hash => {
      calls.push(hash)
      if (hash === 'B' && !gatewayAvailable) {
        throw Object.assign(new Error('bad gateway'), { response: { status: 502,
          data: { error_code: 'UPSTREAM_CONNECTION_RESET', msg: '酷狗取址连接中断，请重试' } } })
      }
      return { status: 1, url: `https://example.test/${hash}.mp3` }
    }
  })
  player.playlist = ['A', 'B', 'C'].map(song)
  assert.equal(await player.requestSong(player.playlist[0]), true)
  assert.equal(await player.playNext(), false)
  assert.deepEqual(calls, ['A', 'B'])
  assert.equal(player.currentSong.hash, 'A')
  assert.equal(audio.src, 'https://example.test/A.mp3')
  assert.equal(player.failedSong.hash, 'B')
  assert.match(player.songLoadError, /酷狗取址连接中断/)

  gatewayAvailable = true
  assert.equal(await player.retrySongLoad(), true)
  assert.equal(player.currentSong.hash, 'B')
  assert.deepEqual(calls, ['A', 'B', 'B'])
})

test('a superseded first playback clears its source if the next selection also fails', async t => {
  const playback = deferred()
  const { player, audio } = createPlayer(t, {
    getSongUrl: async hash => hash === 'B' ? { status: 0 } : { status: 1, url: `https://example.test/${hash}.mp3` }
  })
  player.playlist = ['A', 'B'].map(song)
  const play = audio.play.bind(audio)
  audio.play = () => playback.promise.then(play)
  const loading = player.requestSong(player.playlist[0])
  await flush()
  await player.requestSong(player.playlist[1])
  playback.resolve()
  await loading
  await flush()
  assert.equal(player.currentSong, null)
  assert.equal(player.loadedSongHash, null)
  assert.equal(audio.src, '')
  assert.equal(audio.paused, true)
  assert.equal(player.isPlaying, false)
})

test('retaining a song after failure or replay keeps its valid in-flight lyrics', async t => {
  for (const selection of ['A', 'B']) {
    const lyrics = deferred()
    const lyricRequests = []
    const { player } = createPlayer(t, {
      getSongUrl: async hash => hash === 'B' ? { status: 0 } : { status: 1, url: `https://example.test/${hash}.mp3` },
      getLyric: hash => {
        lyricRequests.push(hash)
        return lyricRequests.length === 1 ? lyrics.promise : Promise.resolve({ status: 1, decodeContent: `lyrics ${hash}` })
      }
    })
    player.playlist = ['A', 'B'].map(song)
    await player.requestSong(player.playlist[0])
    assert.equal(player.currentLyrics, '')
    await player.requestSong(player.playlist.find(item => item.hash === selection))
    await flush()
    lyrics.resolve({ status: 1, decodeContent: 'lyrics A' })
    await flush()
    assert.equal(player.currentSong.hash, 'A', selection)
    assert.equal(player.currentLyrics, 'lyrics A', selection)
    assert.deepEqual(lyricRequests, ['A'])
    assert.equal(player.pendingTimers.size, 0, selection)
  }
})

test('stop and unmount cannot resurrect audio after pending playback or restoration settles', async t => {
  for (const stage of ['playback', 'restoration', 'replay']) {
    for (const action of ['stop', 'unmount']) {
      const playback = deferred()
      const { component, player, audio, emitted } = createPlayer(t)
      player.playlist = ['A', 'B'].map(song)
      await player.requestSong(player.playlist[0])
      await flush()
      if (stage === 'replay') audio.pause()
      const play = audio.play.bind(audio)
      audio.play = () => {
        if (stage === 'restoration' && audio.src.endsWith('/B.mp3')) return Promise.reject(new Error('Playback failed'))
        return playback.promise.then(play)
      }
      const loading = player.requestSong(player.playlist[stage === 'replay' ? 0 : 1])
      await flush()
      const eventCount = emitted.length
      if (action === 'stop') player.stopPlayback()
      else component.beforeUnmount.call(player)
      playback.resolve()
      await loading
      await flush()
      assert.equal(audio.src, '', `${stage}/${action}`)
      assert.equal(audio.paused, true, `${stage}/${action}`)
      assert.equal(player.isPlaying, false, `${stage}/${action}`)
      assert.equal(emitted.length, eventCount, `${stage}/${action}`)
    }
  }
})

test('stopping pending playback still allows a new selection after the old operation settles', async t => {
  for (const stage of ['playback', 'restoration', 'replay']) {
    const playback = deferred()
    const { player, audio, emitted } = createPlayer(t)
    player.playlist = ['A', 'B', 'C'].map(song)
    await player.requestSong(player.playlist[0])
    if (stage === 'replay') audio.pause()
    const play = audio.play.bind(audio)
    audio.play = () => {
      if (audio.src.endsWith('/C.mp3')) return play()
      if (stage === 'restoration' && audio.src.endsWith('/B.mp3')) return Promise.reject(new Error('Playback failed'))
      return playback.promise.then(play)
    }
    const loading = player.requestSong(player.playlist[stage === 'replay' ? 0 : 1])
    await flush()
    player.stopPlayback()
    await player.requestSong(player.playlist[2])
    playback.resolve()
    await loading
    await flush()
    assert.equal(player.currentSong.hash, 'C', stage)
    assert.equal(player.loadedSongHash, 'C', stage)
    assert.equal(audio.src, 'https://example.test/C.mp3', stage)
    assert.equal(audio.paused, false, stage)
    assert.deepEqual(emitted.filter(event => event.name === 'song-changed').map(event => event.value.hash), ['A', 'C'])
  }
})

test('a pending same-song replay cannot pause or overwrite a later successful selection', async t => {
  const replay = deferred()
  const { player, audio } = createPlayer(t)
  player.playlist = ['A', 'B'].map(song)
  await player.requestSong(player.playlist[0])
  audio.pause()
  const play = audio.play.bind(audio)
  audio.play = () => audio.src.endsWith('/A.mp3') ? replay.promise.then(play) : play()
  const loading = player.requestSong(player.playlist[0])
  await flush()
  await player.requestSong(player.playlist[1])
  replay.resolve()
  assert.equal(await loading, false)
  await flush()
  assert.equal(player.currentSong.hash, 'B')
  assert.equal(player.loadedSongHash, 'B')
  assert.equal(audio.src, 'https://example.test/B.mp3')
  assert.equal(audio.paused, false)
})

test('reselecting and repeating the active song do not restart its metadata transition', async t => {
  let requests = 0
  const { player, audio } = createPlayer(t, {
    getSongUrl: async hash => { requests++; return { status: 1, url: `https://example.test/${hash}.mp3` } }
  })
  player.playlist = ['A', 'B'].map(song)
  await player.requestSong(player.playlist[0])
  await player.playNext()
  audio.ended = true
  audio.paused = true
  audio.currentTime = audio.duration
  await player.handlePlaylistPlay(player.playlist[1])
  assert.equal(player.currentSong.hash, 'B')
  assert.equal(player.trackTransition, 'next')
  assert.equal(audio.currentTime, 0)
  assert.equal(requests, 2)

  player.playMode = 'single'
  audio.currentTime = audio.duration
  audio.ended = true
  audio.paused = true
  player.handleEnded()
  await flush()
  assert.equal(player.trackTransition, 'next')
  assert.equal(audio.currentTime, 0)
  assert.equal(requests, 2)
})

test('track transitions commit with the new song only after its URL and playback succeed', async t => {
  const url = deferred()
  const playback = deferred()
  const { player, audio, emitted } = createPlayer(t, { getSongUrl: () => url.promise })
  player.playlist = ['A', 'B'].map(song)
  player.currentSong = player.playlist[0]
  player.loadedSongHash = 'A'
  player.trackTransition = 'previous'
  audio.src = 'https://example.test/A.mp3'
  audio.play = () => playback.promise

  const loading = player.loadSong(player.playlist[1], 'next')
  assert.equal(player.trackTransition, 'previous')
  assert.equal(player.currentSong.hash, 'A')
  url.resolve({ status: 1, url: 'https://example.test/B.mp3' })
  await flush()
  assert.equal(player.trackTransition, 'previous')
  assert.equal(player.currentSong.hash, 'A')
  playback.resolve()
  assert.equal(await loading, true)
  assert.equal(player.trackTransition, 'next')
  assert.equal(player.currentSong.hash, 'B')
  assert.deepEqual(emitted.filter(event => event.name === 'song-changed').map(event => event.value.hash), ['B'])
})

test('a one-song loop reports natural and manual restarts without fetching the same URL', async t => {
  let requests = 0
  const { player, audio, sandbox } = createPlayer(t, { getSongUrl: async () => { requests++; return { status: 1, url: 'https://example.test/A.mp3' } } })
  const instances = []
  sandbox.window.electronAPI = { updateTrack: (track, instance) => {
    if (track) instances.push({ trackId: track.trackId, ...instance })
  } }
  player.playlist = [song('A')]
  await player.loadSong(player.playlist[0])
  audio.ended = true
  audio.paused = true
  audio.currentTime = audio.duration
  player.handleEnded({ type: 'ended', target: player.getActiveAudio() })
  await flush()
  assert.equal(audio.currentTime, 0)
  assert.equal(audio.playCount, 2)

  audio.ended = true
  audio.paused = true
  audio.currentTime = audio.duration
  await player.playNext()
  assert.equal(audio.currentTime, 0)
  assert.equal(audio.playCount, 3)
  assert.equal(requests, 1)
  assert.deepEqual(instances, [
    { trackId: 'A', id: 1, natural: false },
    { trackId: 'A', id: 2, natural: true },
    { trackId: 'A', id: 3, natural: false }
  ])
})

test('previous restarts the confirmed source in the final ten seconds across modes and pause states', async t => {
  for (const mode of ['loop', 'single', 'shuffle']) {
    for (const paused of [false, true]) {
      for (const time of [170, 179.999, 180]) {
        let requests = 0
        const { player, audio, emitted } = createPlayer(t, {
          getSongUrl: async hash => { requests++; return { status: 1, url: `https://example.test/${hash}.mp3` } }
        })
        player.settingsStore.settings.playback.restartOnPreviousNearEnd = true
        player.playlist = ['A', 'B', 'C'].map(song)
        await player.requestSong(player.playlist[1])
        await flush()
        player.playMode = mode
        player.playNextQueue = [player.playlist[2]]
        const lyrics = player.currentLyrics
        const source = audio.src
        const transition = player.trackTransition
        player.duration = 900
        player.currentTime = 0
        player.seekPreviewTime = 1
        audio.currentTime = time
        if (paused) audio.pause()
        const plays = audio.playCount
        const changes = emitted.filter(event => event.name === 'song-changed').length

        assert.equal(await player.playPrevious(), true)

        assert.equal(player.currentSong.hash, 'B', `${mode}/${paused}/${time}`)
        assert.equal(player.currentIndex, 1)
        assert.equal(audio.src, source)
        assert.equal(audio.currentTime, 0)
        assert.equal(player.currentTime, 0)
        assert.equal(audio.paused, false)
        assert.equal(audio.playCount, plays + (paused ? 1 : 0))
        assert.equal(requests, 1)
        assert.equal(player.currentLyrics, lyrics)
        assert.equal(player.isLyricPlaceholder, false)
        assert.equal(player.trackTransition, transition)
        assert.equal(player.playNextQueue[0].hash, 'C')
        assert.equal(emitted.filter(event => event.name === 'song-changed').length, changes)
        assert.ok(emitted.some(event => event.name === 'playback-state-changed'))
      }
    }
  }
})

test('previous navigates normally near the end unless restart is explicitly enabled', async t => {
  for (const enabled of [undefined, false, 'true', 1]) {
    for (const mode of ['loop', 'single', 'shuffle']) {
      for (const paused of [false, true]) {
        const { player, audio } = createPlayer(t, { Math: fixedDraw(0.99) })
        if (enabled !== undefined) player.settingsStore.settings.playback.restartOnPreviousNearEnd = enabled
        player.playlist = ['A', 'B', 'C'].map(song)
        await player.requestSong(player.playlist[1])
        player.playMode = mode
        audio.currentTime = 175
        if (paused) audio.pause()

        await player.playPrevious()

        assert.equal(player.currentSong.hash, 'A', `${enabled}/${mode}/${paused}`)
        assert.equal(player.currentIndex, 0)
        assert.equal(audio.src, 'https://example.test/A.mp3')
        assert.equal(audio.paused, false)
      }
    }
  }
})

test('changing the restart preference takes effect on the next previous action without remounting', async t => {
  let requests = 0
  const { player, audio } = createPlayer(t, {
    getSongUrl: async hash => { requests++; return { status: 1, url: `https://example.test/${hash}.mp3` } }
  })
  player.playlist = ['A', 'B', 'C'].map(song)
  await player.requestSong(player.playlist[1])
  for (const [enabled, expectedHash, expectedRequests] of [
    [false, 'A', 2], [true, 'A', 2], [false, 'C', 3], [true, 'C', 3]
  ]) {
    player.settingsStore.settings.playback.restartOnPreviousNearEnd = enabled
    audio.currentTime = 175
    await player.playPrevious()
    assert.equal(player.currentSong.hash, expectedHash)
    assert.equal(requests, expectedRequests)
    if (enabled) assert.equal(audio.currentTime, 0)
  }
})

test('previous keeps normal navigation outside the real final ten seconds or with unknown duration', async t => {
  for (const [duration, time] of [[180, 169.999], [0, 0], [NaN, 175], [Infinity, 175], [180, NaN], [180, 181]]) {
    const { player, audio } = createPlayer(t)
    player.settingsStore.settings.playback.restartOnPreviousNearEnd = true
    player.playlist = ['A', 'B', 'C'].map(song)
    await player.requestSong(player.playlist[1])
    player.duration = 180
    player.seekPreviewTime = 175
    audio.duration = duration
    audio.currentTime = time
    await player.playPrevious()
    assert.equal(player.currentSong.hash, 'A', `${duration}/${time}`)
  }
})

test('previous on a short track follows the same remaining-time rule and a second press navigates after a normal restart', async t => {
  const { player, audio } = createPlayer(t)
  player.settingsStore.settings.playback.restartOnPreviousNearEnd = true
  player.playlist = ['A', 'B'].map(song)
  await player.requestSong(player.playlist[1])
  audio.duration = 8
  audio.currentTime = 2
  await player.playPrevious()
  assert.equal(player.currentSong.hash, 'B')
  assert.equal(audio.currentTime, 0)
  audio.duration = 180
  audio.currentTime = 175
  await player.playPrevious()
  assert.equal(player.currentSong.hash, 'B')
  await player.playPrevious()
  assert.equal(player.currentSong.hash, 'A')
})

test('restart playback failure and cancellation retain the confirmed track and cannot revive a stopped source', async t => {
  for (const action of ['failure', 'stop', 'selection', 'previous']) {
    const gate = deferred()
    const { player, audio } = createPlayer(t)
    player.settingsStore.settings.playback.restartOnPreviousNearEnd = true
    player.playlist = ['A', 'B', 'C'].map(song)
    await player.requestSong(player.playlist[1])
    audio.currentTime = 175
    audio.pause()
    const play = audio.play.bind(audio)
    audio.play = () => audio.src.endsWith('/B.mp3') ? gate.promise.then(play) : play()
    const restart = player.playPrevious()
    assert.equal(audio.currentTime, 0)
    if (action === 'failure') gate.reject(new Error('Audio device unavailable'))
    else if (action === 'stop') player.stopPlayback()
    else if (action === 'selection') player.requestSong(player.playlist[2])
    else player.playPrevious()
    await restart
    await flush()
    if (action === 'failure') {
      assert.equal(player.currentSong.hash, 'B')
      assert.equal(audio.paused, true)
    } else {
      gate.resolve()
      await flush()
      if (action === 'stop') {
        assert.equal(player.currentSong, null)
        assert.equal(audio.src, '')
        assert.equal(audio.paused, true)
      } else {
        assert.equal(player.currentSong.hash, action === 'selection' ? 'C' : 'A')
      }
    }
    assert.equal(player.isLoadingSong, false)
    assert.equal(player.pendingTimers.size, 0)
  }
})

test('a previous request during another song load navigates from that target without restarting the old final seconds', async t => {
  const waiting = deferred()
  const { player, audio } = createPlayer(t, {
    getSongUrl: hash => hash === 'B' ? waiting.promise : Promise.resolve({ status: 1, url: `https://example.test/${hash}.mp3` })
  })
  player.settingsStore.settings.playback.restartOnPreviousNearEnd = true
  player.playlist = ['A', 'B', 'C'].map(song)
  await player.requestSong(player.playlist[0])
  audio.currentTime = 175
  const loading = player.requestSong(player.playlist[1])
  await player.playPrevious()
  await loading
  await flush()
  assert.equal(player.currentSong.hash, 'A')
  assert.equal(audio.currentTime, 175)
  assert.equal(player.isLoadingSong, false)
  waiting.resolve({ status: 1, url: 'https://example.test/B.mp3' })
  await flush()
  assert.equal(audio.currentTime, 175)
})

test('an old ended event cannot advance a restarted source while its asynchronous seek completes or afterward', async t => {
  for (const mode of ['loop', 'single', 'shuffle']) {
    let requests = 0
    const { player, audio } = createPlayer(t, {
      getSongUrl: async hash => { requests++; return { status: 1, url: `https://example.test/${hash}.mp3` } }
    })
    player.settingsStore.settings.playback.restartOnPreviousNearEnd = true
    player.playlist = ['A', 'B', 'C'].map(song)
    await player.requestSong(player.playlist[0])
    player.playMode = mode
    let position = 180
    Object.defineProperty(audio, 'currentTime', {
      get: () => position,
      set(value) { position = value; audio.ended = false; audio.seeking = true }
    })
    audio.ended = true
    audio.paused = true
    const restart = player.playPrevious()
    assert.equal(audio.currentTime, 0)
    assert.equal(audio.seeking, true)
    player.handleEnded()
    await restart
    audio.seeking = false
    player.handleSeeked()
    player.handleEnded()
    await flush()
    assert.equal(player.currentSong.hash, 'A', mode)
    assert.equal(audio.currentTime, 0)
    assert.equal(requests, 1)
    assert.equal(audio.playCount, 2)
  }
})

test('only genuinely ended audio outside a seek continues through normal automatic playback', async t => {
  for (const mode of ['loop', 'single', 'shuffle']) {
    const { player, audio } = createPlayer(t, { Math: fixedDraw(0.99) })
    player.playlist = ['A', 'B', 'C'].map(song)
    await player.requestSong(player.playlist[0])
    player.playMode = mode
    audio.currentTime = audio.duration
    audio.paused = true
    audio.ended = true
    audio.seeking = true
    player.handleEnded()
    await flush()
    assert.equal(player.currentSong.hash, 'A', mode)
    audio.seeking = false
    player.handleEnded()
    await flush()
    assert.equal(player.currentSong.hash, mode === 'single' ? 'A' : mode === 'shuffle' ? 'C' : 'B', mode)
    if (mode === 'single') assert.equal(audio.currentTime, 0)
    else assert.equal(player.trackTransition, 'auto')
  }
})

test('player song search closes overlays and emits the original song without changing playback', async t => {
  const { player, audio, emitted } = createPlayer(t)
  player.playlist = ['A', 'B'].map(song)
  await player.requestSong(player.playlist[0])
  player.showLyricView = true
  player.showPlaylist = true
  audio.currentTime = 45
  const source = audio.src
  player.searchSong(player.playlist[1])
  assert.equal(player.showLyricView, false)
  assert.equal(player.showPlaylist, false)
  assert.equal(player.currentSong.hash, 'A')
  assert.equal(audio.src, source)
  assert.equal(audio.currentTime, 45)
  assert.equal(audio.paused, false)
  assert.equal(emitted.find(event => event.name === 'search').value, player.playlist[1])
})

for (const paused of [false, true]) {
  test(`artist navigation closes overlays and preserves ${paused ? 'paused' : 'playing'} audio and queue`, async t => {
    const { player, audio } = createPlayer(t)
    player.playlist = ['A', 'B'].map(song)
    await player.requestSong(player.playlist[0])
    if (paused) audio.pause()
    player.showLyricView = true
    player.pendingLyricView = true
    player.showPlaylist = true
    audio.currentTime = 45
    const queue = player.playlist
    const source = audio.src
    const count = audio.playCount
    const target = { id: 22, name: 'Second artist' }
    const navigations = []
    player.$emit = (...args) => navigations.push(args)
    const requestId = player.lyricViewRequestId
    player.openArtist(target)
    assert.equal(player.showLyricView, false)
    assert.equal(player.pendingLyricView, false)
    assert.equal(player.showPlaylist, false)
    assert.ok(player.lyricViewRequestId > requestId)
    assert.equal(player.currentSong.hash, 'A')
    assert.equal(player.playlist, queue)
    assert.equal(audio.src, source)
    assert.equal(audio.currentTime, 45)
    assert.equal(audio.paused, paused)
    assert.equal(audio.playCount, count)
    assert.deepEqual(navigations, [['navigate', 'artist', target]])
  })
}

test('only a successful real lyric response makes lyrics interactive and stale responses cannot replace defaults', async t => {
  const waiting = deferred()
  const { player } = createPlayer(t, { getLyric: hash => hash === 'A' ? waiting.promise : Promise.resolve({ status: 0 }) })
  assert.equal(player.isLyricPlaceholder, true)
  player.playlist = ['A', 'B'].map(song)
  await player.requestSong(player.playlist[0])
  assert.equal(player.isLyricPlaceholder, true)
  await player.requestSong(player.playlist[1])
  await flush()
  assert.equal(player.isLyricPlaceholder, true)
  waiting.resolve({ status: 1, decodeContent: '[00:01.00]Old real lyric' })
  await flush()
  assert.equal(player.isLyricPlaceholder, true)
  assert.match(player.currentLyrics, /无法获取歌词/)
  player.stopPlayback()
  assert.equal(player.isLyricPlaceholder, true)
})

test('deleting a queued song replaces the parent queue and removes next-track state', async t => {
  const { player } = createPlayer(t)
  const original = ['A', 'B', 'C'].map(song)
  player.playlist = original
  player.currentSong = original[0]
  player.playNextQueue = [original[1]]
  await player.handleRemoveSong(1)
  assert.equal(original.length, 3)
  assert.deepEqual(Array.from(player.playlist, item => item.hash), ['A', 'C'])
  assert.equal(player.playNextQueue.length, 0)
  await player.playNext()
  assert.equal(player.currentSong.hash, 'C')
})

test('deleting the current last queue item falls back to index zero', async t => {
  const { player } = createPlayer(t)
  player.playlist = ['A', 'B', 'C'].map(song)
  await player.loadSong(player.playlist[2])
  await player.handleRemoveSong(2)
  assert.equal(player.currentSong.hash, 'A')
  assert.equal(player.currentIndex, 0)
})

test('deleting the only song stops playback and clears pending next-track state', async t => {
  const { player, audio } = createPlayer(t)
  player.playlist = [song('A')]
  await player.loadSong(player.playlist[0])
  player.playNextQueue = [song('B')]
  await player.handleRemoveSong(0)
  assert.equal(player.playlist.length, 0)
  assert.equal(player.currentSong, null)
  assert.equal(player.isPlaying, false)
  assert.equal(audio.src, '')
  assert.equal(player.playNextQueue.length, 0)
})

test('out-of-range queue deletion does not remove an unrelated song', async t => {
  const { player, emitted } = createPlayer(t)
  player.playlist = [song('A'), song('B')]
  for (const index of [-1, 2, 0.5, NaN]) await player.handleRemoveSong(index)
  assert.equal(player.playlist.length, 2)
  assert.equal(emitted.length, 0)
})

test('clear invalidates an outstanding load before it can restart playback', async t => {
  const pendingUrl = deferred()
  const { player, audio } = createPlayer(t, { getSongUrl: () => pendingUrl.promise })
  player.playlist = [song('A')]
  const loading = player.requestSong(player.playlist[0])
  player.handleClearPlaylist()
  pendingUrl.resolve({ status: 1, url: 'https://example.test/A.mp3' })
  await loading
  assert.equal(player.currentSong, null)
  assert.equal(audio.playCount, 0)
})

test('volume adjustment keeps mute UI and the audio element consistent', t => {
  const { player, audio } = createPlayer(t)
  player.toggleMute()
  player.volume = 50
  player.handleVolumeChange()
  assert.equal(player.isMuted, false)
  assert.equal(audio.muted, false)
  player.volume = 0
  player.handleVolumeChange()
  assert.equal(player.isMuted, true)
  assert.equal(audio.muted, true)
})

test('numeric volume input updates the audio and storage while zero-volume unmute restores the last audible level', t => {
  const stored = new Map()
  const { player, audio } = createPlayer(t, {
    localStorage: { getItem: key => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, String(value)) }
  })
  player.handleVolumeChange(37)
  assert.equal(player.volume, 37)
  assert.equal(audio.volume, .37)
  assert.equal(audio.muted, false)
  assert.equal(stored.get('player_volume'), '37')
  player.handleVolumeChange(0)
  assert.equal(audio.volume, 0)
  assert.equal(audio.muted, true)
  player.toggleMute()
  assert.equal(player.volume, 37)
  assert.equal(audio.volume, .37)
  assert.equal(audio.muted, false)
  assert.equal(stored.get('player_volume'), '37')
  player.toggleMute()
  assert.equal(audio.muted, true)
  assert.equal(player.volume, 37)
  player.toggleMute()
  assert.equal(audio.muted, false)
  assert.equal(audio.volume, .37)
})

test('volume drags update direct sound immediately without requesting a full playback checkpoint', t => {
  const { player, audio, emitted } = createPlayer(t)
  for (let volume = 0; volume <= 100; volume++) {
    player.handleVolumeChange(volume)
    assert.equal(audio.volume, volume / 100)
  }
  assert.equal(emitted.filter(event => event.name === 'playback-state-changed').length, 0)
})

test('the optional volume curve maps only output gain, including restore, mute and linear fades', async t => {
  const stored = new Map()
  const { player, audio, component } = createPlayer(t, {
    localStorage: { getItem: key => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, String(value)) }
  })
  const options = player.settingsStore.settings.playback
  options.volumeCurveEnabled = true
  await player.loadSong(song('A'), 'select', { restoreState: { songHash: 'A', volume: 40, isPlaying: false } })
  const gainAt40 = 0.24029070327243687
  assert.ok(Math.abs(audio.volume - gainAt40) < 1e-10)
  assert.equal(player.getPlaybackSnapshot().playbackState.volume, 40)
  let previous = -1
  for (let x = 0; x <= 100; x++) {
    player.handleVolumeChange(x)
    const y = audio.volume * 100
    assert.ok(Math.abs((x + 82.287565553) ** 2 + (y - 182.287565553) ** 2 - 40000) < 1e-6)
    assert.ok(y > previous && y <= x)
    if (x === 0 || x === 100) assert.equal(y, x)
    if (x === 50) assert.ok(Math.abs(y - 32.287565553) < 1e-8)
    previous = y
    assert.equal(audio.muted, x === 0)
    assert.equal(player.volume, x)
    assert.equal(stored.get('player_volume'), String(x))
  }
  player.handleVolumeChange(40)
  player.handleVolumeChange(0)
  player.toggleMute()
  assert.ok(Math.abs(audio.volume - gainAt40) < 1e-10)
  player.playbackGain = 0.5
  player.setDeckGain(player.getActiveAudio(), 0.25)
  assert.ok(Math.abs(audio.volume - gainAt40 * 0.5 * 0.25) < 1e-10)
  player.toggleMute()
  options.volumeCurveEnabled = false
  component.watch['settingsStore.settings.playback.volumeCurveEnabled'].call(player)
  assert.equal(audio.muted, true)
  assert.equal(audio.volume, 0.2)
  assert.equal(player.getPlaybackSnapshot().playbackState.volume, 40)
})

test('effects apply the curve once after mixing and react to the setting without changing volume', async t => {
  const boundary = effectsBoundary()
  const { player, component } = createPlayer(t, boundary.overrides)
  player.settingsStore.settings.playback.volumeCurveEnabled = true
  player.handleVolumeChange(40)
  await player.loadSong(song('A'))
  const master = () => boundary.calls.filter(call => call[0] === 'master').at(-1)
  assert.ok(Math.abs(master()[1] - 0.24029070327243687) < 1e-10)
  assert.equal(master()[2], false)
  assert.equal(player.getActiveAudio().volume, 1)
  player.toggleMute()
  assert.ok(Math.abs(master()[1] - 0.24029070327243687) < 1e-10)
  assert.equal(master()[2], true)
  player.settingsStore.settings.playback.volumeCurveEnabled = false
  component.watch['settingsStore.settings.playback.volumeCurveEnabled'].call(player)
  assert.deepEqual(master(), ['master', 0.4, true])
  assert.equal(player.getActiveAudio().volume, 1)
  player.toggleMute()
  assert.deepEqual(master(), ['master', 0.4, false])
})

test('volume commits clamp finite inputs and ignore invalid or disposed updates', t => {
  const { player, audio, component } = createPlayer(t)
  player.handleVolumeChange(150)
  assert.equal(player.volume, 100)
  assert.equal(audio.volume, 1)
  for (const value of [NaN, Infinity, -Infinity, 'not-a-number', '', ' ', null]) {
    player.handleVolumeChange(value)
    assert.equal(player.volume, 100)
    assert.equal(audio.volume, 1)
  }
  player.handleVolumeChange(-20)
  assert.equal(player.volume, 0)
  assert.equal(audio.volume, 0)
  assert.equal(audio.muted, true)
  component.beforeUnmount.call(player)
  player.handleVolumeChange(65)
  assert.equal(audio.volume, 0)
})

test('island volume commands and local changes share the mounted player, mute memory and volume snapshots', async t => {
  const states = [], saved = []
  let control
  const { getPlayer, sandbox } = mountPlayer(t, [song('A')], {
    localStorage: {
      getItem: key => key === 'player_volume' ? '54' : null,
      setItem(key, value) { if (key === 'player_volume') saved.push(value) }
    }
  })
  sandbox.window.electronAPI = {
    updateVolume: (volume, muted) => states.push([volume, muted]),
    onPlayerControl(handler) { control = handler; return () => { control = null } }
  }
  await flush()
  const player = getPlayer()
  assert.deepEqual(states.at(-1), [54, false])
  control('toggle-mute')
  await nextTick()
  assert.equal(player.getActiveAudio().muted, true)
  assert.deepEqual(states.at(-1), [54, true])
  control('set-volume', 28)
  await nextTick()
  assert.deepEqual(states.at(-1), [28, false])
  assert.equal(player.getActiveAudio().muted, false)
  assert.equal(saved.at(-1), 28)
  control('set-volume', 0)
  await nextTick()
  assert.deepEqual(states.at(-1), [0, true])
  control('toggle-mute')
  await nextTick()
  assert.deepEqual(states.at(-1), [28, false])
  player.handleVolumeChange(92)
  await nextTick()
  assert.deepEqual(states.at(-1), [92, false])
})

/** Inspect the real templates, including the children of Vue transitions and teleports. */
function renderTemplate(file, context) {
  const { compile } = require('@vue/compiler-dom')
  const vue = require('vue')
  const template = fs.readFileSync(path.join(playerDirectory, file), 'utf8')
    .match(/^<template>([\s\S]*)<\/template>\s*<script/m)[1]
  const render = new Function('Vue', compile(template, { mode: 'function' }).code)({
    ...vue, resolveComponent: name => name, withCtx: value => value
  })
  const visit = vnode => {
    if (Array.isArray(vnode)) return vnode.flatMap(visit)
    if (!vnode || typeof vnode !== 'object') return []
    return [vnode, ...visit(Array.isArray(vnode.children) ? vnode.children : vnode.children?.default?.())]
  }
  return visit(render(context, []))
}

test('hidden player keeps fullscreen lyrics mounted and pauses the quicksand animation independently of audio', t => {
  const { player } = createPlayer(t)
  const { lyric, component } = createLyric(t)
  for (const [name, definition] of Object.entries(component.props)) {
    if (!(name in lyric)) lyric[name] = typeof definition.default === 'function' ? definition.default() : definition.default
  }
  player.playerStyle = 'default'
  player.currentSong = lyric.song = { ...song('A'), cover: 'https://example.test/cover.jpg' }
  player.showLyricView = player.isPlaying = true
  lyric.settingsStore.settings.fullscreenLyrics = { backgroundMotion: 'quicksand' }
  for (const visible of [true, false, true]) {
    player.windowVisible = visible
    const view = renderTemplate('MusicPlayer.vue', player).find(node => node.type === 'LyricView')
    lyric.pauseUpdates = view.props['pause-updates']
    lyric.isPlaying = view.props['is-playing']
    assert.equal(lyric.isPlaying, true)
    assert.equal(lyric.pauseUpdates, !visible)
    const [root] = renderTemplate('LyricView.vue', lyric)
    assert.equal(root.props['data-background-motion'], 'quicksand')
    assert.equal(root.props.class.split(' ').includes('is-playing'), visible)
  }
})

test('production player and lyric templates forward both volume controls to the same audio handler', t => {
  const { player, audio } = createPlayer(t)
  player.playerStyle = 'default'
  player.currentSong = song('A')
  player.showLyricView = true
  let nodes = renderTemplate('MusicPlayer.vue', player)
  const bottom = nodes.find(node => node.type === 'VolumeControl')
  const fullscreen = nodes.find(node => node.type === 'LyricView')
  assert.equal(bottom.props.active, false)
  assert.equal(fullscreen.props.volume, player.volume)
  bottom.props.onChange(23)
  assert.equal(audio.volume, .23)
  fullscreen.props.onChangeVolume(48)
  assert.equal(audio.volume, .48)
  fullscreen.props.onToggleMute()
  assert.equal(audio.muted, true)
  nodes = renderTemplate('MusicPlayer.vue', player)
  assert.equal(nodes.find(node => node.type === 'VolumeControl').props.volume, 48)
  assert.equal(nodes.find(node => node.type === 'LyricView').props['is-muted'], true)

  const { lyric, emitted, component } = createLyric(t)
  for (const [name, definition] of Object.entries(component.props)) {
    if (!(name in lyric)) lyric[name] = typeof definition.default === 'function' ? definition.default() : definition.default
  }
  lyric.volume = 48
  lyric.isMuted = true
  const lyricVolume = renderTemplate('LyricView.vue', lyric).find(node => node.type === 'VolumeControl')
  assert.equal(lyricVolume.props.variant, 'lyric')
  assert.equal(lyricVolume.props.volume, 48)
  assert.equal(lyricVolume.props['is-muted'], true)
  lyricVolume.props.onChange(29)
  lyricVolume.props.onToggleMute()
  assert.deepEqual(emitted.slice(-2), [{ name: 'change-volume', value: 29 }, { name: 'toggle-mute', value: undefined }])
})

test('media actions are idempotent and all callbacks are released on unmount', async t => {
  const { component, player, audio, actions } = createPlayer(t)
  audio.src = 'https://example.test/A.mp3'
  player.initMediaSessionHandlers()
  actions.get('play')()
  actions.get('play')()
  assert.equal(audio.playCount, 1)
  actions.get('pause')()
  actions.get('pause')()
  assert.equal(audio.pauseCount, 1)
  component.beforeUnmount.call(player)
  assert.ok([...actions.values()].every(callback => callback === null))
})

test('unmount clears retry timers and releases the waiting operation', async t => {
  const { component, player } = createPlayer(t)
  const waiting = player.waitForDelay(10000)
  assert.equal(player.pendingTimers.size, 1)
  component.beforeUnmount.call(player)
  assert.equal(await waiting, false)
  assert.equal(player.pendingTimers.size, 0)
})

test('drawer watchers preserve both visibility and song-change scrolling', async () => {
  const { component } = loadComponent('PlaylistDrawer.vue')
  let scrolls = 0
  const drawer = { visible: true, currentSong: song('A'), $nextTick: callback => callback(), scrollToCurrentSong: () => scrolls++ }
  component.watch.visible.handler.call(drawer, true)
  component.watch.currentSong.handler.call(drawer, song('B'))
  assert.equal(scrolls, 2)
})

test('closing lyrics keeps the title bar in lyric mode until the slide finishes', async t => {
  const { player, emitted } = createPlayer(t)
  player.currentSong = song('A')
  player.currentLyrics = '[00:00.00]A'
  await player.showLyrics()
  emitted.length = 0
  player.closeLyrics()
  assert.equal(player.showLyricView, false)
  assert.equal(emitted.length, 0)
  player.handleLyricsHidden()
  assert.deepEqual(emitted, [{ name: 'lyric-view-changed', value: false }])
})

test('an old lyric exit cannot reset the title bar after reopening or unmount', async t => {
  const { component, player, emitted } = createPlayer(t)
  player.currentSong = song('A')
  player.currentLyrics = '[00:00.00]A'
  await player.showLyrics()
  player.closeLyrics()
  await player.showLyrics()
  emitted.length = 0
  player.handleLyricsHidden()
  assert.equal(player.showLyricView, true)
  assert.equal(emitted.length, 0)
  player.closeLyrics()
  component.beforeUnmount.call(player)
  player.handleLyricsHidden()
  assert.equal(emitted.length, 0)
})

test('desktop visibility follows committed fullscreen lyric entrance and completed exit', async t => {
  const { component, player, sandbox } = createPlayer(t)
  const visibility = []
  sandbox.window.electronAPI = { setLyricViewVisible: value => visibility.push(value) }
  player.currentSong = song('A')
  player.currentLyrics = '[00:00.00]A'
  await player.showLyrics()
  assert.deepEqual(visibility, [true])
  player.closeLyrics()
  assert.deepEqual(visibility, [true], 'desktop remains hidden while the fullscreen layer is leaving')
  await player.showLyrics()
  player.handleLyricsHidden()
  assert.deepEqual(visibility, [true, true], 'a retired exit cannot reveal desktop lyrics over the reopened view')
  player.closeLyrics()
  player.handleLyricsHidden()
  assert.equal(visibility.at(-1), false)
  await player.showLyrics()
  component.beforeUnmount.call(player)
  assert.equal(visibility.at(-1), false, 'unmount releases fullscreen suppression even without a transition callback')
})

test('lyric shortcut toggles both a visible view and a deferred opening', async t => {
  const { player } = createPlayer(t)
  player.currentSong = song('A')
  player.currentLyrics = '[00:00.00]Hello'
  await player.toggleLyrics()
  assert.equal(player.showLyricView, true)
  await player.toggleLyrics()
  assert.equal(player.showLyricView, false)
  player.currentLyrics = ''
  const pending = deferred()
  player.loadLyric = () => pending.promise
  const opening = player.toggleLyrics()
  await player.toggleLyrics()
  pending.resolve()
  await opening
  assert.equal(player.showLyricView, false)
  assert.equal(player.pendingLyricView, false)
})

test('closing while lyrics load prevents a late response from reopening the view', async t => {
  const pending = deferred()
  const { player, emitted } = createPlayer(t)
  player.currentSong = song('A')
  player.loadLyric = () => pending.promise
  const opening = player.showLyrics()
  player.closeLyrics()
  pending.resolve()
  await opening
  assert.equal(player.showLyricView, false)
  assert.equal(emitted.length, 0)
})

test('drawer deletion uses object identity despite invalid and identically named items', () => {
  const { component } = loadComponent('PlaylistDrawer.vue')
  const first = { hash: 'A', name: 'same name' }
  const second = { hash: 'B', name: 'same name' }
  const emitted = []
  const drawer = { playlist: [null, first, second], validPlaylist: [first, second], $emit: (...args) => emitted.push(args) }
  drawer.removePlaylistSong = component.methods.removePlaylistSong.bind(drawer)
  component.methods.removeSong.call(drawer, 1)
  component.methods.removeSong.call(drawer, 99)
  assert.deepEqual(emitted, [['remove', 2]])
})

test('lyric mount starts animation updates and unmount releases frames, resize and body scroll', async t => {
  const { component, sandbox, listeners, lyric, frames } = createLyric(t)
  component.mounted.call(lyric)
  assert.equal(frames.callbacks.size, 1)
  assert.equal(sandbox.document.body.style.overflow, 'hidden')
  assert.equal(listeners.get('resize').size, 1)
  lyric.syncPlaybackTime(50, true)
  await flush()
  assert.equal(frames.callbacks.size, 1)
  lyric.handleWindowResize()
  component.beforeUnmount.call(lyric)
  assert.equal(frames.callbacks.size, 0)
  assert.equal(listeners.get('resize').size, 0)
  assert.equal(sandbox.document.body.style.overflow, 'auto')
  assert.equal(lyric.isDisposed, true)
})

test('lyric transition keys distinguish song changes and asynchronous lyric arrival', t => {
  const { lyric } = createLyric(t)
  lyric.lyrics = ''
  assert.equal(lyric.lyricContentKey, 'A:loading')
  lyric.lyrics = '[00:00.00]first'
  assert.equal(lyric.lyricContentKey, 'A:ready')
  lyric.lyrics = '[00:00.00]updated metadata'
  assert.equal(lyric.lyricContentKey, 'A:ready', 'parsing updated lyric data must retain the current layer')
  lyric.song = song('B')
  assert.equal(lyric.lyricContentKey, 'B:ready')
  lyric.lyrics = ''
  assert.equal(lyric.lyricContentKey, 'B:loading')
  lyric.song = null
  assert.equal(lyric.lyricContentKey, 'empty:loading')

  for (const type of ['select', 'previous', 'next', 'auto', 'shuffle']) {
    lyric.trackTransition = type
    assert.equal(lyric.trackTransitionName, `track-${type}`)
  }
  for (const type of [null, undefined, 'unknown', { type: 'click' }]) {
    lyric.trackTransition = type
    assert.equal(lyric.trackTransitionName, 'track-select')
  }
})

test('changing a lyric layer clears the previous track state and positions arriving lyrics at the latest time', async t => {
  const { component, lyric, setLine } = createLyric(t)
  lyric.lyrics = '[00:00.00]old\n[00:10.00]completed\n[00:40.00]next'
  component.watch.lyrics.handler.call(lyric, lyric.lyrics)
  const oldLine = setLine(1, 'completed', 500, 300)
  lyric.syncPlaybackTime(20)
  lyric.currentCharIndex = 4
  lyric.styleCache.set('old', { color: 'red' })
  lyric.lastProgressValues.set('old', 100)
  lyric.scrollingLyricElement = oldLine.innerText
  assert.equal(lyric.isBridgeActive, true)
  assert.equal(lyric.currentLyricIndex, 1)

  lyric.song = song('B')
  lyric.lyrics = ''
  lyric.currentPlayTime = 0
  component.watch.lyrics.handler.call(lyric, lyric.lyrics)
  component.watch.lyricContentKey.call(lyric)
  assert.equal(Object.keys(lyric.lyricLineRefs).length, 0)
  assert.equal(lyric.scrollingLyricElement, null)
  assert.equal(lyric.currentLyricIndex, 0)
  assert.equal(lyric.currentCharIndex, 0)
  assert.equal(lyric.lastPlaybackTime, null)
  assert.equal(lyric.lineTransitionDuration, 0)
  assert.equal(lyric.bridgeInfo, null)
  assert.equal(lyric.isBridgeActive, false)
  assert.equal(lyric.bridgeProgress, 0)
  assert.equal(lyric.styleCache.size, 0)
  assert.equal(lyric.lastProgressValues.size, 0)
  await flush()

  lyric.currentPlayTime = 15
  lyric.lyrics = '[00:00.00]first\n[00:10.00]ABCD\n[00:20.00]next'
  component.watch.lyrics.handler.call(lyric, lyric.lyrics)
  component.watch.lyricContentKey.call(lyric)
  const { characters } = setLine(1, 'ABCD')
  await flush()
  assert.equal(lyric.internalPlayTime, 15)
  assert.equal(lyric.currentLyricIndex, 1)
  assert.equal(lyric.lineTransitionDuration, 0, 'asynchronous lyrics start at their current position')
  assert.equal(lyric.isBridgeActive, false)
  assert.equal(characters[0].style.color, 'var(--lyric-accent)')
  assert.equal(characters[3].style.color, 'var(--lyric-pending)')
})

test('departing lyric refs cannot remove or replace the next song or its ready lyric layer', t => {
  const { component, lyric } = createLyric(t)
  lyric.lyrics = '[00:00.00]old'
  const oldRef = lyric.createLyricLineRef(0, lyric.lyricContentKey)
  const oldElement = { track: 'A' }
  oldRef(oldElement)
  assert.equal(lyric.lyricLineRefs[0], oldElement)

  lyric.song = song('B')
  lyric.lyrics = ''
  component.watch.lyricContentKey.call(lyric)
  const loadingRef = lyric.createLyricLineRef(0, lyric.lyricContentKey)
  const loadingElement = { track: 'B', phase: 'loading' }
  loadingRef(loadingElement)
  oldRef(null)
  oldRef(oldElement)
  assert.equal(lyric.lyricLineRefs[0], loadingElement)

  lyric.lyrics = '[00:00.00]new'
  component.watch.lyricContentKey.call(lyric)
  const readyRef = lyric.createLyricLineRef(0, lyric.lyricContentKey)
  const readyElement = { track: 'B', phase: 'ready' }
  readyRef(readyElement)
  loadingRef(null)
  loadingRef(loadingElement)
  oldRef(null)
  assert.equal(lyric.lyricLineRefs[0], readyElement)
  readyRef(null)
  assert.equal(lyric.lyricLineRefs[0], undefined, 'the active layer can still release its own refs')
  readyRef(readyElement)
  component.beforeUnmount.call(lyric)
  readyRef(readyElement)
  assert.equal(Object.keys(lyric.lyricLineRefs).length, 0, 'late callbacks cannot retain nodes after disposal')
})

test('rapid A to B to A transitions keep the newest A ref when the first A layer finishes leaving', t => {
  const { component, lyric } = createLyric(t)
  lyric.lyrics = '[00:00.00]A'
  const firstARef = lyric.createLyricLineRef(0, lyric.lyricContentKey)
  const firstAElement = { track: 'A', visit: 1 }
  firstARef(firstAElement)
  lyric.song = song('B')
  component.watch.lyricContentKey.call(lyric)
  const bRef = lyric.createLyricLineRef(0, lyric.lyricContentKey)
  bRef({ track: 'B' })

  lyric.song = song('A')
  component.watch.lyricContentKey.call(lyric)
  const newestARef = lyric.createLyricLineRef(0, lyric.lyricContentKey)
  const newestAElement = { track: 'A', visit: 2 }
  newestARef(newestAElement)
  firstARef(null)
  bRef(null)
  assert.equal(lyric.lyricLineRefs[0], newestAElement)
  newestARef(null)
  assert.equal(lyric.lyricLineRefs[0], undefined)
})

test('late cover failures affect only the current track and the image URL still being shown', t => {
  const { lyric } = createLyric(t)
  lyric.song = { ...song('B'), cover: 'https://example.test/{size}/B.jpg' }
  const currentUrl = lyric.coverUrl
  const coverError = (key, source) => ({
    target: { dataset: { trackKey: key }, getAttribute: name => name === 'src' ? source : null }
  })
  lyric.handleCoverError(coverError('A', currentUrl))
  assert.equal(lyric.coverFailed, false, 'departing covers cannot replace the current cover with a fallback')
  lyric.handleCoverError(coverError('B', 'https://example.test/400/old-B.jpg'))
  assert.equal(lyric.coverFailed, false, 'an earlier URL for the same track must be ignored')
  const retired = coverError('B', currentUrl)
  retired.target.closest = () => ({ inert: true })
  lyric.handleCoverError(retired)
  assert.equal(lyric.coverFailed, false, 'returning to the same hash and URL ignores the retired image')
  const disconnected = coverError('B', currentUrl)
  disconnected.target.isConnected = false
  lyric.handleCoverError(disconnected)
  assert.equal(lyric.coverFailed, false, 'a removed image cannot hide the fresh cover')
  lyric.handleCoverError(coverError('B', currentUrl))
  assert.equal(lyric.coverFailed, true)
  assert.equal(lyric.coverUrl, '')
})

test('range input moves lyrics with every preview and commits the audio seek only once on release', t => {
  const { lyric, emitted } = createLyric(t)
  lyric.parsedLyrics = [{ time: 0, text: 'first' }, { time: 20, text: 'second' }, { time: 40, text: 'third' }]
  lyric.currentPlayTime = 10
  lyric.syncPlaybackTime(10)
  for (const value of ['30', '80', '50']) {
    lyric.previewSeek({ target: { value } })
    assert.equal(lyric.internalPlayTime, Number(value))
    assert.equal(lyric.currentLyricIndex, Number(value) >= 40 ? 2 : 1)
  }
  assert.equal(lyric.displayPlayTime, 50)
  assert.equal(emitted.length, 0)
  lyric.commitSeek({ target: { value: '50' } })
  assert.deepEqual(emitted, [{ name: 'seek', value: 50 }])
  assert.equal(lyric.seekPreviewTime, null)
  assert.equal(lyric.internalPlayTime, 50)
  lyric.commitSeek({ target: { value: '80' } })
  assert.equal(emitted.length, 1)
})

test('cancelled range input restores actual progress and never emits a seek', t => {
  const { component, lyric, emitted } = createLyric(t)
  lyric.currentPlayTime = 15
  lyric.syncPlaybackTime(15)
  lyric.previewSeek({ target: { value: '75' } })
  lyric.currentPlayTime = 18
  component.watch.currentPlayTime.call(lyric, 18)
  assert.equal(lyric.internalPlayTime, 75)
  lyric.cancelSeek()
  assert.equal(lyric.displayPlayTime, 18)
  assert.equal(lyric.internalPlayTime, 18)
  lyric.commitSeek({ target: { value: '75' } })
  assert.equal(emitted.length, 0)
  lyric.previewSeek({ target: { value: '45' } })
  component.watch.visible.call(lyric, false)
  assert.equal(lyric.seekPreviewTime, null)
  assert.equal(emitted.length, 0)
})

test('switching songs cancels lyric previews and ignores input or change while updates are paused', t => {
  const { component, lyric, emitted } = createLyric(t)
  lyric.currentPlayTime = 15
  lyric.syncDisplayedTime()
  lyric.previewSeek({ target: { value: '75' } })
  lyric.pauseUpdates = true
  component.watch.pauseUpdates.call(lyric, true)
  assert.equal(lyric.seekPreviewTime, null)
  assert.equal(lyric.internalPlayTime, 15)
  lyric.previewSeek({ target: { value: '90' } })
  lyric.commitSeek({ target: { value: '90' } })
  lyric.seekTo(90)
  assert.equal(lyric.seekPreviewTime, null)
  assert.equal(emitted.length, 0)
})

test('the mounted lyric RAF and real audio time updates cannot overwrite a local drag preview', async t => {
  const { component, lyric, frames, emitted } = createLyric(t)
  lyric.parsedLyrics = [{ time: 0, text: 'first' }, { time: 20, text: 'second' }, { time: 40, text: 'third' }]
  lyric.currentPlayTime = 1
  component.mounted.call(lyric)
  frames.step()
  for (const target of [25, 45, 35]) {
    lyric.previewSeek({ target: { value: String(target) } })
    lyric.currentPlayTime += 1
    component.watch.currentPlayTime.call(lyric, lyric.currentPlayTime)
    await flush()
    frames.step()
    assert.equal(lyric.displayPlayTime, target)
    assert.equal(lyric.internalPlayTime, target)
    assert.equal(lyric.currentLyricIndex, target >= 40 ? 2 : 1)
    assert.equal(frames.callbacks.size, 1)
    assert.match(lyric.getLyricLineStyle(lyric.currentLyricIndex).transition, /transform 0\.24s/)
  }
  assert.equal(emitted.length, 0)
})

test('rapid drag previews update bridges, word highlighting and long-line movement before release', t => {
  const { lyric, emitted, setLine } = createLyric(t)
  lyric.parsedLyrics = [
    { time: 0, text: 'first' },
    { time: 10, text: 'EFGH', words: [...'EFGH'].map((word, index) => ({ word, startTime: index, endTime: index + 1 })) },
    { time: 40, text: 'last' }
  ]
  const line = setLine(1, 'EFGH', 500, 300)
  line.characters.forEach((character, index) => {
    Object.assign(character.dataset, { lineStart: '10', start: String(index), end: String(index + 1) })
  })
  lyric.currentPlayTime = 2
  lyric.syncPlaybackTime(2)
  for (const target of [12.5, 20, 42, 1, 12.5]) {
    lyric.previewSeek({ target: { value: String(target) } })
    assert.equal(lyric.internalPlayTime, target)
    assert.equal(lyric.isBridgeActive, target === 20)
    assert.equal(lyric.currentLyricIndex, target >= 40 ? 2 : target >= 10 ? 1 : 0)
    if (target === 12.5) {
      assert.equal(line.innerText.style.transform, 'translateX(-125px)')
      assert.equal(line.characters[0].style.color, 'var(--lyric-accent)')
      assert.equal(line.characters[3].style.color, 'var(--lyric-pending)')
    } else if (target === 20) {
      assert.equal(line.innerText.style.transform, 'translateX(-200px)')
      assert.ok(lyric.getLyricLineStyle(1).opacity >= 0.8)
    } else {
      assert.equal(line.innerText.style.transform, '')
    }
  }
  assert.equal(emitted.length, 0)
})

test('external progress previews survive audio and RAF updates while local dragging keeps priority', t => {
  const { component, lyric, frames, emitted } = createLyric(t)
  lyric.parsedLyrics = [{ time: 0, text: 'first' }, { time: 20, text: 'second' }, { time: 40, text: 'third' }]
  lyric.currentPlayTime = 5
  component.mounted.call(lyric)
  frames.step()
  lyric.previewTime = 25
  component.watch.previewTime.call(lyric, 25)
  assert.equal(lyric.internalPlayTime, 25)
  lyric.currentPlayTime = 8
  component.watch.currentPlayTime.call(lyric, 8)
  frames.step()
  assert.equal(lyric.displayPlayTime, 25)
  assert.equal(lyric.internalPlayTime, 25)
  lyric.previewSeek({ target: { value: '45' } })
  assert.equal(lyric.internalPlayTime, 45)
  lyric.previewTime = 30
  component.watch.previewTime.call(lyric, 30)
  assert.equal(lyric.internalPlayTime, 45)
  lyric.cancelSeek()
  assert.equal(lyric.internalPlayTime, 30)
  lyric.previewTime = null
  component.watch.previewTime.call(lyric, null)
  frames.step()
  assert.equal(lyric.displayPlayTime, 8)
  assert.equal(lyric.internalPlayTime, 8)
  lyric.commitSeek({ target: { value: '45' } })
  assert.equal(emitted.length, 0)
})

test('committing a lyric preview never rolls back through the actual time before its single seek', t => {
  const { lyric, emitted } = createLyric(t)
  lyric.currentPlayTime = 5
  lyric.syncPlaybackTime(5)
  lyric.previewSeek({ target: { value: '50' } })
  const synchronized = []
  const sync = lyric.syncPlaybackTime
  lyric.syncPlaybackTime = (time, isSeek) => { synchronized.push(time); return sync(time, isSeek) }
  lyric.commitSeek({ target: { value: '50' } })
  assert.deepEqual(emitted, [{ name: 'seek', value: 50 }])
  assert.equal(lyric.seekPreviewTime, null)
  assert.equal(lyric.internalPlayTime, 50)
  assert.ok(synchronized.every(time => time === 50), 'commit must not restore the old actual position before seeking')
  lyric.commitSeek({ target: { value: '50' } })
  assert.equal(emitted.length, 1)
})

test('Escape, switching songs and suspended lyric updates cancel pending drag commits', t => {
  const { component, lyric, emitted } = createLyric(t)
  lyric.currentPlayTime = 10
  lyric.previewSeek({ target: { value: '80' } })
  lyric.handleProgressEscape()
  assert.equal(lyric.internalPlayTime, 10)
  lyric.commitSeek({ target: { value: '80' } })
  assert.equal(emitted.length, 0)
  lyric.previewSeek({ target: { value: '60' } })
  component.watch.song.call(lyric, song('B'))
  lyric.commitSeek({ target: { value: '60' } })
  assert.equal(lyric.seekPreviewTime, null)
  assert.equal(emitted.length, 0)
  lyric.previewSeek({ target: { value: '40' } })
  component.watch.pauseUpdates.call(lyric, true)
  lyric.commitSeek({ target: { value: '40' } })
  assert.equal(lyric.seekPreviewTime, null)
  assert.equal(emitted.length, 0)
})

test('lyric seek rejects invalid positions and unknown duration, and clamps valid boundaries', t => {
  const { lyric, emitted } = createLyric(t)
  for (const value of [NaN, Infinity, -Infinity, undefined, null, '20']) lyric.seekTo(value)
  assert.equal(emitted.length, 0)
  lyric.seekTo(-10)
  lyric.seekTo(999)
  assert.deepEqual(emitted.map(event => event.value), [0, 120])
  assert.equal(lyric.internalPlayTime, 120)
  for (const duration of [0, NaN, Infinity]) {
    lyric.duration = duration
    lyric.previewSeek({ target: { value: '50' } })
    lyric.seekTo(50)
  }
  assert.equal(emitted.length, 2)
  assert.equal(lyric.seekPreviewTime, null)
})

test('forward and backward seeks enter or leave instrumental bridges in the same update', t => {
  const { lyric } = createLyric(t)
  lyric.parsedLyrics = [
    { time: 0, text: 'first' }, { time: 10, text: 'second' }, { time: 40, text: 'third' }
  ]
  lyric.syncPlaybackTime(20, true)
  assert.equal(lyric.currentLyricIndex, 1)
  assert.equal(lyric.isBridgeActive, true)
  assert.equal(lyric.bridgeInfo.startLyricIndex, 1)
  assert.ok(lyric.bridgeProgress > 0 && lyric.bridgeProgress < 100)
  lyric.syncPlaybackTime(42, true)
  assert.equal(lyric.currentLyricIndex, 2)
  assert.equal(lyric.isBridgeActive, false)
  lyric.syncPlaybackTime(1, true)
  assert.equal(lyric.currentLyricIndex, 0)
  assert.equal(lyric.isBridgeActive, false)
  assert.equal(lyric.bridgeProgress, 0)
})

test('instrumental bridges preserve the completed lyric above the progress indicator', t => {
  const { lyric, setLine } = createLyric(t)
  lyric.parsedLyrics = [
    { time: 0, text: 'first' }, { time: 10, text: 'completed' }, { time: 40, text: 'next' }
  ]
  setLine(1, 'completed')
  lyric.syncPlaybackTime(12)
  lyric.syncPlaybackTime(20)
  assert.equal(lyric.isBridgeActive, true)
  const previous = lyric.getLyricLineStyle(1)
  const upcoming = lyric.getLyricLineStyle(2)
  assert.ok(previous.opacity >= 0.8, 'the completed lyric must remain readable during the bridge')
  assert.ok(Number(previous.transform.match(/translateY\(([-\d.]+)px\)/)[1]) < 0)
  assert.ok(Number(upcoming.transform.match(/translateY\(([-\d.]+)px\)/)[1]) > 0)
  lyric.syncPlaybackTime(40)
  assert.equal(lyric.isBridgeActive, false)
  assert.match(lyric.getLyricLineStyle(2).transform, /translateY\(0px\)/)
})

test('an opening instrumental leaves the first lyric visible below the bridge indicator', t => {
  const { lyric } = createLyric(t)
  lyric.parsedLyrics = [{ time: 25, text: 'first' }, { time: 30, text: 'second' }]
  lyric.syncPlaybackTime(0)
  assert.equal(lyric.isBridgeActive, true)
  const upcoming = lyric.getLyricLineStyle(0)
  assert.ok(upcoming.opacity > 0)
  assert.ok(Number(upcoming.transform.match(/translateY\(([-\d.]+)px\)/)[1]) > 0)
})

/** Record writes to the mounted meter separately from the public lyric render time. */
function attachBridgeMeter(lyric) {
  const properties = new Map()
  let writes = 0
  let queries = 0
  const meter = {
    style: { setProperty(name, value) { writes++; properties.set(name, Number(value)) } }
  }
  lyric.$refs.bridgeIndicator = {
    querySelector(selector) {
      queries++
      return selector === '.bridge-meter' ? meter : null
    }
  }
  return {
    get progress() { return properties.get('--bridge-progress') },
    get open() { return properties.get('--bridge-open') },
    get writes() { return writes },
    get queries() { return queries }
  }
}

test('bridge animation reads live audio between public progress updates without publishing temporary sources', t => {
  const { player, audio } = createPlayer(t)
  player.currentTime = 20
  audio.currentTime = 20.035
  assert.equal(player.getAnimationPlaybackTime(), 20.035)
  assert.equal(player.currentTime, 20)
  audio.paused = true
  assert.equal(player.getAnimationPlaybackTime(), 20.035)
  for (const key of ['isReplacingQualitySource', 'replacingPlaybackSnapshot', 'isDisposed']) {
    player[key] = key === 'replacingPlaybackSnapshot' ? { time: 20 } : true
    audio.currentTime = 0
    assert.equal(player.getAnimationPlaybackTime(), 20, key)
    player[key] = false
  }
  player.isLoadingSong = true
  audio.currentTime = 23
  assert.equal(player.getAnimationPlaybackTime(), 23, 'candidate loading must not freeze confirmed lyrics')
  player.isLoadingSong = false
  audio.currentTime = NaN
  assert.equal(player.getAnimationPlaybackTime(), 20)
})

test('the bridge meter follows each audio frame while lyric render time stays throttled', t => {
  const { component, lyric, frames } = createLyric(t)
  const meter = attachBridgeMeter(lyric)
  lyric.parsedLyrics = [{ time: 0, text: 'completed' }, { time: 40, text: 'next' }]
  lyric.currentPlayTime = 20
  let audioTime = 20
  lyric.readPlaybackTime = () => audioTime
  component.mounted.call(lyric)
  frames.step()
  const progress = lyric.bridgeProgress
  let previous = meter.progress
  for (let frame = 0; frame < 8; frame++) {
    audioTime += 1 / 60
    frames.step()
    assert.ok(meter.progress > previous)
    assert.ok(Math.abs(meter.progress - (audioTime - 3) / 37) < 0.0001)
    assert.equal(meter.open, 1)
    previous = meter.progress
    assert.equal(lyric.internalPlayTime, 20, 'the full lyric render must retain its public sampled time')
    assert.equal(lyric.bridgeProgress, progress)
  }
  assert.equal(meter.queries, 1, 'the meter must be reused across frames')
  assert.equal(frames.callbacks.size, 1, 'the existing RAF must be the only animation loop')
  const writes = meter.writes
  frames.step()
  assert.equal(meter.writes, writes, 'a stationary audio clock must not repaint the meter')
})

test('direct bridge frames retain local preview priority, cancellation and retired-layer isolation', t => {
  const { component, lyric, frames } = createLyric(t)
  const oldMeter = attachBridgeMeter(lyric)
  lyric.parsedLyrics = [{ time: 0, text: 'completed' }, { time: 40, text: 'next' }]
  lyric.currentPlayTime = 20
  let audioTime = 20.1
  lyric.readPlaybackTime = () => audioTime
  component.mounted.call(lyric)
  frames.step()
  lyric.previewTime = 30
  frames.step()
  const external = oldMeter.progress
  lyric.previewSeek({ target: { value: '35' } })
  const local = oldMeter.progress
  assert.ok(local > external)
  audioTime = 21
  frames.step()
  assert.equal(oldMeter.progress, local)
  lyric.cancelSeek()
  assert.equal(oldMeter.progress, external)
  lyric.previewTime = null
  frames.step()
  assert.ok(oldMeter.progress < external)
  const frozenWrites = oldMeter.writes
  lyric.pauseUpdates = true
  audioTime = 0
  frames.step()
  assert.equal(oldMeter.writes, frozenWrites)
  assert.equal(frames.callbacks.size, 0)
  const nextMeter = attachBridgeMeter(lyric)
  lyric.pauseUpdates = false
  audioTime = 22
  lyric.startUpdateLoop()
  frames.step()
  assert.ok(Math.abs(nextMeter.progress - (22 - 3) / 37) < 0.0001)
  assert.equal(oldMeter.writes, frozenWrites, 'a replaced bridge layer must never receive new writes')
})

test('reduced motion uses public bridge progress and resumes live meter updates when re-enabled', t => {
  const { component, lyric, frames, sandbox } = createLyric(t)
  const media = { matches: true }
  sandbox.window.matchMedia = () => media
  const meter = attachBridgeMeter(lyric)
  lyric.parsedLyrics = [{ time: 0, text: 'completed' }, { time: 40, text: 'next' }]
  lyric.currentPlayTime = 20
  let audioTime = 20.05
  lyric.readPlaybackTime = () => audioTime
  component.mounted.call(lyric)
  frames.step()
  frames.step()
  assert.equal(meter.writes, 0)
  assert.equal(lyric.bridgeRemainingSeconds, 20)
  const initialProgress = lyric.bridgeProgress
  lyric.currentPlayTime = 21
  audioTime = 21.05
  frames.step()
  assert.ok(lyric.bridgeProgress > initialProgress)
  assert.equal(lyric.bridgeIndicatorStyle['--bridge-public-progress'], lyric.bridgeProgress / 100)
  assert.equal(lyric.bridgeRemainingSeconds, 19)
  assert.equal(meter.writes, 0)
  media.matches = false
  frames.step()
  assert.ok(Math.abs(meter.progress - (audioTime - 3) / 37) < 0.0001)
  const writes = meter.writes
  media.matches = true
  audioTime = 22
  frames.step()
  assert.equal(meter.writes, writes)
  media.matches = false
  frames.step()
  assert.ok(meter.writes > writes)
  assert.ok(Math.abs(meter.progress - (audioTime - 3) / 37) < 0.0001)
})

test('the bridge meter stays frozen while paused and resumes from the playback position', t => {
  const { component, lyric, frames } = createLyric(t)
  const meter = attachBridgeMeter(lyric)
  lyric.parsedLyrics = [{ time: 0, text: 'completed' }, { time: 40, text: 'next' }]
  lyric.isPlaying = true
  lyric.currentPlayTime = 20
  component.mounted.call(lyric)
  frames.step()
  const progress = meter.progress
  const writes = meter.writes
  const remaining = lyric.bridgeRemainingSeconds
  lyric.isPlaying = false
  for (let count = 0; count < 4; count++) frames.step()
  assert.equal(meter.progress, progress)
  assert.equal(meter.writes, writes)
  assert.equal(lyric.bridgeRemainingSeconds, remaining)
  lyric.isPlaying = true
  lyric.currentPlayTime = 21
  frames.step()
  assert.ok(meter.progress > progress)
  assert.ok(Math.abs(meter.progress - (21 - 3) / 37) < 0.0001)
  assert.equal(lyric.bridgeRemainingSeconds, remaining - 1)
  assert.equal(frames.callbacks.size, 1, 'choreography must share the existing lyric animation loop')
})

test('the bridge meter and countdown follow previews and cancellation restores playback without seeking', t => {
  const { component, lyric, frames, emitted } = createLyric(t)
  const meter = attachBridgeMeter(lyric)
  lyric.parsedLyrics = [{ time: 0, text: 'completed' }, { time: 40, text: 'next' }]
  lyric.currentPlayTime = 12
  component.mounted.call(lyric)
  frames.step()
  lyric.previewTime = 30
  component.watch.previewTime.call(lyric, 30)
  const external = meter.progress
  assert.equal(lyric.bridgeRemainingSeconds, 10)
  lyric.previewSeek({ target: { value: '39.5' } })
  const local = meter.progress
  assert.ok(local > external)
  assert.equal(lyric.bridgeRemainingSeconds, 1)
  lyric.currentPlayTime = 13
  component.watch.currentPlayTime.call(lyric, 13)
  frames.step()
  assert.equal(meter.progress, local)
  lyric.cancelSeek()
  assert.equal(meter.progress, external)
  lyric.previewTime = null
  component.watch.previewTime.call(lyric, null)
  assert.equal(lyric.internalPlayTime, 13)
  assert.ok(Math.abs(meter.progress - 10 / 37) < 0.0001)
  assert.equal(lyric.bridgeRemainingSeconds, 27)
  assert.equal(lyric.isPlaying, false, 'a paused preview must stay paused')
  assert.deepEqual(emitted, [])
})

test('the bridge meter opens and recedes at the boundaries of intros, interludes and one-second KRC gaps', t => {
  const { lyric } = createLyric(t)
  for (const scenario of [
    { lines: [{ time: 25, text: 'first' }, { time: 30, text: 'second' }], start: 0, end: 25 },
    { lines: [{ time: 0, text: 'completed' }, { time: 40, text: 'next' }], start: 3, end: 40 },
    { lines: [{ time: 0, text: 'long', words: [{ word: 'long', startTime: 0, endTime: 29 }] }, { time: 30, text: 'next' }], start: 29, end: 30 }
  ]) {
    lyric.parsedLyrics = scenario.lines
    lyric.syncPlaybackTime(scenario.start, true)
    assert.equal(lyric.isBridgeActive, true)
    for (const time of [scenario.start - 1, scenario.start]) {
      const opening = lyric.getBridgeMotion(time)
      assert.equal(opening.progress, 0)
      assert.equal(opening.open, 0)
    }
    assert.equal(lyric.bridgeRemainingSeconds, scenario.end - scenario.start)
    lyric.syncPlaybackTime((scenario.start + scenario.end) / 2, true)
    const middle = lyric.getBridgeMotion(lyric.internalPlayTime)
    assert.equal(middle.progress, 0.5)
    assert.equal(middle.open, 1)
    lyric.syncPlaybackTime(scenario.end - 0.01, true)
    const nearEnd = lyric.getBridgeMotion(lyric.internalPlayTime)
    assert.ok(nearEnd.open >= 0 && nearEnd.open < middle.open)
    assert.ok(nearEnd.progress > middle.progress && nearEnd.progress < 1)
    assert.equal(lyric.bridgeRemainingSeconds, 1, 'the visible countdown must not reach zero before the next lyric')
    const after = lyric.getBridgeMotion(scenario.end + 1)
    assert.equal(after.progress, 1, 'a live sample ahead of the public bridge must stop at the end')
    assert.equal(after.open, 0)
    lyric.syncPlaybackTime(scenario.end, true)
    assert.equal(lyric.isBridgeActive, false)
    assert.equal(lyric.bridgeInfo, null)
    assert.equal(lyric.bridgeRemainingSeconds, 0)
  }
})

test('manual lyric browsing moves the bridge anchor without changing meter progress', t => {
  const { lyric, emitted } = createLyric(t)
  lyric.parsedLyrics = [{ time: 0, text: 'completed' }, { time: 40, text: 'next' }, { time: 45, text: 'last' }]
  lyric.syncPlaybackTime(20)
  const progress = lyric.bridgeProgress
  const transform = lyric.bridgeIndicatorStyle.transform
  lyric.beginLyricBrowsing()
  assert.equal(lyric.bridgeIndicatorStyle.transform, transform, 'entering browsing must not jump the bridge')
  lyric.setBrowsePosition(lyric.browsePosition + 0.5)
  assert.notEqual(lyric.bridgeIndicatorStyle.transform, transform)
  assert.equal(lyric.bridgeProgress, progress)
  assert.equal(lyric.bridgeRemainingSeconds, 20)
  assert.deepEqual(emitted, [])
})

test('committing lyric progress scrolls smoothly to the newest target without delaying timing', t => {
  const { lyric, emitted, setLine } = createLyric(t)
  lyric.parsedLyrics = [{ time: 0, text: 'first' }, { time: 10, text: 'ABCD' }, { time: 20, text: 'next' }]
  const { characters } = setLine(1, 'ABCD')
  lyric.currentPlayTime = 1
  lyric.syncPlaybackTime(1)
  lyric.previewSeek({ target: { value: '15' } })
  lyric.commitSeek({ target: { value: '15' } })
  assert.deepEqual(emitted, [{ name: 'seek', value: 15 }])
  assert.equal(lyric.internalPlayTime, 15)
  assert.equal(lyric.currentLyricIndex, 1)
  assert.match(lyric.getLyricLineStyle(1).transition, /transform [\d.]+s/)
  assert.equal(characters[0].style.color, 'var(--lyric-accent)')
  assert.equal(characters[3].style.color, 'var(--lyric-pending)')
})

test('ordinary playback and seek transitions retain their distinct timing without reset frames', async t => {
  const { lyric, frames } = createLyric(t)
  lyric.parsedLyrics = [
    { time: 0, text: 'first' }, { time: 1, text: 'second' },
    { time: 10, text: 'third' }, { time: 20, text: 'fourth' }
  ]
  lyric.syncPlaybackTime(0)
  assert.doesNotMatch(lyric.getLyricLineStyle(0).transition, /transform/)
  lyric.syncPlaybackTime(0.5)
  assert.doesNotMatch(lyric.getLyricLineStyle(0).transition, /transform/)
  lyric.syncPlaybackTime(1)
  assert.match(lyric.getLyricLineStyle(1).transition, /transform 0\.45s/)
  lyric.syncPlaybackTime(12, true)
  assert.match(lyric.getLyricLineStyle(2).transition, /transform 0\.24s/)
  assert.equal(lyric.currentLyricIndex, 2)
  await flush()
  assert.equal(frames.callbacks.size, 0)
  frames.step()
  assert.match(lyric.getLyricLineStyle(2).transition, /transform 0\.24s/)
  lyric.syncPlaybackTime(12.2)
  assert.match(lyric.getLyricLineStyle(2).transition, /transform 0\.24s/)
  for (let time = 13; time <= 20; time += 1) lyric.syncPlaybackTime(time)
  assert.match(lyric.getLyricLineStyle(3).transition, /transform 0\.45s/)
})

test('seek transitions survive parent time echoes and the mounted animation loop until a new layout target', async t => {
  const { component, lyric, frames, emitted } = createLyric(t)
  lyric.parsedLyrics = [{ time: 0, text: 'first' }, { time: 10, text: 'second' }, { time: 20, text: 'third' }]
  lyric.currentPlayTime = 1
  component.mounted.call(lyric)
  frames.step()
  assert.equal(frames.callbacks.size, 1, 'the production RAF loop must be running')
  assert.doesNotMatch(lyric.getLyricLineStyle(0).transition, /transform/)
  lyric.$emit = (name, value) => {
    emitted.push({ name, value })
    if (name === 'seek') {
      lyric.$nextTick(() => {
        lyric.currentPlayTime = value
        component.watch.currentPlayTime.call(lyric, value)
      })
    }
  }
  lyric.previewSeek({ target: { value: '15' } })
  lyric.commitSeek({ target: { value: '15' } })
  assert.equal(lyric.currentLyricIndex, 1)
  assert.match(lyric.getLyricLineStyle(1).transition, /transform 0\.24s/)
  await flush()
  assert.equal(lyric.currentPlayTime, 15)
  assert.match(lyric.getLyricLineStyle(1).transition, /transform 0\.24s/, 'the echoed prop must not replace the seek timing')
  for (let count = 0; count < 4; count += 1) {
    frames.step()
    assert.equal(frames.callbacks.size, 1)
    assert.match(lyric.getLyricLineStyle(1).transition, /transform 0\.24s/)
  }
  for (let time = 16; time <= 20; time += 1) {
    lyric.currentPlayTime = time
    component.watch.currentPlayTime.call(lyric, time)
    frames.step()
  }
  assert.equal(lyric.currentLyricIndex, 2)
  assert.match(lyric.getLyricLineStyle(2).transition, /transform 0\.45s/)
})

test('ordinary bridge layout changes use normal timing while seeks retain their shorter timing', t => {
  const { lyric } = createLyric(t)
  lyric.parsedLyrics = [{ time: 0, text: 'first' }, { time: 10, text: 'completed' }, { time: 40, text: 'next' }]
  lyric.syncPlaybackTime(12)
  lyric.syncPlaybackTime(12.5)
  assert.equal(lyric.lineTransitionDuration, 0)
  lyric.syncPlaybackTime(13)
  assert.equal(lyric.isBridgeActive, true)
  assert.equal(lyric.currentLyricIndex, 1)
  assert.equal(lyric.lineTransitionDuration, 0.45, 'entering a bridge moves the previous line even if its index is unchanged')
  lyric.seekTo(20)
  lyric.syncPlaybackTime(20)
  assert.equal(lyric.lineTransitionDuration, 0.24)
  lyric.syncPlaybackTime(39.5)
  lyric.syncPlaybackTime(40)
  assert.equal(lyric.isBridgeActive, false)
  assert.equal(lyric.lineTransitionDuration, 0.45)
})

test('rapid consecutive seeks retarget the newest line and cannot schedule stale resets after unmount', async t => {
  const { component, lyric, frames, emitted } = createLyric(t)
  lyric.parsedLyrics = [
    { time: 0, text: 'first' }, { time: 10, text: 'second' }, { time: 40, text: 'third' }
  ]
  lyric.syncPlaybackTime(0)
  lyric.seekTo(50)
  lyric.seekTo(5)
  await flush()
  assert.equal(frames.callbacks.size, 0)
  frames.step()
  assert.equal(lyric.currentLyricIndex, 0)
  assert.match(lyric.getLyricLineStyle(0).transition, /transform 0\.24s/)
  assert.match(lyric.getLyricLineStyle(0).transform, /translateY\(0px\)/)

  lyric.seekTo(42)
  await flush()
  assert.equal(frames.callbacks.size, 0)
  frames.step()
  assert.match(lyric.getLyricLineStyle(2).transition, /transform 0\.24s/)
  assert.equal(lyric.currentLyricIndex, 2)
  assert.match(lyric.getLyricLineStyle(2).transform, /translateY\(0px\)/)

  lyric.seekTo(10)
  const emittedBeforeUnmount = emitted.length
  component.beforeUnmount.call(lyric)
  await flush()
  frames.step()
  lyric.seekTo(20)
  lyric.onWindowResize()
  assert.equal(frames.callbacks.size, 0)
  assert.equal(emitted.length, emittedBeforeUnmount)
  assert.equal(lyric.internalPlayTime, 10)
})

test('distant lyrics retain a bounded offscreen position so seeking into them can animate', t => {
  const { lyric } = createLyric(t)
  lyric.parsedLyrics = Array.from({ length: 20 }, (_, index) => ({ time: index * 5, text: `line ${index}` }))
  lyric.syncPlaybackTime(0)
  const hidden = lyric.getLyricLineStyle(15)
  assert.equal(hidden.visibility, 'hidden')
  assert.notEqual(hidden.display, 'none')
  const offset = Number(hidden.transform.match(/translateY\(([-\d.]+)px\)/)[1])
  assert.equal(offset, 9 * lyric.lyricLineHeight)
  lyric.seekTo(76)
  const current = lyric.getLyricLineStyle(15)
  assert.equal(current.visibility, 'visible')
  assert.match(current.transform, /translateY\(0px\)/)
  assert.match(current.transition, /transform 0\.24s/)
})

test('main player drag previews drive lyrics while actual time and RAF advance, then seek only once', t => {
  const playerFrames = createFrameClock()
  const { player, audio } = createPlayer(t, {
    requestAnimationFrame: callback => playerFrames.request(callback),
    cancelAnimationFrame: id => playerFrames.cancel(id)
  })
  const { component, lyric, frames } = createLyric(t)
  let actualTime = 1
  let audioSeeks = 0
  Object.defineProperty(audio, 'currentTime', {
    get: () => actualTime,
    set: value => { actualTime = value; audioSeeks++ }
  })
  audio.src = 'https://example.test/A.mp3'
  audioSeeks = 0
  player.$el = {}
  player.duration = audio.duration = 120
  player.currentTime = 1
  lyric.parsedLyrics = [{ time: 0, text: 'first' }, { time: 10, text: 'second' }, { time: 20, text: 'third' }]
  lyric.currentPlayTime = 1
  component.mounted.call(lyric)
  frames.step()
  const passPlayerTimesToLyrics = () => {
    const previousPreview = lyric.previewTime
    const previousTime = lyric.currentPlayTime
    lyric.previewTime = player.seekPreviewTime
    lyric.currentPlayTime = player.currentTime
    if (lyric.previewTime !== previousPreview) component.watch.previewTime.call(lyric, lyric.previewTime)
    if (lyric.currentPlayTime !== previousTime) component.watch.currentPlayTime.call(lyric, lyric.currentPlayTime)
  }
  for (const target of [15, 25, 5, 15]) {
    player.handleProgressDrag({ target: { value: String(target) } })
    passPlayerTimesToLyrics()
    assert.equal(player.displayPlayTime, target)
    assert.equal(lyric.internalPlayTime, target)
    assert.equal(lyric.currentLyricIndex, target >= 20 ? 2 : target >= 10 ? 1 : 0)
  }
  actualTime = 2
  player.handleTimeUpdate()
  passPlayerTimesToLyrics()
  assert.equal(player.currentTime, 2)
  assert.equal(player.displayPlayTime, 15)
  assert.equal(lyric.internalPlayTime, 15)
  player.startTimeUpdate()
  actualTime = 3
  playerFrames.step()
  passPlayerTimesToLyrics()
  frames.step()
  assert.equal(player.currentTime, 3)
  assert.equal(player.seekPreviewTime, 15)
  assert.equal(player.displayPlayTime, 15)
  assert.equal(lyric.internalPlayTime, 15)
  assert.equal(audioSeeks, 0)
  player.handleProgressChange({ target: { value: '15' } })
  passPlayerTimesToLyrics()
  assert.equal(player.isDragging, false)
  assert.equal(player.seekPreviewTime, null)
  assert.equal(audio.currentTime, 15)
  assert.equal(lyric.internalPlayTime, 15)
  assert.equal(lyric.currentLyricIndex, 1)
  assert.match(lyric.getLyricLineStyle(1).transition, /transform 0\.24s/)
  player.handleProgressChange({ target: { value: '100' } })
  assert.equal(audioSeeks, 1)
  assert.equal(audio.currentTime, 15)
})

test('cancelling a main player preview restores the latest audio time and ignores late or old-song changes', async t => {
  const { player, audio } = createPlayer(t)
  let actualTime = 1
  let audioSeeks = 0
  Object.defineProperty(audio, 'currentTime', {
    get: () => actualTime,
    set: value => { actualTime = value; audioSeeks++ }
  })
  audio.src = 'https://example.test/A.mp3'
  audioSeeks = 0
  player.duration = audio.duration = 120
  player.currentSong = song('A')
  player.currentTime = 1
  player.handleProgressDrag({ target: { value: '80' } })
  actualTime = 9
  player.cancelProgressDrag()
  assert.equal(player.currentTime, 9)
  assert.equal(player.displayPlayTime, 9)
  assert.equal(player.seekPreviewTime, null)
  assert.equal(player.isDragging, false)
  player.handleProgressChange({ target: { value: '80' } })
  assert.equal(audio.currentTime, 9)
  assert.equal(audioSeeks, 0)

  player.handleProgressDrag({ target: { value: '60' } })
  player.isComponentReady = false
  await player.requestSong(song('B'))
  assert.equal(player.seekPreviewTime, null)
  assert.equal(player.isDragging, false)
  player.handleProgressChange({ target: { value: '60' } })
  assert.equal(audio.currentTime, 9)
  assert.equal(audioSeeks, 0)
})

test('main progress previews clamp valid boundaries, reject invalid durations and clear when playback stops', t => {
  const { player, audio } = createPlayer(t)
  audio.src = 'https://example.test/A.mp3'
  player.duration = 120
  player.handleProgressDrag({ target: { value: '999' } })
  assert.equal(player.displayPlayTime, 120)
  player.handleProgressDrag({ target: { value: '-5' } })
  assert.equal(player.displayPlayTime, 0)
  player.cancelProgressDrag()
  for (const duration of [0, NaN, Infinity]) {
    player.duration = duration
    player.handleProgressDrag({ target: { value: '50' } })
    assert.equal(player.seekPreviewTime, null)
    assert.equal(player.isDragging, false)
  }
  player.duration = 120
  player.handleProgressDrag({ target: { value: '50' } })
  player.closeLyrics()
  assert.equal(player.seekPreviewTime, null)
  assert.equal(player.isDragging, false)
  player.handleProgressDrag({ target: { value: '50' } })
  player.stopPlayback()
  assert.equal(player.seekPreviewTime, null)
  assert.equal(player.isDragging, false)
  player.handleProgressChange({ target: { value: '50' } })
  assert.equal(audio.src, '')
  assert.equal(audio.currentTime, 0)
})

test('the final LRC line highlights progressively through the remaining song duration', t => {
  const { lyric, setLine } = createLyric(t)
  lyric.duration = 30
  lyric.parsedLyrics = [{ time: 0, text: 'first' }, { time: 10, text: 'ABCD' }]
  const { characters } = setLine(1, 'ABCD')
  lyric.syncPlaybackTime(20)
  assert.equal(lyric.currentLyricIndex, 1)
  assert.equal(characters[0].style.color, 'var(--lyric-accent)')
  assert.equal(characters[3].style.color, 'var(--lyric-pending)')
  lyric.syncPlaybackTime(30)
  assert.ok(characters.every(character => character.style.color === 'var(--lyric-accent)'))
})

test('fullscreen KRC divides each word into graphemes without breaking emoji or spaces', t => {
  const { lyric } = createLyric(t)
  const line = { time: 2, text: '你 好👨‍👩‍👧‍👦e\u0301', words: [
    { word: '你 好', startTime: 0, endTime: 3 },
    { word: '👨‍👩‍👧‍👦e\u0301', startTime: 4, endTime: 6 }
  ] }
  const letters = lyric.getLyricCharacters(line)
  assert.deepEqual(Array.from(letters, letter => letter.text), ['你', ' ', '好', '👨‍👩‍👧‍👦', 'e\u0301'])
  assert.deepEqual(Array.from(letters, letter => [letter.start, letter.end]), [[0, 1], [1, 2], [2, 3], [4, 5], [5, 6]])
  assert.equal(lyric.getLyricCharacters(line), letters)
  assert.deepEqual(Array.from(lyric.parseKrcWords('👨‍👩‍👧‍👦e\u0301'), word => word.word), ['👨‍👩‍👧‍👦', 'e\u0301'])
})

test('fullscreen fills each KRC grapheme from left to right and resets partial fills on seeks', t => {
  const { lyric, setLine } = createLyric(t)
  const line = { time: 0, text: '甲乙', words: [{ word: '甲乙', startTime: 0, endTime: 2 }] }
  lyric.parsedLyrics = [line, { time: 3, text: '后句' }]
  const { characters } = setLine(0, '甲乙')
  lyric.getLyricCharacters(line).forEach((letter, index) => {
    Object.assign(characters[index].dataset, { start: String(letter.start), end: String(letter.end) })
  })
  lyric.syncPlaybackTime(0.5)
  assert.equal(characters[0].style['--fill-progress'], '50%')
  assert.equal(characters[0].dataset.fillState, 'singing')
  assert.equal(characters[1].style['--fill-progress'], '0%')
  lyric.syncPlaybackTime(1.5)
  assert.equal(characters[0].style['--fill-progress'], '100%')
  assert.equal(characters[1].style['--fill-progress'], '50%')
  lyric.syncPlaybackTime(0, true)
  assert.ok(characters.every(character => character.style['--fill-progress'] === '0%' && character.dataset.fillState === ''))
  assert.ok(characters.every(character => !character.style.transform && !character.style.fontWeight))
})

test('same-track lyric replacement refreshes cached characters after Vue patches the ready layer', async t => {
  const { lyric, component, setLine } = createLyric(t)
  lyric.parsedLyrics = [{ time: 0, text: '旧句' }, { time: 4, text: '后句' }]
  setLine(0, '旧句')
  lyric.currentPlayTime = 1.5
  lyric.syncDisplayedTime()
  lyric.parsedLyrics = [{ time: 0, text: '新的四字' }, { time: 4, text: '后句' }]
  component.watch.parsedLyrics.call(lyric)
  lyric.syncDisplayedTime() // pre-patch watcher still sees the old two DOM nodes
  const { characters } = setLine(0, '新的四字')
  await flush()
  assert.deepEqual(characters.map(character => character.style['--fill-progress']), ['100%', '50%', '0%', '0%'])
})

test('fullscreen visual frames sample audio between public updates without reactive time or layout reads', t => {
  const { lyric, frames, setLine } = createLyric(t)
  lyric.parsedLyrics = [{ time: 0, text: '甲乙' }, { time: 2, text: '后句' }]
  const { characters, innerText, viewport } = setLine(0, '甲乙', 500, 300)
  let measurements = 0
  Object.defineProperty(innerText, 'scrollWidth', { get() { measurements++; return 500 } })
  Object.defineProperty(viewport, 'clientWidth', { get() { measurements++; return 300 } })
  let audioTime = 0.1
  lyric.readPlaybackTime = () => audioTime
  lyric.currentPlayTime = 0
  lyric.startUpdateLoop()
  frames.step()
  const initialReads = measurements
  assert.equal(characters[0].style['--fill-progress'], '10%')
  audioTime = 0.2
  frames.step()
  assert.equal(characters[0].style['--fill-progress'], '20%')
  assert.equal(lyric.internalPlayTime, 0)
  assert.equal(measurements, initialReads, 'steady frames must reuse measured widths')
  frames.step()
  assert.equal(characters[0].style['--fill-progress'], '20%', 'stationary audio must not drift')
  lyric.previewTime = 1.5
  frames.step()
  assert.equal(characters[1].style['--fill-progress'], '50%', 'preview takes priority over audio')
})

test('long lyrics move only inner text and remain synchronized when paused, seeking and resizing', async t => {
  const { lyric, sandbox, setLine } = createLyric(t)
  lyric.parsedLyrics = [{ time: 0, text: 'long text' }, { time: 10, text: 'next' }]
  const { innerText, viewport, element } = setLine(0, 'long text', 500, 300)
  const outerTransform = element.style.transform
  lyric.syncPlaybackTime(5)
  assert.equal(innerText.style.transform, 'translateX(-100px)')
  assert.equal(element.style.transform, outerTransform)
  lyric.isPlaying = false
  lyric.syncPlaybackTime(5)
  assert.equal(innerText.style.transform, 'translateX(-100px)')
  lyric.seekTo(2)
  assert.equal(innerText.style.transform, 'translateX(-40px)')
  viewport.clientWidth = 100
  sandbox.window.innerWidth = 640
  sandbox.window.innerHeight = 480
  lyric.onWindowResize()
  await flush()
  assert.equal(innerText.style.transform, 'translateX(-80px)')
  assert.equal(lyric.viewportWidth, 640)
  assert.equal(lyric.viewportHeight, 480)
  assert.equal(element.style.transform, outerTransform)
})

test('short text does not drift and changing lines clears the previous inner translation', t => {
  const { lyric, setLine } = createLyric(t)
  lyric.parsedLyrics = [{ time: 0, text: 'long text' }, { time: 10, text: 'short' }]
  const previous = setLine(0, 'long text', 500, 300)
  const current = setLine(1, 'short', 80, 300)
  lyric.syncPlaybackTime(5)
  assert.equal(previous.innerText.style.transform, 'translateX(-100px)')
  lyric.syncPlaybackTime(15)
  assert.equal(previous.innerText.style.transform, '')
  assert.equal(current.innerText.style.transform, 'translateX(0px)')
})

test('KRC long-line movement completes at its final word rather than the following line', t => {
  const { lyric, setLine } = createLyric(t)
  lyric.parsedLyrics = [
    { time: 0, text: 'long text', words: [{ word: 'long text', startTime: 0, endTime: 5 }] },
    { time: 10, text: 'next' }
  ]
  const { innerText } = setLine(0, 'long text', 500, 300)
  lyric.syncPlaybackTime(8)
  assert.equal(innerText.style.transform, 'translateX(-200px)')
})

test('the main progress bar releases dragging even if its audio source has disappeared', t => {
  const { player, audio } = createPlayer(t)
  player.isDragging = true
  player.currentTime = 13
  audio.currentTime = 13
  audio.src = ''
  audio.currentTime = 13
  player.handleProgressChange({ target: { value: '42' } })
  assert.equal(player.isDragging, false)
  assert.equal(player.currentTime, 13)
  assert.equal(audio.currentTime, 13)
})

test('player seeks immediately synchronize the displayed position and clamp finite values', t => {
  const { player, audio } = createPlayer(t)
  audio.src = 'https://example.test/A.mp3'
  player.duration = 180
  player.currentTime = 13
  audio.currentTime = 13
  for (const value of [NaN, Infinity, -Infinity, '42']) player.handleSeek(value)
  assert.equal(audio.currentTime, 13)
  player.handleSeek(42)
  assert.equal(audio.currentTime, 42)
  assert.equal(player.currentTime, 42)
  player.handleSeek(-10)
  assert.equal(player.currentTime, 0)
  player.handleSeek(999)
  assert.equal(player.currentTime, 180)
  assert.equal(audio.currentTime, 180)
})

test('changing quality during startup keeps the original resume position and pause intent', async t => {
  for (const readiness of ['url', 'media']) {
    const firstUrl = deferred()
    const store = qualityStore()
    const { component, player, audio } = createPlayer(t, {
      useSettingsStore: () => store,
      getSongUrl: (hash, album, id, quality) => quality === '128' && readiness === 'url' ? firstUrl.promise
        : Promise.resolve({ status: 1, url: `https://example.test/${hash}-${quality}`, extname: 'mp3', bitrate: 320000 })
    })
    qualityAudio(audio, player, { manualReady: readiness === 'media' })
    player.playlist = [song('A')]
    player.initialPlaybackState = { songHash: 'A', currentTime: 72, isPlaying: false }
    component.watch.song.handler.call(player, player.playlist[0])
    await flush()
    player.changeQuality('320')
    await flush()
    if (readiness === 'media') {
      audio.readyState = 4
      audio.emit('canplay')
    }
    await flush()
    assert.equal(player.currentSong.hash, 'A', readiness)
    assert.equal(audio.currentTime, 72, readiness)
    assert.equal(audio.paused, true, readiness)
    assert.equal(audio.playCount, 0, readiness)
    assert.equal(player.loadedQualityPreference, '320', readiness)
    assert.equal(player.loadingSongOptions, null, readiness)
  }
})

test('quality changes preserve failed-navigation continuation and the requested transition', async t => {
  const waitingB = deferred()
  const store = qualityStore()
  const requests = []
  const { player, audio } = createPlayer(t, {
    useSettingsStore: () => store,
    getSongUrl: (hash, album, id, quality) => {
      requests.push(`${hash}:${quality}`)
      return hash === 'B' ? quality === '128' ? waitingB.promise : Promise.resolve({ status: 0 })
        : Promise.resolve({ status: 1, url: `https://example.test/${hash}-${quality}`, extname: 'mp3', bitrate: 320000 })
    }
  })
  qualityAudio(audio, player)
  player.playlist = [song('A'), song('B'), song('C')]
  await player.requestSong(player.playlist[0])
  player.queueNavigation(1, 'next')
  await flush()
  player.changeQuality('320')
  await flush()
  assert.deepEqual(requests, ['A:128', 'B:128', 'B:320', 'C:320'])
  assert.equal(player.currentSong.hash, 'C')
  assert.equal(player.trackTransition, 'next')
})

test('quality switching retains the latest time and pause intent without changing lyrics or track motion', async t => {
  for (const paused of [false, true]) {
    const url = deferred()
    const store = qualityStore()
    const requests = []
    const { player, audio, emitted } = createPlayer(t, {
      useSettingsStore: () => store,
      getSongUrl: async (hash, album, id, quality) => {
        requests.push({ hash, quality })
        return quality === '320' ? url.promise : { status: 1, url: `https://example.test/${hash}.mp3`, extname: 'mp3', bitrate: 128000 }
      }
    })
    qualityAudio(audio, player)
    player.playlist = [song('A')]
    await player.requestSong(player.playlist[0], 'previous')
    await flush()
    audio.currentTime = 34
    player.duration = 180
    player.currentLyrics = 'keep lyrics'
    player.seekPreviewTime = 95
    player.isDragging = true
    const lyricRequestId = player.lyricRequestId
    const emittedBefore = emitted.length
    const changing = player.changeQuality('320')
    assert.equal(player.seekPreviewTime, null)
    audio.currentTime = 47
    if (paused) audio.pause()
    const playsBefore = audio.playCount
    url.resolve({ status: 1, url: 'https://example.test/A-320.mp3', extname: 'mp3', bitrate: 320000 })
    assert.equal(await changing, true)
    assert.equal(audio.currentTime, 47)
    assert.equal(player.currentTime, 47)
    assert.equal(audio.paused, paused)
    assert.equal(audio.playCount, playsBefore + (paused ? 0 : 1))
    assert.equal(player.currentQuality.label, '320 kbps')
    assert.equal(store.settings.playback.quality, '320')
    assert.equal(player.currentLyrics, 'keep lyrics')
    assert.equal(player.lyricRequestId, lyricRequestId)
    assert.equal(player.trackTransition, 'previous')
    assert.equal(emitted.length, emittedBefore)
    assert.equal(requests.at(-1).quality, '320')
  }
})

test('a selected lossless preference reports the actual downgraded response rather than claiming lossless', async t => {
  const store = qualityStore()
  const { player, audio } = createPlayer(t, {
    useSettingsStore: () => store,
    getSongUrl: async () => ({ status: 1, url: 'https://example.test/A.mp3', extname: 'mp3', bitrate: 128000 })
  })
  qualityAudio(audio, player)
  await player.requestSong(song('A'))
  await player.changeQuality('flac')
  assert.equal(player.qualityPreference, 'flac')
  assert.equal(player.currentQuality.label, '128 kbps')
  assert.equal(player.loadedQualityPreference, 'flac')
})

test('VIP URL rejection and media failure retain the committed quality, source and position with readable feedback', async t => {
  for (const failure of ['permission', 'play', 'decode']) {
    const store = qualityStore()
    const { player, audio } = createPlayer(t, {
      useSettingsStore: () => store,
      getSongUrl: async (hash, album, id, quality) => quality === 'flac' && failure === 'permission'
        ? { status: 0, error_code: 30020, error_msg: '当前账号无该音质播放权限' }
        : { status: 1, url: `https://example.test/A-${quality}.mp3`, extname: 'mp3', bitrate: 128000 }
    })
    qualityAudio(audio, player, { manualReady: failure === 'decode' })
    await player.requestSong(song('A'))
    audio.currentTime = 62
    const previousSource = audio.src
    const previousQuality = player.currentQuality
    const basePlay = audio.play.bind(audio)
    audio.play = async () => {
      if (failure === 'play' && audio.src.includes('flac')) throw new Error('Unsupported audio format')
      return basePlay()
    }
    const changing = player.changeQuality('flac')
    if (failure === 'decode') { await flush(); audio.emit('error') }
    assert.equal(await changing, false)
    assert.equal(audio.src, previousSource)
    assert.equal(audio.currentTime, 62)
    assert.equal(audio.paused, false)
    assert.equal(player.currentQuality, previousQuality)
    assert.equal(player.loadedQualityPreference, '128')
    assert.match(player.qualityMessage, /音质切换失败/)
    if (failure === 'permission') assert.match(player.qualityMessage, /当前账号无该音质播放权限/)
  }
})

test('rapid quality selections roll back an uncommitted source before loading only the latest preference', async t => {
  const store = qualityStore()
  const playing320 = deferred()
  const requests = []
  const { player, audio } = createPlayer(t, {
    useSettingsStore: () => store,
    getSongUrl: async (hash, album, id, quality) => {
      requests.push(quality)
      return { status: 1, url: `https://example.test/A-${quality}`, extname: quality === 'high' ? 'flac' : 'mp3', bitrate: 128000 }
    }
  })
  qualityAudio(audio, player)
  await player.requestSong(song('A'))
  audio.currentTime = 73
  const basePlay = audio.play.bind(audio)
  audio.play = () => audio.src.endsWith('-320') ? playing320.promise.then(() => basePlay()) : basePlay()
  const changing = player.changeQuality('320')
  await flush()
  player.changeQuality('flac')
  player.changeQuality('high')
  playing320.resolve()
  await changing
  await flush()
  assert.deepEqual(requests, ['128', '320', 'high'])
  assert.equal(audio.src, 'https://example.test/A-high')
  assert.equal(audio.currentTime, 73)
  assert.equal(player.loadedQualityPreference, 'high')
  assert.equal(player.currentQuality.label, '无损 FLAC')
  assert.equal(player.currentSong.hash, 'A')
})

test('quality changes while the next song loads preserve that target and its transition', async t => {
  const firstB = deferred()
  const store = qualityStore()
  const requests = []
  const { player, audio } = createPlayer(t, {
    useSettingsStore: () => store,
    getSongUrl: async (hash, album, id, quality) => {
      requests.push(`${hash}:${quality}`)
      return hash === 'B' && quality === '128' ? firstB.promise
        : { status: 1, url: `https://example.test/${hash}-${quality}`, extname: 'mp3', bitrate: 320000 }
    }
  })
  qualityAudio(audio, player)
  await player.requestSong(song('A'))
  const next = player.requestSong(song('B'), 'next')
  player.changeQuality('320')
  firstB.resolve({ status: 1, url: 'https://example.test/stale-B' })
  await next
  await flush()
  assert.equal(player.currentSong.hash, 'B')
  assert.equal(player.trackTransition, 'next')
  assert.equal(player.loadedQualityPreference, '320')
  assert.deepEqual(requests, ['A:128', 'B:128', 'B:320'])
  await player.requestSong(song('C'))
  assert.equal(requests.at(-1), 'C:320')
})

test('a newer song supersedes a waiting quality source and keeps the old committed source when it fails', async t => {
  const store = qualityStore()
  const { player, audio } = createPlayer(t, {
    useSettingsStore: () => store,
    getSongUrl: async (hash, album, id, quality) => hash === 'B' ? { status: 0 }
      : { status: 1, url: `https://example.test/${hash}-${quality}`, extname: 'mp3', bitrate: 128000 }
  })
  const listeners = qualityAudio(audio, player, { manualReady: true })
  await player.requestSong(song('A'))
  audio.currentTime = 29
  const changing = player.changeQuality('flac')
  await flush()
  player.requestSong(song('B'))
  await changing
  await flush()
  assert.equal(player.currentSong.hash, 'A')
  assert.equal(audio.src, 'https://example.test/A-128')
  assert.equal(audio.currentTime, 29)
  assert.equal(player.loadedQualityPreference, '128')
  assert.equal(listeners.get('canplay').size, 0)
  assert.equal(listeners.get('error').size, 0)
})

test('stop and unmount cancel quality readiness and cannot resurrect the previous source', async t => {
  for (const action of ['stop', 'unmount']) {
    const store = qualityStore()
    const { player, audio, component } = createPlayer(t, { useSettingsStore: () => store })
    const listeners = qualityAudio(audio, player, { manualReady: true })
    await player.requestSong(song('A'))
    const changing = player.changeQuality('320')
    await flush()
    if (action === 'stop') player.stopPlayback()
    else component.beforeUnmount.call(player)
    audio.emit('canplay')
    await changing
    assert.equal(audio.src, '')
    assert.equal(audio.paused, true)
    assert.equal(player.loadedSongHash, null)
    assert.equal(player.pendingTimers.size, 0)
    assert.equal(listeners.get('canplay').size, 0)
    assert.equal(listeners.get('error').size, 0)
  }
})

test('quality replacement preserves a seek and pause made during preparation and save-failure retry remembers the attempted quality', async t => {
  const store = qualityStore()
  let saves = 0
  const saved = store.updateSettings.bind(store)
  store.updateSettings = async patch => {
    if (++saves === 1) throw new Error('disk full')
    return saved(patch)
  }
  const { player, audio } = createPlayer(t, { useSettingsStore: () => store })
  qualityAudio(audio, player, { manualReady: true })
  await player.requestSong(song('A'))
  player.duration = 180
  audio.currentTime = 38
  const changing = player.changeQuality('320')
  await flush()
  player.handleSeek(90)
  player.handleProgressDrag({ target: { value: '92' } })
  player.togglePlay()
  audio.emit('canplay')
  await changing
  assert.equal(audio.currentTime, 90)
  assert.equal(audio.paused, true)
  assert.equal(player.seekPreviewTime, null)
  assert.match(player.qualitySaveMessage, /保存失败/)
  assert.equal(player.qualityPreference, '128')
  const retry = player.retryQualityChange()
  await flush()
  audio.emit('canplay')
  await retry
  assert.equal(player.qualityPreference, '320')
  assert.equal(player.qualitySaveMessage, '')
})

test('temporary quality sources cannot reset displayed, desktop lyric or system media time before readiness', async t => {
  const store = qualityStore()
  const url = deferred()
  const { player, audio, sandbox } = createPlayer(t, {
    useSettingsStore: () => store,
    getSongUrl: async (hash, album, id, quality) => quality === '320' ? url.promise
      : { status: 1, url: 'https://example.test/A-128', extname: 'mp3', bitrate: 128000 }
  })
  qualityAudio(audio, player, { manualReady: true })
  const desktopTimes = []
  const mediaTimes = []
  sandbox.window.electronAPI = { updatePlaybackTime: time => desktopTimes.push(time) }
  sandbox.navigator.mediaSession.setPositionState = state => mediaTimes.push(state.position)
  player.$el = {}
  await player.requestSong(song('A'))
  audio.currentTime = 62
  player.handleTimeUpdate()
  const changing = player.changeQuality('320')
  audio.currentTime = 64
  player.handleTimeUpdate()
  player.updateTimeLoop()
  assert.equal(player.currentTime, 64)
  url.resolve({ status: 1, url: 'https://example.test/A-320', extname: 'mp3', bitrate: 320000 })
  await flush()
  const desktopBefore = desktopTimes.length
  const mediaBefore = mediaTimes.length
  assert.equal(audio.currentTime, 0)
  player.handleTimeUpdate()
  player.updateTimeLoop()
  player.handleLoadedMetadata()
  player.updatePositionState()
  assert.equal(player.currentTime, 64)
  assert.ok(desktopTimes.slice(desktopBefore).every(time => time === 64000))
  assert.ok(mediaTimes.slice(mediaBefore).every(time => time === 64))
  audio.emit('canplay')
  await changing
  assert.equal(player.currentTime, 64)
  assert.equal(desktopTimes.at(-1), 64000)
  assert.equal(mediaTimes.at(-1), 64)
})

function cachedSource(hash, quality = '128') {
  return { status: 1, url: `bk-cache://media/${hash}-${quality}`, leaseId: `${hash}-${quality}`,
    requestedQuality: quality, extname: 'mp3', bitrate: Number(quality) * 1000,
    detail: { hash, album_audio_id: 72, singerinfo: [{ id: 9, name: '缓存歌手' }] } }
}

test('reselecting the loaded cached preference retries online and retains cache fallback on network failure', async t => {
  for (const offline of [false, true]) {
    const requests = []
    const cacheReads = []
    const store = qualityStore()
    store.settings.playback.quality = 'flac'
    const { player, audio, sandbox } = createPlayer(t, {
      useSettingsStore: () => store,
      getSongUrl: async (hash, album, id, quality) => {
        requests.push(quality)
        if (offline) throw Object.assign(new Error('offline'), { code: 'ERR_NETWORK' })
        return { status: 1, url: 'https://example.test/A.flac', extname: 'flac' }
      }
    })
    qualityAudio(audio, player)
    sandbox.window.electronAPI = { playlistCache: {
      getSource: async options => {
        cacheReads.push(options)
        return { ...cachedSource('A', 'flac'), bitrate: 128000 }
      }, releaseSource: async () => true
    } }
    await player.requestSong(song('A'))
    assert.equal(player.currentQuality.label, '128 kbps')
    audio.currentTime = 62
    audio.pause()
    assert.equal(await player.changeQuality('flac'), true)
    assert.deepEqual(requests, ['flac'])
    assert.equal(audio.currentTime, 62)
    assert.equal(audio.paused, true)
    assert.equal(cacheReads.length, offline ? 2 : 1)
    if (offline) assert.equal(cacheReads[1].allowFallback, true)
    assert.equal(player.currentQuality.label, offline ? '128 kbps' : '无损 FLAC')
  }
})

test('changing to a different cached quality still works immediately without an online lookup', async t => {
  const store = qualityStore()
  let onlineRequests = 0
  const { player, audio, sandbox } = createPlayer(t, {
    useSettingsStore: () => store,
    getSongUrl: async () => { onlineRequests++; throw new Error('should use the cache') }
  })
  qualityAudio(audio, player)
  sandbox.window.electronAPI = { playlistCache: {
    getSource: async ({ quality }) => cachedSource('A', quality), releaseSource: async () => true
  } }
  await player.requestSong(song('A'))
  audio.currentTime = 38
  audio.pause()
  assert.equal(await player.changeQuality('320'), true)
  assert.equal(onlineRequests, 0)
  assert.equal(audio.currentTime, 38)
  assert.equal(audio.paused, true)
  assert.equal(player.currentQuality.label, '320 kbps')
})

test('changing quality for a pending song never refreshes it using the previous cached song preference', async t => {
  const store = qualityStore()
  store.settings.playback.quality = 'high'
  const pendingB = deferred()
  const reads = []
  let onlineRequests = 0
  const { player, audio, sandbox } = createPlayer(t, {
    useSettingsStore: () => store,
    getSongUrl: async () => { onlineRequests++; throw new Error('should use the new song cache') }
  })
  qualityAudio(audio, player)
  sandbox.window.electronAPI = { playlistCache: {
    getSource: async ({ hash, quality }) => {
      reads.push(`${hash}:${quality}`)
      if (hash === 'B' && reads.filter(value => value === 'B:high').length === 1) return pendingB.promise
      return { ...cachedSource(hash, quality), extname: 'flac', bitrate: 900000 }
    }, releaseSource: async () => true
  } }
  await player.requestSong(song('A'))
  player.requestSong(song('B'))
  await flush()
  player.changeQuality('high')
  await flush()
  assert.equal(player.currentSong.hash, 'B')
  assert.equal(onlineRequests, 0)
  assert.deepEqual(reads, ['A:high', 'B:high', 'B:high'])
})

test('reselecting quality while an interrupted online song moves to cache preserves that fallback request', async t => {
  const store = qualityStore()
  const reads = []
  let onlineRequests = 0
  const { player, audio, sandbox } = createPlayer(t, {
    useSettingsStore: () => store,
    getSongUrl: async () => {
      onlineRequests++
      return { status: 1, url: 'https://example.test/A.mp3', extname: 'mp3', bitrate: 128000 }
    }
  })
  qualityAudio(audio, player, { manualReady: true })
  sandbox.window.electronAPI = { playlistCache: {
    getSource: async ({ allowFallback }) => { reads.push(allowFallback); return allowFallback ? cachedSource('A') : null },
    releaseSource: async () => true
  } }
  await player.requestSong(song('A'))
  audio.currentTime = 54
  audio.error = { code: 2 }
  player.handleAudioError()
  await flush()
  assert.equal(player.cacheSourceLeaseId, null, 'candidate lease must not replace the active lease before commit')
  assert.equal(player.deckLeases[player.candidateAudioSlot], 'A-128')
  player.changeQuality('128')
  await flush()
  audio.readyState = 4
  audio.emit('canplay')
  await flush()
  assert.equal(player.qualityMessage, '')
  assert.equal(audio.src, 'bk-cache://media/A-128')
  assert.equal(audio.currentTime, 54)
  assert.equal(onlineRequests, 1)
  assert.deepEqual(reads, [false, true, true])
})

test('a cached source skips online detail and URL requests and preserves cached lyrics and translations', async t => {
  const releases = []
  const queued = []
  const lyric = { status: 1, decodeContent: '[00:00.00]离线原文', language: 'translation-payload' }
  let online = 0
  let lyricWrites = 0
  const { player, audio, sandbox } = createPlayer(t, {
    getSongDetail: async () => { online++; throw new Error('must remain offline') },
    getSongUrl: async () => { online++; throw new Error('must remain offline') },
    getLyric: async () => { online++; throw new Error('must remain offline') }
  })
  sandbox.window.electronAPI = { playlistCache: {
    getSource: async request => { assert.equal(request.allowFallback, false); assert.equal(queued.length, 0); return cachedSource(request.hash) },
    releaseSource: async leaseId => releases.push(leaseId),
    readLyrics: async () => lyric,
    putLyrics: async () => { lyricWrites++ },
    cacheSong: async entry => queued.push(entry)
  } }
  const desktop = []
  player.sendLyricsToDesktop = (text, data) => desktop.push({ text, data })
  await player.requestSong({ hash: 'A', name: '离线曲目' })
  await flush()
  assert.equal(online, 0)
  assert.equal(audio.src, 'bk-cache://media/A-128')
  assert.equal(player.currentQuality.label, '128 kbps')
  assert.equal(player.currentLyricData, lyric)
  assert.equal(desktop.at(-1).data.language, 'translation-payload')
  assert.equal(lyricWrites, 0)
  assert.equal(queued.length, 1)
  assert.equal(queued[0].song.album_audio_id, 72)
  assert.equal(queued[0].song.singerinfo[0].id, 9)
  assert.equal(releases.length, 0)
  player.stopPlayback()
  await flush()
  assert.deepEqual(releases, ['A-128'])
})

test('paused startup does not cache audio or lyrics until actual playback and never prefetches the queue', async t => {
  const queued = []
  const lyrics = []
  const { player, audio, sandbox } = createPlayer(t)
  qualityAudio(audio, player)
  sandbox.window.electronAPI = { playlistCache: {
    getSource: async () => null,
    readLyrics: async () => null,
    cacheSong: async entry => queued.push(entry),
    putLyrics: async entry => lyrics.push(entry)
  } }
  player.playlist = [song('A'), song('B')]
  await player.requestSong(player.playlist[0], 'select', {
    restoreState: { songHash: 'A', currentTime: 42, isPlaying: false }
  })
  await flush()
  assert.equal(audio.currentTime, 42)
  assert.equal(audio.paused, true)
  assert.equal(queued.length, 0)
  assert.equal(lyrics.length, 0)
  await audio.play()
  await flush()
  assert.deepEqual(queued.map(entry => entry.song.hash), ['A'])
  assert.deepEqual(lyrics.map(entry => entry.hash), ['A'])
  audio.pause()
  await audio.play()
  await flush()
  assert.equal(queued.length, 2)
  assert.equal(lyrics.length, 1, 'resuming the same song preserves its acknowledged lyrics')
})

test('only network failures may use a different cached quality and the actual quality stays truthful', async t => {
  const queries = []
  const { player, audio, sandbox } = createPlayer(t, {
    getSongUrl: async () => { const error = new Error('offline'); error.code = 'ERR_NETWORK'; throw error }
  })
  sandbox.window.electronAPI = { playlistCache: {
    getSource: async request => { queries.push(request); return request.allowFallback ? cachedSource(request.hash) : null },
    releaseSource: async () => {}, readLyrics: async () => null
  } }
  assert.equal(await player.requestSong(song('A'), 'select', { quality: 'flac' }), true)
  assert.deepEqual(queries.map(query => query.allowFallback), [false, true])
  assert.equal(player.currentQuality.label, '128 kbps')
  assert.equal(player.loadedQualityPreference, '128')
  assert.equal(audio.src, 'bk-cache://media/A-128')
  for (const error of [Object.assign(new Error('permission denied'), { response: { status: 502, data: { error_code: 20010 } } }),
    Object.assign(new Error('expired'), { code: 'KUGOU_AUTH_EXPIRED' })]) {
    assert.equal(player.isPlaybackNetworkFailure(error), false)
  }
})

test('structured playback transport failures use the same offline fallback as network errors', async t => {
  for (const [status, code] of [[502, 'UPSTREAM_CONNECTION_RESET'], [502, 'UPSTREAM_NETWORK_ERROR'],
    [504, 'UPSTREAM_TIMEOUT'], [429, 'UPSTREAM_RATE_LIMITED']]) {
    const reads = []
    const { player, audio, sandbox } = createPlayer(t, {
      getSongUrl: async () => { throw Object.assign(new Error(code), { response: { status, data: { error_code: code } } }) }
    })
    sandbox.window.electronAPI = { playlistCache: {
      getSource: async request => { reads.push(request.allowFallback); return request.allowFallback ? cachedSource(request.hash) : null },
      releaseSource: async () => {}, readLyrics: async () => null
    } }
    assert.equal(await player.requestSong(song('A'), 'select', { quality: 'flac' }), true, code)
    assert.equal(audio.src, 'bk-cache://media/A-128')
    assert.deepEqual(reads, [false, true])
  }
})

test('cached candidate failure restores the old lease and successful replacement releases it only after confirmation', async t => {
  const releases = []
  const { player, audio, sandbox } = createPlayer(t, {
    getSongUrl: async () => { throw Object.assign(new Error('offline'), { code: 'ERR_NETWORK' }) }
  })
  sandbox.window.electronAPI = { playlistCache: {
    getSource: async request => request.excludeQuality === '128' ? null : cachedSource(request.hash),
    releaseSource: async leaseId => releases.push(leaseId),
    readLyrics: async () => null
  } }
  await player.requestSong(song('A'))
  audio.currentTime = 37
  const originalPlay = audio.play.bind(audio)
  const candidate = deferred()
  audio.play = () => audio.src.includes('/B-') ? candidate.promise : originalPlay()
  const selecting = player.requestSong(song('B'))
  await flush()
  assert.equal(audio.src, 'bk-cache://media/B-128')
  assert.equal(releases.length, 0)
  candidate.reject(new Error('decode failed'))
  assert.equal(await selecting, false)
  await flush()
  assert.equal(audio.src, 'bk-cache://media/A-128')
  assert.equal(audio.currentTime, 37)
  assert.equal(player.cacheSourceLeaseId, 'A-128')
  assert.deepEqual(releases, ['B-128'])
  assert.equal(await player.requestSong(song('C')), true)
  await flush()
  assert.deepEqual(releases, ['B-128', 'A-128'])
  assert.equal(player.cacheSourceLeaseId, 'C-128')
})

for (const failureStage of ['canplay', 'play']) {
  test(`a cached decoder failure during ${failureStage} invalidates only its lease and plays the online source`, async t => {
    const invalidated = [], releases = [], urls = []
    const { player, audio, sandbox } = createPlayer(t, {
      getSongUrl: async hash => { urls.push(hash); return { status: 1, url: `https://example.test/${hash}.mp3` } }
    })
    sandbox.window.electronAPI = { playlistCache: {
      getSource: async request => cachedSource(request.hash),
      invalidateSource: async lease => invalidated.push(lease), releaseSource: async lease => releases.push(lease)
    } }
    if (failureStage === 'canplay') {
      const deck = audio.decks[0]
      const load = deck.load.bind(deck)
      deck.load = () => {
        if (deck.src.startsWith('bk-cache:')) {
          deck.error = { code: 3 }
          queueMicrotask(() => deck.emit('error'))
        } else { deck.error = null; load() }
      }
    } else {
      const play = audio.play.bind(audio)
      audio.play = () => audio.src.startsWith('bk-cache:')
        ? Promise.reject(Object.assign(new Error('decoder rejected file'), { name: 'NotSupportedError' })) : play()
    }
    assert.equal(await player.requestSong(song('A')), true)
    await flush()
    assert.equal(audio.src, 'https://example.test/A.mp3')
    assert.equal(audio.paused, false)
    assert.deepEqual(urls, ['A'])
    assert.deepEqual(invalidated, ['A-128'])
    assert.deepEqual(releases, ['A-128'])
    assert.equal(player.cacheSourceLeases.size, 0)
  })
}

test('a committed cached track encountering a later decoder error switches online at the same position', async t => {
  const invalidated = [], releases = [], lookups = []
  const { player, audio, sandbox } = createPlayer(t)
  sandbox.window.electronAPI = { playlistCache: {
    getSource: async request => { lookups.push(request); return cachedSource(request.hash) },
    invalidateSource: async lease => invalidated.push(lease), releaseSource: async lease => releases.push(lease)
  } }
  await player.requestSong(song('A'))
  audio.currentTime = 39
  audio.error = { code: 3 }
  audio.emit('error')
  await flush()
  assert.equal(audio.src, 'https://example.test/A.mp3')
  assert.equal(audio.currentTime, 39)
  assert.equal(audio.paused, false)
  assert.equal(lookups.length, 1)
  assert.deepEqual(invalidated, ['A-128'])
  assert.deepEqual(releases, ['A-128'])
})

test('autoplay policy rejection cannot invalidate a healthy cache file', async t => {
  const invalidated = [], online = []
  const { player, audio, sandbox } = createPlayer(t, {
    getSongUrl: async hash => { online.push(hash); return { status: 1, url: 'https://example.test/A.mp3' } }
  })
  sandbox.window.electronAPI = { playlistCache: {
    getSource: async request => cachedSource(request.hash),
    invalidateSource: async lease => invalidated.push(lease), releaseSource: async () => {}
  } }
  audio.play = () => Promise.reject(Object.assign(new Error('user gesture required'), { name: 'NotAllowedError' }))
  assert.equal(await player.requestSong(song('A')), false)
  assert.deepEqual(invalidated, [])
  assert.deepEqual(online, [])
})

test('playing an upgraded online source gives the cache its confirmed tier and matching media lease', async t => {
  const cacheRequests = []
  const boundary = effectsBoundary()
  const store = qualityStore()
  store.settings.playback.quality = 'flac'
  const { player, sandbox } = createPlayer(t, { ...boundary.overrides, useSettingsStore: () => store,
    getSongUrl: async () => ({ status: 1, url: 'https://example.test/upgrade.flac', extname: 'flac' })
  })
  sandbox.window.electronAPI.playlistCache = {
    getSource: async () => ({ ...cachedSource('A', 'flac'), bitrate: 128000 }),
    releaseSource: async () => {}, cacheSong: async entry => cacheRequests.push(entry)
  }
  await player.requestSong(song('A'))
  await flush()
  assert.equal(cacheRequests[0].mediaLeaseId, undefined)
  assert.equal(cacheRequests[0].actualQuality, undefined)
  assert.equal(await player.changeQuality('flac'), true)
  await flush()
  const upgraded = cacheRequests.at(-1)
  assert.equal(upgraded.actualQuality, 'flac')
  assert.equal(upgraded.quality, 'flac')
  assert.equal(upgraded.mediaLeaseId, 'media-1')
  assert.equal(JSON.stringify(upgraded).includes('example.test'), false)
})

test('an unusable cache can still fall back to another local quality when the online source is unreachable', async t => {
  const queries = [], releases = []
  const { player, audio, sandbox } = createPlayer(t, {
    getSongUrl: async () => { throw Object.assign(new Error('offline'), { code: 'ERR_NETWORK' }) }
  })
  sandbox.window.electronAPI = { playlistCache: {
    getSource: async request => {
      queries.push([request.allowFallback, request.excludeQuality])
      return cachedSource('A', request.excludeQuality === 'flac' ? '128' : 'flac')
    },
    invalidateSource: async () => {}, releaseSource: async lease => releases.push(lease)
  } }
  const play = audio.play.bind(audio)
  audio.play = () => audio.src.endsWith('-flac')
    ? Promise.reject(Object.assign(new Error('unsupported stream'), { name: 'NotSupportedError' })) : play()
  assert.equal(await player.requestSong(song('A'), 'select', { quality: 'flac' }), true)
  assert.equal(audio.src, 'bk-cache://media/A-128')
  assert.deepEqual(queries, [[false, undefined], [true, 'flac']])
  assert.deepEqual(releases, ['A-flac'])
})

test('an offline-library selection survives the first song watcher, then normal selections use the preferred quality', async t => {
  const queries = [], online = []
  const store = qualityStore()
  store.settings.playback.quality = 'flac'
  const { player, audio, sandbox, component } = createPlayer(t, {
    useSettingsStore: () => store, getSongUrl: async hash => { online.push(hash); return { status: 1, url: `https://example.test/${hash}.flac` } }
  })
  let selection = 'A'
  player.consumeOfflineSelection = entry => { const offline = entry.hash === selection; selection = null; return offline }
  sandbox.window.electronAPI = { playlistCache: {
    getSource: async request => {
      queries.push([request.hash, request.quality, request.allowFallback])
      return request.allowFallback ? cachedSource(request.hash, '128') : null
    }, releaseSource: async () => {}
  } }
  component.watch.song.handler.call(player, song('A'))
  await flush()
  assert.equal(audio.src, 'bk-cache://media/A-128')
  assert.deepEqual(online, [])
  audio.pause()
  audio.currentTime = 25
  selection = 'A'
  assert.equal(await player.requestSong(song('A')), true)
  assert.equal(audio.paused, false)
  assert.equal(audio.currentTime, 25)
  assert.equal(await player.requestSong(song('B')), true)
  assert.deepEqual(queries, [['A', 'flac', true], ['B', 'flac', false]])
  assert.deepEqual(online, ['B'])
  // Clicking the same currently online track switches to its offline copy without resetting playback.
  audio.pause()
  audio.currentTime = 47
  selection = 'B'
  assert.equal(await player.requestSong(song('B')), true)
  assert.equal(audio.src, 'bk-cache://media/B-128')
  assert.equal(audio.currentTime, 47)
  assert.equal(audio.paused, false)
  assert.deepEqual(online, ['B'])
})

test('stop, unmount and account changes return late cache leases without playing or caching them', async t => {
  for (const action of ['stop', 'unmount', 'account']) {
    let version = 0
    const pending = deferred()
    const releases = []
    const queued = []
    const { player, audio, sandbox, component } = createPlayer(t, {
      getPlaylistCacheSessionVersion: () => version
    })
    sandbox.window.electronAPI = { playlistCache: {
      getSource: async () => pending.promise,
      releaseSource: async leaseId => releases.push(leaseId),
      cacheSong: async entry => queued.push(entry)
    } }
    const selected = player.requestSong(song('A'))
    await flush()
    if (action === 'stop') player.stopPlayback()
    else if (action === 'unmount') component.beforeUnmount.call(player)
    else { version++; player.stopPlayback() }
    await selected
    pending.resolve(cachedSource('A'))
    await flush()
    assert.deepEqual(releases, ['A-128'])
    assert.equal(audio.src, '')
    assert.equal(queued.length, 0)
    assert.equal(player.cacheSourceLeases.size, 0)
  }
})

test('cache failures cannot block successful online playback or the existing lyric display', async t => {
  const { player, audio, sandbox } = createPlayer(t)
  const fail = async () => { throw new Error('local disk unavailable') }
  sandbox.window.electronAPI = { playlistCache: {
    getSource: fail, readLyrics: fail, cacheSong: fail, putLyrics: fail
  } }
  assert.equal(await player.requestSong(song('A')), true)
  await flush()
  assert.equal(audio.src, 'https://example.test/A.mp3')
  assert.equal(player.currentLyrics, '[00:00.00]A')
  assert.equal(player.isLyricPlaceholder, false)
  assert.equal(player.queuedCacheSongs.size, 0)
})

test('a failed or superseded playback does not queue its audio or late lyrics for offline use', async t => {
  const queued = []
  const savedLyrics = []
  const failedPlay = deferred()
  const lyricA = deferred()
  const { player, audio, sandbox } = createPlayer(t, {
    getLyric: hash => hash === 'A' ? lyricA.promise : Promise.resolve({ status: 1, decodeContent: `[00:00.00]${hash}` })
  })
  sandbox.window.electronAPI = { playlistCache: {
    getSource: async () => null, readLyrics: async () => null,
    cacheSong: async entry => queued.push(entry.song.hash),
    putLyrics: async entry => savedLyrics.push(entry.hash)
  } }
  const originalPlay = audio.play.bind(audio)
  audio.play = () => audio.src.endsWith('/A.mp3') ? failedPlay.promise : originalPlay()
  const selecting = player.requestSong(song('A'))
  await flush()
  player.requestSong(song('B'))
  failedPlay.resolve()
  await selecting
  lyricA.resolve({ status: 1, decodeContent: '[00:00.00]A' })
  await flush()
  assert.deepEqual(queued, ['B'])
  assert.deepEqual(savedLyrics, ['B'])
  assert.equal(player.currentSong.hash, 'B')
})

test('a CDN play network rejection falls back locally while abort and decoder failures keep their original failure', async t => {
  for (const code of ['ERR_NETWORK', 'AbortError', 'NotSupportedError']) {
    const queries = []
    const { player, audio, sandbox } = createPlayer(t)
    sandbox.window.electronAPI = { playlistCache: {
      getSource: async request => { queries.push(request.allowFallback); return request.allowFallback ? cachedSource('A') : null },
      releaseSource: async () => {}, readLyrics: async () => null
    } }
    const originalPlay = audio.play.bind(audio)
    audio.play = async () => {
      if (audio.src.startsWith('https:')) {
        const error = new Error('CDN playback failed')
        if (code === 'ERR_NETWORK') error.code = code
        else error.name = code
        throw error
      }
      return originalPlay()
    }
    assert.equal(await player.requestSong(song('A')), code === 'ERR_NETWORK')
    assert.deepEqual(queries, code === 'ERR_NETWORK' ? [false, true] : [false])
    assert.equal(audio.src, code === 'ERR_NETWORK' ? 'bk-cache://media/A-128' : '')
  }
})

test('a media network error during an unsettled play releases listeners and confirms the cached replacement', async t => {
  const pending = deferred()
  const { player, audio, sandbox } = createPlayer(t)
  const listeners = qualityAudio(audio, player)
  sandbox.window.electronAPI = { playlistCache: {
    getSource: async request => request.allowFallback ? cachedSource('A') : null,
    releaseSource: async () => {}, readLyrics: async () => null
  } }
  const originalPlay = audio.play.bind(audio)
  audio.play = () => audio.src.startsWith('https:') ? pending.promise : originalPlay()
  const selected = player.requestSong(song('A'))
  await flush()
  audio.error = { code: 2 }
  audio.emit('error')
  assert.equal(await selected, true)
  assert.equal(audio.src, 'bk-cache://media/A-128')
  assert.equal(player.currentSong.hash, 'A')
  assert.equal(listeners.get('error').size, 0)
  pending.resolve()
  await flush()
  assert.equal(audio.src, 'bk-cache://media/A-128')
})

test('a confirmed online track handles a later CDN network error at the same position without refetching its URL', async t => {
  let onlineRequests = 0
  const queries = []
  const { player, audio, sandbox } = createPlayer(t, {
    getSongUrl: async () => { onlineRequests++; return { status: 1, url: 'https://example.test/A.mp3', extname: 'mp3', bitrate: 128000 } }
  })
  qualityAudio(audio, player)
  sandbox.window.electronAPI = { playlistCache: {
    getSource: async request => { queries.push(request.allowFallback); return request.allowFallback ? cachedSource('A') : null },
    releaseSource: async () => {}, readLyrics: async () => null
  } }
  await player.requestSong(song('A'), 'next')
  await flush()
  const lyric = player.currentLyrics
  audio.currentTime = 49
  audio.error = { code: 3 }
  player.handleAudioError()
  assert.equal(player.isLoadingSong, false)
  audio.error = { code: 2 }
  player.handleAudioError()
  await flush()
  assert.equal(onlineRequests, 1)
  assert.deepEqual(queries, [false, true])
  assert.equal(audio.src, 'bk-cache://media/A-128')
  assert.equal(audio.currentTime, 49)
  assert.equal(audio.paused, false)
  assert.equal(player.currentLyrics, lyric)
  assert.equal(player.trackTransition, 'next')
})

test('a superseded cache lookup cannot replace or release the newer committed lease', async t => {
  const pending = deferred()
  const releases = []
  const { player, audio, sandbox } = createPlayer(t)
  sandbox.window.electronAPI = { playlistCache: {
    getSource: async request => request.hash === 'B' ? pending.promise : cachedSource(request.hash),
    releaseSource: async leaseId => releases.push(leaseId), readLyrics: async () => null
  } }
  await player.requestSong(song('A'))
  const selectedB = player.requestSong(song('B'))
  await flush()
  player.requestSong(song('C'))
  await selectedB
  await flush()
  assert.equal(audio.src, 'bk-cache://media/C-128')
  assert.equal(player.cacheSourceLeaseId, 'C-128')
  pending.resolve(cachedSource('B'))
  await flush()
  assert.deepEqual(releases, ['A-128', 'B-128'])
  assert.equal(player.cacheSourceLeases.size, 1)
  assert.equal(player.cacheSourceLeases.has('C-128'), true)
})

test('late lyrics for an actually played previous track are never stored as the current track lyrics', async t => {
  const pending = deferred()
  const writes = []
  const { player, sandbox } = createPlayer(t, {
    getLyric: hash => hash === 'A' ? pending.promise : Promise.resolve({ status: 1, decodeContent: '[00:00.00]B', language: 'B-translation' })
  })
  sandbox.window.electronAPI = { playlistCache: {
    getSource: async () => null, readLyrics: async () => null,
    cacheSong: async () => {}, putLyrics: async entry => writes.push(entry)
  } }
  await player.requestSong(song('A'))
  await flush()
  await player.requestSong(song('B'))
  await flush()
  pending.resolve({ status: 1, decodeContent: '[00:00.00]A', language: 'A-translation' })
  await flush()
  assert.deepEqual(writes.map(entry => entry.hash), ['B'])
  assert.equal(writes[0].data.language, 'B-translation')
  assert.equal(player.currentLyricData.language, 'B-translation')
})

test('enabling caching or clearing it allows the same loaded song and lyrics to accumulate on the next real play', async t => {
  let enabled = false
  const audioRequests = [], lyricRequests = [], storedSongs = new Set(), storedLyrics = new Set()
  const { player, audio, sandbox } = createPlayer(t)
  sandbox.window.electronAPI = { playlistCache: {
    getSource: async () => null, readLyrics: async () => null,
    cacheSong: async entry => {
      audioRequests.push(entry.song.hash)
      if (enabled) storedSongs.add(entry.song.hash)
      return { enabled, hasLyrics: storedLyrics.has(entry.song.hash) }
    },
    putLyrics: async entry => { lyricRequests.push(entry.hash); if (enabled) storedLyrics.add(entry.hash); return enabled ? entry.data : null }
  } }
  await player.requestSong(song('A'))
  await flush()
  assert.equal(storedSongs.size, 0)
  assert.equal(storedLyrics.size, 0)
  enabled = true
  audio.pause()
  await audio.play()
  await flush()
  assert.deepEqual([...storedSongs], ['A'])
  assert.deepEqual([...storedLyrics], ['A'])
  storedSongs.clear(); storedLyrics.clear()
  audio.pause()
  await audio.play()
  await flush()
  assert.deepEqual([...storedSongs], ['A'])
  assert.deepEqual([...storedLyrics], ['A'])
  assert.deepEqual(audioRequests, ['A', 'A', 'A'])
  assert.deepEqual(lyricRequests, ['A', 'A', 'A'])
})

test('resuming a track originally loaded offline can repopulate its retained lyrics after clear', async t => {
  const data = { status: 1, decodeContent: '[00:00.00]Cached lyrics', language: 'retained-translation' }
  const writes = []
  let hasLyrics = true
  const { player, audio, sandbox } = createPlayer(t)
  sandbox.window.electronAPI = { playlistCache: {
    getSource: async () => cachedSource('A'), releaseSource: async () => {},
    readLyrics: async () => data, cacheSong: async () => ({ hasLyrics }), putLyrics: async entry => writes.push(entry)
  } }
  await player.requestSong(song('A'))
  await flush()
  assert.equal(writes.length, 0)
  assert.equal(player.currentLyricsFromCache, true)
  audio.pause()
  await audio.play()
  await flush()
  assert.equal(writes.length, 0)
  hasLyrics = false
  audio.pause()
  await audio.play()
  await flush()
  assert.equal(writes.length, 1)
  assert.equal(writes[0].hash, 'A')
  assert.equal(writes[0].data.language, 'retained-translation')
})

test('song and lyric bridge payloads remove nested Vue proxies before Electron structured cloning', async t => {
  const track = reactive({ ...song('A'), singerinfo: [{ id: 3, name: 'Reactive artist' }], albuminfo: { name: 'Reactive album' } })
  const lyric = reactive({ status: 1, decodeContent: '[00:00.00]Reactive lyrics', translationData: { lines: ['Translated line'] } })
  const songs = [], lyrics = []
  const { player, sandbox } = createPlayer(t, { getLyric: async () => lyric })
  sandbox.window.electronAPI = { playlistCache: {
    getSource: async () => null, readLyrics: async () => null,
    cacheSong: async payload => songs.push(structuredClone(payload)),
    putLyrics: async payload => lyrics.push(structuredClone(payload))
  } }
  await player.requestSong(track)
  await flush()
  assert.equal(songs.length, 1)
  assert.equal(lyrics.length, 1)
  assert.equal(songs[0].song.singerinfo[0].name, 'Reactive artist')
  assert.equal(songs[0].song.albuminfo.name, 'Reactive album')
  assert.equal(lyrics[0].data.translationData.lines[0], 'Translated line')
})

test('desktop seeks, pause and resume bypass continuous-time throttling and retain confirmed identity', async t => {
  let now = 10000
  const { player, audio, sandbox } = createPlayer(t, { Date: { now: () => now } })
  const times = []
  sandbox.window.electronAPI = { updatePlaybackTime: (time, meta) => times.push({ time, ...meta }) }
  await player.requestSong(song('A'))
  await flush()
  times.length = 0
  now += 200
  audio.currentTime = 1
  player.handleTimeUpdate()
  now += 10
  audio.currentTime = 1.01
  player.handleTimeUpdate()
  assert.equal(times.length, 1)
  audio.pause()
  assert.equal(times.at(-1).time, 1010)
  player.handleSeek(60)
  assert.equal(times.at(-1).time, 60000)
  audio.currentTime = 90
  player.handleSeeked()
  assert.deepEqual(times.at(-1), { time: 90000, trackId: 'A', duration: 180000, advancing: false, playbackRate: 1, discontinuity: true })
  await audio.play()
  assert.equal(times.at(-1).time, 90000)
})

test('desktop publishes confirmed song identities and translations, then clears snapshots on stop and unmount', async t => {
  const pending = deferred()
  const { component, player, audio, sandbox } = createPlayer(t, {
    getSongUrl: async hash => hash === 'B' ? pending.promise : { status: 1, url: `https://example.test/${hash}.mp3` },
    getLyric: async () => ({ status: 1, decodeContent: '[1000,2000]<0,2000,0>Hello',
      language: Buffer.from(JSON.stringify({ content: [{ type: 1, lyricContent: [['你好']] }] })).toString('base64') })
  })
  const messages = []
  sandbox.window.electronAPI = {
    updateTrack: track => messages.push(['track', track]),
    updateLyrics: (lyrics, trackId) => messages.push(['lyrics', lyrics, trackId]),
    updatePlaybackTime: (time, meta) => messages.push(['time', time, meta])
  }
  player.sendLyricsToDesktop = component.methods.sendLyricsToDesktop.bind(player)
  const a = { ...song('A'), name: 'Artist - Same title', singerinfo: [{ id: 1, name: 'Artist' }] }
  const b = { ...a, hash: 'B' }
  await player.requestSong(a)
  await flush()
  assert.deepEqual(plainDesktop(messages.find(message => message[0] === 'track')[1]), {
    trackId: 'A', title: 'Same title', artist: 'Artist', cover: null
  })
  const lyricMessage = messages.find(message => message[0] === 'lyrics')
  assert.equal(lyricMessage[2], 'A')
  assert.equal(lyricMessage[1][0].translation, '你好')
  const switching = player.requestSong(b)
  await flush()
  assert.equal(messages.filter(message => message[0] === 'track').at(-1)[1].trackId, 'A')
  pending.resolve({ status: 1, url: 'https://example.test/B.mp3' })
  await switching
  await flush()
  assert.equal(messages.filter(message => message[0] === 'track').at(-1)[1].trackId, 'B')
  const confirmedB = messages.findIndex(message => message[0] === 'track' && message[1]?.trackId === 'B')
  assert.ok(messages.every((message, index) =>
    (message[0] === 'lyrics' ? message[2] : message[0] === 'time' ? message[2]?.trackId : null) !== 'B' || index > confirmedB))
  player.stopPlayback()
  assert.deepEqual(messages.at(-1), ['track', null])
  await player.requestSong(a)
  await flush()
  component.beforeUnmount.call(player)
  audio.currentTime = 120
  player.handleTimeUpdate()
  assert.deepEqual(messages.at(-1), ['track', null])
})

test('desktop paused startup and same-song restart send their exact positions without awaiting another timeupdate', async t => {
  const { component, player, audio, sandbox } = createPlayer(t)
  player.settingsStore.settings.playback.restartOnPreviousNearEnd = true
  qualityAudio(audio, player)
  const times = []
  sandbox.window.electronAPI = { updatePlaybackTime: (time, meta) => times.push({ time, ...meta }) }
  player.initialPlaybackState = { songHash: 'A', currentTime: 42, isPlaying: false }
  component.watch.song.handler.call(player, song('A'))
  await flush()
  assert.equal(audio.paused, true)
  assert.deepEqual(times.at(-1), { time: 42000, trackId: 'A', duration: 180000, advancing: false, playbackRate: 1, discontinuity: false })
  player.playlist = [song('A')]
  audio.currentTime = 175
  player.currentTime = 175
  await player.playPrevious()
  assert.equal(times.at(-1).time, 0)
  assert.equal(times.at(-1).trackId, 'A')
})

function plainDesktop(value) { return JSON.parse(JSON.stringify(value)) }

test('base64-only lyric responses preserve UTF-8 text before desktop parsing', async t => {
  const text = '[00:01.00] 你好 😀 < B  '
  const { component, player, sandbox } = createPlayer(t, {
    getLyric: async () => ({ status: 1, content: Buffer.from(text, 'utf8').toString('base64') })
  })
  const lyrics = []
  sandbox.window.electronAPI = { updateLyrics: lines => lyrics.push(lines) }
  player.sendLyricsToDesktop = component.methods.sendLyricsToDesktop.bind(player)
  await player.requestSong(song('A'))
  await flush()
  assert.equal(player.currentLyrics, text)
  assert.equal(lyrics.at(-1)[0].text, ' 你好 😀 < B  ')
})

test('desktop clock metadata follows readiness, waiting, seeks, rate and confirmed-source protection', async t => {
  const { player, audio, sandbox } = createPlayer(t)
  const samples = []
  sandbox.window.electronAPI = { updatePlaybackTime: (time, meta) => samples.push({ time, ...meta }) }
  audio.readyState = 4
  audio.playbackRate = 1
  await player.requestSong(song('A'))
  await flush()
  audio.currentTime = 12
  player.handleDesktopClockChange({ type: 'playing' })
  assert.equal(samples.at(-1).advancing, true)
  player.handleDesktopClockChange({ type: 'waiting' })
  assert.equal(samples.at(-1).advancing, false)
  player.syncDesktopTime(true)
  assert.equal(samples.at(-1).advancing, false, 'timeupdate cannot override a waiting event')
  player.handleDesktopClockChange({ type: 'playing' })
  assert.equal(samples.at(-1).advancing, true)
  audio.playbackRate = 1.5
  player.handleDesktopClockChange({ type: 'ratechange' })
  assert.equal(samples.at(-1).playbackRate, 1.5)
  audio.seeking = true
  player.handleDesktopClockChange({ type: 'seeking' })
  assert.equal(samples.at(-1).advancing, false)
  assert.equal(samples.at(-1).discontinuity, true)
  audio.currentTime = 30
  audio.seeking = false
  player.handleSeeked()
  assert.equal(samples.at(-1).advancing, true)
  assert.equal(samples.at(-1).discontinuity, true)
  assert.equal(samples.at(-1).time, 30000)
  audio.pause()
  assert.equal(samples.at(-1).advancing, false)
  await audio.play()
  audio.readyState = 2
  player.syncDesktopTime(true)
  assert.equal(samples.at(-1).advancing, false)
  audio.readyState = 4
  player.syncDesktopTime(true, { freeze: true })
  assert.equal(samples.at(-1).advancing, false)
  const count = samples.length
  player.replacingPlaybackSnapshot = { hash: 'A', time: 30 }
  audio.currentTime = 0
  player.handleDesktopClockChange({ type: 'playing' })
  assert.equal(samples.length, count, 'a candidate or restoring source cannot replace the confirmed desktop anchor')
})

// Bottom-bar loading feedback must never commit a candidate as the active audio.
test('bottom bar previews the first selection before its address or audio is ready', async t => {
  const address = deferred()
  const { player, audio } = createPlayer(t, { getSongUrl: () => address.promise })
  const selected = song('first')
  const loading = player.requestSong(selected)
  assert.equal(player.barSong, selected)
  assert.equal(player.isSongPending, true)
  assert.equal(player.barSongIsUnconfirmed, true)
  assert.match(player.songLoadingText, /获取音源/)
  assert.equal(player.currentSong, null)
  assert.equal(player.getPlaybackSnapshot(), null)
  assert.equal(player.qualityStatus, '音源加载中…')
  const playing = deferred()
  audio.play = () => playing.promise
  address.resolve({ status: 1, url: 'https://example.test/first.mp3' })
  await flush()
  assert.match(player.songLoadingText, /缓冲/)
  assert.equal(player.currentSong, null)
  audio.paused = false
  playing.resolve()
  assert.equal(await loading, true)
  assert.equal(player.barSong, selected)
  assert.equal(player.isSongPending, false)
  assert.equal(player.barSongIsUnconfirmed, false)
  assert.equal(player.qualityStatus, '实际音质 · MP3')
})

test('bottom bar follows the latest pending selection and restores the confirmed track on failure', async t => {
  const requests = new Map([['B', deferred()], ['C', deferred()]])
  const { player, audio } = createPlayer(t, {
    getSongUrl: hash => requests.get(hash)?.promise || Promise.resolve({ status: 1, url: `https://example.test/${hash}.mp3` })
  })
  await player.requestSong(song('A'))
  audio.currentTime = 27
  const first = player.requestSong(song('B'), 'next')
  assert.equal(player.barSong.hash, 'B')
  assert.equal(player.barTrackTransition, 'next')
  player.requestSong(song('C'), 'previous')
  assert.equal(player.barSong.hash, 'C')
  assert.equal(player.barTrackTransition, 'previous')
  assert.equal(player.getPlaybackSnapshot().currentSong.hash, 'A')
  assert.equal(player.getPlaybackSnapshot().playbackState.currentTime, 27)
  await first
  await flush()
  requests.get('C').reject(new Error('测试加载失败'))
  await flush()
  assert.equal(player.isSongPending, false)
  assert.equal(player.barSong.hash, 'A')
  assert.match(player.songLoadError, /C.*测试加载失败/)
  assert.equal(player.failedSong.hash, 'C')
  assert.equal(audio.currentTime, 27)
  requests.delete('C')
  await player.retrySongLoad()
  assert.equal(player.currentSong.hash, 'C')
  assert.equal(player.songLoadError, '')
  assert.equal(player.failedSong, null)
})

test('first-load failure remains visible and retryable; stopping clears all pending feedback', async t => {
  let fail = true
  const { player } = createPlayer(t, {
    getSongUrl: async () => {
      if (fail) throw new Error('连接失败')
      return { status: 1, url: 'https://example.test/audio' }
    }
  })
  await player.requestSong(song('A'))
  assert.equal(player.barSong.hash, 'A')
  assert.equal(player.currentSong, null)
  assert.equal(player.isSongPending, false)
  assert.match(player.songLoadError, /连接失败/)
  assert.equal(player.qualityStatus, '音源未加载')
  fail = false
  await player.retrySongLoad()
  assert.equal(player.currentSong.hash, 'A')
  assert.equal(player.qualityStatus, '音源未提供音质信息')
  player.isComponentReady = false
  player.requestSong(song('B'))
  player.stopPlayback()
  assert.equal(player.barSong, null)
  assert.equal(player.isSongPending, false)
  assert.equal(player.songLoadError, '')
  assert.equal(player.failedSong, null)
})

test('retrying failed paused startup preserves the saved position and never auto-plays', async t => {
  let fail = true
  const { player, audio } = createPlayer(t, {
    getSongUrl: async () => {
      if (fail) throw new Error('首次连接失败')
      return { status: 1, url: 'https://example.test/restored.mp3' }
    }
  })
  qualityAudio(audio, player)
  const restoreState = { songHash: 'A', currentTime: 42, isPlaying: false, volume: 35 }
  await player.requestSong(song('A'), 'select', { restoreState })
  assert.equal(player.failedSongOptions.restoreState, restoreState)
  fail = false
  await player.retrySongLoad()
  assert.equal(player.currentSong.hash, 'A')
  assert.equal(audio.currentTime, 42)
  assert.equal(audio.paused, true)
  assert.equal(audio.playCount, 0)
  assert.equal(player.failedSongOptions, null)
})

test('selected library lyrics take priority without leaking edited versions to offline cache', async t => {
  let online = 0
  let cached = 0
  const record = { selectedVersionId: 'edit', versions: [{ id: 'edit', source: 'edited', data: { status: 200, decodeContent: '[00:01.00]編輯歌詞' } }] }
  const { player, sandbox } = createPlayer(t, { getLyric: async () => { online++; return null } })
  sandbox.window.electronAPI = { lyricLibrary: { read: async () => record, saveOnline: async () => { throw new Error('unexpected save') } }, playlistCache: { putLyrics: async () => { cached++ } } }
  player.currentSong = song('A')
  player.loadedSongHash = 'A'
  player.loadedCacheSessionVersion = 0
  player.playedCacheSongKey = '0:catalog:a'
  await player.loadLyric(player.currentSong)
  player.cachePlayedLyrics()
  await flush()
  assert.equal(player.currentLyrics, '[00:01.00]編輯歌詞')
  assert.equal(player.displayLyric.content, '[00:01.00]编辑歌词')
  assert.equal(online, 0)
  assert.equal(cached, 0)
})

test('library background updates apply an auto-selected revision once without a fetch loop', async t => {
  const pending = deferred()
  let online = 0
  let record = { selectedVersionId: 'old', versions: [{ id: 'old', source: 'online', data: { status: 200, decodeContent: '[00:01.00]old' } }] }
  const { player, sandbox } = createPlayer(t, { getLyric: () => { online++; return pending.promise } })
  sandbox.window.electronAPI = { lyricLibrary: {
    read: async () => record,
    saveOnline: async payload => {
      assert.equal(payload.mode, 'autoUpdate')
      record = { ...record, selectedVersionId: 'new', versions: [...record.versions, { id: 'new', source: 'online', data: payload.data }] }
      return record
    }
  } }
  player.currentSong = song('A')
  await player.loadLyric(player.currentSong)
  assert.equal(player.currentLyrics, '[00:01.00]old')
  pending.resolve({ status: 200, decodeContent: '[00:01.00]new', lyricSource: { id: 'source', matchLevel: 'exact' } })
  await flush()
  assert.equal(player.currentLyrics, '[00:01.00]new')
  assert.equal(online, 1)
})

test('switching songs or disabling the library rejects a late background update before saving', async t => {
  for (const action of ['switch', 'disable', 'stop']) {
    const pending = deferred()
    let saves = 0
    const { player, sandbox } = createPlayer(t, { getLyric: () => pending.promise })
    sandbox.window.electronAPI = { lyricLibrary: { read: async () => ({ selectedVersionId: 'old', versions: [{ id: 'old', source: 'online', data: { status: 200, decodeContent: '[00:01.00]old' } }] }), saveOnline: async () => { saves++ } } }
    player.currentSong = song('A')
    await player.loadLyric(player.currentSong)
    if (action === 'switch') player.currentSong = song('B')
    if (action === 'disable') player.settingsStore.settings.playback.lyricLibrary = { enabled: false }
    if (action === 'stop') player.stopPlayback()
    pending.resolve({ status: 200, decodeContent: '[00:01.00]late' })
    await flush()
    assert.equal(saves, 0, action)
    assert.notEqual(player.currentLyrics, '[00:01.00]late', action)
  }
})

test('disabled management bypasses saved lyrics and auto-save while online lyrics still work', async t => {
  const { player, sandbox } = createPlayer(t)
  player.settingsStore.settings.playback.lyricLibrary = { enabled: false }
  sandbox.window.electronAPI = { lyricLibrary: { read: async () => { throw new Error('must not read') }, saveOnline: async () => { throw new Error('must not save') } } }
  player.currentSong = song('A')
  await player.loadLyric(player.currentSong)
  assert.equal(player.currentLyrics, '[00:00.00]A')
  assert.equal(player.currentLyricsFromLibrary, false)
})

test('old offline lyrics acquire verified online provenance before entering the library', async t => {
  const pending = deferred()
  const writes = []
  let record = null
  const { player, sandbox } = createPlayer(t, { getLyric: () => pending.promise })
  sandbox.window.electronAPI = {
    playlistCache: { readLyrics: async () => ({ status: 200, decodeContent: '[00:01.00]cached' }) },
    lyricLibrary: { read: async () => record, saveOnline: async payload => {
      writes.push(payload)
      record = { selectedVersionId: 'verified', versions: [{ id: 'verified', source: 'online', data: payload.data }] }
      return record
    } }
  }
  player.currentSong = song('A')
  await player.loadLyric(player.currentSong)
  assert.equal(player.currentLyrics, '[00:01.00]cached')
  assert.equal(writes.length, 0)
  pending.resolve({ status: 200, decodeContent: '[00:01.00]verified', lyricSource: { id: 'source', matchLevel: 'high' } })
  await flush()
  assert.equal(writes.length, 1)
  assert.equal(writes[0].matchLevel, 'high')
  assert.equal(player.currentLyrics, '[00:01.00]verified')
})

test('manual selection during an online refresh keeps the chosen local version', async t => {
  const pending = deferred()
  let saved = 0
  let record = { selectedVersionId: 'old', versions: [{ id: 'old', source: 'online', data: { status: 200, decodeContent: '[00:01.00]old' } }] }
  const { player, sandbox } = createPlayer(t, { getLyric: () => pending.promise })
  sandbox.window.electronAPI = { lyricLibrary: { read: async () => record, saveOnline: async () => { saved++; return record } } }
  player.currentSong = song('A')
  await player.loadLyric(player.currentSong)
  record = { selectedVersionId: 'edit', versions: [{ id: 'edit', source: 'edited', data: { status: 200, decodeContent: '[00:01.00]manual' } }] }
  await player.loadLyric(player.currentSong, { refresh: false })
  pending.resolve({ status: 200, decodeContent: '[00:01.00]late' })
  await flush()
  assert.equal(saved, 0)
  assert.equal(player.currentLyrics, '[00:01.00]manual')
})

test('fullscreen text, translation and romanization share offsets and repeated timestamps', t => {
  const { lyric } = createLyric(t)
  lyric.settingsStore.settings.playback.romanization = 'on'
  lyric.lyrics = '[offset:500]\n[00:02.00][00:04.00]君といる\n[00:01.00]あなた'
  lyric.lyricData = { language: { content: [
    { type: 0, lyricContent: [['kimi', 'to', 'iru'], ['anata']] },
    { type: 1, lyricContent: [['与你一起'], ['你']] }
  ] } }
  lyric.parseLyrics(lyric.lyrics, lyric.lyricData)
  assert.deepEqual(Array.from(lyric.parsedLyrics, line => [line.time, line.translation]), [[.5, '你'], [1.5, '与你一起'], [3.5, '与你一起']])
  assert.deepEqual(Array.from(lyric.parsedLyrics, line => line.romanization), ['anata', 'kimi to iru', 'kimi to iru'])
})

test('lyric calibration persists per source and version and aligns fullscreen seeks with auxiliary lyrics', t => {
  const saved = new Map()
  const storage = {
    getItem: key => saved.get(key),
    setItem: (key, value) => saved.set(key, value),
    removeItem: key => saved.delete(key)
  }
  const { player, component, sandbox } = createPlayer(t, { localStorage: storage })
  const { lyric, emitted } = createLyric(t)
  const content = '[offset:500]\n[00:00.75]before start\n[00:01.00]same time\n[00:13.00]first\n[01:20.00]later'
  const timing = { offsetMs: 500 }
  const updates = []
  const samples = []
  sandbox.window.electronAPI = { updateLyrics: lines => updates.push(lines) }
  player.syncDesktopTime = (force, options) => samples.push({ force, discontinuity: options.discontinuity })
  player.sendLyricsToDesktop = component.methods.sendLyricsToDesktop.bind(player)
  player.currentSong = song('A')
  player.currentLyrics = content
  player.isLyricPlaceholder = false
  const key = player.presentedLyricTimingKey
  assert.equal(player.lyricTimingSettings.key, key)
  assert.equal(player.lyricTimingSettings.songName, 'A')
  player.setLyricTiming({ offsetMs: 2500, rate: 1025 }, key)
  assert.deepEqual(JSON.parse(saved.get(key)), timing)
  assert.deepEqual({ ...player.lyricTimingSettings.timing }, timing)
  assert.deepEqual(samples, [{ force: true, discontinuity: true }])
  lyric.lyricTiming = player.presentedLyricTiming
  lyric.lyricsInteractive = true
  lyric.parseLyrics(content)
  assert.deepEqual(Array.from(lyric.parsedLyrics, row => row.time), Array.from(updates[0], row => row.time / 1000))
  assert.deepEqual(Array.from(lyric.parsedLyrics.slice(0, 2), row => row.time), [0, 0])
  assert.equal(lyric.parsedLyrics[3].time, 79)
  lyric.activateLyricLine(2, { type: 'keydown' }, lyric.lyricContentKey)
  assert.equal(emitted.find(event => event.name === 'seek').value, 12)

  player.currentLyrics = '[00:03.00]a different version'
  assert.equal(player.presentedLyricTiming.offsetMs, 0)
  player.setLyricTiming({ offsetMs: 250 }, key)
  assert.equal(updates.length, 1)
  saved.set(key, JSON.stringify({ offsetMs: -2500, rate: 1025 }))
  player.currentLyrics = content.replaceAll('\n', '\r\n')
  player.lyricTimingOverride = null
  assert.equal(player.presentedLyricTimingKey, key)
  assert.deepEqual({ ...player.presentedLyricTiming }, { offsetMs: -500 })
  player.currentSong = { ...song('A'), source: 'cloud', sourceUserId: '3' }
  assert.equal(player.presentedLyricTiming.offsetMs, 0)
  player.currentSong = song('A')
  player.setLyricTiming({ offsetMs: 0 }, key)
  assert.equal(saved.has(key), false)
})

test('settings lyric calibration exposes timed lyrics and retries only the version that failed to save', t => {
  const entries = new Map()
  let canWrite = false
  const storage = {
    getItem: key => entries.get(key),
    setItem(key, value) {
      if (!canWrite) throw new Error('Storage unavailable')
      entries.set(key, value)
    }
  }
  const { player } = createPlayer(t, { localStorage: storage })
  assert.equal(player.lyricTimingSettings, null)
  player.currentSong = song('A')
  player.isLyricPlaceholder = false
  player.currentLyrics = 'A lyric without timestamps'
  assert.equal(player.lyricTimingSettings, null)

  player.currentLyrics = '[00:03.00]Timed lyric'
  const key = player.lyricTimingSettings.key
  const timing = { offsetMs: 500 }
  player.setLyricTiming(timing, key)
  assert.match(player.lyricTimingSettings.error, /保存失败/)
  assert.deepEqual({ ...player.lyricTimingSettings.timing }, timing)
  canWrite = true
  player.currentLyrics = '[00:04.00]A newer version'
  player.retryLyricTiming(key)
  assert.equal(entries.has(key), false)
  player.currentLyrics = '[00:03.00]Timed lyric'
  player.retryLyricTiming(key)
  assert.deepEqual(JSON.parse(entries.get(key)), timing)
  assert.equal(player.lyricTimingSettings.error, '')
})

test('pending candidates never replace the confirmed physical deck, clock or playback events', async t => {
  const next = deferred()
  const { player, decks } = createPlayer(t, { getSongUrl: hash => hash === 'B' ? next.promise
    : Promise.resolve({ status: 1, url: `https://example.test/${hash}.mp3` }) })
  await player.requestSong(song('A'))
  const active = player.getActiveAudio()
  active.currentTime = 42
  const request = player.requestSong(song('B'))
  active.currentTime = 43
  decks[1].emit('timeupdate')
  decks[1].emit('pause')
  assert.equal(player.getPlaybackSnapshot().playbackState.currentTime, 43)
  assert.equal(player.getAnimationPlaybackTime(), 43)
  assert.equal(player.isPlaying, true)
  next.resolve({ status: 0 })
  assert.equal(await request, false)
  assert.equal(player.getActiveAudio(), active)
  assert.equal(active.src, 'https://example.test/A.mp3')
  assert.equal(active.currentTime, 43)
  assert.equal(active.playCount, 1)
  assert.equal(decks[1].src, '')
})

test('play and pause reverse the audible envelope and explicit media actions keep their intent', async t => {
  const { player, sandbox, actions } = createPlayer(t)
  let now = 0
  const tasks = new Map()
  const productionFade = sandbox.createPlaybackFade
  sandbox.createPlaybackFade = applyGain => productionFade(applyGain, { now: () => now,
    schedule: (callback, delay) => { tasks.set(callback, now + delay); return callback },
    cancelSchedule: callback => tasks.delete(callback) })
  function advance(milliseconds) {
    const target = now + milliseconds
    while (tasks.size) {
      const [callback, time] = [...tasks].sort((left, right) => left[1] - right[1])[0]
      if (time > target) break
      tasks.delete(callback)
      now = time
      callback()
    }
    now = target
  }
  await player.loadSong(song('A'))
  const audio = player.getActiveAudio()
  assert.equal(audio.volume, 0)
  advance(150)
  assert.equal(audio.volume, 0.8)

  player.initMediaSessionHandlers()
  actions.get('pause')()
  advance(64)
  const faded = audio.volume
  assert.ok(faded > 0 && faded < 0.8)
  assert.equal(audio.paused, false)
  assert.equal(player.getPlaybackSnapshot().playbackState.isPlaying, false)
  actions.get('pause')()
  assert.equal(audio.volume, faded)
  player.handleVolumeChange(50)
  assert.ok(Math.abs(audio.volume - faded * 0.5 / 0.8) < 0.000001)
  actions.get('play')()
  advance(150)
  assert.equal(audio.volume, 0.5)
  assert.equal(audio.paused, false)
  assert.equal(player.getPlaybackSnapshot().playbackState.isPlaying, true)
  assert.equal(audio.playCount, 1)

  player.togglePlay()
  advance(150)
  assert.equal(audio.volume, 0)
  assert.equal(audio.paused, true)
  assert.equal(player.volume, 50)
  await actions.get('play')()
  assert.equal(audio.volume, 0)
  advance(150)
  assert.equal(audio.volume, 0.5)
  assert.equal(audio.paused, false)

  player.togglePlay()
  player.stopPlayback()
  advance(150)
  assert.equal(tasks.size, 0)
  assert.equal(audio.src, '')
  assert.equal(audio.paused, true)
})

test('manual overlap has a bounded 150ms envelope and mute/pause controls both physical decks', async t => {
  const store = qualityStore()
  store.settings.playback.smoothTrackSwitch = true
  const { player, decks, sandbox } = createPlayer(t, { useSettingsStore: () => store })
  let clock = 0
  const frames = new Map()
  let id = 0
  player.audioTransition = sandbox.createPlaybackTransition({ getVolume: () => player.volume / 100,
    getMuted: () => player.isMuted, release: audio => player.releaseAudioDeck(audio), now: () => clock,
    schedule: callback => { frames.set(++id, callback); return id }, cancelSchedule: timer => frames.delete(timer) })
  await player.requestSong(song('A'))
  const old = player.getActiveAudio()
  await player.requestSong(song('B'))
  const current = player.getActiveAudio()
  assert.notEqual(old, current)
  assert.equal(current.volume, 0)
  assert.equal(old.volume, 0.8)
  clock = 75
  player.audioTransition.refresh()
  assert.equal(current.volume, 0.4)
  assert.equal(old.volume, 0.4)
  player.handleVolumeChange(60)
  assert.ok(current.volume + old.volume <= 0.600001)
  player.toggleMute()
  assert.ok(decks.every(deck => deck.muted))
  player.togglePlay()
  assert.ok(decks.every(deck => deck.paused))
  assert.equal(old.src, '')
  assert.equal(frames.size, 0)
  assert.equal(current.volume, 0.6)
  player.togglePlay()
  await flush()
  assert.equal(current.paused, false)
  assert.equal(old.paused, true)
})

test('preparing one next song leaves priority, history and persistent cache untouched and is adopted once', async t => {
  const store = qualityStore()
  store.settings.playback.preloadNextTrack = true
  const urls = []
  const preloads = []
  const cached = []
  const { player } = createPlayer(t, { useSettingsStore: () => store,
    getSongUrl: async (hash, album, audio, quality, options) => {
      urls.push(hash)
      if (options.preload) preloads.push(hash)
      return { status: 1, url: `https://example.test/${hash}.mp3` }
    } })
  player.cachePlayedSong = () => cached.push(player.currentSong.hash)
  player.playlist = ['A', 'B', 'C'].map(song)
  player.playNextQueue = [player.playlist[2]]
  await player.requestSong(player.playlist[0])
  await flush()
  assert.equal(player.preparedNext.song.hash, 'C')
  assert.equal(player.preparedNext.ready, true)
  assert.deepEqual(urls, ['A', 'C'])
  assert.deepEqual(preloads, ['C'])
  assert.deepEqual(cached, ['A'])
  assert.equal(player.playNextQueue.length, 1)
  assert.equal(player.currentIndex, 0)
  await player.playNext()
  assert.equal(player.currentSong.hash, 'C')
  assert.equal(player.playNextQueue.length, 0)
  assert.equal(urls.filter(hash => hash === 'C').length, 1)
  assert.deepEqual(cached, ['A', 'C'])
})

test('next preparation retargets priority changes and rejects different quality or cloud identity', async t => {
  const store = qualityStore()
  store.settings.playback.preloadNextTrack = true
  const calls = []
  const { player } = createPlayer(t, { useSettingsStore: () => store,
    getSongUrl: async (hash, album, id, quality) => { calls.push(`${hash}:${quality}`); return { status: 1, url: `https://example.test/${hash}-${quality}.mp3` } },
    getCloudSongUrl: async track => { calls.push(`cloud:${track.hash}`); return { status: 1, url: `https://example.test/cloud-${track.hash}.mp3` } }
  })
  player.playlist = ['A', 'B', 'C'].map(song)
  await player.requestSong(player.playlist[0])
  await flush()
  const old = player.preparedNext
  player.playNextQueue = [player.playlist[2]]
  player.refreshNextPreparation()
  await flush()
  assert.equal(old.controller.signal.aborted, true)
  assert.equal(player.preparedNext.song.hash, 'C')
  await player.requestSong(player.playlist[1], 'select', { quality: '320' })
  assert.ok(calls.includes('B:320'))
  await player.requestSong({ ...song('B'), source: 'cloud', sourceUserId: 'owner' })
  assert.ok(calls.includes('cloud:B'))
  assert.equal(player.currentSong.source, 'cloud')
})

test('latest queued selection followed by pause stays paused when a superseded request drains', async t => {
  const stalled = deferred()
  const { player, decks } = createPlayer(t, { getSongUrl: hash => hash === 'B' ? stalled.promise
    : Promise.resolve({ status: 1, url: `https://example.test/${hash}.mp3` }) })
  await player.requestSong(song('A'))
  const first = player.requestSong(song('B'))
  player.requestSong(song('C'))
  player.togglePlay()
  await first
  await flush()
  assert.equal(player.currentSong.hash, 'C')
  assert.equal(player.isPlaying, false)
  assert.ok(decks.every(deck => deck.paused))
  assert.equal(player.getActiveAudio().playCount, 0)
  stalled.resolve({ status: 1, url: 'https://example.test/B.mp3' })
  await flush()
  assert.equal(player.currentSong.hash, 'C')
})

test('ready-next automatic overlap and the outgoing ended event advance only once', async t => {
  const store = qualityStore()
  Object.assign(store.settings.playback, { preloadNextTrack: true, smoothTrackSwitch: true })
  const { player, sandbox } = createPlayer(t, { useSettingsStore: () => store })
  const instances = []
  sandbox.window.electronAPI = { updateTrack: (track, instance) => {
    if (track) instances.push({ trackId: track.trackId, ...instance })
  } }
  player.playlist = ['A', 'B', 'C'].map(song)
  await player.requestSong(player.playlist[0])
  await flush()
  const old = player.getActiveAudio()
  old.currentTime = 179.5
  player.maybeAdvanceAutomatically()
  old.ended = true
  player.handleEnded({ target: old })
  await flush()
  assert.equal(player.currentSong.hash, 'B')
  assert.equal(player.trackTransition, 'auto')
  player.handleEnded({ target: old })
  assert.equal(player.currentSong.hash, 'B')
  assert.deepEqual(instances, [
    { trackId: 'A', id: 1, natural: false },
    { trackId: 'B', id: 2, natural: true }
  ])
})

test('confirmed trailing silence repeats a single song without another audio source', async t => {
  const store = qualityStore()
  store.settings.playback.skipTrailingSilence = true
  const { player, decks } = createPlayer(t, { useSettingsStore: () => store })
  player.playlist = ['A', 'B'].map(song)
  await player.requestSong(player.playlist[0])
  player.playMode = 'single'
  player.tailAnalysis = { skipAt: 170.25 }
  const active = player.getActiveAudio()
  active.currentTime = 170
  player.maybeAdvanceAutomatically()
  active.currentTime = 170.3
  player.maybeAdvanceAutomatically()
  await flush()
  assert.equal(player.currentSong.hash, 'A')
  assert.equal(player.getActiveAudio(), active)
  assert.equal(active.currentTime, 0)
  assert.equal(active.playCount, 2)
  assert.equal(decks[1].playCount, 0)
  player.handleEnded({ target: active })
  assert.equal(active.playCount, 2)
})

test('seek retires outgoing audio and drag or buffering prevents automatic silence skip', async t => {
  const store = qualityStore()
  Object.assign(store.settings.playback, { smoothTrackSwitch: true, skipTrailingSilence: true })
  const { player } = createPlayer(t, { useSettingsStore: () => store })
  player.playlist = ['A', 'B'].map(song)
  await player.requestSong(player.playlist[0])
  const old = player.getActiveAudio()
  await player.requestSong(player.playlist[1])
  player.handleSeek(90)
  assert.equal(old.src, '')
  assert.equal(player.getActiveAudio().currentTime, 90)
  assert.equal(player.getActiveAudio().volume, 0.8)
  player.tailAnalysis = { skipAt: 91 }
  player.naturalAdvanceSinceSeek = 1
  player.getActiveAudio().currentTime = 92
  player.isDragging = true
  player.maybeAdvanceAutomatically()
  assert.equal(player.currentSong.hash, 'B')
  player.isDragging = false
  player.desktopAudioWaiting = true
  player.maybeAdvanceAutomatically()
  assert.equal(player.currentSong.hash, 'B')
})

test('reactive mounted preparation failure releases its lease immediately and leaves active audio untouched', async t => {
  const store = qualityStore()
  const releases = []
  const { getPlayer, sandbox } = mountPlayer(t, ['A', 'B'].map(song), { useSettingsStore: () => store })
  await flush()
  const player = getPlayer()
  const active = player.getActiveAudio()
  sandbox.window.electronAPI = { playlistCache: { getSource: async () => cachedSource('B'),
    releaseSource: async lease => releases.push(lease) } }
  const spare = player.getAudioDeck(1 - player.activeAudioSlot)
  spare.load = () => { if (spare.src) queueMicrotask(() => spare.emit('error')) }
  store.settings.playback.preloadNextTrack = true
  player.refreshNextPreparation()
  await flush()
  assert.deepEqual(releases, ['B-128'])
  assert.equal(player.preparedNext.failed, true)
  assert.equal(spare.src, '')
  assert.equal(active.src, 'https://example.test/A.mp3')
  assert.equal(active.paused, false)
})

test('outgoing cache lease survives overlap and clear releases both decks', async t => {
  const store = qualityStore()
  store.settings.playback.smoothTrackSwitch = true
  const released = []
  const { player, decks, sandbox } = createPlayer(t, { useSettingsStore: () => store })
  sandbox.window.electronAPI = { playlistCache: { getSource: async request => cachedSource(request.hash),
    releaseSource: async lease => released.push(lease) } }
  await player.requestSong(song('A'))
  await player.requestSong(song('B'))
  assert.deepEqual(released, [])
  assert.equal(player.audioTransition.active, true)
  player.audioTransition.settle()
  assert.deepEqual(released, ['A-128'])
  player.stopPlayback()
  assert.deepEqual(released, ['A-128', 'B-128'])
  assert.ok(decks.every(deck => !deck.src && deck.paused))
})

test('a timed-out optional cache lookup continues online and releases a late lease', async t => {
  const lookup = deferred()
  const releases = []
  let expireCache
  let cacheWait
  let urls = 0
  const { player, sandbox } = createPlayer(t, {
    setTimeout(callback, delay) {
      if (!expireCache) { cacheWait = delay; expireCache = callback; return { cacheWait: true } }
      return setTimeout(callback, delay)
    },
    getSongUrl: async () => { urls++; return { status: 1, url: 'https://example.test/A.mp3' } }
  })
  sandbox.window.electronAPI = { playlistCache: { getSource: () => lookup.promise,
    releaseSource: async lease => releases.push(lease) } }
  const loading = player.requestSong(song('A'))
  await flush()
  assert.ok(cacheWait > 0 && cacheWait <= 250, 'a slow cache cannot delay an online request by the media timeout')
  expireCache()
  assert.equal(await loading, true)
  assert.equal(urls, 1)
  lookup.resolve(cachedSource('A'))
  await flush()
  assert.deepEqual(releases, ['A-128'])
  assert.equal(player.getActiveAudio().src, 'https://example.test/A.mp3')
})

test('tail analysis rejects unknown or mismatching actual quality and releases cross-account late leases', async t => {
  let session = 1
  const pending = deferred()
  const released = []
  let reads = 0
  const { player, sandbox } = createPlayer(t, { getPlaylistCacheSessionVersion: () => session })
  sandbox.window.electronAPI = { playlistCache: {
    getSource: async () => { reads++; return reads === 1 ? cachedSource('A', '320') : pending.promise },
    releaseSource: async lease => released.push(lease)
  } }
  assert.equal(await player.readTailAnalysisSource({ hash: 'A' }), null)
  assert.equal(reads, 0)
  player.currentQuality = { format: 'mp3', bitrate: 128, confirmed: true }
  assert.equal(await player.readTailAnalysisSource({ hash: 'A' }), null)
  assert.deepEqual(released, ['A-320'])
  const analysis = player.readTailAnalysisSource({ hash: 'A' })
  await flush()
  session++
  pending.resolve(cachedSource('A'))
  assert.equal(await analysis, null)
  assert.deepEqual(released, ['A-320', 'A-128'])
})

test('natural overlap lasts 600ms and a new manual selection immediately reuses only the retired deck', async t => {
  const store = qualityStore()
  Object.assign(store.settings.playback, { preloadNextTrack: true, smoothTrackSwitch: true })
  const { player, decks, sandbox } = createPlayer(t, { useSettingsStore: () => store })
  let clock = 0
  const frames = new Map()
  let id = 0
  player.audioTransition = sandbox.createPlaybackTransition({ getVolume: () => 0.8, getMuted: () => false,
    release: audio => player.releaseAudioDeck(audio), now: () => clock,
    schedule: callback => { frames.set(++id, callback); return id }, cancelSchedule: timer => frames.delete(timer) })
  player.playlist = ['A', 'B', 'C'].map(song)
  await player.requestSong(player.playlist[0])
  await flush()
  const first = player.getActiveAudio()
  first.currentTime = 179.5
  player.maybeAdvanceAutomatically()
  await flush()
  const second = player.getActiveAudio()
  clock = 300
  player.audioTransition.refresh()
  assert.equal(first.volume, 0.4)
  assert.equal(second.volume, 0.4)
  await player.requestSong(player.playlist[2])
  assert.equal(player.getActiveAudio(), first)
  assert.equal(player.currentSong.hash, 'C')
  assert.equal(decks.length, 2)
  assert.equal(second.src, 'https://example.test/B.mp3')
  clock = 450
  player.audioTransition.refresh()
  assert.equal(second.src, '')
  assert.equal(first.volume, 0.8)
  assert.equal(frames.size, 0)
})

test('automatic unavailable-track retries retain a pause made after the original next request', async t => {
  for (const failure of ['url', 'play']) {
    const unavailable = deferred()
    const { player, audio, decks } = createPlayer(t, {
      getSongUrl: hash => hash === 'B' && failure === 'url' ? unavailable.promise
        : Promise.resolve({ status: 1, url: `https://example.test/${hash}.mp3` })
    })
    player.playlist = ['A', 'B', 'C'].map(song)
    await player.requestSong(player.playlist[0])
    const basePlay = audio.play.bind(audio)
    if (failure === 'play') audio.play = () => audio.src.endsWith('/B.mp3') ? unavailable.promise : basePlay()
    const next = player.playNext()
    await flush()
    player.togglePlay()
    if (failure === 'url') unavailable.resolve({ status: 0, error_msg: 'Unavailable song' })
    else unavailable.reject(new Error('Unsupported candidate media'))
    await next
    await flush()
    assert.equal(player.currentSong.hash, 'C', failure)
    assert.equal(player.isPlaying, false, failure)
    assert.ok(decks.every(deck => deck.paused), failure)
    assert.equal(player.getActiveAudio().playCount, 0, `${failure}: succeeding candidate must never autoplay`)
  }
})
