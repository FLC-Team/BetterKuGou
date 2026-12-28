<script setup>
import { logger } from './utils/logger.js'

import { ref, reactive, provide, computed, h, defineAsyncComponent, onMounted, onBeforeUnmount, watch, nextTick } from 'vue'
import { TitleBar, Sidebar, MusicPlayer } from './components/index.js'
import HomeView from './views/HomeView.vue'
import PageLoadingView from './views/PageLoadingView.vue'
import { clearLoginInfo, getLoginInfo, isLoggedIn } from './api/auth.js'
import { KUGOU_AUTH_EXPIRED_EVENT } from './api/music.js'
import { prioritizeAccountMusicRead, resetAccountMusicReads, scheduleMusicRead } from './api/musicReads.js'
import * as libraryApi from './api/library.js'
import { createMusicLibrary } from './utils/musicLibrary.js'
import { buildSongShareText } from './utils/musicSharing.js'
import { findQueueSongIndex, librarySongKey } from './utils/libraryMetadata.js'
import { useSettingsStore } from './stores/settingsStore.js'
import { createListenTogether } from './stores/listenTogether.js'
import { cloneDeep } from './utils/objectUtils.js'
import { normalizeShortcut, shortcutFromEvent } from './utils/keyboardShortcuts.js'
import { getSongSearchKeyword } from './utils/songMetadata.js'
import { normalizeSearchHistory, readSearchHistory, writeSearchHistory } from './utils/searchHistory.js'
import { initializePlaylistCacheSession, getPlaylistCacheAPI, callPlaylistCache } from './utils/playlistCache.js'
import ThemeRecovery from './components/common/ThemeRecovery.vue'
import AppDialog from './components/common/AppDialog.vue'
import { backgroundImageUrl } from '../electron/backgroundImage.mjs'
import { createWallpaperThemePatch } from './themes/wallpaperTheme.js'
import { loadBackgroundSample } from './utils/backgroundPaletteCache.js'
import { resolveTheme, setMainBackgroundVisible } from './utils/themeManager.js'

/** 非首页界面首次使用时加载，保留原组件名供 KeepAlive 缓存。 */
function createLazyView(name, loader, options = {}) {
  return defineAsyncComponent({
    loader,
    loadingComponent: options.floating
      ? { name: 'FloatingPageLoadingView', render: () => h(PageLoadingView, { floating: true }) }
      : PageLoadingView,
    delay: 120,
    onError(error, _retry, fail) {
      logger.error('App', `加载${name}界面失败`, error)
      fail()
    }
  })
}

const LoginView = createLazyView('登录', () => import('./views/LoginView.vue'))
const FavoriteView = createLazyView('收藏与歌单', () => import('./views/FavoriteView.vue'))
const SettingsView = createLazyView('设置', () => import('./views/SettingsView.vue'))
const PersonalFMView = createLazyView('私人 FM', () => import('./views/PersonalFMView.vue'))
const DailyRecommendView = createLazyView('每日推荐', () => import('./views/DailyRecommendView.vue'))
const RankDetailView = createLazyView('排行榜', () => import('./views/RankDetailView.vue'))
const SearchView = createLazyView('搜索', () => import('./views/SearchView.vue'))
const ArtistView = createLazyView('歌手', () => import('./views/ArtistView.vue'))
const AlbumDetailView = createLazyView('专辑', () => import('./views/AlbumDetailView.vue'))
const DiscoverView = createLazyView('发现', () => import('./views/DiscoverView.vue'))
const MyMusicView = createLazyView('我的音乐', () => import('./views/MyMusicView.vue'))
const ListenTogetherView = createLazyView('一起听', () => import('./views/ListenTogetherView.vue'))
const SongDetailsPanel = createLazyView('歌曲详情', () => import('./components/common/SongDetailsPanel.vue'), { floating: true })
const PlaylistDialog = createLazyView('歌单管理', () => import('./components/common/PlaylistDialog.vue'), { floating: true })
const ThemeStudio = createLazyView('外观编辑器', () => import('./components/common/ThemeStudio.vue'), { floating: true })
const ProfileEditor = createLazyView('账号资料', () => import('./components/common/ProfileEditor.vue'), { floating: true })

const themeStudioOpen = ref(false)
const profileEditorOpen = ref(false)
const settingsViewRef = ref(null)
const requestedSettingsSection = ref('')
watch(settingsViewRef, view => {
  if (view && requestedSettingsSection.value) {
    view.scrollToSection(requestedSettingsSection.value)
    requestedSettingsSection.value = ''
  }
})
const preparingInstall = ref(false)
const appDialog = ref(null)
const askAppDialog = options => appDialog.value?.ask(options)
provide('askAppDialog', askAppDialog)
let installPreparationRequestId = null
let unsubscribeInstallPreparation = null
const installBlockedEvents = ['pointerdown', 'click', 'keydown', 'input', 'change', 'submit']

function blockInputDuringInstall(event) {
  if (!preparingInstall.value) return
  event.preventDefault()
  event.stopImmediatePropagation()
}

function setInstallPreparation(active) {
  if (active && !preparingInstall.value) {
    navigationVersion++
    navigationPending.value = false
  }
  preparingInstall.value = active
  for (const name of installBlockedEvents) {
    if (active) document.addEventListener(name, blockInputDuringInstall, true)
    else document.removeEventListener(name, blockInputDuringInstall, true)
  }
}

/** 安装器明确请求后，等草稿和最终会话落盘才确认；取消使迟到的保存结果失效。 */
async function handleInstallPreparation(message) {
  const api = window.electronAPI?.updates
  if (!message || typeof message.requestId !== 'string') return
  if (message.phase === 'canceled') {
    if (installPreparationRequestId !== message.requestId) return
    installPreparationRequestId = null
    setInstallPreparation(false)
    resetAutoLyricTimer()
    queueSessionPersist()
    return
  }
  if (message.phase !== 'prepare' || installPreparationRequestId || !api?.completePrepareForInstall) return
  const requestId = message.requestId
  installPreparationRequestId = requestId
  setInstallPreparation(true)
  clearAutoLyricTimer()
  cancelPendingSessionSave()
  const isCurrent = () => installPreparationRequestId === requestId && !isAppUnmounting
  try {
    await nextTick()
    if (!isCurrent()) return
    if (!settingsReady.value) throw new Error('设置尚未就绪，无法准备更新')
    if (settingsViewRef.value && !await settingsViewRef.value.flushEditableSettings()) {
      throw new Error('设置草稿保存失败')
    }
    if (!isCurrent()) return
    await nextTick()
    // MediaSession、已开始的异步选歌及自然续播不经过 DOM。写入期间若它们
    // 改变歌曲、队列或跳转位置，重新保存，不能确认一个已过期的快照。
    while (isCurrent()) {
      const snapshot = collectSessionSnapshot()
      if (hasPlayer.value && shouldPersistSession() && !Object.keys(snapshot).length) {
        throw new Error('歌曲尚未加载完成，无法确认最终播放会话')
      }
      const capturedAt = Date.now()
      if (Object.keys(snapshot).length) await saveSessionSnapshot(snapshot)
      if (!isCurrent()) return
      await flushPendingSettings()
      await nextTick()
      if (!isCurrent()) return
      if (sameInstallSession(snapshot, collectSessionSnapshot(), capturedAt)) break
    }
    if (!isCurrent()) return
    const result = await api.completePrepareForInstall(requestId, { success: true })
    if (isCurrent() && (result?.success === false || result?.accepted === false)) {
      installPreparationRequestId = null
      setInstallPreparation(false)
      resetAutoLyricTimer()
    }
  } catch (error) {
    if (!isCurrent()) return
    logger.error('App', '安装前保存状态失败', error)
    try {
      await api.completePrepareForInstall(requestId, { success: false, errorCode: 'SAVE_FAILED' })
    } catch (reportError) {
      logger.error('App', '报告安装准备失败时通信异常', reportError)
    } finally {
      if (isCurrent()) {
        installPreparationRequestId = null
        setInstallPreparation(false)
        resetAutoLyricTimer()
      }
    }
  }
}

/** 自然播放时间允许前进，选歌、暂停、音量、队列和实际跳转必须重新保存。 */
function sameInstallSession(saved, current, capturedAt) {
  const withoutClock = value => {
    const copy = { ...value }
    if (copy.playbackState) {
      copy.playbackState = { ...copy.playbackState }
      delete copy.playbackState.currentTime
      delete copy.playbackState.duration
      if (copy.playbackState.shuffle) {
        copy.playbackState.shuffle = { ...copy.playbackState.shuffle }
        delete copy.playbackState.shuffle.listening
      }
    }
    return copy
  }
  if (JSON.stringify(withoutClock(saved)) !== JSON.stringify(withoutClock(current))) return false
  if (!saved.playbackState || !current.playbackState) return true
  const elapsed = saved.playbackState.isPlaying ? Math.max(0, Date.now() - capturedAt) / 1000 : 0
  const savedTime = Number(saved.playbackState.currentTime)
  const currentTime = Number(current.playbackState.currentTime)
  if (saved.playbackState.isPlaying) {
    // 缓冲中 isPlaying 仍可能为 true；停留原位置也是有效的自然播放状态。
    return currentTime >= savedTime - .05 && currentTime <= savedTime + elapsed + 1
  }
  return Math.abs(currentTime - savedTime) <= .05
}

async function prepareThemeRecovery(base) {
  return settingsViewRef.value?.prepareThemeRecovery(base)
}

logger.trace('App', 'App.vue loaded')

// 控制显示登录界面
const showLogin = ref(false)

// 控制显示设置界面
const showSettings = ref(false)

// 用户登录状态
const userLoggedIn = ref(false)
const userInfo = ref(null)

// 当前视图
const currentView = ref('home')

// 排行榜数据（用于传递给RankDetailView）
const rankData = ref(null)
// 歌手页面数据
const artistData = ref(null)
// 专辑页面数据
const albumData = ref(null)

// 搜索数据
const searchQuery = ref('')
const searchDraft = ref('')
const searchResults = ref(null)
const searchHistory = ref([])
const searchHistoryError = ref('')
const searchHistoryPendingSave = ref(false)
const searchHistoryOwner = computed(() => userLoggedIn.value && userInfo.value?.userid ? `user:${userInfo.value.userid}` : 'guest')

/** Persist submitted searches separately from settings, and keep one account's keywords out of another account's UI. */
function loadSearchHistory() {
  searchHistory.value = []
  searchHistoryPendingSave.value = false
  try {
    searchHistory.value = readSearchHistory(searchHistoryOwner.value)
    searchHistoryError.value = ''
  } catch (error) {
    logger.warn('App', '读取本机搜索历史失败', error)
    searchHistoryError.value = '暂时无法读取搜索历史，仍可正常搜索。'
  }
}
function persistSearchHistory() {
  try {
    writeSearchHistory(searchHistoryOwner.value, searchHistory.value)
    searchHistoryPendingSave.value = false
    searchHistoryError.value = ''
  } catch (error) {
    logger.warn('App', '保存本机搜索历史失败', error)
    searchHistoryPendingSave.value = true
    searchHistoryError.value = '搜索历史尚未保存，重启后可能恢复旧记录。'
  }
}
function clearSearchHistory() {
  searchHistory.value = []
  persistSearchHistory()
}
function retrySearchHistory() {
  if (searchHistoryPendingSave.value) persistSearchHistory()
  else loadSearchHistory()
}
watch(searchHistoryOwner, loadSearchHistory, { immediate: true, flush: 'sync' })

// 用户歌单列表（TODO: 从API获取）
const userPlaylists = ref([
  // 示例数据，后续需要从API获取
  // { id: 1, name: '我喜欢的音乐' },
  // { id: 2, name: '每日推荐' },
])
const selectedPlaylistId = ref(null)
const selectedPlaylistData = ref(null)
const userPlaylistsLoaded = ref(false)
const userPlaylistsError = ref('')
const libraryNotice = ref('')
const libraryNoticeType = ref('info')
const libraryNoticeRevision = ref(0)

/** 同一操作重复完成时也重新提醒，具体气泡由全局 Fue 通知承载。 */
function showLibraryNotice(message, type = 'info') {
  libraryNotice.value = message
  libraryNoticeType.value = type
  libraryNoticeRevision.value++
}

const libraryNoticeActions = computed(() => {
  const actions = []
  if (libraryNotice.value.includes('收藏')) actions.push({ label: '打开我喜欢', run: () => { handleNavigate('favorite'); libraryNotice.value = '' } })
  if (libraryNotice.value.includes('下载')) actions.push({ label: '我的音乐', run: () => { handleNavigate('my-music'); libraryNotice.value = '' } })
  return actions
})
const playlistDialog = ref(null)
const detailsSong = ref(null)
const detailsResource = ref(null)
const detailsVisible = ref(false)
const detailsPanelMounted = ref(false)
const playlistCacheState = ref(null)
let playlistCacheTask = Promise.resolve(null)
let unsubscribePlaylistCache = null
let unsubscribePlaylistCacheAuth = null
let playlistCacheInitialization = 0
let playlistCacheReady = false
const pageSessionVersion = ref(0)
let offlineSelectionKey = ''
const favoritesRevision = ref(0)
const cachedPageNames = ['HomeView', 'FavoriteView', 'RankDetailView', 'AlbumDetailView', 'ArtistView', 'SearchView', 'DailyRecommendView', 'DiscoverView', 'MyMusicView']
const pageSessionKey = computed(() => `${userLoggedIn.value ? userInfo.value?.userid || 'user' : 'guest'}:${pageSessionVersion.value}`)
const pageScrollPositions = new WeakMap()
const navigationHistory = ref([])
const navigationPending = ref(false)
const canGoBack = computed(() => !navigationPending.value && !preparingInstall.value && (showLogin.value || navigationHistory.value.length > 0))
const playlistDirectoryReadKey = 'playlist-directory'
const favoriteRefreshReadKey = 'favorite-refresh'
let navigationVersion = 0
let playlistDirectoryRequestId = 0
let playlistDirectoryTask = null
let onlineUserPlaylists = []
const removedPlaylistIds = new Set()

/** 账户改变后释放私有页面缓存；仅打开登录页面不影响已有页面。 */
const resetPageSession = () => {
  together.reset()
  musicPlayerRef.value?.resetShuffleAccount?.()
  profileEditorOpen.value = false
  resetAccountMusicReads()
  musicLibrary.reset()
  appDialog.value?.cancelLocal()
  libraryNotice.value = ''
  playlistDialog.value = null
  detailsVisible.value = false
  detailsPanelMounted.value = false
  detailsSong.value = null
  detailsResource.value = null
  playlistIntentVersion++
  navigationVersion++
  navigationPending.value = false
  navigationHistory.value = []
  pageSessionVersion.value++
  offlineSelectionKey = ''
  playlistDirectoryRequestId++
  playlistDirectoryTask = null
  userPlaylistsLoaded.value = false
  userPlaylistsError.value = ''
  userPlaylists.value = []
  onlineUserPlaylists = []
  removedPlaylistIds.clear()
  selectedPlaylistId.value = null
  selectedPlaylistData.value = null
  playlistCacheState.value = null
  playlistCacheReady = false
}

/** 保留当前账号最近打开歌单的离线入口，在线目录仍提供最新名称和顺序。 */
function mergeCachedPlaylistDirectory(lists) {
  const marked = lists.filter(item => item.isFavorite && item.listId != null)
  const favorite = marked.length === 1 ? marked[0] : musicLibrary.state.resource
  const result = lists.map(item => favorite?.listId != null && String(item.listId) === String(favorite.listId)
    ? { ...item, name: '我喜欢', isFavorite: true } : item)
  const known = new Set(result.map(item => String(item.id)))
  for (const item of playlistCacheState.value?.playlists || []) {
    if (item?.id == null || known.has(String(item.id))) continue
    known.add(String(item.id))
    result.push({ id: item.id, name: item.isFavorite ? '我喜欢' : item.name || '歌单', count: item.total || 0, isFavorite: item.isFavorite === true })
  }
  return result
}

/** 缓存广播与页面使用同一账号身份；旧快照不能恢复上一账号的侧栏。 */
function applyPlaylistCacheState(state) {
  const userId = localStorage.getItem('kugou_userid')
  if (!playlistCacheReady || !state || !userLoggedIn.value || !userId || String(state.userId) !== String(userId)) return
  const previous = playlistCacheState.value
  if (previous && (Number(state.generation) < Number(previous.generation) ||
      (state.generation === previous.generation && Number(state.revision) < Number(previous.revision)))) return
  if (state.authExpired === true || state.error?.code === 'KUGOU_AUTH_EXPIRED') {
    handleAuthExpired()
    return
  }
  playlistCacheState.value = state
  userPlaylists.value = mergeCachedPlaylistDirectory(onlineUserPlaylists)
}

/** 先初始化桌面账号并恢复目录，后续网络请求和播放器共享这次初始化。 */
function initializeAccountPlaylistCache() {
  const initialization = ++playlistCacheInitialization
  playlistCacheReady = false
  if (!window.electronAPI?.playlistCache) return Promise.resolve(null)
  const identity = userLoggedIn.value ? {
    userId: localStorage.getItem('kugou_userid'), token: localStorage.getItem('kugou_token')
  } : null
  playlistCacheTask = initializePlaylistCacheSession(identity).then(async state => {
    if (initialization !== playlistCacheInitialization) return null
    if (identity && !state) state = await getPlaylistCacheAPI()?.getState?.()
    if (initialization !== playlistCacheInitialization) return null
    playlistCacheReady = Boolean(identity)
    applyPlaylistCacheState(state)
    return state
  }).catch(error => {
    logger.warn('App', '初始化歌单缓存失败', { name: error?.name, message: error?.message })
    return null
  })
  return playlistCacheTask
}

if (window.electronAPI?.playlistCache?.onState) {
  unsubscribePlaylistCache = window.electronAPI.playlistCache.onState(applyPlaylistCacheState)
}
if (window.electronAPI?.playlistCache?.onAuthExpired) {
  unsubscribePlaylistCacheAuth = window.electronAPI.playlistCache.onAuthExpired(event => {
    const state = playlistCacheState.value
    if (playlistCacheReady && state && String(event?.userId) === String(state.userId) &&
        event?.generation === state.generation) handleAuthExpired()
  })
}

/** 恢复网络只重试网络失败的既有任务；暂停、清理与权限状态由服务保留。 */
function handlePlaylistCacheOnline() {
  if (!userLoggedIn.value || isAppUnmounting || !window.electronAPI?.playlistCache) return
  callPlaylistCache('retryNetwork').catch(error => {
    logger.warn('App', '恢复离线缓存网络任务失败', { name: error?.name })
  })
}

/** 独立滚动容器随页面缓存，并在脱离文档前保存真实滚动位置。 */
const rememberPageScroll = (element) => {
  pageScrollPositions.set(element, element.scrollTop)
  element.inert = true
}
const restorePageScroll = (element) => {
  element.inert = false
  const scrollTop = pageScrollPositions.get(element) || 0
  nextTick(() => {
    if (element.isConnected) element.scrollTop = scrollTop
  })
}

// 播放器状态
const currentSong = ref(null)
const playlist = ref([])
const playlistIndex = ref(0)
let playlistIntentVersion = 0
const together = createListenTogether({
  user: () => userInfo.value,
  player: () => musicPlayerRef.value,
  notify: showLibraryNotice,
  enter: suspendPersonalPlayback,
  exit: resumePersonalQueue,
  copy: text => window.electronAPI?.writeClipboardText
    ? window.electronAPI.writeClipboardText(text) : navigator.clipboard.writeText(text)
})
const playingSong = computed(() => together.room ? together.song : currentSong.value)
const hasPlayer = computed(() => together.room ? Boolean(together.song) : Boolean(currentSong.value && typeof currentSong.value === 'object' &&
  Array.isArray(playlist.value) && playlist.value.length > 0))

/** 唯一账号收藏来源；旧本地键只保存云端确认的快照，不推断同步差集。 */
const musicLibrary = createMusicLibrary({
  api: libraryApi,
  reactive,
  scheduleFavoriteRefresh: (read, priority) => scheduleMusicRead('/playlist/track/all/new', read, { priority, key: favoriteRefreshReadKey }),
  prioritizeFavoriteRefresh: () => prioritizeAccountMusicRead(favoriteRefreshReadKey),
  getIdentity: () => userLoggedIn.value ? {
    userId: localStorage.getItem('kugou_userid'), token: localStorage.getItem('kugou_token')
  } : null,
  isOnline: () => navigator.onLine !== false,
  getDirectory: async ({ retryDirectory = false } = {}) => {
    // Only an explicit user action retries a failed directory; readiness watchers must not loop.
    if (!userPlaylistsLoaded.value || (retryDirectory && userPlaylistsError.value)) await fetchUserPlaylists()
    if (userPlaylistsError.value) throw new Error(userPlaylistsError.value)
    return onlineUserPlaylists
  },
  getFavoriteBinding: userId => localStorage.getItem(`favorite_playlist_binding:${userId}`),
  offlineCache: {
    async has(id) {
      if (!window.electronAPI?.playlistCache) return false
      await playlistCacheTask
      return playlistCacheState.value?.playlists.some(item => String(item.id) === String(id))
    },
    update: snapshot => callPlaylistCache('updatePlaylist', cloneDeep(snapshot)),
    onError(error) {
      logger.warn('App', '云端歌单已修改，离线副本校验未完成', { name: error?.name, code: error?.code })
      showLibraryNotice('云端歌单已修改，离线副本尚未完成核对。联网打开歌单可刷新。', 'warning')
    }
  },
  saveFavoriteBinding: (userId, listId) => localStorage.setItem(`favorite_playlist_binding:${userId}`, String(listId)),
  onFavorites: (songs, resource) => {
    userPlaylists.value = mergeCachedPlaylistDirectory(onlineUserPlaylists)
    try {
      localStorage.removeItem('favorite_songs_userid')
      localStorage.setItem('favorite_songs', JSON.stringify(songs))
      localStorage.setItem('favorite_songs_userid', localStorage.getItem('kugou_userid'))
    } catch (error) {
      logger.warn('App', '保存已确认收藏备份失败', { name: error?.name })
    }
    favoritesRevision.value++
    if (window.electronAPI?.playlistCache) callPlaylistCache('putPlaylist', {
      id: resource.id, name: resource.name, isFavorite: true, songs: cloneDeep(songs)
    }).catch(error => logger.warn('App', '保存云端收藏快照失败', { name: error?.name }))
  }
})
provide('musicLibrary', musicLibrary)

function refreshAccountLibrary() {
  const session = pageSessionVersion.value
  const userId = localStorage.getItem('kugou_userid')
  try {
    if (userId && localStorage.getItem('favorite_songs_userid') === userId) {
      const cached = JSON.parse(localStorage.getItem('favorite_songs') || 'null')
      if (Array.isArray(cached)) musicLibrary.hydrateFavorites(cached, null, { userId })
    }
  } catch (error) { logger.warn('App', '读取收藏只读备份失败', { name: error?.name }) }
  return fetchUserPlaylists('background').then(lists => {
    if (!lists || session !== pageSessionVersion.value || isAppUnmounting) return
    if (musicLibrary.state.loaded && !musicLibrary.state.offlineSnapshot) return
    return musicLibrary.refreshFavorites({ priority: 'background' })
  }).catch(error => {
    if (session === pageSessionVersion.value && !isAppUnmounting &&
        !['ERR_CANCELED', 'STALE_ACCOUNT', 'BK_READ_COOLDOWN'].includes(error?.code)) {
      logger.warn('App', '初始化账号音乐库未完成', { name: error?.name, message: error?.message })
    }
  })
}

async function handleLibraryFavorite(song) {
  if (!userLoggedIn.value) { handleShowLogin(); return }
  libraryNotice.value = ''
  try { await musicLibrary.toggleFavorite(song) } catch (error) {
    if (error.code === 'STALE_ACCOUNT') return
    showLibraryNotice(error.message || '收藏操作失败，请重试', 'error')
  }
}

// 检查登录状态
const checkLoginStatus = () => {
  if (isLoggedIn()) {
    const loginInfo = getLoginInfo()
    if (loginInfo) {
      userLoggedIn.value = true
      userInfo.value = loginInfo.userInfo
      logger.trace('App', '已恢复登录状态')
      initializeAccountPlaylistCache()
      // 登录后获取用户歌单
      refreshAccountLibrary()
      return
    }
  }
  initializeAccountPlaylistCache()
}

// 获取用户歌单
const fetchUserPlaylists = (priority = 'interactive') => {
  if (playlistDirectoryTask) {
    if (priority === 'interactive') prioritizeAccountMusicRead(playlistDirectoryReadKey)
    return playlistDirectoryTask
  }
  const requestId = ++playlistDirectoryRequestId
  const token = localStorage.getItem('kugou_token')
  const userId = localStorage.getItem('kugou_userid')
  const isCurrentRequest = () => requestId === playlistDirectoryRequestId && userLoggedIn.value &&
    localStorage.getItem('kugou_token') === token && localStorage.getItem('kugou_userid') === userId
  userPlaylistsLoaded.value = false
  userPlaylistsError.value = ''
  const task = scheduleMusicRead('/user/playlist', async signal => {
    if (window.electronAPI?.playlistCache) await playlistCacheTask
    if (signal.aborted || !isCurrentRequest()) return
    const lists = await libraryApi.getAllUserPlaylists({ signal })
    if (signal.aborted || !isCurrentRequest()) return
    onlineUserPlaylists = lists.filter(item => !removedPlaylistIds.has(String(item.listId))).map(item =>
      musicLibrary.state.resource?.listId != null && String(item.listId) === String(musicLibrary.state.resource.listId) ? { ...item, isFavorite: true } : item)
    userPlaylists.value = mergeCachedPlaylistDirectory(onlineUserPlaylists)
    return onlineUserPlaylists
  }, { priority, key: playlistDirectoryReadKey }).catch(error => {
    if (isCurrentRequest() && error?.code !== 'ERR_CANCELED') {
      userPlaylistsError.value = error.message || '获取用户歌单失败，请重试'
      if (error?.code !== 'BK_READ_COOLDOWN') logger.error('App', '获取用户歌单失败:', error)
    }
  }).finally(() => {
    if (isCurrentRequest()) userPlaylistsLoaded.value = true
    if (playlistDirectoryTask === task) playlistDirectoryTask = null
  })
  playlistDirectoryTask = task
  return task
}

// 首次渲染前确定账号，避免先挂载访客首页再重复请求登录首页。
checkLoginStatus()

// 显示登录界面
const handleShowLogin = () => {
  if (showLogin.value) return false
  return runPageNavigation(() => { showLogin.value = true; return true })
}

/** Both account menus open the same editor, preserving any unsaved settings through the normal navigation barrier. */
const handleEditProfile = () => {
  if (!userLoggedIn.value) return handleShowLogin()
  return runPageNavigation(() => { profileEditorOpen.value = true; return true })
}

/** The server already confirmed this edit; update only the matching account and never rewrite its credentials. */
const handleProfileUpdated = profile => {
  if (!userLoggedIn.value || !userInfo.value || profile?.userid == null ||
    String(profile.userid) !== String(userInfo.value.userid) || typeof profile.username !== 'string' || !profile.username.trim()) return false
  const updated = { ...userInfo.value, username: profile.username.trim() }
  userInfo.value = updated
  try {
    localStorage.setItem('kugou_userinfo', JSON.stringify(updated))
    showLibraryNotice('账号资料已保存到酷狗', 'success')
  } catch (error) {
    logger.warn('App', '云端资料已保存，但本机账号显示信息未能持久化', error)
    showLibraryNotice('资料已同步到酷狗，本机显示信息暂未保存，重新登录后可刷新。', 'warning')
  }
  return true
}

// 显示设置界面
const handleShowSettings = () => {
  logger.trace('App', '打开设置界面')
  return handleNavigate('settings')
}

// 关闭设置界面
const handleCloseSettings = () => {
  logger.trace('App', '关闭设置界面')
  return navigationHistory.value.length ? handleGoBack() : handleNavigate('home')
}

// 设置改变处理
const handleSettingsChanged = () => {
  logger.trace('App', '设置已更新')
  // TODO: 根据设置更新应用状态
}

// 返回主界面
const handleBackToMain = () => {
  return handleGoBack()
}

// 登录成功处理
const handleLoginSuccess = (data) => {
  logger.trace('App', '登录成功')
  resetPageSession()
  userLoggedIn.value = true
  userInfo.value = {
    userid: data.userid,
    username: data.username || data.nickname || '',
    avatar: data.pic || data.avatar || '',
    vip_type: data.vip_type || 0
  }
  showLogin.value = false
  initializeAccountPlaylistCache()
  // 登录后获取用户歌单
  refreshAccountLibrary()
}

// 退出登录处理
const handleLogout = async () => {
  if (together.room) {
    const account = pageSessionVersion.value
    await together.leave()
    if (account !== pageSessionVersion.value || isAppUnmounting) return
  }
  logger.trace('App', '退出登录')
  // 清除本地存储
  clearLoginInfo()
  resetPageSession()

  // 重置状态
  userLoggedIn.value = false
  userInfo.value = null
  initializeAccountPlaylistCache()
  userPlaylists.value = []
  currentView.value = 'home'

  // 显示登录界面
  showLogin.value = true
}

// API token 可能已过期，不能只根据本地是否存在 token 维持假登录状态。
const handleAuthExpired = () => {
  clearLoginInfo()
  resetPageSession()
  userLoggedIn.value = false
  userInfo.value = null
  initializeAccountPlaylistCache()
  userPlaylists.value = []
  currentView.value = 'home'
  showLogin.value = true
}

/** 资源身份同时用于历史去重与缓存 key，避免数字 ID、空 ID 和名称回退串页。 */
function getPageKey(view, data = null, query = '') {
  if (view === 'search') return `search:${query}`
  if (!['playlist', 'rank', 'artist', 'album'].includes(view)) return view
  const rawId = view === 'rank' ? data?.rankid ?? data?.id : data?.id
  const id = rawId == null ? '' : String(rawId).trim()
  return `${view}:${id && id !== '0' ? `id:${id}` : `name:${data?.name || ''}`}`
}

/** 历史只持有路由参数与搜索草稿；曲目、筛选和滚动仍由原缓存实例维护。 */
function captureNavigationPage() {
  const view = currentView.value
  const data = view === 'rank' ? rankData.value
    : view === 'artist' ? artistData.value
      : view === 'album' ? albumData.value
        : view === 'playlist' ? selectedPlaylistData.value : null
  return { view, data: cloneDeep(data), searchQuery: searchQuery.value, searchDraft: searchDraft.value }
}

/** 恢复来源页参数以重新激活对应缓存，播放器和曲目队列不参与路由恢复。 */
function restoreNavigationPage(page) {
  if (page.view === 'rank') rankData.value = cloneDeep(page.data)
  if (page.view === 'artist') artistData.value = cloneDeep(page.data)
  if (page.view === 'album') albumData.value = cloneDeep(page.data)
  if (page.view === 'playlist') {
    selectedPlaylistId.value = page.data?.id ?? null
    selectedPlaylistData.value = cloneDeep(page.data)
  }
  searchQuery.value = page.searchQuery
  searchDraft.value = page.searchDraft
  currentView.value = page.view
  showSettings.value = page.view === 'settings'
  showLogin.value = false
  detailsVisible.value = false
}

/** 设置页离场须先落盘；失败保留草稿，重复操作及账号变更后的迟到结果不提交。 */
function runPageNavigation(commit) {
  if (navigationPending.value || preparingInstall.value || isAppUnmounting) return false
  if (showLogin.value || currentView.value !== 'settings' || !settingsViewRef.value) return commit()
  const version = ++navigationVersion
  const view = settingsViewRef.value
  navigationPending.value = true
  return Promise.resolve().then(() => version === navigationVersion && !isAppUnmounting ? view.flushEditableSettings() : false).then(saved => {
    if (!saved || version !== navigationVersion || preparingInstall.value || isAppUnmounting) return false
    return commit()
  }).catch(error => {
    logger.error('App', '离开设置前保存失败', error)
    return false
  }).finally(() => {
    if (version === navigationVersion) navigationPending.value = false
  })
}

/** 只为不同目标压入来源页；恢复历史使用独立出口，返回不会重新生成历史。 */
function navigateToPage(target, afterNavigation) {
  return runPageNavigation(() => {
    const current = captureNavigationPage()
    const page = { ...current, ...target }
    if (getPageKey(current.view, current.data, current.searchQuery) !== getPageKey(page.view, page.data, page.searchQuery)) {
      navigationHistory.value.push(current)
    }
    restoreNavigationPage(page)
    afterNavigation?.()
    return true
  })
}

/** 登录覆盖层先关闭；普通返回仅弹出来源页，不把离开的页面再次压栈。 */
const handleGoBack = () => {
  return runPageNavigation(() => {
    // 登录只覆盖当前内容页，关闭它不能消耗内容页的历史。
    if (showLogin.value) { showLogin.value = false; return true }
    const page = navigationHistory.value.pop()
    if (!page) return false
    restoreNavigationPage(page)
    return true
  })
}

const handleNavigate = (view, data) => {
  const pageViews = ['home', 'discover', 'my-music', 'together', 'favorite', 'playlist', 'personal-fm', 'daily-recommend', 'rank', 'search', 'artist', 'album', 'settings']
  if (!pageViews.includes(view)) return false
  if (['rank', 'artist', 'album', 'playlist'].includes(view) && (!data || typeof data !== 'object')) return false
  logger.trace('App', 'Navigate to:', view, data)
  return navigateToPage({ view, data: cloneDeep(data || null) })
}

/** The player shortcut reuses normal navigation and opens the requested settings section after lazy loading. */
async function handleOpenAudioEffects() {
  requestedSettingsSection.value = 'audioEffects'
  if (!await navigateToPage({ view: 'settings', data: null })) { requestedSettingsSection.value = ''; return }
  if (settingsViewRef.value) {
    settingsViewRef.value.scrollToSection('audioEffects')
    requestedSettingsSection.value = ''
  }
}

// 处理创建歌单
const handleCreatePlaylist = () => {
  if (!userLoggedIn.value) return handleShowLogin()
  playlistDialog.value = { mode: 'create', songs: [] }
}

function handleAddToPlaylist(input) {
  if (!userLoggedIn.value) return handleShowLogin()
  playlistDialog.value = { mode: 'add', songs: Array.isArray(input) ? input : [input] }
}
function handleManagePlaylist(resource) {
  if (!userLoggedIn.value) return handleShowLogin()
  playlistDialog.value = { mode: 'manage', resource, songs: [] }
}
async function handlePlaylistDirectoryChanged(change) {
  const session = pageSessionVersion.value
  if (change?.removed?.listId != null) {
    removedPlaylistIds.add(String(change.removed.listId))
    onlineUserPlaylists = onlineUserPlaylists.filter(item => !removedPlaylistIds.has(String(item.listId)))
    userPlaylists.value = mergeCachedPlaylistDirectory(onlineUserPlaylists)
  }
  if (change?.removed?.id != null) {
    try { const state = await callPlaylistCache('removePlaylist', change.removed.id); if (session === pageSessionVersion.value) applyPlaylistCacheState(state) }
    catch (error) { if (session === pageSessionVersion.value) showLibraryNotice('云端歌单已移除，但离线入口清理失败，请联网刷新后重试', 'warning'); logger.warn('App', '清理已移除歌单缓存失败', { name: error?.name }) }
  }
  if (session !== pageSessionVersion.value) return
  await fetchUserPlaylists()
  if (session !== pageSessionVersion.value) return
  if (currentView.value === 'playlist' && selectedPlaylistData.value?.source === 'owned' &&
      !onlineUserPlaylists.some(item => String(item.listId) === String(selectedPlaylistData.value.listId))) {
    await handleNavigate('my-music')
  }
}
function handleSongDetails(song, resource = null) {
  musicPlayerRef.value?.closeLyrics?.()
  if (musicPlayerRef.value) musicPlayerRef.value.showPlaylist = false
  detailsSong.value = song
  detailsResource.value = resource
  detailsPanelMounted.value = true
  detailsVisible.value = true
}
async function handleShareSong(song) {
  try {
    const result = buildSongShareText(song)
    if (window.electronAPI?.writeClipboardText) await window.electronAPI.writeClipboardText(result.text)
    else await navigator.clipboard.writeText(result.text)
    showLibraryNotice(result.hasLink ? '已复制歌曲信息与公开分享链接' : '已复制歌曲信息；来源未提供公开分享链接', 'success')
  } catch (error) {
    showLibraryNotice('复制失败，请重试', 'error')
    logger.warn('App', '复制歌曲分享信息失败', { name: error?.name })
  }
}
async function handleDownloadSongs(input) {
  const songs = (Array.isArray(input) ? input : [input]).filter(Boolean)
  if (!songs.length) return
  if (!window.electronAPI?.downloads) { showLibraryNotice('歌曲下载需要桌面客户端', 'warning'); return }
  const session = pageSessionVersion.value
  const playlistName = currentView.value === 'playlist' ? selectedPlaylistData.value?.name : ''
  if (songs.length > 1) {
    const choice = await askAppDialog({
      eyebrow: '歌曲下载',
      title: `下载 ${songs.length} 首歌曲？`,
      message: '歌曲会加入下载任务，并使用当前保存的目录与音质偏好。',
      actions: [{ id: 'cancel', label: '取消' }, { id: 'download', label: '加入下载', variant: 'primary' }],
      defaultAction: 'cancel'
    })
    if (choice?.action !== 'download' || session !== pageSessionVersion.value || preparingInstall.value || isAppUnmounting) return
  }
  try {
    await window.electronAPI.downloads.enqueue({ songs: cloneDeep(songs), playlistName })
    showLibraryNotice(`已加入 ${songs.length} 首歌曲的下载任务，可在“我的音乐 → 下载”查看`, 'success')
  } catch (error) { showLibraryNotice(error.message || '创建下载任务失败，请重试', 'error') }
}

function consumeOfflineSelection(song) {
  const selected = offlineSelectionKey
  offlineSelectionKey = ''
  return Boolean(selected && selected === librarySongKey(song))
}
/** 同一音源的显式点播也要恢复暂停或重试。复用已有 prop 避免再触发一次选歌监听。 */
function startQueueSelection(song, index, preferOffline = false) {
  offlineSelectionKey = preferOffline ? librarySongKey(song) : ''
  playlistIndex.value = index
  const player = musicPlayerRef.value
  if (player?.song && librarySongKey(player.song) === librarySongKey(song)) {
    currentSong.value = player.song
    void player.requestSong(song)
  } else {
    currentSong.value = song
  }
}

/** Ordinary double-clicks must never publish a track to other listeners without a deliberate choice. */
async function chooseRoomPlayback(song, playLocally) {
  const room = together.room
  if (!room || together.busy) return false
  const canOrder = room.domain === 'music' && together.canOrder(song)
  const result = await askAppDialog({
    eyebrow: '一起听', title: '正在房间中跟听',
    message: canOrder ? '可以把这首歌提交到房间，也可以离开房间后在本机播放。' : '离开一起听后才能使用本机队列播放。',
    actions: [{ id: 'cancel', label: '取消' }, { id: 'leave', label: '离开并播放' },
      ...(canOrder ? [{ id: 'order', label: room.owner ? '添加到房间' : '向房主点歌', variant: 'primary' }] : [])],
    defaultAction: 'cancel'
  })
  if (room !== together.room || isAppUnmounting || preparingInstall.value) return false
  if (canOrder && result?.action === 'order') return together.order(song)
  const account = pageSessionVersion.value
  if (result?.action !== 'leave' || !await together.leave()) return false
  await nextTick()
  if (!together.room && account === pageSessionVersion.value && !isAppUnmounting) return playLocally()
  return false
}

/** 点播已入队歌曲时沿用其位置，新曲紧跟当前选择，保留后续曲目及插播。 */
const handlePlay = (song, preferOffline = false) => {
  if (!librarySongKey(song)) return
  if (together.room) return chooseRoomPlayback(song, () => handlePlay(song, preferOffline))
  restoredPlaybackState.value = null
  const queue = playlist.value
  let index = findQueueSongIndex(queue, song, playlistIndex.value)
  if (index === -1) {
    index = Math.min(playlistIndex.value + 1, queue.length)
    playlist.value = [...queue.slice(0, index), song, ...queue.slice(index)]
  }
  startQueueSelection(playlist.value[index], index, preferOffline === true)
}

/** 一次替换整份队列。歌单行可指定起播位置，显式播放全部默认从首项开始。 */
const handlePlayAll = async (songs, startIndex = 0) => {
  if (together.room) return chooseRoomPlayback(null, () => handlePlayAll(songs, startIndex))
  if (process.env.NODE_ENV === 'development') {
    logger.trace('App', 'Play all songs:', songs)
  }

  if (!songs || !Array.isArray(songs) || songs.length === 0) {
    logger.warn('App', '无效的歌曲列表:', songs)
    return
  }

  try {
    // 一次发布完整队列，避免 nextTick 微任务分批反复渲染和覆盖后续选歌。
    playlistIntentVersion++
    restoredPlaybackState.value = null
    musicPlayerRef.value?.clearPlayNextQueue?.()
    musicPlayerRef.value?.replaceShuffleQueue?.()
    playlist.value = [...songs]
    const index = Number.isInteger(startIndex) && startIndex >= 0 && startIndex < songs.length ? startIndex : 0
    startQueueSelection(playlist.value[index], index)
    await nextTick()

    if (process.env.NODE_ENV === 'development') {
      logger.trace('App', '已添加', songs.length, '首歌曲到播放列表')
    }
  } catch (error) {
    logger.error('App', '处理播放所有歌曲时出错:', error)
  }
}

/** 空队列直接播放首项；挂载期间先保留入队意图，现有播放器沿原优先队列接管。 */
const handlePlayNext = async (song) => {
  if (!song?.hash || preparingInstall.value || isAppUnmounting) return false
  if (together.room) return chooseRoomPlayback(song, () => handlePlayNext(song))
  logger.trace('App', '下一首播放:', song)
  if (!hasPlayer.value) {
    handlePlay(song)
    return true
  }
  if (musicPlayerRef.value) {
    musicPlayerRef.value.addToPlayNextQueue(song, playlist.value)
    return true
  }
  if (!playlist.value.some(item => librarySongKey(item) === librarySongKey(song))) playlist.value = [...playlist.value, song]
  const intent = playlistIntentVersion
  const session = pageSessionVersion.value
  await nextTick()
  if (session !== pageSessionVersion.value || intent !== playlistIntentVersion || !hasPlayer.value ||
      !playlist.value.some(item => librarySongKey(item) === librarySongKey(song))) return false
  musicPlayerRef.value?.addToPlayNextQueue(song, playlist.value)
  return true
}

// 处理从播放列表移除
const handleRemoveFromPlaylist = (song) => {
  if (together.room) return
  logger.trace('App', '从播放列表移除:', song)
  if (musicPlayerRef.value) {
    musicPlayerRef.value.removeFromPlaylist(song)
  }
}

/** All song-title entry points share title-only metadata normalization. */
const handleSearch = (song) => {
  const keyword = getSongSearchKeyword(song)
  if (!keyword) {
    logger.warn('App', '无法构造搜索关键词，歌曲信息不完整')
    return
  }
  return handleSearchRequest(keyword)
}

/** Keep drafts separate from submitted cache keys; navigation never changes playback. */
const handleSearchRequest = (keywords) => {
  const keyword = typeof keywords === 'string' ? keywords.trim() : ''
  if (!keyword) return
  return navigateToPage({ view: 'search', data: null, searchQuery: keyword, searchDraft: keyword }, () => {
    searchHistory.value = normalizeSearchHistory([keyword, ...searchHistory.value])
    persistSearchHistory()
    musicPlayerRef.value?.closeLyrics?.()
    if (musicPlayerRef.value) musicPlayerRef.value.showPlaylist = false
  })
}

// 处理清空播放列表
const handleClearPlaylist = () => {
  playlistIntentVersion++
  logger.trace('App', '清空播放列表')
  restoredPlaybackState.value = null

  playlist.value = []
  playlistIndex.value = 0
  currentSong.value = null
}

// 播放器通过事件更新父级队列，按当前歌曲重新定位索引。
const handlePlaylistUpdated = (songs) => {
  if (!Array.isArray(songs)) return
  playlist.value = songs
  if (songs.length === 0) {
    restoredPlaybackState.value = null
    playlistIndex.value = 0
    currentSong.value = null
    return
  }
  const index = findQueueSongIndex(songs, currentSong.value, playlistIndex.value)
  playlistIndex.value = index >= 0 ? index : 0
}

// MusicPlayer组件的ref
const musicPlayerRef = ref(null)
const confirmedPlaylistSong = computed(() => hasPlayer.value ? musicPlayerRef.value?.presentedSong ?? null : null)

const {
  settings,
  ready: settingsReady,
  saveSessionSnapshot,
  flushPendingSettings,
  updateSettings,
  getSessionSnapshot,
  defaults: getSettingsDefaults
} = useSettingsStore()
const mainBackgroundId = computed(() => settings.custom?.backgroundImage || '')
const mainBackgroundUrl = computed(() => mainBackgroundId.value ? backgroundImageUrl(mainBackgroundId.value) : '')
const followsBackground = computed(() => settings.custom?.backgroundPaletteEnabled === true)
const loadedBackgroundUrl = ref('')
const backgroundLoadRevision = ref(0)
const wallpaperThemePending = ref('')
const wallpaperThemeRetry = ref(0)
const wallpaperThemeError = ref('')
const wallpaperThemeErrorRevision = ref(0)
const mainBackgroundReady = computed(() => Boolean(mainBackgroundUrl.value && loadedBackgroundUrl.value === mainBackgroundUrl.value))
const mainBackgroundVisible = computed(() => mainBackgroundReady.value && wallpaperThemePending.value !== mainBackgroundId.value)

function themeSelectionKey(custom) {
  const installed = Array.isArray(custom.themePackages) ? custom.themePackages : []
  const selected = custom.theme === 'custom' ? custom.customTheme : installed.find(theme => theme?.id === custom.theme)
  return JSON.stringify([custom.theme, selected])
}

watch(mainBackgroundUrl, () => { loadedBackgroundUrl.value = '' }, { flush: 'sync' })
// Generate once after the background is available. Only image, preference and retry changes start this work.
watch([settingsReady, mainBackgroundReady, mainBackgroundId, followsBackground, wallpaperThemeRetry], async ([ready, loaded, id, enabled], _previous, onCleanup) => {
  wallpaperThemeError.value = ''
  if (!ready || !loaded || !id || !enabled || settings.custom.backgroundThemeSource === id) return
  const initialTheme = themeSelectionKey(settings.custom)
  let current = true
  const isCurrent = () => current && mainBackgroundId.value === id && followsBackground.value && settings.custom.backgroundThemeSource !== id
  onCleanup(() => {
    current = false
    wallpaperThemePending.value = ''
  })
  wallpaperThemePending.value = id
  try {
    const sample = await loadBackgroundSample(id)
    if (!isCurrent()) return
    if (settingsViewRef.value && !await settingsViewRef.value.flushEditableSettings()) return
    await flushPendingSettings()
    if (!isCurrent()) return
    if (themeSelectionKey(settings.custom) !== initialTheme) {
      await updateSettings({ custom: { backgroundThemeSource: id } })
      return
    }
    if (!sample) throw new Error('无法读取图片颜色，背景图片仍可使用。')
    const patch = createWallpaperThemePatch(settings.custom, id, sample, resolveTheme(settings).base)
    await updateSettings({ custom: patch })
  } catch (error) {
    if (!current) return
    logger.warn('App', '生成背景主题失败', error)
    wallpaperThemeError.value = error.message || '背景主题生成失败，请重试。'
    wallpaperThemeErrorRevision.value++
  } finally {
    if (current) wallpaperThemePending.value = ''
  }
}, { immediate: true })

provide('reloadMainBackground', id => {
  if (!loadedBackgroundUrl.value && backgroundImageUrl(id) === mainBackgroundUrl.value) backgroundLoadRevision.value++
})

watch(mainBackgroundVisible, setMainBackgroundVisible)
onBeforeUnmount(() => {
  if (mainBackgroundVisible.value) setMainBackgroundVisible(false)
})

function setMainBackgroundLoaded(event, loaded) {
  const url = event.currentTarget.getAttribute('src')
  if (url === mainBackgroundUrl.value) loadedBackgroundUrl.value = loaded ? url : ''
}

const defaultSessionTemplate = cloneDeep(getSettingsDefaults().session)
const hasAppliedDefaultPage = ref(false)
const hasRestoredSession = ref(false)
const restoredPlaybackState = ref(null)
let suspended = null

/** Checkpoint the personal queue once. Room tracks, messages and membership never become startup state. */
function suspendPersonalPlayback() {
  playlistIntentVersion++
  const player = musicPlayerRef.value
  const snapshot = player?.getPlaybackSnapshot?.()
  const index = findQueueSongIndex(playlist.value, snapshot?.currentSong, playlistIndex.value)
  if (index >= 0) {
    playlistIndex.value = index
    currentSong.value = playlist.value[index]
  }
  suspended = {
    playback: { ...(index >= 0 ? snapshot.playbackState : restoredPlaybackState.value), isPlaying: false },
    output: { volume: player?.volume ?? restoredPlaybackState.value?.volume, isMuted: player?.isMuted,
      lastAudibleVolume: player?.lastAudibleVolume },
    queue: [...(player?.playNextQueue || [])]
  }
  player?.closeLyrics?.()
  handleLyricViewChanged(false)
  cancelPendingSessionSave()
  void queueSessionPersist({ immediate: true })
}

/** Restore paused so leaving a room or signing out never starts unexpected audio. */
function resumePersonalQueue() {
  if (!suspended) return
  const saved = suspended
  suspended = null
  handleLyricViewChanged(false)
  const player = musicPlayerRef.value
  const output = player ? { volume: player.volume, isMuted: player.isMuted, lastAudibleVolume: player.lastAudibleVolume } : saved.output
  restoredPlaybackState.value = currentSong.value
    ? { ...saved.playback, songHash: currentSong.value.hash, ...output } : null
  const version = ++playlistIntentVersion
  nextTick(() => {
    if (version !== playlistIntentVersion || together.room || isAppUnmounting) return
    for (const song of saved.queue) musicPlayerRef.value?.addToPlayNextQueue?.(song, playlist.value)
  })
}
let pendingSessionSave = null
let sessionCheckpointTimer = null
let isRestoringSession = false
const SESSION_CHECKPOINT_INTERVAL = 5000

// 歌词界面显示状态
const isLyricViewVisible = ref(false)
const windowVisible = ref(true)

// 自动全屏歌词相关状态
const autoLyricTimer = ref(null)
const lastUserActivity = ref(Date.now())
const AUTO_LYRIC_DELAY = 60 * 1000 // 60秒

// 处理歌词界面显示状态变化
const handleLyricViewChanged = (isVisible) => {
  logger.trace('App', '🎵 [App.vue] handleLyricViewChanged - 歌词界面状态变化:', isVisible)
  isLyricViewVisible.value = isVisible
  window.electronAPI?.islandLyric?.setLyricViewOpen?.(Boolean(isVisible))

  // 如果用户手动切换歌词界面，重置自动全屏计时器
  if (!isVisible && settings.playback?.fullscreenLyrics && playingSong.value) {
    logger.trace('App', '🎵 [App.vue] 用户关闭歌词界面，重置自动全屏计时器')
    resetAutoLyricTimer()
  } else if (isVisible) {
    // 如果用户进入歌词界面，暂停自动全屏计时器
    clearAutoLyricTimer()
  }
}

// 清空队列会直接卸载播放器，仍需复原标题栏并取消歌词状态。
watch(hasPlayer, (visible) => {
  if (!visible) handleLyricViewChanged(false)
})

// 播放上一曲（由 MusicPlayer 组件内部处理）
const handlePrevious = () => {
  // MusicPlayer 组件已经处理了播放逻辑
  logger.trace('App', '上一曲事件')
}

// 播放下一曲（由 MusicPlayer 组件内部处理）
const handleNext = () => {
  // MusicPlayer 组件已经处理了播放逻辑
  logger.trace('App', '下一曲事件')
}

// 处理歌曲切换事件
const handleSongChanged = (song) => {
  if (together.room) {
    if (settings.playback?.fullscreenLyrics && !isLyricViewVisible.value) resetAutoLyricTimer()
    return
  }
  logger.trace('App', '🎵 [App.vue] handleSongChanged - 歌曲已切换:', song.name || song.filename)
  logger.trace('App', '🎵 [App.vue] 歌曲 hash:', song.hash)
  restoredPlaybackState.value = null
  // 同音源不同曲目行保留各自位置；同一行的确认不会重复触发会话保存。
  const confirmedRow = playlist.value.indexOf(song)
  if (librarySongKey(currentSong.value) !== librarySongKey(song) ||
      (confirmedRow >= 0 && playlist.value.indexOf(currentSong.value) !== confirmedRow)) {
    currentSong.value = song
  }
  // 同时更新播放列表索引
  const index = findQueueSongIndex(playlist.value, song, playlistIndex.value)
  if (index !== -1) {
    playlistIndex.value = index
  }
  void queueSessionPersist({ immediate: true })

  // 🔧 新的智能自动全屏逻辑：
  // - 如果用户已经在歌词界面，保持在歌词界面
  // - 如果用户没在歌词界面且开启了自动全屏，重置60秒计时器
  if (!isLyricViewVisible.value && settings.playback?.fullscreenLyrics) {
    resetAutoLyricTimer()
  }

  if (process.env.NODE_ENV === 'development') {
    logger.trace('App', '🎵 [App.vue] 切歌完成，歌词界面策略:', {
      isLyricViewVisible: isLyricViewVisible.value,
      fullscreenLyricsEnabled: settings.playback?.fullscreenLyrics,
      action: isLyricViewVisible.value ? '保持显示' : '启动自动全屏计时器'
    })
  }
}

// 更新用户活动时间戳并重置计时器
let lastTelemetryInputDay
const updateUserActivity = (event) => {
  lastUserActivity.value = Date.now()
  if (settings.software?.telemetryEnabled && event?.isTrusted &&
      ['mousedown', 'touchstart', 'keydown'].includes(event.type)) {
    // A login-started window becomes active on real input. Send only a once-per-Shanghai-day signal.
    const day = Math.floor((lastUserActivity.value + 8 * 3_600_000) / 86_400_000)
    if (day !== lastTelemetryInputDay) {
      lastTelemetryInputDay = day
      window.electronAPI?.telemetry?.foregroundActivity?.()
    }
  }

  // 如果开启了自动全屏且有歌曲播放，重置计时器
  if (settings.playback?.fullscreenLyrics && playingSong.value && !isLyricViewVisible.value) {
    resetAutoLyricTimer()
  }
}

// 自动全屏计时器管理
const startAutoLyricTimer = () => {
  clearAutoLyricTimer()

  logger.trace('App', '🎵 [App.vue] 启动自动全屏计时器，60秒后进入全屏歌词')
  autoLyricTimer.value = setTimeout(() => {
    // 检查是否满足自动全屏条件
    if (windowVisible.value && !preparingInstall.value && settings.playback?.fullscreenLyrics &&
        playingSong.value &&
        !isLyricViewVisible.value &&
        musicPlayerRef.value?.isPlaying) {

      logger.trace('App', '🎵 [App.vue] 60秒无操作，自动进入全屏歌词')
      musicPlayerRef.value?.showLyrics()
    }
  }, AUTO_LYRIC_DELAY)
}

const clearAutoLyricTimer = () => {
  if (autoLyricTimer.value) {
    logger.trace('App', '🎵 [App.vue] 清除自动全屏计时器')
    clearTimeout(autoLyricTimer.value)
    autoLyricTimer.value = null
  }
}

const resetAutoLyricTimer = () => {
  // 只在满足条件时才重置计时器
  if (windowVisible.value && !preparingInstall.value && settings.playback?.fullscreenLyrics &&
      playingSong.value &&
      !isLyricViewVisible.value) {

    logger.trace('App', '🎵 [App.vue] 重置自动全屏计时器')
    startAutoLyricTimer()
  } else {
    clearAutoLyricTimer()
  }
}

// 切换播放列表显示
const handleTogglePlaylist = () => {
  logger.trace('App', 'Toggle playlist')
  // TODO: 显示播放列表侧边栏
}

// 切换收藏状态
const handleToggleFavorite = (song) => {
  return handleLibraryFavorite(song)
}

const handleFavoritesChanged = () => {
  favoritesRevision.value++
  musicPlayerRef.value?.checkFavoriteStatus?.()
}

/** Both shortcut sources use the same player and window actions. */
function runShortcut(action) {
  const player = musicPlayerRef.value
  switch (action) {
    case 'playPause': player?.togglePlay(); break
    case 'nextTrack': player?.playNext(); break
    case 'prevTrack': player?.playPrevious(); break
    case 'volumeUp': player?.handleVolumeChange(Math.min(100, player.volume + 5)); break
    case 'volumeDown': player?.handleVolumeChange(Math.max(0, player.volume - 5)); break
    case 'toggleLyrics': player?.toggleLyrics(); break
    case 'toggleFullscreen': window.electronAPI?.toggleFullscreen?.(); break
    case 'bossKey': window.electronAPI?.hide?.(); break
    default: return false
  }
  return true
}

const handleKeyDown = (event) => {
  if (event.defaultPrevented || preparingInstall.value || window.__editingShortcut) return
  const target = event.target
  if (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || target.isContentEditable) return
  if ([' ', 'Enter'].includes(event.key) && target.closest?.('button, [role="button"], a[href]')) return

  const pressedKey = shortcutFromEvent(event)
  if (!pressedKey || pressedKey === 'Escape') return
  const match = Object.entries(settings.shortcuts?.keys || {}).find(([, key]) => normalizeShortcut(key) === pressedKey)
  if (!match) return
  const [action] = match
  if (event.repeat && ['toggleLyrics', 'toggleFullscreen'].includes(action)) return
  if (runShortcut(action)) event.preventDefault()
}

// 全局快捷键注册
const registeredGlobalShortcuts = ref(new Set())
let shortcutUpdateQueue = Promise.resolve()
let shortcutGeneration = 0
let isAppUnmounting = false
let unsubscribeGlobalShortcut = null
let unsubscribeMemoryCleanup = null
let unsubscribeWindowVisibility = null

// 串行更新快捷键；IPC 注册结果异步返回，过期任务不能继续注册。
function registerGlobalShortcuts() {
  if (!window.electronAPI?.registerGlobalShortcut) {
    logger.warn('App', '⚠️ Electron API 不可用,无法注册全局快捷键')
    return
  }

  const generation = ++shortcutGeneration
  const enabled = Boolean(settings.shortcuts?.enableGlobal)
  const shortcuts = cloneDeep(settings.shortcuts?.keys || {})
  shortcutUpdateQueue = shortcutUpdateQueue.then(async () => {
    await unregisterAllGlobalShortcuts()
    if (isAppUnmounting || generation !== shortcutGeneration || !enabled) return

    for (const [action, binding] of Object.entries(shortcuts)) {
      if (isAppUnmounting || generation !== shortcutGeneration) break
      const key = normalizeShortcut(binding)
      if (!key || key === 'Escape') continue
      try {
        const result = await window.electronAPI.registerGlobalShortcut(key, action)
        if (result === true || result?.success === true) {
          registeredGlobalShortcuts.value.add(key)
          logger.trace('App', '全局快捷键注册成功:', key, action)
        } else {
          logger.warn('App', '全局快捷键注册失败:', key)
        }
      } catch (err) {
        logger.error('App', '全局快捷键注册错误:', key, err)
      }
    }
  }).catch(err => {
    logger.error('App', '更新全局快捷键失败:', err)
  })
  return shortcutUpdateQueue
}

async function unregisterAllGlobalShortcuts() {
  if (!window.electronAPI?.unregisterGlobalShortcut) return

  for (const key of [...registeredGlobalShortcuts.value]) {
    try {
      await window.electronAPI.unregisterGlobalShortcut(key)
      registeredGlobalShortcuts.value.delete(key)
      logger.trace('App', '🔓 全局快捷键已注销:', key)
    } catch (err) {
      logger.error('App', '注销全局快捷键错误:', key, err)
    }
  }
}

// 监听全局快捷键设置变化
watch(
  () => [settings.shortcuts?.enableGlobal, settings.shortcuts?.keys],
  () => {
    if (settingsReady.value) {
      registerGlobalShortcuts()
    }
  },
  { deep: true }
)

// 监听来自主进程的全局快捷键触发
onMounted(() => {
  if (window.electronAPI?.onGlobalShortcut) {
    unsubscribeGlobalShortcut = window.electronAPI.onGlobalShortcut((action) => {
      if (!preparingInstall.value && !window.__editingShortcut) runShortcut(action)
    })
  }
})

// 应用启动时检查登录状态
onMounted(() => {

  unsubscribeInstallPreparation = window.electronAPI?.updates?.onPrepareForInstall?.(handleInstallPreparation)
  // 后台播放保留计时精度，只有主窗口可见时才绘制全屏歌词、累计无操作时间。
  unsubscribeWindowVisibility = window.electronAPI?.onWindowVisibility?.(visible => {
    if (typeof visible !== 'boolean' || windowVisible.value === visible) return
    windowVisible.value = visible
    resetAutoLyricTimer()
  })

  // 添加快捷键监听
  document.addEventListener('keydown', handleKeyDown)

  // 添加用户活动检测监听器
  const activityEvents = ['mousemove', 'mousedown', 'keydown', 'scroll', 'touchstart']
  activityEvents.forEach(eventType => {
    document.addEventListener(eventType, updateUserActivity, { passive: true })
  })

  // 注册全局快捷键
  if (settingsReady.value) {
    registerGlobalShortcuts()
  }

  if (typeof window !== 'undefined') {
    window.addEventListener('beforeunload', handleBeforeUnload)
    window.addEventListener(KUGOU_AUTH_EXPIRED_EVENT, handleAuthExpired)
    window.addEventListener('online', handlePlaylistCacheOnline)
  }
  startSessionCheckpoint()

  // 监听内存清理事件
  if (window.electronAPI && window.electronAPI.onMemoryCleanup) {
    unsubscribeMemoryCleanup = window.electronAPI.onMemoryCleanup(() => {
      performMemoryCleanup()
    })
  }
})

onBeforeUnmount(() => {
  resetAccountMusicReads()
  musicLibrary.reset()
  isAppUnmounting = true
  together.reset()
  navigationVersion++
  navigationPending.value = false
  installPreparationRequestId = null
  setInstallPreparation(false)
  unsubscribeInstallPreparation?.()
  unsubscribePlaylistCache?.()
  unsubscribePlaylistCacheAuth?.()
  playlistCacheInitialization++
  playlistCacheReady = false
  playlistDirectoryRequestId++
  playlistDirectoryTask = null
  shortcutGeneration += 1
  unsubscribeGlobalShortcut?.()
  unsubscribeMemoryCleanup?.()
  unsubscribeWindowVisibility?.()
  stopSessionCheckpoint()
  // 移除快捷键监听
  document.removeEventListener('keydown', handleKeyDown)

  // 移除用户活动检测监听器
  const activityEvents = ['mousemove', 'mousedown', 'keydown', 'scroll', 'touchstart']
  activityEvents.forEach(eventType => {
    document.removeEventListener(eventType, updateUserActivity, { passive: true })
  })

  // 清除自动全屏计时器
  clearAutoLyricTimer()

  // 注销所有全局快捷键
  shortcutUpdateQueue = shortcutUpdateQueue.then(unregisterAllGlobalShortcuts).catch(err => {
    logger.error('App', '退出时注销全局快捷键失败:', err)
  })

  cancelPendingSessionSave()
  if (typeof window !== 'undefined') {
    window.removeEventListener('beforeunload', handleBeforeUnload)
    window.removeEventListener(KUGOU_AUTH_EXPIRED_EVENT, handleAuthExpired)
    window.removeEventListener('online', handlePlaylistCacheOnline)
  }
})

function applyDefaultPage(page) {
  logger.trace('App', '[App] applyDefaultPage 调用:', {
    page,
    userLoggedIn: userLoggedIn.value,
    currentView: currentView.value,
    hasAppliedDefaultPage: hasAppliedDefaultPage.value
  })

  // 计算期望的页面
  const desired = page === 'favorites' && !userLoggedIn.value ? 'home' : page
  const normalizedDesired = desired === 'favorites' ? 'favorite' : desired

  logger.trace('App', '[App] 计算结果:', { desired, normalizedDesired })

  // 首次应用：直接设置
  if (!hasAppliedDefaultPage.value) {
    if (normalizedDesired && normalizedDesired !== currentView.value) {
      currentView.value = normalizedDesired
      logger.trace('App', '[App] 首次应用，已切换到:', normalizedDesired)
    }
    hasAppliedDefaultPage.value = true
    return
  }

  // 已应用过，但如果当前在 home 页面，且期望页面是 favorite，且用户刚登录
  // 则允许切换到 favorite（这是为了处理登录状态延迟的情况）
  if (normalizedDesired === 'favorite' &&
      currentView.value === 'home' &&
      userLoggedIn.value) {
    currentView.value = normalizedDesired
    logger.trace('App', '[App] 登录后切换到收藏页:', normalizedDesired)
  }
}

watch(
  [settingsReady, () => settings.software?.defaultPage, userLoggedIn],
  ([ready, page, loggedIn]) => {
    logger.trace('App', '[App] watch 触发:', { ready, page, loggedIn, hasApplied: hasAppliedDefaultPage.value })
    if (!ready) return
    applyDefaultPage(page)
  },
  { immediate: true }
)

function shouldPersistSession() {
  return Boolean(settings.software?.restorePlaylist || settings.software?.restorePlaybackState)
}

function collectSessionSnapshot(volumeOnly = false) {
  const player = musicPlayerRef.value
  if (suspended) {
    const snapshot = {}
    if (!volumeOnly && settings.software?.restorePlaylist) {
      snapshot.playlist = cloneDeep(playlist.value)
      snapshot.playlistIndex = playlistIndex.value
      snapshot.currentSong = cloneDeep(currentSong.value)
    }
    if (settings.software?.restorePlaybackState) {
      const volume = player?.volume ?? suspended.playback.volume
      snapshot.playbackState = volumeOnly ? { volume } : {
        ...cloneDeep(defaultSessionTemplate.playbackState), ...suspended.playback,
        ...(volume != null ? { volume } : {}), ...(!settings.software?.restorePlaylist ? { shuffle: null } : {})
      }
    }
    return snapshot
  }
  const confirmed = hasPlayer.value ? player?.getPlaybackSnapshot?.() : null
  // 父级 currentSong 也承载待选目标。首曲尚未确认或新队列尚未接管音源时，
  // 保留磁盘上的有效会话，不能把新歌身份与旧音源进度拼在一起。
  if (hasPlayer.value && (!confirmed || !playlist.value.some(song => librarySongKey(song) === librarySongKey(confirmed.currentSong)))) return {}
  if (volumeOnly) {
    if (!confirmed || !settings.software?.restorePlaybackState) return {}
    return { playbackState: { volume: confirmed.playbackState.volume } }
  }
  const snapshot = {}
  if (settings.software?.restorePlaylist) {
    snapshot.playlist = cloneDeep(playlist.value)
    snapshot.currentSong = cloneDeep(confirmed?.currentSong || null)
    snapshot.playlistIndex = confirmed ? findQueueSongIndex(playlist.value, confirmed.currentSong, playlistIndex.value) : 0
  }

  if (settings.software?.restorePlaybackState) {
    snapshot.playbackState = cloneDeep(confirmed?.playbackState || defaultSessionTemplate.playbackState)
    // Row indexes have meaning only when this same queue is being persisted.
    if (!settings.software?.restorePlaylist || !confirmed) snapshot.playbackState.shuffle = null
  }

  return snapshot
}

function cancelPendingSessionSave() {
  if (pendingSessionSave) clearTimeout(pendingSessionSave.timer)
  pendingSessionSave = null
}

/** 音量只需保存最后一个值。若同时有队列编辑或检查点待保存，保留完整快照的优先级。 */
function queueSessionPersist({ immediate = false, volumeOnly = false } = {}) {
  if (!settingsReady.value || !hasRestoredSession.value || isRestoringSession || isAppUnmounting || preparingInstall.value) return
  if (together.room && !volumeOnly) return

  if (!shouldPersistSession() || (volumeOnly && !settings.software?.restorePlaybackState)) return

  const persist = async (onlyVolume) => {
    const snapshot = collectSessionSnapshot(onlyVolume)
    const hasPlaylistData = Object.prototype.hasOwnProperty.call(snapshot, 'playlist')
    const hasPlaybackState = Object.prototype.hasOwnProperty.call(snapshot, 'playbackState')
    if (!hasPlaylistData && !hasPlaybackState) return
    try {
      await saveSessionSnapshot(snapshot)
    } catch (err) {
      logger.error('App', '[App] 保存播放会话失败:', err)
    }
  }

  const onlyVolume = volumeOnly && (!pendingSessionSave || pendingSessionSave.volumeOnly)
  cancelPendingSessionSave()
  if (immediate) return persist(false)

  const pending = { volumeOnly: onlyVolume, timer: null }
  pending.timer = setTimeout(() => {
    pendingSessionSave = null
    void persist(pending.volumeOnly)
  }, 300)
  pendingSessionSave = pending
}

/** 持续播放也定期落盘；等待本次保存后再计时，慢磁盘不会累积检查点任务。 */
function startSessionCheckpoint() {
  stopSessionCheckpoint()
  sessionCheckpointTimer = setTimeout(async () => {
    sessionCheckpointTimer = null
    // 拖动期间到了检查点，等操作停下再一并采样，避免中途复制整个播放队列。
    if (pendingSessionSave) pendingSessionSave.volumeOnly = false
    else await queueSessionPersist({ immediate: true })
    if (!isAppUnmounting) startSessionCheckpoint()
  }, SESSION_CHECKPOINT_INTERVAL)
}

function stopSessionCheckpoint() {
  if (sessionCheckpointTimer) clearTimeout(sessionCheckpointTimer)
  sessionCheckpointTimer = null
}

function restoreSessionIfNeeded() {
  if (hasRestoredSession.value || isRestoringSession || !settingsReady.value) return
  const session = getSessionSnapshot()
  const shouldRestorePlaylist = Boolean(settings.software?.restorePlaylist && Array.isArray(session.playlist) && session.playlist.length > 0)
  const shouldRestorePlayback = Boolean(settings.software?.restorePlaybackState && session.playbackState)

  if (!shouldRestorePlaylist && !shouldRestorePlayback) {
    hasRestoredSession.value = true
    return
  }

  isRestoringSession = true
  try {
    if (shouldRestorePlaylist) {
      playlist.value = cloneDeep(session.playlist)
      const playlistLength = playlist.value.length
      const targetIndex = Math.min(Math.max(session.playlistIndex ?? 0, 0), Math.max(playlistLength - 1, 0))
      playlistIndex.value = playlistLength > 0 ? targetIndex : 0
      const fallbackSong = playlistLength > 0 ? (session.playlist?.[targetIndex] || session.playlist?.[0] || null) : null
      const savedSong = session.currentSong || fallbackSong
      const actualIndex = findQueueSongIndex(playlist.value, savedSong, targetIndex)
      if (actualIndex >= 0) playlistIndex.value = actualIndex
      currentSong.value = actualIndex >= 0 ? playlist.value[actualIndex] : cloneDeep(savedSong)
      restoredPlaybackState.value = shouldRestorePlayback && currentSong.value?.hash
        ? { ...cloneDeep(session.playbackState), songHash: currentSong.value.hash } : null
    }

    hasRestoredSession.value = true
  } finally {
    isRestoringSession = false
  }
}

watch(
  [settingsReady, () => settings.session, () => settings.software?.restorePlaylist, () => settings.software?.restorePlaybackState],
  () => {
    try {
      restoreSessionIfNeeded()
    } catch (error) {
      logger.error('App', '恢复播放会话失败:', error)
    }
  },
  { immediate: true }
)

watch(
  () => settings.playback?.fullscreenLyrics,
  (enabled) => {
    if (!enabled && isLyricViewVisible.value && musicPlayerRef.value?.closeLyrics) {
      musicPlayerRef.value.closeLyrics()
    }
  }
)

watch(playlist, () => {
  if (isRestoringSession) return
  queueSessionPersist()
}, { deep: true })

watch(currentSong, () => {
  if (currentSong.value?.hash !== restoredPlaybackState.value?.songHash) restoredPlaybackState.value = null
  if (isRestoringSession) return
  queueSessionPersist({ immediate: true })
})

watch(playlistIndex, () => {
  if (isRestoringSession) return
  queueSessionPersist({ immediate: true })
})

// 添加调试：监控 currentSong 变化
watch(currentSong, (newVal, oldVal) => {
  logger.trace('App', '🎵 [App.vue] currentSong 响应式变化:', {
    old: oldVal?.hash,
    new: newVal?.hash,
    oldName: oldVal?.name,
    newName: newVal?.name
  })
}, { deep: true })

watch(
  [() => musicPlayerRef.value?.isPlaying, () => musicPlayerRef.value?.playMode, () => musicPlayerRef.value?.volume],
  ([playing, mode, volume], [previousPlaying, previousMode, previousVolume]) => {
    if (isRestoringSession) return
    const volumeOnly = volume !== previousVolume && playing === previousPlaying && mode === previousMode
    queueSessionPersist({ immediate: !volumeOnly, volumeOnly })
  }
)

watch(
  () => settings.software?.restorePlaylist,
  (enabled) => {
    if (!settingsReady.value) return
    if (!enabled) {
      void saveSessionSnapshot({
        playlist: [],
        playlistIndex: 0,
        playbackState: { shuffle: null },
        currentSong: null
      }).catch(error => {
        logger.error('App', '清除播放队列快照失败:', error)
      })
    } else {
      queueSessionPersist({ immediate: true })
    }
  },
  { immediate: true }
)

watch(
  () => settings.software?.restorePlaybackState,
  (enabled) => {
    if (!settingsReady.value) return
    if (!enabled) {
      void saveSessionSnapshot({
        playbackState: { ...cloneDeep(defaultSessionTemplate.playbackState), shuffle: null }
      }).catch(error => {
        logger.error('App', '清除播放状态快照失败:', error)
      })
    } else {
      queueSessionPersist({ immediate: true })
    }
  },
  { immediate: true }
)

function handleBeforeUnload() {
  queueSessionPersist({ immediate: true })
  if (together.room) void together.leave()
}

// 渲染进程内存清理
function performMemoryCleanup() {
  logger.trace('App', '🧹 [渲染进程] 执行内存清理...')

  try {
    // 当前音频资源由播放器管理，暂停时仍需保留地址和播放进度。

    // 图片及音频的生命周期由对应组件管理，避免清理后无法恢复可见内容。

    // 3. 触发垃圾回收（如果可用）
    if (window.gc) {
      window.gc()
      logger.trace('App', '✅ 渲染进程 GC 已执行')
    }

    // 4. 清理大型数组和对象缓存
    // 保留最近的播放历史，清理较旧的
    // if (playlist.value.length > 100) {
    //   console.log(`清理播放列表，保留最近100首歌曲 (原有 ${playlist.value.length} 首)`)
    //   // 保留当前播放的歌曲和前后的歌曲
    //   const currentIndex = playlistIndex.value
    //   const start = Math.max(0, currentIndex - 50)
    //   const end = Math.min(playlist.value.length, currentIndex + 50)
    //   playlist.value = playlist.value.slice(start, end)
    //   playlistIndex.value = currentIndex - start
    // }

    logger.trace('App', '✅ [渲染进程] 内存清理完成')
  } catch (error) {
    logger.error('App', '❌ [渲染进程] 内存清理失败:', error)
  }
}
const songActionEvents = {
  'toggle-favorite': handleLibraryFavorite,
  'add-to-playlist': handleAddToPlaylist,
  download: handleDownloadSongs,
  share: handleShareSong,
  'show-details': handleSongDetails,
  'manage-playlist': handleManagePlaylist
}
provide('songActions', songActionEvents)
</script>

<template>
  <AppDialog ref="appDialog" :blocked="preparingInstall" />
  <AppNotice :message="preparingInstall ? '保存完成后将关闭 BetterKuGou，请稍候。' : ''" title="正在保存，准备更新" type="info" :duration="0" :closable="false" />
  <Teleport to="body">
    <Transition name="ui-fade" @before-leave="$event.setAttribute('inert', '')" @before-enter="$event.removeAttribute('inert')" @leave-cancelled="$event.removeAttribute('inert')"><div v-if="preparingInstall" class="install-preparation" aria-hidden="true"></div></Transition>
  </Teleport>
  <div class="app-container" :class="{ 'has-player': hasPlayer, 'has-floating-player': hasPlayer && settings.custom?.playerStyle === 'netease', 'has-custom-background': mainBackgroundVisible }">
    <img v-if="mainBackgroundUrl" :key="`${mainBackgroundUrl}:${backgroundLoadRevision}`" :src="mainBackgroundUrl" class="main-background"
      :class="{ 'is-pending': !mainBackgroundVisible }" alt="" aria-hidden="true" draggable="false"
      @load="setMainBackgroundLoaded($event, true)" @error="setMainBackgroundLoaded($event, false)" />
    <TitleBar
      v-model="searchDraft"
      :can-go-back="canGoBack"
      @back="handleGoBack"
      @show-login="handleShowLogin"
      @edit-profile="handleEditProfile"
      @logout="handleLogout"
      @open-settings="handleShowSettings"
      @search="handleSearchRequest"
      :search-history="searchHistory"
      :history-error="searchHistoryError"
      @clear-search-history="clearSearchHistory"
      @retry-search-history="retrySearchHistory"
      :userLoggedIn="userLoggedIn"
      :userInfo="userInfo"
      :isLyricViewVisible="isLyricViewVisible"
    />

    <div class="content">
      <!-- 主界面布局 -->
      <div class="main-layout">
        <!-- 侧边栏（始终显示）-->
        <Sidebar
          :playlists="userPlaylists"
          :together-active="Boolean(together.room)"
          :currentView="showLogin ? 'login' : currentView"
          :userLoggedIn="userLoggedIn"
          :userInfo="userInfo"
          :selectedPlaylistId="selectedPlaylistId"
          @navigate="handleNavigate"
          @create-playlist="handleCreatePlaylist"
          @show-login="handleShowLogin"
          @edit-profile="handleEditProfile"
          @open-settings="handleShowSettings"
          @logout="handleLogout"
        />

        <!-- 页面组件独立缓存与滚动，登录和设置仍按原生命周期卸载。 -->
        <div class="main-content">
          <Transition name="page-switch" @before-leave="rememberPageScroll" @before-enter="restorePageScroll">
            <KeepAlive :key="pageSessionKey" :include="cachedPageNames" :max="12">
              <LoginView
                v-if="showLogin" key="login" class="page-view"
                @back="handleBackToMain" @loginSuccess="handleLoginSuccess"
              />
              <SettingsView
                ref="settingsViewRef"
                v-else-if="currentView === 'settings'" key="settings" class="page-view view-settings"
                :lyric-timing="musicPlayerRef?.lyricTimingSettings"
                @close="handleCloseSettings" @settings-changed="handleSettingsChanged" @play="handlePlay($event, true)"
                @open-theme-studio="themeStudioOpen = true"
                @change-lyric-timing="musicPlayerRef?.setLyricTiming($event.timing, $event.key)"
                @retry-lyric-timing="musicPlayerRef?.retryLyricTiming($event)"
              />
              <HomeView
                v-else-if="currentView === 'home'" key="home" class="page-view view-home"
                :favorites-revision="favoritesRevision"
                @navigate="handleNavigate" @play="handlePlay" @search="handleSearch"
              />
              <ListenTogetherView v-else-if="currentView === 'together' && userLoggedIn" key="together" class="page-view"
                :session="together" :current-song="currentSong" :playlist="playlist"
                @navigate="handleNavigate" @search="handleSearch" />
              <DiscoverView v-else-if="currentView === 'discover'" key="discover" class="page-view"
                :current-song="playingSong" v-on="songActionEvents"
                @navigate="handleNavigate" @play="handlePlay" @play-all="handlePlayAll" @play-next="handlePlayNext" @search="handleSearch" />
              <MyMusicView v-else-if="currentView === 'my-music'" key="my-music" class="page-view"
                :current-song="playingSong" :user-logged-in="userLoggedIn" :user-id="userInfo?.userid || ''" v-on="songActionEvents"
                @show-login="handleShowLogin" @navigate="handleNavigate" @play="handlePlay" @play-all="handlePlayAll" @play-next="handlePlayNext" @search="handleSearch" />
              <FavoriteView
                v-else-if="(userLoggedIn && currentView === 'favorite') || currentView === 'playlist'"
                :key="getPageKey(currentView, selectedPlaylistData)"
                class="page-view view-favorite"
                :current-song="confirmedPlaylistSong"
                :playlist-id="currentView === 'playlist' ? selectedPlaylistId : null"
                :playlist-name="selectedPlaylistData?.name || '歌单'"
                :playlist-resource="currentView === 'playlist' ? selectedPlaylistData : null"
                :user-playlists="userPlaylists" :playlists-loaded="userPlaylistsLoaded"
                :playlist-cache-state="playlistCacheState"
                v-on="songActionEvents"
                @favorites-changed="handleFavoritesChanged"
                @navigate="handleNavigate" @play="handlePlay" @play-all="handlePlayAll"
                @play-next="handlePlayNext" @remove-from-playlist="handleRemoveFromPlaylist" @search="handleSearch"
              />
              <PersonalFMView
                v-else-if="currentView === 'personal-fm'" key="personal-fm" class="page-view view-personal-fm"
                :current-song="playingSong"
                @navigate="handleNavigate" @play="handlePlay" @search="handleSearch"
              />
              <DailyRecommendView
                v-else-if="currentView === 'daily-recommend'" key="daily-recommend" class="page-view view-daily-recommend"
                :current-song="playingSong"
                v-on="songActionEvents"
                @navigate="handleNavigate" @play="handlePlay" @play-all="handlePlayAll" @search="handleSearch"
              />
              <RankDetailView
                v-else-if="currentView === 'rank' && rankData"
                :key="getPageKey('rank', rankData)" class="page-view view-rank-detail"
                :rank-data="rankData" :current-song="playingSong"
                v-on="songActionEvents"
                @navigate="handleNavigate" @play="handlePlay" @play-all="handlePlayAll" @search="handleSearch"
              />
              <SearchView
                v-else-if="currentView === 'search'" :key="getPageKey('search', null, searchQuery)" class="page-view view-search"
                :search-keyword="searchQuery" :current-song="playingSong"
                v-on="songActionEvents"
                @navigate="handleNavigate" @play="handlePlay" @play-all="handlePlayAll" @play-next="handlePlayNext" @search="handleSearch"
              />
              <ArtistView
                v-else-if="currentView === 'artist' && artistData"
                :key="getPageKey('artist', artistData)" class="page-view view-artist"
                :artist-id="artistData.id" :artist-name="artistData.name"
                :current-song="playingSong"
                @navigate="handleNavigate" @play="handlePlay" @search="handleSearch"
              />
              <AlbumDetailView
                v-else-if="currentView === 'album' && albumData"
                :key="getPageKey('album', albumData)" class="page-view view-album"
                :album-id="albumData.id" :album-name="albumData.name"
                :can-go-back="canGoBack" @back="handleGoBack"
                :current-song="playingSong"
                @navigate="handleNavigate" @play="handlePlay" @search="handleSearch"
              />
              <div v-else-if="!userLoggedIn && currentView !== 'home'" class="page-view login-required" key="login-required">
                <svg viewBox="0 0 1024 1024" width="80" height="80" fill="currentColor" opacity="0.3">
                  <path d="M858.5 763.6a374 374 0 00-80.6-119.5 375.63 375.63 0 00-119.5-80.6c-.4-.2-.8-.3-1.2-.5C719.5 518 760 444.7 760 362c0-137-111-248-248-248S264 225 264 362c0 82.7 40.5 156 102.8 201.1-.4.2-.8.3-1.2.5-44.8 18.9-85 46-119.5 80.6a375.63 375.63 0 00-80.6 119.5A371.7 371.7 0 00136 901.8a8 8 0 008 8.2h60c4.4 0 7.9-3.5 8-7.8 2-77.2 33-149.5 87.8-204.3 56.7-56.7 132-87.9 212.2-87.9s155.5 31.2 212.2 87.9C779 752.7 810 825 812 902.2c.1 4.4 3.6 7.8 8 7.8h60a8 8 0 008-8.2c-1-47.8-10.9-94.3-29.5-138.2zM512 534c-45.9 0-89.1-17.9-121.6-50.4S340 407.9 340 362c0-45.9 17.9-89.1 50.4-121.6S466.1 190 512 190s89.1 17.9 121.6 50.4S684 316.1 684 362c0 45.9-17.9 89.1-50.4 121.6S557.9 534 512 534z"/>
                </svg>
                <h2>需要登录</h2>
                <p>请先登录以访问此页面</p>
                <button class="primary-btn" @click="handleShowLogin">
                  立即登录
                </button>
              </div>
            </KeepAlive>
          </Transition>
        </div>
      </div>
    </div>

    <!-- 全局音乐播放器 -->
    <Transition name="player-slide">
      <MusicPlayer
        v-if="hasPlayer"
        :key="together.room ? 'room' : 'personal'"
        ref="musicPlayerRef"
        :window-visible="windowVisible"
        :song="playingSong"
        :playlist="together.room ? together.songs : playlist"
        :together="together.room ? together : null"
        :initial-playback-state="together.room ? suspended?.output : restoredPlaybackState"
        :consume-offline-selection="consumeOfflineSelection"
        @previous="handlePrevious"
        @next="handleNext"
        @play-next="handlePlayNext"
        @song-changed="handleSongChanged"
        @playback-state-changed="queueSessionPersist({ immediate: true })"
        @toggle-playlist="handleTogglePlaylist"
        @open-audio-effects="handleOpenAudioEffects"
        @toggle-favorite="handleToggleFavorite"
        @clear-playlist="handleClearPlaylist"
        @playlist-updated="handlePlaylistUpdated"
        @lyric-view-changed="handleLyricViewChanged"
        @search="handleSearch"
        @navigate="handleNavigate"
      />
    </Transition>
  </div>
  <ThemeStudio v-if="themeStudioOpen" @close="themeStudioOpen = false" />
  <ProfileEditor v-if="profileEditorOpen && userLoggedIn" :user-info="userInfo" :blocked="preparingInstall"
    @updated="handleProfileUpdated" @close="profileEditorOpen = false" />
  <PlaylistDialog v-if="playlistDialog" v-bind="playlistDialog" :playlists="userPlaylists" @close="playlistDialog = null" @changed="handlePlaylistDirectoryChanged" />
  <SongDetailsPanel v-if="detailsPanelMounted" :visible="detailsVisible" :song="detailsSong" :resource="detailsResource" :current-song="playingSong"
    v-on="songActionEvents" @close="detailsVisible = false" @navigate="handleNavigate" @play="handlePlay" @play-all="handlePlayAll" @play-next="handlePlayNext" @search="handleSearch" />
  <ThemeRecovery :prepare-restore="prepareThemeRecovery" />
  <AppNotice :message="wallpaperThemeError" :revision="wallpaperThemeErrorRevision" title="背景主题" type="error"
    :actions="[{ label: '重试', run: () => wallpaperThemeRetry++ }]" />
  <AppNotice :message="libraryNotice" :type="libraryNoticeType" :revision="libraryNoticeRevision"
    :actions="libraryNoticeActions" @close="libraryNotice = ''" />
</template>

<style src="./App.css" scoped></style>
