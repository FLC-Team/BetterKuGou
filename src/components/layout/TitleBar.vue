<template>
  <div class="title-bar" :class="{ 'lyric-mode': isLyricViewVisible }">
    <!-- Logo区域 -->
    <div class="logo-container">
      <Transition name="ui-pop" @before-leave="$event.setAttribute('inert', '')" @before-enter="$event.removeAttribute('inert')" @leave-cancelled="$event.removeAttribute('inert')"><button v-if="!isLyricViewVisible" type="button" class="navigation-back" aria-label="返回上一页" title="返回上一页" :disabled="!canGoBack" @click="$emit('back')">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m14 6-6 6 6 6" /></svg>
      </button></Transition>
      <img src="/logo.png" alt="" class="logo-icon" />
      <div class="brand-copy">
        <span class="app-name">BETTER<span>KUGOU</span></span>
        <span class="brand-caption">音乐，随心而听</span>
      </div>
    </div>
    
    <!-- 搜索框（居中） -->
    <Transition name="ui-fade" @before-leave="$event.setAttribute('inert', '')" @before-enter="$event.removeAttribute('inert')" @leave-cancelled="$event.removeAttribute('inert')"><div v-if="!isLyricViewVisible" class="search-container" role="search" aria-label="音乐搜索" @focusout="leaveSearch">
      <form class="search-box" @submit.prevent="performSearch">
        <button class="search-btn" type="submit" aria-label="搜索" title="搜索" :disabled="!searchKeyword.trim() && !defaultKeyword">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true">
            <circle cx="10.75" cy="10.75" r="6.75" />
            <path d="m16 16 4.5 4.5" />
          </svg>
        </button>
        <input
          ref="searchInput"
          v-model="searchKeyword"
          type="text"
          aria-label="搜索歌曲、歌手、专辑"
          :placeholder="defaultKeyword || '搜索歌曲、歌手、专辑'"
          role="combobox"
          aria-autocomplete="list"
          aria-controls="search-suggestions"
          :aria-expanded="showSearchHints"
          :aria-activedescendant="activeSuggestion >= 0 ? `search-suggestion-${activeSuggestion}` : undefined"
          enterkeyhint="search"
          autocomplete="off"
          spellcheck="false"
          @focus="openSearchHints"
          @click="openSearchHints"
          @input="openSearchHints"
          @keydown="handleSearchKey"
          @compositionstart="startComposition"
          @compositionend="endComposition"
        />
        <Transition name="ui-pop" mode="out-in" @before-leave="$event.setAttribute('inert', '')" @before-enter="$event.removeAttribute('inert')" @leave-cancelled="$event.removeAttribute('inert')"><button v-if="searchKeyword" class="search-clear" type="button" aria-label="清空搜索" title="清空搜索" @click="clearSearch">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true">
            <path d="m7 7 10 10M17 7 7 17" />
          </svg>
        </button>
        <span v-else class="search-hint" aria-hidden="true">↵</span></Transition>
      </form>
      <Transition name="ui-pop" @before-leave="$event.setAttribute('inert', '')" @before-enter="$event.removeAttribute('inert')" @leave-cancelled="$event.removeAttribute('inert')"><section v-if="showSearchHints" ref="searchHints" class="search-suggestions" aria-label="搜索提示">
        <div class="suggestion-heading"><strong>{{ searchKeyword.trim() ? '搜索建议' : historyKeywords.length ? '搜索历史' : '大家都在搜' }}</strong><div class="suggestion-controls"><button v-if="!searchKeyword.trim() && historyKeywords.length" type="button" class="clear-history" @mousedown.prevent @click="clearHistory">清空历史</button><button type="button" aria-label="关闭搜索提示" @click="closeSearchHints">×</button></div></div>
        <p v-if="hintsLoading" role="status">正在查找…</p>
        <p v-else-if="!hintsError && !suggestionOptions.length">{{ searchKeyword.trim() ? '暂无建议，按回车搜索当前关键词。' : '暂无热搜，输入关键词开始搜索。' }}</p>
        <div id="search-suggestions" role="listbox" :aria-label="searchKeyword.trim() ? '搜索建议' : '搜索历史与热门搜索'">
          <template v-for="(keyword, index) in suggestionOptions" :key="keyword">
            <div v-if="!searchKeyword.trim() && historyKeywords.length && index === historyKeywords.length" class="hot-heading" role="presentation">大家都在搜</div>
            <button :id="`search-suggestion-${index}`" type="button" role="option" :aria-selected="index === activeSuggestion" @mousedown.prevent @click="chooseSuggestion(keyword)"><span aria-hidden="true">{{ !searchKeyword.trim() && index < historyKeywords.length ? '↺' : String(index + 1 - (searchKeyword.trim() ? 0 : historyKeywords.length)).padStart(2, '0') }}</span>{{ keyword }}</button>
          </template>
        </div>
      </section></Transition>
    </div></Transition>
    
    <div class="window-controls">
      <!-- 用户信息或登录按钮 -->
      <button v-if="userLoggedIn && userInfo" ref="userInfoBtn" type="button" class="user-info" aria-label="打开账号菜单" :aria-expanded="showUserMenu" @click.stop="handleUserClick">
        <div class="user-avatar">
          <img v-if="userInfo.avatar" :src="userInfo.avatar" alt="头像" />
          <svg v-else class="default-avatar" viewBox="0 0 1024 1024">
            <path d="M512 512m-512 0a512 512 0 1 0 1024 0 512 512 0 1 0-1024 0Z" fill="currentColor" opacity=".2"></path>
            <path d="M512 640c-70.692 0-128-57.308-128-128s57.308-128 128-128 128 57.308 128 128-57.308 128-128 128z m0-192c-35.346 0-64 28.654-64 64s28.654 64 64 64 64-28.654 64-64-28.654-64-64-64z m256 448H256c-17.673 0-32-14.327-32-32 0-123.514 100.486-224 224-224h96c123.514 0 224 100.486 224 224 0 17.673-14.327 32-32 32z m-479.967-64h447.935c-13.547-77.612-81.232-137.036-159.968-137.036h-96c-78.736 0-146.421 59.424-159.967 137.036z" fill="currentColor"></path>
          </svg>
        </div>
        <span class="user-name">{{ userInfo.username || '用户' }}</span>
      </button>
      <button v-else type="button" class="control-btn login-btn" @click="handleLogin" title="登录" aria-label="登录">
        <svg class="icon" viewBox="0 0 1024 1024" width="18" height="18">
          <path d="M512 512m-512 0a512 512 0 1 0 1024 0 512 512 0 1 0-1024 0Z" fill="currentColor" opacity=".2"></path>
          <path d="M512 640c-70.692 0-128-57.308-128-128s57.308-128 128-128 128 57.308 128 128-57.308 128-128 128z m0-192c-35.346 0-64 28.654-64 64s28.654 64 64 64 64-28.654 64-64-28.654-64-64-64z m256 448H256c-17.673 0-32-14.327-32-32 0-123.514 100.486-224 224-224h96c123.514 0 224 100.486 224 224 0 17.673-14.327 32-32 32z m-479.967-64h447.935c-13.547-77.612-81.232-137.036-159.968-137.036h-96c-78.736 0-146.421 59.424-159.967 137.036z" fill="currentColor"></path>
        </svg>
      </button>
      

      
      <!-- 窗口控制按钮 -->
      <button type="button" class="control-btn minimize" @click="minimizeWindow" title="最小化">
        <img :src="icons.minimize" alt="最小化" class="icon" />
      </button>
      <button type="button" class="control-btn maximize" @click="toggleMaximize" :title="isMaximized ? '还原' : '最大化'">
        <Transition name="ui-pop" mode="out-in" @before-leave="$event.setAttribute('inert', '')" @before-enter="$event.removeAttribute('inert')" @leave-cancelled="$event.removeAttribute('inert')"><img :key="String(isMaximized)" :src="isMaximized ? icons.restore : icons.maximize" :alt="isMaximized ? '还原' : '最大化'" class="icon" /></Transition>
      </button>
      <button type="button" class="control-btn close" @click="closeWindow" title="关闭">
        <img :src="icons.close" alt="关闭" class="icon" />
      </button>
    </div>

    <!-- 用户菜单 -->
    <AppNotice :message="hintsError" title="搜索提示" type="error" :actions="[{ label: '重试', run: retrySearchHints }]" />
    <AppNotice :message="historyError" title="搜索历史" type="warning" :actions="[{ label: '重试', run: () => $emit('retry-search-history') }]" />
    <UserMenu
      :visible="showUserMenu"
      :userInfo="userInfo"
      :position="userMenuPosition"
      @close="showUserMenu = false"
      @edit-profile="handleEditProfile"
      @open-settings="handleSettings"
      @logout="handleLogout"
    />
  </div>
</template>

<script>
import { logger } from '../../utils/logger.js'
import { getSearchSuggestions, getSearchHot, getSearchDefault } from '../../api/library.js'

// 动态导入图标文件
import minimizeIcon from '../../assets/icons/minimize.svg'
import maximizeIcon from '../../assets/icons/full_screen_maximize.svg'
import restoreIcon from '../../assets/icons/full_screen_minimize.svg'
import closeIcon from '../../assets/icons/close.svg'
import UserMenu from './UserMenu.vue'

export default {
  name: 'TitleBar',
  components: {
    UserMenu
  },
  emits: ['update:modelValue', 'back', 'show-login', 'edit-profile', 'open-settings', 'logout', 'search', 'clear-search-history', 'retry-search-history'],
  props: {
    searchHistory: { type: Array, default: () => [] },
    historyError: { type: String, default: '' },
    canGoBack: {
      type: Boolean,
      default: false
    },
    modelValue: {
      type: String,
      default: ''
    },
    userLoggedIn: {
      type: Boolean,
      default: false
    },
    userInfo: {
      type: Object,
      default: null
    },
    isLyricViewVisible: {
      type: Boolean,
      default: false
    }
  },
  data() {
    return {
      isMaximized: false,
      showUserMenu: false,
      userMenuPosition: { top: 0, right: 0 },
      showSearchHints: false,
      suggestions: [],
      hotKeywords: [],
      defaultKeyword: '',
      hintsLoading: false,
      hintsError: '',
      discoveryLoaded: false,
      composing: false,
      activeSuggestion: -1,
      suggestionTimer: null,
      hintController: null,
      hintGeneration: 0,
      // 图标路径配置 - 如需替换图标,只需修改这里的路径
      icons: {
        minimize: minimizeIcon,
        maximize: maximizeIcon,
        restore: restoreIcon,
        close: closeIcon
      }
    }
  },
  computed: {
    historyKeywords() { return this.searchHistory || [] },
    suggestionOptions() { return this.searchKeyword.trim() ? this.suggestions : [...this.historyKeywords, ...this.hotKeywords.filter(word => !this.historyKeywords.includes(word))] },
    searchKeyword: {
      get() { return this.modelValue },
      set(value) { this.$emit('update:modelValue', value) }
    }
  },
  watch: {
    searchHistory() { if (!this.searchKeyword.trim()) this.activeSuggestion = -1 },
    modelValue(value) { if (this.showSearchHints && !this.composing) this.scheduleSuggestions(value) },
    userLoggedIn(value) { if (!value) this.showUserMenu = false },
    isLyricViewVisible(newVal) {
      if (newVal) this.closeSearchHints()
      logger.trace('TitleBar', 'TitleBar: 歌词界面状态 =', newVal)
    }
  },
  mounted() {
    logger.trace('TitleBar', 'TitleBar mounted')
    logger.trace('TitleBar', 'electronAPI available:', !!window.electronAPI)
    
    // 监听窗口最大化状态
    if (window.electronAPI) {
      this.unsubscribeMaximized = window.electronAPI.onMaximized(() => {
        logger.trace('TitleBar', 'Window maximized')
        this.isMaximized = true
      })
      this.unsubscribeUnmaximized = window.electronAPI.onUnmaximized(() => {
        logger.trace('TitleBar', 'Window unmaximized')
        this.isMaximized = false
      })
    } else {
      logger.warn('TitleBar', 'electronAPI not available')
    }
  },
  beforeUnmount() {
    this.cancelSearchHints()
    this.unsubscribeMaximized?.()
    this.unsubscribeUnmaximized?.()
  },
  methods: {
    clearHistory() { this.activeSuggestion = -1; this.$emit('clear-search-history') },
    /** Follow known search-word containers only; service text remains plain text in the template. */
    readSearchWords(response) {
      const words = [], seen = new Set()
      const visit = (value, depth = 0) => {
        if (value == null || depth > 7 || words.length >= 20) return
        if (typeof value === 'string') { const word = value.trim(); if (word && !seen.has(word)) { seen.add(word); words.push(word) }; return }
        if (Array.isArray(value)) { value.forEach(item => visit(item, depth + 1)); return }
        if (typeof value !== 'object') return
        const word = value.keyword ?? value.searchword ?? value.search_word ?? value.word ?? value.HintInfo ?? value.hintinfo ?? value.KeyWord ?? value.show_word ?? value.default_word
        if (typeof word === 'string') visit(word, depth + 1)
        for (const key of ['data', 'list', 'lists', 'info', 'items', 'hot', 'keywords', 'hotwords', 'hot_list', 'hot_keywords', 'MusicTip', 'AlbumTip', 'AuthorTip', 'SingerTip', 'CorrectTip', 'RecordDatas', 'Datas', 'records', 'default', 'default_search', 'fallback']) visit(value[key], depth + 1)
      }
      visit(response)
      return words
    },
    cancelSearchHints() { if (this.suggestionTimer != null) clearTimeout(this.suggestionTimer); this.suggestionTimer = null; this.hintController?.abort(); this.hintGeneration++ },
    openSearchHints() { this.showSearchHints = true; this.scheduleSuggestions(this.searchKeyword) },
    closeSearchHints() { this.showSearchHints = false; this.activeSuggestion = -1; this.cancelSearchHints(); this.hintsLoading = false },
    leaveSearch(event) { if (!event.currentTarget.contains(event.relatedTarget)) this.closeSearchHints() },
    startComposition() { this.composing = true; this.cancelSearchHints(); this.hintsLoading = false; this.suggestions = [] },
    endComposition(event) { this.composing = false; if (this.showSearchHints) this.scheduleSuggestions(event.target.value) },
    scheduleSuggestions(value) {
      this.cancelSearchHints(); this.activeSuggestion = -1; this.hintsError = ''; this.suggestions = []
      if (this.composing || !this.showSearchHints) return
      const keyword = String(value || '').trim()
      if (!keyword) { this.hintsLoading = false; this.loadSearchDiscovery(); return }
      this.hintsLoading = true
      this.suggestionTimer = setTimeout(() => { this.suggestionTimer = null; this.fetchSuggestions(keyword) }, 180)
    },
    /** A new draft, dismissal or IME composition invalidates every previous request. */
    async fetchSuggestions(keyword) {
      const generation = ++this.hintGeneration; const controller = this.hintController = new AbortController()
      this.hintsLoading = true; this.hintsError = ''
      try {
        const response = await getSearchSuggestions(keyword, { signal: controller.signal })
        if (generation !== this.hintGeneration || controller.signal.aborted || !this.showSearchHints) return
        this.suggestions = this.readSearchWords(response)
      } catch (error) { if (generation === this.hintGeneration && !controller.signal.aborted) { this.hintsError = '暂时无法读取建议'; logger.warn('TitleBar', '读取搜索建议失败', { name: error?.name }) } }
      finally { if (generation === this.hintGeneration) this.hintsLoading = false }
    },
    async loadSearchDiscovery(force = false) {
      if (this.discoveryLoaded && !force) return
      const generation = ++this.hintGeneration; const controller = this.hintController = new AbortController()
      this.hintsLoading = true; this.hintsError = ''
      const [hot, defaults] = await Promise.allSettled([getSearchHot({}, { signal: controller.signal }), getSearchDefault({}, { signal: controller.signal })])
      if (generation !== this.hintGeneration || controller.signal.aborted || !this.showSearchHints) return
      if (hot.status === 'fulfilled') { this.hotKeywords = this.readSearchWords(hot.value); this.discoveryLoaded = true }
      else { this.hintsError = '暂时无法读取热搜'; logger.warn('TitleBar', '读取热搜失败', { name: hot.reason?.name }) }
      if (defaults.status === 'fulfilled') this.defaultKeyword = this.readSearchWords(defaults.value)[0] || ''
      else logger.warn('TitleBar', '读取默认搜索词失败', { name: defaults.reason?.name })
      this.hintsLoading = false
    },
    retrySearchHints() { this.showSearchHints = true; if (this.searchKeyword.trim()) this.scheduleSuggestions(this.searchKeyword); else this.loadSearchDiscovery(true) },
    chooseSuggestion(keyword) { this.searchKeyword = keyword; this.$emit('search', keyword); this.closeSearchHints(); this.$refs.searchInput?.blur() },
    handleSearchKey(event) {
      if (event.isComposing || event.target.composing || this.composing || event.keyCode === 229) return
      if (event.key === 'Escape') { event.preventDefault(); this.closeSearchHints(); event.target.blur(); return }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault(); if (!this.showSearchHints) this.openSearchHints()
        const count = this.suggestionOptions.length
        if (count) this.activeSuggestion = this.activeSuggestion < 0 ? (event.key === 'ArrowDown' ? 0 : count - 1) : (this.activeSuggestion + (event.key === 'ArrowDown' ? 1 : count - 1)) % count
        this.revealActiveSuggestion()
      } else if (event.key === 'Enter' && this.showSearchHints && this.activeSuggestion >= 0) { event.preventDefault(); this.chooseSuggestion(this.suggestionOptions[this.activeSuggestion]) }
    },
    /** Scroll only the suggestions panel; keyboard selection must not move the surrounding page or input focus. */
    revealActiveSuggestion() {
      const index = this.activeSuggestion
      this.$nextTick(() => {
        if (!this.showSearchHints || this.activeSuggestion !== index) return
        const panel = this.$refs.searchHints
        const row = panel?.querySelector(`[id="search-suggestion-${index}"]`)
        if (!panel || !row) return
        const viewport = panel.getBoundingClientRect()
        const bounds = row.getBoundingClientRect()
        const scale = panel.offsetHeight > 0 && viewport.height > 0 ? viewport.height / panel.offsetHeight : 1
        const top = viewport.top + panel.clientTop * scale
        const bottom = top + panel.clientHeight * scale
        if (bounds.top < top) panel.scrollTop -= (top - bounds.top) / scale
        else if (bounds.bottom > bottom) panel.scrollTop += (bounds.bottom - bottom) / scale
      })
    },
    handleLogin() {
      logger.trace('TitleBar', 'Login clicked')
      // 发射登录事件到父组件
      this.$emit('show-login')
    },
    handleUserClick() {
      logger.trace('TitleBar', 'User info clicked')
      // 计算菜单位置（在用户按钮下方）
      if (this.$refs.userInfoBtn) {
        const rect = this.$refs.userInfoBtn.getBoundingClientRect()
        this.userMenuPosition = {
          top: rect.bottom + 8, // 按钮下方 8px
          right: window.innerWidth - rect.right // 右对齐
        }
      }
      // 切换菜单显示状态
      this.showUserMenu = !this.showUserMenu
    },
    handleEditProfile() {
      logger.trace('TitleBar', 'Edit profile clicked')
      this.$emit('edit-profile')
    },
    handleSettings() {
      logger.trace('TitleBar', 'Settings clicked')
      this.$emit('open-settings')
    },
    handleLogout() {
      logger.trace('TitleBar', 'Logout clicked')
      this.$emit('logout')
    },
    minimizeWindow() {
      logger.trace('TitleBar', 'Minimize clicked')
      if (window.electronAPI) {
        window.electronAPI.minimize()
      }
    },
    toggleMaximize() {
      logger.trace('TitleBar', 'Toggle maximize clicked, current state:', this.isMaximized)
      if (window.electronAPI) {
        if (this.isMaximized) {
          window.electronAPI.unmaximize()
        } else {
          window.electronAPI.maximize()
        }
      }
    },
    closeWindow() {
      logger.trace('TitleBar', 'Close clicked')
      if (window.electronAPI) {
        window.electronAPI.close()
      }
    },
    // 输入法选词期间不提交；沿用父级搜索事件和关键词规范化。
    performSearch() {
      if (this.composing || this.$refs.searchInput?.composing) return
      const keyword = this.searchKeyword.trim() || this.defaultKeyword
      if (!keyword) {
        logger.trace('TitleBar', '搜索关键词为空')
        return
      }
      logger.trace('TitleBar', '执行搜索:', keyword)
      // 发射搜索事件到父组件
      this.$emit('search', keyword)
      this.closeSearchHints()
    },
    clearSearch() {
      this.searchKeyword = ''
      this.activeSuggestion = -1
      this.$nextTick(() => {
        if (!this.$refs.searchInput) return
        this.$refs.searchInput.focus()
        this.openSearchHints()
      })
    }
  }
}
</script>

<style scoped>
.title-bar {
  --titlebar-surface: var(--color-background);
  --titlebar-surface-alpha: var(--background-component-opacity, 100%);
  --titlebar-start: color-mix(in srgb, var(--color-primary) 5%, var(--titlebar-surface));
  --search-suggestion-surface: var(--color-background);
  height: var(--titlebar-height);
  background: linear-gradient(110deg,
    color-mix(in srgb, var(--titlebar-start) var(--titlebar-surface-alpha), transparent),
    color-mix(in srgb, var(--titlebar-surface) var(--titlebar-surface-alpha), transparent) 48%);
  border-bottom: 1px solid color-mix(in srgb, var(--color-border) 55%, transparent);
  backdrop-filter: blur(10px);
  display: grid;
  grid-template-columns: minmax(max-content, 1fr) minmax(0, 360px) minmax(max-content, 1fr);
  align-items: center;
  column-gap: var(--spacing-md);
  -webkit-app-region: drag;
  user-select: none;
  position: relative;
  z-index: 9997;
  transition: background 0.3s ease, border-color 0.3s ease;
}

html[data-background-palette] .title-bar {
  --titlebar-surface: var(--titlebar-bg);
  --search-suggestion-surface: var(--bg-menu);
}

/* Keep anchored menus out of the title bar's backdrop root when blur is customized. */
html[data-background-component-blur] .title-bar:not(.lyric-mode) { backdrop-filter: none; }
html[data-background-component-blur] .title-bar:not(.lyric-mode)::before {
  content: '';
  position: absolute;
  inset: 0;
  z-index: -1;
  pointer-events: none;
  backdrop-filter: var(--background-component-filter, none);
}

/* 歌词模式：完全透明 */
.title-bar.lyric-mode {
  transition: none;
  background: transparent !important;
  border-bottom-color: transparent;
  backdrop-filter: none !important;
  -webkit-backdrop-filter: none !important;
}

.title-bar.lyric-mode .search-container {
  /* 全屏歌词时完全隐藏搜索框，避免遮挡与误触 */
  pointer-events: none;
}

html[data-background-palette] .title-bar.lyric-mode .window-controls {
  background: var(--bg-menu);
  border-radius: var(--radius-sm);
}
.title-bar.lyric-mode :is(.user-info, .login-btn):not(:hover) {
  background-color: transparent;
}

.title-bar.lyric-mode .logo-container {
  opacity: 0.3;
}

/* Logo容器 */
.logo-container {
  grid-column: 1;
  justify-self: start;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 0 var(--spacing-md);
  -webkit-app-region: drag;
  transition: opacity 0.3s ease, scale var(--ui-motion-fast) var(--ui-motion-ease);
  flex-shrink: 0;
  min-width: 200px;
}

.logo-icon {
  width: 28px;
  height: 28px;
  object-fit: contain;
  flex-shrink: 0;
}

.navigation-back {
  display: grid;
  place-items: center;
  width: 28px;
  height: 28px;
  flex: 0 0 28px;
  border: 1px solid var(--color-border);
  border-radius: 9px;
  background: var(--color-background);
  color: var(--color-text-secondary);
  transition: color var(--transition-fast), background var(--transition-fast), border-color var(--transition-fast), scale var(--ui-motion-fast) var(--ui-motion-ease);
  -webkit-app-region: no-drag;
}

.navigation-back svg { width: 20px; height: 20px; }
.navigation-back:hover:not(:disabled) { color: var(--color-primary); background: var(--color-primary-light); border-color: color-mix(in srgb, var(--color-primary) 40%, var(--color-border)); }
.navigation-back:disabled { opacity: .3; cursor: default; }
.navigation-back:focus-visible { outline: 2px solid var(--color-primary); outline-offset: 2px; }

.brand-copy {
  display: flex;
  flex-direction: column;
  gap: 2px;
  white-space: nowrap;
}

.app-name {
  font-size: 12px;
  line-height: 1.15;
  font-weight: 800;
  color: var(--color-text);
  letter-spacing: 1px;
  user-select: none;
}

.app-name > span { font-weight: 500; color: var(--color-primary); }
.brand-caption { font-size: 9px; line-height: 1.2; color: var(--color-text-secondary); letter-spacing: 1.8px; }

/* 搜索容器 */
.search-container {
  position: relative;
  grid-column: 2;
  min-width: 0;
  -webkit-app-region: no-drag;
}

.search-suggestions { position:absolute; top:calc(100% + 10px); left:0; right:0; max-height:min(480px,70vh); overflow:auto; background:color-mix(in srgb, var(--search-suggestion-surface) var(--background-component-opacity, 100%), transparent); backdrop-filter:var(--background-component-filter, none); border:1px solid var(--color-border); border-radius:16px; box-shadow:0 12px 38px #0002; padding:12px; font-size:12px; color:var(--color-text); }
.suggestion-heading { display:flex; align-items:center; justify-content:space-between; gap:12px; padding:3px 5px 10px; color:var(--color-text-secondary); }
.suggestion-heading strong { font-size:11px; font-weight:500; }
.suggestion-controls { display:flex; align-items:center; gap:8px; }
.suggestion-heading .clear-history { font-size:11px; }
.hot-heading { padding:14px 8px 6px; color:var(--color-text-secondary); font-size:11px; }
.search-suggestions button { background:transparent; border:0; color:inherit; cursor:pointer; font:inherit; border-radius:7px; }
.suggestion-heading button { padding:2px 6px; font-size:18px; }
.search-suggestions p { padding:10px 5px; color:var(--color-text-secondary); line-height:1.7; }
.search-suggestions [role=option] { display:flex; gap:13px; align-items:center; width:100%; padding:10px 8px; text-align:left; line-height:1.5; }
.search-suggestions [role=option] span { color:var(--color-text-secondary); font-size:10px; font-variant-numeric:tabular-nums; }
.search-suggestions [role=option]:hover,.search-suggestions [aria-selected=true] { color:var(--color-primary); background:var(--color-background-light); }
.search-suggestions button:focus-visible { outline:2px solid var(--color-primary); outline-offset:1px; }

.search-box {
  display: flex;
  align-items: center;
  gap: var(--spacing-xs);
  width: 100%;
  height: 34px;
  padding: 0 6px;
  background: color-mix(in srgb, var(--color-background-light) 70%, transparent);
  border: 1px solid color-mix(in srgb, var(--color-border) 70%, transparent);
  border-radius: var(--radius-full);
  transition: background var(--transition-fast), border-color var(--transition-fast), box-shadow var(--transition-fast), scale var(--ui-motion-fast) var(--ui-motion-ease);
}

.search-box:hover {
  background: var(--bg-hover);
  border-color: color-mix(in srgb, var(--color-primary) 24%, var(--color-border));
}

.search-box:focus-within {
  background: var(--color-background-light);
  border-color: color-mix(in srgb, var(--color-primary) 55%, var(--color-border));
  box-shadow: 0 0 0 3px var(--color-primary-light);
}

html[data-background-palette] .search-box { background: var(--color-background-light); }
html[data-background-palette] .search-box:is(:hover, :focus-within) { background: var(--color-background-lighter); }
html[data-background-palette] .search-suggestions [role=option]:is(:hover, [aria-selected=true]) {
  background: var(--color-background-lighter);
}

.search-box input {
  flex: 1;
  width: 100%;
  min-width: 0;
  height: 100%;
  background: transparent;
  border: none;
  outline: none;
  padding: 0;
  color: var(--color-text);
  font-size: var(--font-size-sm);
  text-overflow: ellipsis;
}

.search-box input::placeholder {
  color: var(--color-text-secondary);
  opacity: 1;
}

.search-btn,
.search-clear {
  flex: 0 0 24px;
  width: 24px;
  height: 24px;
  background: transparent;
  border: none;
  padding: 0;
  border-radius: var(--radius-full);
  cursor: pointer;
  color: var(--color-text-secondary);
  display: flex;
  align-items: center;
  justify-content: center;
  transition: color var(--transition-fast), background var(--transition-fast), scale var(--ui-motion-fast) var(--ui-motion-ease);
}

.search-btn svg,
.search-clear svg {
  width: 16px;
  height: 16px;
}

.search-btn { background: var(--color-primary-light); color: var(--color-primary); }

.search-btn:hover:not(:disabled),
.search-clear:hover {
  color: var(--color-text);
  background: var(--bg-hover);
}

.search-btn:focus-visible,
.search-clear:focus-visible {
  outline: 2px solid var(--color-primary);
  outline-offset: 1px;
}

.search-btn:disabled {
  cursor: default;
}

.search-hint {
  flex: 0 0 24px;
  height: 20px;
  border: 1px solid var(--color-border);
  border-radius: 5px;
  background: var(--color-background);
  text-align: center;
  color: var(--color-text-secondary);
  font-size: var(--font-size-sm);
  line-height: 18px;
  pointer-events: none;
}

.window-controls {
  grid-column: 3;
  justify-self: end;
  display: flex;
  align-items: center;
  height: 100%;
  -webkit-app-region: no-drag;
  flex-shrink: 0;
}

.control-btn {
  width: var(--titlebar-btn-width);
  height: 100%;
  border: none;
  background: transparent;
  outline: none;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--titlebar-icon-color);
  cursor: pointer;
  transition: color var(--transition-fast), background var(--transition-fast), scale var(--ui-motion-fast) var(--ui-motion-ease);
}

.control-btn:hover { background: var(--titlebar-btn-hover); }
.control-btn:focus-visible, .user-info:focus-visible { outline: 2px solid var(--color-primary); outline-offset: -3px; }

.control-btn svg {
  transition: all var(--transition-base);
  transform: scale(1);
}

.control-btn .icon {
  width: 18px;
  height: 18px;
  transition: all var(--transition-base);
  transform: scale(1);
  filter: var(--titlebar-icon-filter);
}

.control-btn:hover .icon {
  transform: scale(1.15);
  filter: var(--titlebar-icon-hover-filter);
}

.control-btn.close:hover {
  color: var(--color-on-primary);
  background: var(--color-error);
}

.control-btn.close:hover .icon {
  transform: scale(1.2);
  filter: var(--titlebar-close-icon-filter);
}
html[data-background-palette] .control-btn.close:hover .icon { filter: brightness(0); }

/* 登录按钮样式 */
.login-btn {
  display: flex;
  align-items: center;
  gap: var(--spacing-xs);
  padding: 0;
  width: 30px;
  height: 30px;
  margin: 0 10px;
  border: 1px solid var(--color-border);
  border-radius: 50%;
  background: var(--color-background-light);
  min-width: auto;
}

.login-btn .icon {
  width: 16px;
  height: 16px;
}

.login-text {
  font-size: var(--font-size-sm);
  color: var(--color-text-secondary);
  transition: color var(--transition-base), scale var(--ui-motion-fast) var(--ui-motion-ease);
}

.login-btn:hover .login-text {
  color: var(--color-text);
}

.login-btn:hover .icon {
  transform: scale(1.1);
  filter: var(--titlebar-icon-hover-filter);
}

/* 用户信息样式 */
.user-info {
  display: flex;
  align-items: center;
  gap: var(--spacing-sm);
  height: 34px;
  padding: 0 10px 0 4px;
  border: 1px solid color-mix(in srgb, var(--color-border) 70%, transparent);
  background: var(--color-background-light);
  cursor: pointer;
  transition: all var(--transition-base);
  border-radius: var(--radius-full);
  margin-right: 10px;
  -webkit-app-region: no-drag;
}

.user-info:hover {
  background: var(--titlebar-btn-hover);
}

.user-avatar {
  width: 26px;
  height: 26px;
  border-radius: 50%;
  overflow: hidden;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--color-background-lighter);
  border: 1px solid var(--color-border);
  transition: all var(--transition-base);
}

.user-info:hover .user-avatar {
  border-color: var(--color-primary);
  transform: scale(1.05);
}

.user-avatar img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.user-avatar .default-avatar {
  width: 20px;
  height: 20px;
  color: var(--color-text-secondary);
}

.user-name {
  font-size: var(--font-size-sm);
  color: var(--color-text-secondary);
  max-width: 100px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  transition: color var(--transition-base), scale var(--ui-motion-fast) var(--ui-motion-ease);
}

.user-info:hover .user-name {
  color: var(--color-text);
}

/* 垂直分割线 */
.divider-vertical {
  width: 1px;
  height: 60%;
  background-color: var(--color-border);
  margin: 0 var(--spacing-sm);
}

@media (max-width: 900px) {
  .user-name { display: none; }
  .user-info { padding-right: 4px; }
}

@media (max-width: 700px) {
  .title-bar { column-gap: var(--spacing-sm); }
  .logo-container { min-width: 0; }
  .brand-copy { display: none; }
  .search-hint { display: none; }
}

@media (prefers-reduced-motion: reduce) {
  .title-bar,
  .logo-container,
  .navigation-back,
  .control-btn,
  .control-btn .icon,
  .control-btn svg,
  .user-info,
  .user-avatar,
  .user-name,
  .search-box,
  .search-btn,
  .search-clear { transition: none; }
  .control-btn:hover .icon, .user-info:hover .user-avatar { transform: none; }
}
</style>
