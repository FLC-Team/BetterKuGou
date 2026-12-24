import { listMotion, setListMotionActive } from './listMotion.js'

import { logger } from '../../utils/logger.js'
import { getUserPlaylists, getPlaylistTracks } from '../../api/music.js'
import { getAllPlaylistTracks } from '../../api/library.js'
import ArtworkCover from '../../components/common/ArtworkCover.vue'
import SongBadges from '../../components/common/SongBadges.vue'
import SongTitle from '../../components/common/SongTitle.vue'
import LibraryActions from '../../components/common/LibraryActions.vue'
import PlaylistOverview from '../../components/common/PlaylistOverview.vue'
import ArtistLinks from '../../components/common/ArtistLinks.vue'
import ContextMenu from '../../components/common/ContextMenu.vue'
import WindowedList from '../../components/common/WindowedList.vue'
import contextMenuManager from '../../utils/contextMenuManager.js'
import { useSettingsStore } from '../../stores/settingsStore.js'
import { filterSongs, getSongSearchKeyword } from '../../utils/songMetadata.js'
import { findQueueSongIndex } from '../../utils/libraryMetadata.js'
import { callPlaylistCache } from '../../utils/playlistCache.js'
import { cloneDeep } from '../../utils/objectUtils.js'
import { holdSongToSelect, toggleSongOnRowClick } from '../../utils/songSelectionPress.js'

// 引入图标
import nextplayIcon from '../../assets/icons/nextplay.svg'

export default {
  name: 'FavoriteView',
  inject: { musicLibrary: { default: null }, askAppDialog: { default: null } },
  directives: { listMotion },
  emits: ['play', 'play-all', 'play-next', 'remove-from-playlist', 'search', 'navigate', 'favorites-changed', 'download', 'share', 'add-to-playlist', 'show-details', 'manage-playlist'],
  components: {
    ArtworkCover,
    SongBadges,
    SongTitle,
    LibraryActions,
    PlaylistOverview,
    ArtistLinks,
    ContextMenu,
    WindowedList
  },
  props: {
    currentSong: {
      type: Object,
      default: null
    },
    playlistId: { type: [String, Number], default: null },
    playlistName: { type: String, default: '' },
    playlistResource: { type: Object, default: null },
    userPlaylists: { type: Array, default: null },
    playlistsLoaded: { type: Boolean, default: true },
    playlistCacheState: { type: Object, default: null }
  },
  setup() {
    const { settings } = useSettingsStore()
    return { settings }
  },
  data() {
    return {
      loading: false,
      loaded: false,
      appliedPlaylistRevision: null,
      isDisposed: false,
      isActive: true,
      requestGeneration: 0,
      requestScope: null,
      loadPromise: null,
      playSongTimer: null,
      menuGeneration: 0,
      errorMessage: '',
      cacheErrorMessage: '',
      cacheActionPending: false,
      cacheSnapshotRead: false,
      hasOfflineSnapshot: false,
      cacheWriteFailed: false,
      favoriteList: [],
      selectionMode: false,
      selectedIndices: [],
      cancelSelectionPress: null,
      selectionOrigin: null,
      searchQuery: '',
      showBackToTop: false,
      favoritePlaylistId: null, // 收藏歌单的 ID
      contextMenuVisible: false,
      contextMenuPosition: { x: 0, y: 0 },
      currentContextSong: null,
      sortOrder: 'none', // 排序状态: 'none', 'asc', 'desc'
      sortPreferenceError: '',
      lastRequestedSong: null,
      nextplayIcon: nextplayIcon
    }
  },
  computed: {
    isPlaylistView() { return this.playlistId != null },
    /** 全局歌单可跨入口识别，本账号的目录 ID 使用独立的命名空间。 */
    playlistKey() {
      if (!this.isPlaylistView) return 'favorites'
      const resource = this.playlistResource
      if (resource?.globalCollectionId != null) return `global:${resource.globalCollectionId}`
      if (resource?.source === 'owned' || resource?.source === 'favorite' || resource?.isOwned) {
        return `owned:${resource.listId ?? this.playlistId}`
      }
      return `global:${this.playlistId}`
    },
    playlistRevision() {
      const resource = this.playlistResource
      const key = resource?.id ?? resource?.globalCollectionId ?? resource?.listId ?? this.playlistId
      return this.musicLibrary?.state?.playlistRevisions?.[String(key)] || 0
    },
    playlistNeedsRefresh() {
      return this.isPlaylistView && !!this.musicLibrary && this.appliedPlaylistRevision !== this.playlistRevision
    },
    isPublicPlaylist() { return this.isPlaylistView && this.playlistResource?.source !== 'owned' && this.playlistResource?.source !== 'favorite' },
    pageTitle() {
      if (!this.isPlaylistView || (!this.isPublicPlaylist && this.playlistResource?.isFavorite)) return '我喜欢'
      return this.playlistName || '歌单'
    },
    // 计算排序后的歌曲列表
    sortedFavoriteList() {
      if (this.sortOrder === 'none') {
        return this.favoriteList
      }
      
      // 创建副本以避免修改原始数组
      const sortedList = [...this.favoriteList]
      
      if (this.sortOrder === 'asc') {
        // 升序排列
        return sortedList.sort((a, b) => a.index - b.index)
      } else {
        // 降序排列
        return sortedList.sort((a, b) => b.index - a.index)
      }
    },
    filteredFavoriteList() {
      return filterSongs(this.sortedFavoriteList, this.searchQuery)
    },
    currentPlayingIndex() {
      return findQueueSongIndex(this.filteredFavoriteList, this.currentSong)
    },
    selectedSongs() { return this.selectionMode ? this.filteredFavoriteList.filter(song => this.selectedIndices.includes(song.index)) : [] },
    hasSearchQuery() { return this.searchQuery.trim().length > 0 },
    offlineCacheAvailable() {
      return typeof window !== 'undefined' && !!window.electronAPI?.playlistCache && !!localStorage.getItem('kugou_userid')
    },
    offlineCacheEntry() {
      if (!this.offlineCacheAvailable) return null
      const entries = this.playlistCacheState?.playlists || []
      const id = this.favoritePlaylistId ?? this.playlistId
      return entries.find(item => id != null && String(item.id) === String(id)) ||
        (!this.isPlaylistView ? entries.find(item => item.isFavorite) : null) || null
    },
    offlineCacheBusy() {
      return ['queued', 'pending', 'downloading', 'caching'].includes(this.offlineCacheEntry?.status)
    },
    offlineSongHashes() {
      return new Set((this.offlineCacheEntry?.hashes || []).map(hash => String(hash).toLowerCase()))
    },
    offlineCacheStatusText() {
      return ({ paused: '已暂停缓存', space: '缓存空间已满', 'waiting-network': '等待网络恢复',
        failed: '部分歌曲暂未缓存' })[this.offlineCacheEntry?.status] || '播放后保留音频与歌词'
    },
    offlineCacheCanRetry() {
      return !!this.offlineCacheError || ['space', 'waiting-network', 'failed'].includes(this.offlineCacheEntry?.status)
    },
    offlineCacheError() {
      const error = this.offlineCacheEntry?.error
      return this.cacheErrorMessage || (typeof error === 'string' ? error : error?.message) || ''
    },
    contextMenuItems() {
      if (!this.currentContextSong) return []
      
      const isFavorite = this.musicLibrary?.isFavorite(this.currentContextSong) || false
      
      return [
        {
          label: '播放',
          icon: 'M719.4 499.1l-296.1-215A15.9 15.9 0 00398 297v430c0 13.1 14.8 20.5 25.3 12.9l296.1-215a15.9 15.9 0 000-25.8z',
          action: () => this.playSong(this.currentContextSong)
        },
        {
          label: '下一首播放',
          icon: this.nextplayIcon,
          action: () => this.playNext(this.currentContextSong)
        },
        { divider: true },
        { label: '添加到歌单', action: () => this.addToPlaylist(this.currentContextSong) },
        { label: '评论与其他版本', action: () => this.$emit('show-details', this.currentContextSong) },
        {
          label: isFavorite ? '取消收藏' : '收藏',
          favoriteAction: true,
          icon: 'M923 283.6a260.04 260.04 0 00-56.9-82.8 264.4 264.4 0 00-84-55.5A265.34 265.34 0 00679.7 125c-49.3 0-97.4 13.5-139.2 39-10 6.1-19.5 12.8-28.5 20.1-9-7.3-18.5-14-28.5-20.1-41.8-25.5-89.9-39-139.2-39-35.5 0-69.9 6.8-102.4 20.3-31.4 13-59.7 31.7-84 55.5a258.44 258.44 0 00-56.9 82.8c-13.9 32.3-21 66.6-21 101.9 0 33.3 6.8 68 20.3 103.3 11.3 29.5 27.5 60.1 48.2 91 32.8 48.9 77.9 99.9 133.9 151.6 92.8 85.7 184.7 144.9 188.6 147.3l23.7 15.2c10.5 6.7 24 6.7 34.5 0l23.7-15.2c3.9-2.5 95.7-61.6 188.6-147.3 56-51.7 101.1-102.7 133.9-151.6 20.7-30.9 37-61.5 48.2-91 13.5-35.3 20.3-70 20.3-103.3.1-35.3-7-69.6-20.9-101.9z',
          action: () => this.toggleFavorite(this.currentContextSong)
        },
        {
          label: '下载',
          icon: 'M505.7 661a8 8 0 0012.6 0l112-141.7c4.1-5.2.4-12.9-6.3-12.9h-74.1V168c0-4.4-3.6-8-8-8h-60c-4.4 0-8 3.6-8 8v338.3H400c-6.7 0-10.4 7.7-6.3 12.9l112 141.8zM878 626h-60c-4.4 0-8 3.6-8 8v154H214V634c0-4.4-3.6-8-8-8h-60c-4.4 0-8 3.6-8 8v198c0 17.7 14.3 32 32 32h684c17.7 0 32-14.3 32-32V634c0-4.4-3.6-8-8-8z',
          action: () => this.downloadSong(this.currentContextSong)
        },
        {
          label: '分享',
          icon: 'M752 664c-28.5 0-54.8 10-75.4 26.7L469.4 540.8a160.68 160.68 0 000-57.6l207.2-149.9C697.2 350 723.5 360 752 360c66.2 0 120-53.8 120-120s-53.8-120-120-120-120 53.8-120 120c0 11.6 1.6 22.7 4.7 33.3L439.9 415.8C410.7 377.1 364.3 352 312 352c-88.4 0-160 71.6-160 160s71.6 160 160 160c52.3 0 98.7-25.1 127.9-63.8l196.8 142.5c-3.1 10.6-4.7 21.8-4.7 33.3 0 66.2 53.8 120 120 120s120-53.8 120-120-53.8-120-120-120zm0-476c28.7 0 52 23.3 52 52s-23.3 52-52 52-52-23.3-52-52 23.3-52 52-52zM312 600c-48.5 0-88-39.5-88-88s39.5-88 88-88 88 39.5 88 88-39.5 88-88 88zm440 236c-28.7 0-52-23.3-52-52s23.3-52 52-52 52 23.3 52 52-23.3 52-52 52z',
          action: () => this.shareSong(this.currentContextSong)
        },
        { divider: true },
        {
          label: '从播放列表中移除',
          icon: 'M360 184h-8c4.4 0 8-3.6 8-8v8h304v-8c0 4.4 3.6 8 8 8h-8v72h72v-80c0-35.3-28.7-64-64-64H352c-35.3 0-64 28.7-64 64v80h72v-72zm504 72H160c-17.7 0-32 14.3-32 32v32c0 4.4 3.6 8 8 8h60.4l24.7 523c1.6 34.1 29.8 61 63.9 61h454c34.2 0 62.3-26.8 63.9-61l24.7-523H888c4.4 0 8-3.6 8-8v-32c0-17.7-14.3-32-32-32zM731.3 840H292.7l-24.2-512h487l-24.2 512z',
          action: () => this.removeFromPlaylist(this.currentContextSong)
        },
        {
          label: '搜索',
          icon: 'M909.6 854.5L649.9 594.8C690.2 542.7 712 479 712 412c0-80.2-31.3-155.4-87.9-212.1-56.6-56.7-132-87.9-212.1-87.9s-155.5 31.3-212.1 87.9C143.2 256.5 112 331.8 112 412c0 80.1 31.3 155.5 87.9 212.1C256.5 680.8 331.8 712 412 712c67 0 130.6-21.8 182.7-62l259.7 259.6a8.2 8.2 0 0011.6 0l43.6-43.5a8.2 8.2 0 000-11.6zM570.4 570.4C528 612.7 471.8 636 412 636s-116-23.3-158.4-65.6C211.3 528 188 471.8 188 412s23.3-116.1 65.6-158.4C296 211.3 352.2 188 412 188s116.1 23.2 158.4 65.6S636 352.2 636 412s-23.3 116.1-65.6 158.4z',
          action: () => this.searchSong(this.currentContextSong)
        }
      ]
    }
  },
  watch: {
    favoriteList: { flush: 'sync', handler() { this.finishSelection() } },
    searchQuery: { flush: 'sync', handler() { this.finishSelection() } },
    sortOrder: { flush: 'sync', handler() { this.finishSelection() } },
    'musicLibrary.state.revision'() {
      if (!this.isPlaylistView && this.musicLibrary?.state.loaded) this.applyCloudFavorites()
    },
    playlistRevision() {
      if (this.isActive && this.playlistNeedsRefresh) this.loadFavorites(true)
    },
    playlistKey() { this.finishSelection(); this.loadFavorites() },
    playlistsLoaded(ready) {
      if (ready && !this.loaded) this.loadFavorites()
    },
    userPlaylists() {
      if (!this.loaded) this.loadFavorites()
    }
  },
  mounted() {
    this.loadFavorites()
  },
  activated() {
    this.$nextTick(() => {
      setListMotionActive(this.$refs?.songList?.$el, true)
      this.updatePlaylistScroll()
    })
    this.isActive = true
    if (this.loaded && this.requestScope && this.hasCurrentScope(this.requestScope)) this.restoreSortOrder()
    if (this.playlistNeedsRefresh) this.loadFavorites(true)
    else if (this.loaded && !this.loadPromise && this.offlineCacheAvailable) this.touchPlaylistSnapshot()
    else this.loadFavorites()
  },
  deactivated() {
    setListMotionActive(this.$refs?.songList?.$el, false)
    this.isActive = false
    this.finishSelection()
    this.closeContextMenu()
  },
  beforeUnmount() {
    this.isDisposed = true
    this.finishSelection()
    this.requestGeneration += 1
    this.loadPromise = null
    clearTimeout(this.playSongTimer)
    this.playSongTimer = null
    this.closeContextMenu()
  },
  methods: {
    updatePlaylistScroll() {
      if (!this.isActive || this.isDisposed || !this.$el?.isConnected) return
      this.showBackToTop = this.$el.scrollTop > 600
    },

    scrollToPlaylistTop(event) {
      if (!this.isActive || this.isDisposed || !this.$el?.isConnected) return
      const reducedMotion = this.$el.ownerDocument.defaultView.matchMedia?.('(prefers-reduced-motion: reduce)').matches
      if (event.detail === 0) this.$refs.playlistHeading?.focus({ preventScroll: true })
      this.$el.scrollTo({ top: 0, behavior: reducedMotion ? 'instant' : 'smooth' })
    },

    jumpToCurrentSong(event) {
      if (!this.isActive || this.isDisposed || this.currentPlayingIndex < 0) return
      return this.$refs.songList?.scrollToIndex(this.currentPlayingIndex, { focus: event.detail === 0 })
    },

    readIdentity() {
      return {
        userid: localStorage.getItem('kugou_userid'),
        token: localStorage.getItem('kugou_token')
      }
    },
    hasCurrentScope(scope) {
      const identity = this.readIdentity()
      return (this.isPublicPlaylist || (!!scope.userid && !!scope.token)) && scope.userid === identity.userid &&
        scope.token === identity.token && scope.playlistKey === this.playlistKey
    },
    isCurrentRequest(generation, scope) {
      return !this.isDisposed && generation === this.requestGeneration && this.hasCurrentScope(scope)
    },

    /** 按账号和歌单复用进行中请求；手动刷新与自身版本变化才更新已加载曲目。 */
    loadFavorites(force = false) {
      if (this.isDisposed) return Promise.resolve()
      const identity = this.readIdentity()
      const playlistKey = this.playlistKey
      const previous = this.requestScope
      if (!previous || previous.userid !== identity.userid || previous.token !== identity.token || previous.playlistKey !== playlistKey) {
        this.requestGeneration += 1
        this.requestScope = { ...identity, playlistKey }
        this.restoreSortOrder()
        this.loadPromise = null
        this.loading = false
        this.loaded = false
        this.appliedPlaylistRevision = null
        this.favoriteList = []
        this.searchQuery = ''
        this.favoritePlaylistId = null
        this.errorMessage = ''
        this.cacheErrorMessage = ''
        this.cacheSnapshotRead = false
        this.hasOfflineSnapshot = false
        this.cacheWriteFailed = false
        this.closeContextMenu()
      }
      if ((!identity.userid || !identity.token) && !this.isPublicPlaylist) return Promise.resolve()
      if (this.loadPromise) return this.loadPromise
      if (this.loaded && force !== true) return Promise.resolve()
      if (!this.isPlaylistView && this.userPlaylists !== null && !this.playlistsLoaded &&
          (!this.offlineCacheAvailable || (this.cacheSnapshotRead && this.favoritePlaylistId == null))) {
        this.loading = true
        return Promise.resolve()
      }

      this.loading = true
      this.errorMessage = ''
      const generation = ++this.requestGeneration
      const scope = this.requestScope
      const revision = this.playlistRevision
      const promise = this.fetchFavorites(generation, scope, force === true, revision).finally(() => {
        if (this.isCurrentRequest(generation, scope) && this.loadPromise === promise) {
          this.loading = false
          this.loadPromise = null
          // Coalesce edits made during this read. A failure at the same revision never retries itself.
          if (this.isActive && this.playlistNeedsRefresh && revision !== this.playlistRevision) return this.loadFavorites(true)
        }
      })
      this.loadPromise = promise
      return promise
    },

    /** 曲目先汇总到临时数组，全部分页成功且身份仍有效时才替换可见列表。 */
    async fetchFavorites(generation, scope, force, revision = this.playlistRevision) {
      try {
        if (this.offlineCacheAvailable && !this.cacheSnapshotRead) {
          this.cacheSnapshotRead = true
          await this.restorePlaylistSnapshot(generation, scope)
          if (!this.isCurrentRequest(generation, scope)) return
        }
        if (this.musicLibrary) {
          if (!this.isPlaylistView) {
            if (force || !this.musicLibrary.state.loaded) await this.musicLibrary.refreshFavorites({ retryDirectory: force })
            if (!this.isCurrentRequest(generation, scope)) return
            this.applyCloudFavorites()
          } else {
            const resource = this.playlistResource || { id: this.playlistId, globalCollectionId: this.playlistId }
            const songs = await (this.musicLibrary.getPlaylistTracks?.(resource) ?? getAllPlaylistTracks(resource))
            if (!this.isCurrentRequest(generation, scope) || revision !== this.playlistRevision) return
            this.favoritePlaylistId = resource.id
            this.favoriteList = songs.map((song, index) => ({ ...song, index: index + 1 }))
            this.loaded = true
            this.appliedPlaylistRevision = revision
            this.persistPlaylistSnapshot(scope)
          }
          return
        }
        let playlistId = this.isPlaylistView ? this.playlistId : this.favoritePlaylistId
        if (playlistId == null) {
          if (this.userPlaylists !== null && !this.playlistsLoaded) return
          let playlists = this.userPlaylists
          if (playlists === null || (force && Array.isArray(playlists) && playlists.length === 0)) {
            const response = await getUserPlaylists(1, 100)
            if (!this.isCurrentRequest(generation, scope)) return
            if (response?.status !== 1 || !response.data) throw new Error(response?.error || '获取用户歌单失败')
            playlists = response.data.info || response.data.lists || response.data.list || []
          }
          if (!Array.isArray(playlists)) throw new Error('用户歌单目录格式无效')
          const nameOf = item => item?.name || item?.list_name
          const exact = playlists.filter(item => nameOf(item) === '我喜欢')
          const matches = exact.length ? exact : playlists.filter(item => nameOf(item) === '我喜欢的音乐')
          const favorite = matches.length === 1 ? matches[0] : null
          if (favorite) {
            playlistId = favorite.global_collection_id ?? favorite.globalCollectionId ?? favorite.id ?? favorite.listid ?? favorite.list_id
            if (playlistId == null || playlistId === '') throw new Error('收藏歌单缺少可用的 ID')
          } else {
            throw new Error('未找到可用的收藏歌单，请刷新重试')
          }
        }
        if (!this.isCurrentRequest(generation, scope)) return
        this.favoritePlaylistId = playlistId
        let pageSize = 300
        const firstResponse = await getPlaylistTracks(playlistId, 1, pageSize)
        if (!this.isCurrentRequest(generation, scope)) return
        let songs = this.readPlaylistPage(firstResponse, 1)
        const rawTotal = Number(firstResponse.data.count ?? firstResponse.data.total)
        const total = Number.isFinite(rawTotal) && rawTotal >= 0 ? rawTotal : null
        // Some servers cap page length. Use the returned length as the next
        // request's offset size so no songs between pages are skipped.
        if (songs.length > 0 && songs.length < pageSize && (total === null || total > songs.length)) pageSize = songs.length
        let lastPageLength = songs.length
        const seenPages = total === null ? new Set([JSON.stringify(songs)]) : null
        // A missing total does not mean the first full page is the whole list.
        for (let page = 2; total !== null ? songs.length < total && lastPageLength > 0 : lastPageLength === pageSize; page += 1) {
          const response = await getPlaylistTracks(playlistId, page, pageSize)
          if (!this.isCurrentRequest(generation, scope)) return
          const pageSongs = this.readPlaylistPage(response, page)
          lastPageLength = pageSongs.length
          if (seenPages && lastPageLength === pageSize) {
            const signature = JSON.stringify(pageSongs)
            if (seenPages.has(signature)) throw new Error('歌单分页未前进，请刷新重试')
            seenPages.add(signature)
          }
          songs = songs.concat(pageSongs)
        }
        if (total !== null && songs.length < total) throw new Error('歌单曲目未加载完整，请刷新重试')
        if (!this.isCurrentRequest(generation, scope)) return
        const previousSeeds = this.isPlaylistView ? null : this.readFavoriteSeedSignature(scope)
        this.favoriteList = songs.map((song, index) => ({ ...song, index: index + 1 }))
        this.loaded = true
        this.persistPlaylistSnapshot(scope)
        if (!this.isPlaylistView) {
          const saved = this.persistFavorites(scope)
          if (saved && previousSeeds !== this.favoriteSeedSignature(this.favoriteList)) {
            this.$emit('favorites-changed', this.favoriteList)
          }
        }
      } catch (error) {
        if (!this.isCurrentRequest(generation, scope)) return
        logger.error('FavoriteView', '加载歌单曲目失败', { playlistId: this.favoritePlaylistId, error })
        this.errorMessage = error?.message || '加载歌单曲目失败'
        if (error?.code === 'KUGOU_AUTH_EXPIRED') {
          this.favoriteList = []
          this.loaded = false
          return
        }
        if (!this.isPlaylistView && !this.loaded && !this.hasOfflineSnapshot && this.favoriteList.length === 0) this.restoreFavoritesCache(scope)
      }
    },

    readPlaylistPage(response, page) {
      if (response?.status !== 1 || !response.data) throw new Error(response?.error || `加载歌单第 ${page} 页失败`)
      const songs = response.data.songs || response.data.info || response.data.list
      if (!Array.isArray(songs)) throw new Error(`歌单第 ${page} 页歌曲格式无效`)
      return songs
    },

    /** 本地完整快照先显示，本次首次打开仍继续在线校验，失败不覆盖已有曲目。 */
    async restorePlaylistSnapshot(generation, scope) {
      try {
        const snapshot = await callPlaylistCache('readPlaylist', this.isPlaylistView ? this.playlistId : null)
        if (!snapshot || !Array.isArray(snapshot.songs) || !this.isCurrentRequest(generation, scope)) return
        this.favoritePlaylistId = snapshot.id
        this.favoriteList = snapshot.songs.map((song, index) => ({ ...song, index: index + 1 }))
        if (!this.isPlaylistView) this.musicLibrary?.hydrateFavorites?.(snapshot.songs, snapshot, { userId: scope.userid })
        this.hasOfflineSnapshot = true
        this.loaded = true
      } catch (error) {
        if (this.isCurrentRequest(generation, scope)) {
          logger.warn('FavoriteView', '读取离线歌单失败', { name: error?.name, message: error?.message })
        }
      }
    },

    /** 只发布完整曲目快照，不下载音频；音频和歌词由实际播放另行触发。 */
    persistPlaylistSnapshot(scope = this.requestScope) {
      if (!this.offlineCacheAvailable || !scope || this.isDisposed || !this.hasCurrentScope(scope) || this.favoritePlaylistId == null) return
      const generation = this.requestGeneration
      const snapshot = {
        id: this.favoritePlaylistId,
        name: this.pageTitle,
        isFavorite: !this.isPlaylistView || !!this.offlineCacheEntry?.isFavorite,
        songs: cloneDeep(this.favoriteList)
      }
      return callPlaylistCache('putPlaylist', snapshot).then(() => {
        if (this.isCurrentRequest(generation, scope)) {
          this.cacheErrorMessage = ''
          this.cacheWriteFailed = false
        }
      }).catch(error => {
        if (!this.isCurrentRequest(generation, scope)) return
        logger.error('FavoriteView', '保存离线歌单失败', error)
        this.cacheErrorMessage = '无法保存离线歌单，稍后可重试。'
        this.cacheWriteFailed = true
      })
    },

    /** 再访只更新磁盘最近访问；已淘汰的快照由当前完整列表重建，不重载页面。 */
    async touchPlaylistSnapshot() {
      const scope = this.requestScope
      const generation = this.requestGeneration
      if (!scope || this.favoritePlaylistId == null || !this.hasCurrentScope(scope) || this.isDisposed) return
      try {
        const present = await callPlaylistCache('touchPlaylist', this.favoritePlaylistId)
        if (present === false && this.isCurrentRequest(generation, scope)) this.persistPlaylistSnapshot(scope)
      } catch (error) {
        if (this.isCurrentRequest(generation, scope)) logger.warn('FavoriteView', '更新歌单最近访问失败', { name: error?.name })
      }
    },

    retryPlaylistSnapshot() {
      if (this.cacheActionPending || !this.isActive || this.isDisposed) return
      this.cacheActionPending = true
      return Promise.resolve(this.persistPlaylistSnapshot()).finally(() => { this.cacheActionPending = false })
    },

    async controlPlaylistCache(action) {
      const id = this.offlineCacheEntry?.id
      if (id == null || this.cacheActionPending || !this.isActive || this.isDisposed || !this.hasCurrentScope(this.requestScope || {})) return
      const generation = this.requestGeneration
      const scope = this.requestScope
      this.cacheActionPending = true
      try {
        await callPlaylistCache(action, id)
        if (this.isCurrentRequest(generation, scope)) this.cacheErrorMessage = ''
      } catch (error) {
        if (this.isCurrentRequest(generation, scope)) this.cacheErrorMessage = '缓存操作失败，请重试。'
        logger.error('FavoriteView', '更新歌单缓存任务失败', { action, error })
      } finally {
        this.cacheActionPending = false
      }
    },

    favoriteSeedSignature(songs) {
      return JSON.stringify(songs.map(song => song?.hash || song?.album_audio_id).filter(Boolean).map(String))
    },

    /** 云端刷新只在当前账号已有的歌曲种子发生变化时通知关联页面。 */
    readFavoriteSeedSignature(scope) {
      try {
        if (localStorage.getItem('favorite_songs_userid') === scope.userid) {
          const songs = JSON.parse(localStorage.getItem('favorite_songs') || 'null')
          if (Array.isArray(songs)) return this.favoriteSeedSignature(songs)
        }
      } catch (error) {
        logger.warn('FavoriteView', '读取本地收藏种子失败', { name: error?.name })
      }
      return this.favoriteSeedSignature([])
    },

    /** 兼容旧收藏键，但仅允许当前账号读取已标明归属的完整缓存。 */
    restoreFavoritesCache(scope) {
      if (!this.hasCurrentScope(scope) || this.isDisposed) return
      try {
        if (localStorage.getItem('favorite_songs_userid') !== scope.userid) return
        const songs = JSON.parse(localStorage.getItem('favorite_songs') || 'null')
        if (Array.isArray(songs) && this.hasCurrentScope(scope) && !this.isDisposed) {
          this.favoriteList = songs.map((song, index) => ({ ...song, index: index + 1 }))
          this.musicLibrary?.hydrateFavorites?.(songs, null, { userId: scope.userid })
        }
      } catch (error) {
        logger.warn('FavoriteView', '读取本地收藏缓存失败', { name: error?.name })
      }
    },

    /** 先撤销旧 owner，再写歌曲和新 owner；写入失败时缓存不会冒充其他账号。 */
    persistFavorites(scope = this.requestScope) {
      if (this.isPlaylistView || this.isDisposed || !scope || !this.hasCurrentScope(scope)) return false
      try {
        localStorage.removeItem('favorite_songs_userid')
        localStorage.setItem('favorite_songs', JSON.stringify(this.favoriteList))
        localStorage.setItem('favorite_songs_userid', scope.userid)
        return true
      } catch (error) {
        logger.error('FavoriteView', '保存本地收藏缓存失败', error)
        this.errorMessage = '无法保存本地收藏缓存'
        return false
      }
    },

    applyCloudFavorites() {
      if (this.isDisposed || this.isPlaylistView || !this.musicLibrary?.state.loaded) return
      this.favoriteList = this.musicLibrary.state.favorites.map((song, index) => ({ ...song, index: index + 1 }))
      this.favoritePlaylistId = this.musicLibrary.state.resource?.id ?? null
      this.loaded = true
      this.errorMessage = this.musicLibrary.state.error || ''
    },
    async bindFavoritePlaylist(resource) {
      const scope = this.requestScope
      if (!this.isActive || this.isDisposed || !scope || !this.hasCurrentScope(scope)) return
      try {
        await this.musicLibrary.bindFavorites(resource)
        if (this.isActive && !this.isDisposed && this.hasCurrentScope(scope)) this.applyCloudFavorites()
      } catch (error) {
        if (this.isActive && !this.isDisposed && this.hasCurrentScope(scope)) this.errorMessage = error.message || '绑定失败，请重试'
      }
    },
    beginSelectionPress(event, song) {
      if (this.selectionMode || event.repeat) return
      this.cancelSelectionPress?.()
      this.cancelSelectionPress = holdSongToSelect(event, row => this.startSelection(song, row))
    },
    startSelection(song, row) {
      if (!this.filteredFavoriteList.includes(song)) return
      this.selectionOrigin = row
      this.selectedIndices = [song.index]
      this.selectionMode = true
      this.$nextTick(() => row?.querySelector('input[type=checkbox]')?.focus({ preventScroll: true }))
    },
    handleSelectionClick(event, song) {
      toggleSongOnRowClick(event, () => this.toggleSelected(song, !this.selectedIndices.includes(song.index)))
    },
    finishSelection(restoreFocus = false) {
      this.cancelSelectionPress?.()
      this.cancelSelectionPress = null
      const origin = this.selectionOrigin
      this.selectionOrigin = null
      this.selectedIndices = []
      this.selectionMode = false
      if (restoreFocus) this.$nextTick(() => (origin?.isConnected ? origin.querySelector('.song-name') : this.$refs?.playlistSearch)?.focus({ preventScroll: true }))
    },
    selectAll(checked) {
      if (this.selectionMode) this.selectedIndices = checked ? this.filteredFavoriteList.map(song => song.index) : []
    },
    toggleSelected(song, checked) {
      if (!this.selectionMode || !this.filteredFavoriteList.includes(song)) return
      this.selectedIndices = checked ? [...new Set([...this.selectedIndices, song.index])] : this.selectedIndices.filter(index => index !== song.index)
    },
    async removeSelectedSongs(songs = this.selectedSongs) {
      const scope = this.requestScope
      const resource = this.isPlaylistView ? this.playlistResource : this.musicLibrary?.state.resource
      if (!resource || !songs.length) return
      const choice = await this.askAppDialog?.({
        eyebrow: '歌单管理',
        title: `移除 ${songs.length} 首歌曲？`,
        message: `将从“${resource.name || this.pageTitle}”移除这些歌曲。此操作会同步到酷狗账号。`,
        tone: 'danger',
        actions: [{ id: 'cancel', label: '取消' }, { id: 'remove', label: '移除歌曲', variant: 'danger' }],
        defaultAction: 'cancel'
      })
      const currentResource = this.isPlaylistView ? this.playlistResource : this.musicLibrary?.state.resource
      if (choice?.action !== 'remove' || !this.isActive || this.isDisposed || !scope || !this.hasCurrentScope(scope) || resource !== currentResource) return
      try { await this.musicLibrary.removeSongs(resource, songs); if (this.isPlaylistView) await this.loadFavorites(true) }
      catch (error) { this.errorMessage = error.message || '移除失败，请刷新后重试' }
    },
    // 格式化时长
    formatDuration(milliseconds) {
      if (!milliseconds) return '-'
      const seconds = Math.floor(milliseconds / 1000)
      const mins = Math.floor(seconds / 60)
      const secs = seconds % 60
      return `${mins}:${secs.toString().padStart(2, '0')}`
    },
    
    getSongName(song) { return getSongSearchKeyword(song) || '未知歌曲' },
    
    /** 歌单内搜索或排序只影响显示。点播时保留完整曲序，仅抑制同一行的重复激活。 */
    playSong(song) {
      if (this.isDisposed || !song || this.lastRequestedSong === song) return
      this.lastRequestedSong = song
      
      try {
        const index = this.settings?.playback?.enqueueFullPlaylist ? this.favoriteList.indexOf(song) : -1
        if (index >= 0) {
          this.$emit('play-all', this.favoriteList, index)
        } else {
          this.$emit('play', song)
        }
      } catch (error) {
        logger.error('FavoriteView', '[FavoriteView] playSong 错误:', error)
      } finally {
        // 延迟重置标志，防止快速点击
        clearTimeout(this.playSongTimer)
        if (!this.isDisposed) {
          this.playSongTimer = setTimeout(() => {
            this.playSongTimer = null
            this.lastRequestedSong = null
          }, 500)
        }
      }
    },
    
    // 下一首播放
    playNext(song) {
      logger.trace('FavoriteView', '下一首播放:', song)
      this.$emit('play-next', song)
    },
    
    // 显示右键菜单
    showContextMenu(event, song) {
      if (this.isDisposed || !this.isActive) return
      // 先关闭所有其他菜单
      contextMenuManager.closeActiveMenu()
      
      // 然后关闭自己的旧菜单，防止瞬移
      this.closeContextMenu()
      const generation = this.menuGeneration
      
      // 使用 nextTick 确保旧菜单完全关闭后再打开新菜单
      this.$nextTick(() => {
        if (this.isDisposed || !this.isActive || generation !== this.menuGeneration) return
        this.currentContextSong = song
        this.contextMenuPosition = {
          x: event.clientX,
          y: event.clientY
        }
        this.contextMenuVisible = true
        
        // 注册到全局管理器
        contextMenuManager.registerMenu(this.closeContextMenu)
      })
    },
    closeContextMenu() {
      this.menuGeneration += 1
      this.contextMenuVisible = false
      this.currentContextSong = null
      contextMenuManager.unregisterMenu(this.closeContextMenu)
    },
    
    // 切换收藏状态
    async toggleFavorite(song) {
      if (!this.musicLibrary || !song?.hash) return
      try { await this.musicLibrary.toggleFavorite(song) }
      catch (error) { if (error.code !== 'STALE_ACCOUNT') this.errorMessage = error.message || '收藏修改失败，请重试' }
    },
    
    // 添加收藏
    addFavorite(song) {
      if (!this.musicLibrary?.isFavorite(song)) return this.toggleFavorite(song)
    },
    
    // 从播放列表移除
    removeFromPlaylist(song) {
      this.$emit('remove-from-playlist', song)
    },
    
    // 分享歌曲
    shareSong(song) {
      this.$emit('share', song)
    },
    
    // 搜索歌曲
    searchSong(song) {
      logger.trace('FavoriteView', '搜索歌曲:', song)
      this.$emit('search', song)
    },
    
    // 播放全部
    playAll() {
      if (this.favoriteList.length > 0) {
        logger.trace('FavoriteView', '播放全部')
        this.$emit('play-all', this.favoriteList)
      }
    },
    
    // 移除收藏
    removeFavorite(song) {
      if (this.musicLibrary?.isFavorite(song)) return this.toggleFavorite(song)
    },
    
    // 添加到歌单
    addToPlaylist(song) {
      this.$emit('add-to-playlist', song)
    },
    
    // 下载歌曲
    downloadSong(song) {
      this.$emit('download', song)
    },
    
    // 去发现页面
    goToDiscover() {
      this.$emit('navigate', 'home')
    },

    // 进入专辑页面
    goAlbum(song) {
      const id =
        song.album_id ||
        song.albumid ||
        song.AlbumID ||
        song.base?.album_id ||
        song.album_info?.album_id ||
        song.album_info?.id ||
        null
      const name = song.albuminfo?.name || song.album_name || song.remark || song.album_info?.album_name || null
      if (id || name) this.$emit('navigate', 'album', { id, name })
    },

    /** 收藏快捷入口与账号目录里有明确收藏标记的歌单共用排序偏好。 */
    sortStorageKey() {
      const { userid, playlistKey } = this.requestScope
      const owner = userid ? `user:${encodeURIComponent(userid)}` : 'guest'
      const key = this.playlistResource?.isFavorite && !this.isPublicPlaylist ? 'favorites' : playlistKey
      return `betterkugou_playlist_sort_v1:${owner}:${key}`
    },
    restoreSortOrder() {
      this.sortPreferenceError = ''
      try {
        const order = localStorage.getItem(this.sortStorageKey())
        this.sortOrder = order === 'asc' || order === 'desc' ? order : 'none'
      } catch (error) {
        this.sortOrder = 'none'
        this.sortPreferenceError = '无法读取本机保存的歌单排序，已使用原始顺序。'
        logger.warn('FavoriteView', '读取本机歌单排序失败', { name: error?.name })
      }
    },
    /** 只有手动切换才写入本机偏好，恢复及刷新不覆盖其他歌单。 */
    toggleSortOrder() {
      if (this.sortOrder === 'none') {
        this.sortOrder = 'asc'
      } else if (this.sortOrder === 'asc') {
        this.sortOrder = 'desc'
      } else {
        this.sortOrder = 'none'
      }
      if (!this.requestScope || !this.hasCurrentScope(this.requestScope)) return
      try {
        const key = this.sortStorageKey()
        if (this.sortOrder === 'none') localStorage.removeItem(key)
        else localStorage.setItem(key, this.sortOrder)
        this.sortPreferenceError = ''
      } catch (error) {
        this.sortPreferenceError = '歌单排序已切换，但未能保存到本机。'
        logger.warn('FavoriteView', '保存本机歌单排序失败', { name: error?.name })
      }
    }
  }
}
