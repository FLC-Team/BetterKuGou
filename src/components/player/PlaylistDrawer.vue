<template>
  <div class="playlist-drawer" :class="{ 'show': visible }" @click.self="closeDrawer">
    <!-- 抽屉内容 -->
    <Transition name="drawer-panel" appear @before-enter="$event.inert = false; $event.removeAttribute('aria-hidden')" @before-leave="$event.inert = true; $event.setAttribute('aria-hidden', 'true')"><div v-if="visible" ref="drawerContent" class="drawer-content" :inert="!visible" :aria-hidden="!visible" @click.stop @keydown.esc.stop="closeDrawer">
      <!-- 头部 -->
      <div class="drawer-header">
        <h3>播放列表</h3>
        <span class="song-count">共 {{ validPlaylist.length }} 首</span>
        <button ref="closeButton" class="close-btn" aria-label="收起播放列表" title="收起播放列表" @click="closeDrawer">
          <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2">
            <path d="m9 5 7 7-7 7" />
          </svg>
        </button>
      </div>

      <Transition name="ui-fade" @before-leave="$event.inert = true" @before-enter="$event.inert = false" @leave-cancelled="$event.inert = false">
        <section v-if="upcoming.length" class="upcoming" aria-labelledby="upcoming-heading">
          <div class="upcoming-header">
            <h4 id="upcoming-heading">接下来播放</h4>
            <span v-if="singleRepeat">单曲循环时，手动切歌优先</span>
          </div>
          <TransitionGroup tag="ol" name="playlist-item" class="upcoming-list" @before-leave="$event.inert = true" @before-enter="$event.inert = false">
            <li v-for="(song, index) in upcoming" :key="librarySongKey(song)" class="upcoming-row">
              <span class="upcoming-order">{{ index === 0 ? '下一首' : index + 1 }}</span>
              <div class="upcoming-track">
                <SongTitle class="song-name" :song="song" :title="getSongName(song)" @search="$emit('search', $event)" @play="playSong">{{ getSongName(song) }}</SongTitle>
                <ArtistLinks class="song-artist" :song="song" compact @select="$emit('artist', $event)" />
              </div>
              <button type="button" class="action-btn" :aria-label="'取消插播 ' + getSongName(song)" title="取消插播" @click="cancelNext(song, $event)">×</button>
            </li>
          </TransitionGroup>
        </section>
      </Transition>

      <!-- 播放列表 -->
      <div class="playlist-content">
        <TransitionGroup 
          name="playlist-item" 
          tag="div" 
          class="playlist-list"
          appear
        >
          <div 
            v-for="(song, index) in validPlaylist" 
            :key="`${librarySongKey(song) || song.name || 'song'}:${index}`"
            class="playlist-item"
            :class="{ 'active': currentRowIndex === index }"
            :aria-current="currentRowIndex === index ? 'true' : undefined"
            @dblclick="playSong(song)"
            @contextmenu.prevent.stop="showContextMenu($event, song, index)"
          >
          <!-- 播放状态指示器 -->
          <button type="button" class="play-indicator" :aria-label="'播放 ' + getSongName(song)" @click.stop="playSong(song)" @dblclick.stop>
            <svg v-if="currentRowIndex === index && isPlaying"
                 viewBox="0 0 1024 1024" width="14" height="14" fill="currentColor">
              <path d="M304 176h80v672h-80zm336 0h80v672h-80z"/>
            </svg>
            <span v-else class="song-index">{{ index + 1 }}</span>
          </button>

          <!-- 歌曲信息 -->
          <div class="song-info">
            <div class="song-title-line">
              <SongTitle class="song-name" :song="song" :title="getSongName(song)" @search="$emit('search', $event)" @play="playSong">{{ getSongName(song) }}</SongTitle>
              <SongBadges :song="song" />
              <LibraryActions :song="song" :play-next="queueNext" more-only />
            </div>
            <div class="song-artist"><ArtistLinks :song="song" @select="$emit('artist', $event)" /></div>
          </div>

          <!-- 歌曲时长 -->
          <div class="song-duration">
            {{ formatDuration(song) }}
          </div>

          <!-- 操作按钮 -->
          <div class="song-actions">
            <button class="action-btn" @click.stop="removeSong(index)" title="移除">
              <svg viewBox="0 0 1024 1024" width="16" height="16" fill="currentColor">
                <path d="M563.8 512l262.5-312.9c4.4-5.2.7-13.1-6.1-13.1h-79.8c-4.7 0-9.2 2.1-12.3 5.7L511.6 449.8 295.1 191.7c-3-3.6-7.5-5.7-12.3-5.7H203c-6.8 0-10.5 7.9-6.1 13.1L459.4 512 196.9 824.9A7.95 7.95 0 00203 838h79.8c4.7 0 9.2-2.1 12.3-5.7l216.5-258.1 216.5 258.1c3 3.6 7.5 5.7 12.3 5.7h79.8c6.8 0 10.5-7.9 6.1-13.1L563.8 512z"/>
              </svg>
            </button>
          </div>
          </div>
        </TransitionGroup>

        <!-- 空状态 -->
        <div v-if="validPlaylist.length === 0" class="empty-state">
          <svg viewBox="0 0 1024 1024" width="64" height="64" fill="currentColor" opacity="0.3">
            <path d="M880 112H144c-17.7 0-32 14.3-32 32v736c0 17.7 14.3 32 32 32h736c17.7 0 32-14.3 32-32V144c0-17.7-14.3-32-32-32zm-40 728H184V184h656v656z"/>
            <path d="M304 368c0 4.4 3.6 8 8 8h384c4.4 0 8-3.6 8-8v-48c0-4.4-3.6-8-8-8H312c-4.4 0-8 3.6-8 8v48zm0 192c0 4.4 3.6 8 8 8h384c4.4 0 8-3.6 8-8v-48c0-4.4-3.6-8-8-8H312c-4.4 0-8 3.6-8 8v48zm0 192c0 4.4 3.6 8 8 8h384c4.4 0 8-3.6 8-8v-48c0-4.4-3.6-8-8-8H312c-4.4 0-8 3.6-8 8v48z"/>
          </svg>
          <p>播放列表为空</p>
          <p class="hint">双击歌曲添加到播放列表</p>
        </div>
      </div>

      <!-- 底部操作 -->
      <div class="drawer-footer">
        <button 
          class="footer-btn" 
          :class="{ 'confirm-delete': showClearConfirm }"
          @click="handleClearClick" 
          @mouseleave="cancelClear"
          :disabled="validPlaylist.length === 0"
        >
          <svg viewBox="0 0 1024 1024" width="16" height="16" fill="currentColor">
            <path d="M360 184h-8c4.4 0 8-3.6 8-8v8h304v-8c0-4.4-3.6-8-8-8h-8v72h72v-80c0-35.3-28.7-64-64-64H352c-35.3 0-64 28.7-64 64v80h72v-72zm504 72H160c-17.7 0-32 14.3-32 32v32c0 4.4 3.6 8 8 8h60.4l24.7 523c1.6 34.1 29.8 61 63.9 61h454c34.2 0 62.3-26.8 63.9-61l24.7-523H888c4.4 0 8-3.6 8-8v-32c0-17.7-14.3-32-32-32zM731.3 840H292.7l-24.2-512h487l-24.2 512z"/>
          </svg>
          {{ showClearConfirm ? '确认清除' : '清空列表' }}
        </button>
      </div>
    </div></Transition>

    <Transition name="drawer-restore" @before-enter="$event.inert = false; $event.removeAttribute('aria-hidden')" @before-leave="$event.inert = true; $event.setAttribute('aria-hidden', 'true')"><button v-if="!visible" ref="restoreButton" type="button" class="drawer-restore-button" aria-label="展开播放列表" title="展开播放列表" aria-expanded="false" @click="$emit('open')">
      <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"><path d="m15 5-7 7 7 7" /></svg>
    </button></Transition>

    <!-- 右键菜单 -->
    <ContextMenu
      :visible="contextMenuVisible"
      :position="contextMenuPosition"
      :items="contextMenuItems"
      @close="contextMenuVisible = false"
    />
  </div>
</template>

<script>
import { logger } from '../../utils/logger.js'
import { findQueueSongIndex, librarySongKey } from '../../utils/libraryMetadata.js'
import { getSongSearchKeyword } from '../../utils/songMetadata.js'

import { TransitionGroup } from 'vue'
import ContextMenu from '../common/ContextMenu.vue'
import SongBadges from '../common/SongBadges.vue'
import SongTitle from '../common/SongTitle.vue'
import LibraryActions from '../common/LibraryActions.vue'
import ArtistLinks from '../common/ArtistLinks.vue'
import contextMenuManager from '../../utils/contextMenuManager.js'

const isPlaylistSong = song => song && typeof song === 'object' && (song.hash || song.name || song.filename)

export default {
  name: 'PlaylistDrawer',
  emits: ['open', 'close', 'play', 'play-next', 'cancel-next', 'remove', 'clear', 'search', 'artist'],
  components: {
    ContextMenu,
    SongBadges,
    SongTitle,
    LibraryActions,
    ArtistLinks,
    TransitionGroup
  },
  props: {
    visible: {
      type: Boolean,
      default: false
    },
    playlist: {
      type: Array,
      default: () => []
    },
    upcoming: { type: Array, default: () => [] },
    singleRepeat: Boolean,
    currentIndex: { type: Number, default: -1 },
    currentSong: {
      type: Object,
      default: null
    },
    isPlaying: {
      type: Boolean,
      default: false
    }
  },
  data() {
    return {
      contextMenuVisible: false,
      contextMenuPosition: { x: 0, y: 0 },
      currentContextSong: null,
      currentContextIndex: -1,
      isDisposed: false,
      showClearConfirm: false // 是否显示清空确认状态
    }
  },
  computed: {
    // 过滤有效的播放列表项目
    validPlaylist() {
      if (!Array.isArray(this.playlist)) {
        return []
      }
      
      return this.playlist.filter(song => {
        // 确保歌曲对象不为 null/undefined 且有基本字段
        const isValid = isPlaylistSong(song)
        
        if (!isValid && song) {
          logger.trace('PlaylistDrawer', '🎵 [PlaylistDrawer] 过滤无效歌曲对象:', song)
        }
        return isValid
      })
    },
    /** Map the confirmed occurrence to its visible row, including filtered legacy queues. */
    currentRowIndex() {
      if (!this.currentSong || !this.validPlaylist.length) return -1
      const index = findQueueSongIndex(this.playlist, this.currentSong, this.currentIndex)
      if (index < 0 || !isPlaylistSong(this.playlist[index])) return -1
      if (this.playlist.length === this.validPlaylist.length) return index
      return this.playlist.slice(0, index).filter(isPlaylistSong).length
    },
    
    contextMenuItems() {
      if (!this.currentContextSong) return []
      
      return [
        {
          label: '播放',
          icon: 'M719.4 499.1l-296.1-215A15.9 15.9 0 00398 297v430c0 13.1 14.8 20.5 25.3 12.9l296.1-215a15.9 15.9 0 000-25.8z',
          action: () => this.playSong(this.currentContextSong)
        },
        { label: '下一首播放', action: () => this.queueNext(this.currentContextSong) },
        { divider: true },
        {
          label: '从播放列表移除',
          icon: '63.8 512l262.5-312.9c4.4-5.2.7-13.1-6.1-13.1h-79.8c-4.7 0-9.2 2.1-12.3 5.7L511.6 449.8 295.1 191.7c-3-3.6-7.5-5.7-12.3-5.7H203c-6.8 0-10.5 7.9-6.1 13.1L459.4 512 196.9 824.9A7.95 7.95 0 00203 838h79.8c4.7 0 9.2-2.1 12.3-5.7l216.5-258.1 216.5 258.1c3 3.6 7.5 5.7 12.3 5.7h79.8c6.8 0 10.5-7.9 6.1-13.1L563.8 512z',
          action: () => this.removePlaylistSong(this.currentContextSong)
        }
      ]
    }
  },
  watch: {
    playlist: {
      handler(newPlaylist) {
        if (newPlaylist && !Array.isArray(newPlaylist)) {
          logger.error('PlaylistDrawer', '🎵 [PlaylistDrawer] 播放列表不是数组:', newPlaylist)
        }
      },
      immediate: true
    },
    // 监听抽屉显示状态，打开时滚动到当前播放的歌曲
    visible: {
      handler(isVisible) {
        if (isVisible) {
          this.$nextTick(() => {
            if (this.isDisposed || !this.visible) return
            if (this.currentSong) this.scrollToCurrentSong()
            this.$refs?.closeButton?.focus({ preventScroll: true })
          })
        }
      },
      immediate: false
    },
    // 监听当前歌曲变化，如果播放列表开启则自动滚动定位
    currentSong: {
      handler(newSong) {
        if (newSong && typeof newSong !== 'object') {
          logger.error('PlaylistDrawer', '🎵 [PlaylistDrawer] 当前歌曲不是对象:', newSong)
          return
        }
        if (this.visible && newSong) {
          this.$nextTick(() => {
            this.scrollToCurrentSong()
          })
        }
      },
      immediate: false
    }
  },
  beforeUnmount() {
    this.isDisposed = true
    contextMenuManager.unregisterMenu(this.closeContextMenu)
  },
  methods: {
    librarySongKey,
    queueNext(song) { this.$emit('play-next', song) },
    /** Removing the focused button keeps keyboard navigation inside the upcoming list or its drawer. */
    cancelNext(song, event) {
      const button = event.currentTarget
      const row = button.closest?.('.upcoming-row')
      const neighbor = row?.nextElementSibling || row?.previousElementSibling
      this.$emit('cancel-next', song)
      this.$nextTick(() => {
        if (!this.visible || this.isDisposed) return
        const neighborButton = neighbor?.isConnected && !neighbor.inert ? neighbor.querySelector('.action-btn') : null
        const target = neighborButton || this.$refs.closeButton
        target?.focus?.({ preventScroll: true })
      })
    },
    closeDrawer() {
      this.closeContextMenu()
      this.showClearConfirm = false
      this.$emit('close')
      this.$nextTick(() => {
        if (!this.isDisposed && !this.visible) this.$refs.restoreButton?.focus({ preventScroll: true })
      })
    },
    
    playSong(song) {
      logger.trace('PlaylistDrawer', '🎵 [PlaylistDrawer] 用户双击播放歌曲:', {
        songName: song.name || song.filename,
        songHash: song.hash,
        currentSongName: this.currentSong?.name || this.currentSong?.filename,
        currentSongHash: this.currentSong?.hash
      })
      this.$emit('play', song)
    },
    
    removeSong(index) {
      const song = this.validPlaylist[index]
      this.removePlaylistSong(song)
    },

    /** 按实际歌曲对象定位原队列，避免无效项和同名歌曲造成误删。 */
    removePlaylistSong(song) {
      if (!song || !Array.isArray(this.playlist)) return
      const realIndex = this.playlist.indexOf(song)
      if (realIndex !== -1) this.$emit('remove', realIndex)
    },
    
    // 处理清空按钮点击
    handleClearClick() {
      if (this.validPlaylist.length === 0) return
      
      if (!this.showClearConfirm) {
        // 第一次点击：显示确认状态
        this.showClearConfirm = true
        logger.trace('PlaylistDrawer', '显示清空确认状态')
      } else {
        // 第二次点击：执行清空
        logger.trace('PlaylistDrawer', '确认清空播放列表')
        this.$emit('clear')
        this.showClearConfirm = false
      }
    },
    
    // 取消清空（鼠标移开）
    cancelClear() {
      if (this.showClearConfirm) {
        logger.trace('PlaylistDrawer', '取消清空操作')
        this.showClearConfirm = false
      }
    },
    
    // 显示右键菜单
    showContextMenu(event, song, index) {
      // 先关闭所有其他菜单
      contextMenuManager.closeActiveMenu()
      
      // 然后关闭自己的旧菜单，防止瞬移
      this.contextMenuVisible = false
      
      // 使用 nextTick 确保旧菜单完全关闭后再打开新菜单
      this.$nextTick(() => {
        if (this.isDisposed) return
        this.currentContextSong = song
        this.currentContextIndex = index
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
      this.contextMenuVisible = false
    },
    
    // 滚动到当前播放的歌曲
    scrollToCurrentSong() {
      if (this.isDisposed || !this.$el || !this.currentSong || !this.validPlaylist.length) return
      
      const currentIndex = this.currentRowIndex
      
      if (currentIndex === -1) return
      
      // 获取播放列表容器和当前歌曲元素
      const container = this.$el.querySelector('.playlist-content')
      const items = this.$el.querySelectorAll('.playlist-item')
      const currentItem = items[currentIndex]
      
      if (container && currentItem) {
        // 计算滚动位置（将当前歌曲滚动到中间位置）
        const containerHeight = container.clientHeight
        const itemTop = currentItem.offsetTop
        const itemHeight = currentItem.clientHeight
        const scrollTop = itemTop - (containerHeight / 2) + (itemHeight / 2)
        
        container.scrollTo({
          top: Math.max(0, scrollTop),
          behavior: 'smooth'
        })
        
        logger.trace('PlaylistDrawer', '🎵 滚动到当前播放歌曲:', currentIndex)
      }
    },
    
    // 提取歌曲名称
    getSongName(song) {
      return getSongSearchKeyword(song) || '未知歌曲'
    },
    
    // 格式化时长
    formatDuration(song) {
      const milliseconds = song?.timelen ?? song?.timelength ?? song?.duration_ms
      const duration = milliseconds != null ? Number(milliseconds) / 1000
        : Number(song?.Duration ?? song?.duration ?? song?.time_length ?? song?.TimeLength)
      if (!Number.isFinite(duration) || duration <= 0) return '0:00'
      const wholeSeconds = Math.floor(duration)
      return `${Math.floor(wholeSeconds / 60)}:${String(wholeSeconds % 60).padStart(2, '0')}`
    }
  }
}
</script>

<style scoped>
.playlist-drawer {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  bottom: 90px; /* 不覆盖播放器区域（播放器高度约80px + 间距） */
  z-index: 1000;
  pointer-events: none;
  background: transparent;
  transition: background-color 0.3s ease;
}

.playlist-drawer.show {
  pointer-events: auto;
  background: var(--playlist-overlay); /* 半透明遮罩背景 */

}

@keyframes fadeIn {
  from { opacity: 0; }
  to { opacity: 1; }
}

/* 抽屉内容 */
.drawer-content {
  --drawer-surface-alpha: var(--background-component-opacity, 100%);
  position: absolute;
  top: 92px; /* TitleBar(32px) + Navigation(60px) */
  right: 0;
  bottom: 10px; /* 距离底部间距 */
  width: min(400px, calc(100vw - 24px));
  background: color-mix(in srgb, var(--color-background) var(--drawer-surface-alpha), transparent);
  backdrop-filter: var(--background-component-filter, none);
  border-radius: var(--radius-lg) 0 0 var(--radius-lg); /* 左侧圆角 */
  box-shadow: var(--shadow-playlist);
  border: 1px solid var(--color-border);
  border-right: none;
  display: flex;
  flex-direction: column;
  transform: translateX(0);
}

html[data-background-palette] .drawer-content {
  background: linear-gradient(180deg,
    color-mix(in srgb, var(--color-background-lighter) var(--drawer-surface-alpha), transparent),
    color-mix(in srgb, var(--color-background-light) var(--drawer-surface-alpha), transparent) 150px);
}

.drawer-panel-enter-active, .drawer-panel-leave-active { transition: transform 0.3s ease; }
.drawer-panel-enter-from, .drawer-panel-leave-to { transform: translateX(100%); }
.drawer-panel-leave-active { pointer-events: none; }
.drawer-restore-enter-active, .drawer-restore-leave-active { transition: opacity 180ms ease, translate 180ms ease; }
.drawer-restore-enter-from, .drawer-restore-leave-to { opacity: 0; translate: 100% 0; }

.drawer-restore-button {
  position: fixed;
  right: 0;
  top: 50%;
  transform: translateY(-50%);
  display: flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 50px;
  border: 1px solid var(--color-border);
  border-right: 0;
  border-radius: 12px 0 0 12px;
  background: color-mix(in srgb, var(--color-background-light) var(--background-component-opacity, 100%), transparent);
  backdrop-filter: var(--background-component-filter, none);
  color: var(--color-text-secondary);
  box-shadow: var(--shadow-sidebar);
  pointer-events: auto;
  cursor: pointer;
  transition: color 150ms ease, background-color 150ms ease, scale 100ms ease;
}
.drawer-restore-button:hover { color: var(--color-primary); }
.drawer-restore-button:focus-visible, .close-btn:focus-visible { outline: 2px solid var(--color-primary); outline-offset: -3px; }

@media (prefers-reduced-motion: reduce) {
  .playlist-drawer, .drawer-content, .drawer-panel-enter-active, .drawer-panel-leave-active, .drawer-restore-enter-active, .drawer-restore-leave-active { transition: none; }
  .playlist-drawer *, .playlist-item-enter-active, .playlist-item-leave-active, .playlist-item-move { animation: none !important; transition-duration: 0s !important; }
}

/* 头部 */
.drawer-header {
  display: flex;
  align-items: center;
  gap: var(--spacing-md);
  padding: var(--spacing-lg);
  border-bottom: 1px solid var(--color-border);
}

.drawer-header h3 {
  margin: 0;
  font-size: var(--font-size-md);
  font-weight: 500;
  color: var(--color-text);
}

.song-count {
  font-size: var(--font-size-xs);
  color: var(--color-text-secondary);
}

.upcoming {
  display: flex;
  flex-direction: column;
  max-height: 32%;
  min-height: 0;
  padding: var(--spacing-sm) var(--spacing-lg);
  border-bottom: 1px solid var(--color-border);
}
.upcoming-header, .upcoming-row { display: flex; align-items: center; gap: var(--spacing-sm); }
.upcoming-header { justify-content: space-between; color: var(--color-text-secondary); font-size: var(--font-size-xs); }
.upcoming-header h4 { margin: 0; font-size: var(--font-size-sm); color: var(--color-text); }
.upcoming-list { margin: var(--spacing-xs) 0 0; padding: 0; list-style: none; overflow-y: auto; }
.upcoming-order { flex: 0 0 3em; text-align: center; color: var(--color-text-secondary); font-size: var(--font-size-xs); }
.upcoming-row:first-child .upcoming-order { color: var(--color-primary); }
.upcoming-track { flex: 1; min-width: 0; display: grid; padding-block: var(--spacing-xs); }
.upcoming-track .song-name { min-width: 0; margin: 0; }
.upcoming-row .action-btn { flex-shrink: 0; }

.close-btn {
  margin-left: auto;
  width: 32px;
  height: 32px;
  border: none;
  background: transparent;
  color: var(--color-text-secondary);
  cursor: pointer;
  border-radius: var(--radius-sm);
  display: flex;
  align-items: center;
  justify-content: center;
  transition: all var(--transition-fast);
}

.close-btn:hover {
  background: var(--color-background);
  color: var(--color-text);
}

/* 播放列表内容 */
.playlist-content {
  flex: 1;
  overflow-y: auto;
  padding: var(--spacing-sm);
}

.playlist-item {
  display: flex;
  align-items: center;
  gap: var(--spacing-md);
  padding: var(--spacing-md);
  border-radius: var(--radius-sm);
  cursor: pointer;
  transition: all var(--transition-fast);
}

.playlist-item:hover {
  background: var(--color-background);
}

.playlist-item.active {
  background: var(--color-primary-light);
}

.playlist-item.active .song-name {
  color: var(--color-primary);
}

html[data-background-palette] .playlist-item:not(.active):is(:hover, :focus-within),
html[data-background-palette] .close-btn:hover { background: var(--bg-hover); }
html[data-background-palette] .playlist-item.active { background: var(--bg-focus-medium); }

.play-indicator {
  width: 20px;
  min-height: 28px;
  color: inherit;
  border-radius: 3px;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.song-index {
  font-size: var(--font-size-xs);
  color: var(--color-text-secondary);
}

.playlist-item.active .play-indicator svg {
  color: var(--color-primary);
}

.song-info {
  flex: 1;
  min-width: 0;
}

.song-name {
  font-size: var(--font-size-sm);
  color: var(--color-text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  margin-bottom: 4px;
  text-align: left;
  border-radius: 3px;
}

.song-name:hover, .play-indicator:hover { color: var(--color-primary); }
.song-name:focus-visible, .play-indicator:focus-visible { outline: 2px solid var(--color-primary); outline-offset: -2px; }

.song-title-line { display: flex; align-items: center; gap: 7px; min-width: 0; margin-bottom: 4px; }
.song-title-line > .song-name { min-width: 0; margin-bottom: 0; }

.song-artist {
  font-size: var(--font-size-xs);
  color: var(--color-text-secondary);
}

.song-duration {
  font-size: var(--font-size-xs);
  color: var(--color-text-secondary);
  flex-shrink: 0;
}

.song-actions {
  opacity: 0;
  transition: opacity var(--transition-fast);
}

.playlist-item:hover .song-actions {
  opacity: 1;
}

.action-btn {
  width: 28px;
  height: 28px;
  border: none;
  background: transparent;
  color: var(--color-text-secondary);
  cursor: pointer;
  border-radius: var(--radius-sm);
  display: flex;
  align-items: center;
  justify-content: center;
  transition: all var(--transition-fast);
}

.action-btn:hover {
  background: var(--color-background-light);
  color: var(--color-error);
}

/* 空状态 */
.empty-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  height: 100%;
  color: var(--color-text-secondary);
  gap: var(--spacing-md);
}

.empty-state p {
  margin: 0;
}

.hint {
  font-size: var(--font-size-xs);
  opacity: 0.6;
}

/* 底部操作 */
.drawer-footer {
  padding: var(--spacing-lg);
  border-top: 1px solid var(--color-border);
}

.footer-btn {
  width: 100%;
  height: 36px;
  border: 1px solid var(--color-border);
  background: transparent;
  color: var(--color-text);
  cursor: pointer;
  border-radius: var(--radius-sm);
  display: flex;
  align-items: center;
  justify-content: center;
  gap: var(--spacing-sm);
  font-size: var(--font-size-sm);
  transition: all var(--transition-fast);
}

.footer-btn:hover:not(:disabled) {
  background: var(--color-background);
  border-color: var(--color-primary);
  color: var(--color-primary);
}

.footer-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

/* 确认删除状态 */
.footer-btn.confirm-delete {
  background: var(--gradient-danger);
  border-color: var(--color-danger);
  color: var(--color-on-primary);
  font-weight: 500;
  animation: deleteWarning 0.3s ease-out;
}

.footer-btn.confirm-delete:hover {
  background: var(--gradient-danger-hover);
  border-color: var(--color-danger-hover);
  color: var(--color-on-primary);
  transform: scale(1.02);
}
html[data-background-palette] .footer-btn.confirm-delete,
html[data-background-palette] .footer-btn.confirm-delete:hover { color: var(--text-black); }

@keyframes deleteWarning {
  0% {
    transform: scale(1);
  }
  50% {
    transform: scale(1.05);
  }
  100% {
    transform: scale(1);
  }
}

/* 滚动条样式 */
.playlist-content::-webkit-scrollbar {
  width: 6px;
}

.playlist-content::-webkit-scrollbar-thumb {
  background: var(--color-border);
  border-radius: 3px;
}

.playlist-content::-webkit-scrollbar-thumb:hover {
  background: var(--color-text-secondary);
}

/* 播放列表项过渡动画 */
.playlist-item-enter-active,
.playlist-item-leave-active {
  transition: all 0.3s ease;
}

.playlist-item-enter-from {
  opacity: 0;
  transform: translateX(30px);
}

.playlist-item-leave-to {
  opacity: 0;
  transform: translateX(-30px);
}

.playlist-item-move {
  transition: transform 0.3s ease;
}

.playlist-list {
  position: relative;
}
</style>
