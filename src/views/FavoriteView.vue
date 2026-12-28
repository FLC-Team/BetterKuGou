<template>
  <div class="favorite-view list-page"
    :aria-busy="loading" @scroll.passive="updatePlaylistScroll" @keydown.esc="selectionMode && finishSelection(true)">
    <div class="playlist-scroll-actions">
      <Transition name="ui-pop" @before-leave="$event.setAttribute('inert', '')" @before-enter="$event.removeAttribute('inert')" @leave-cancelled="$event.removeAttribute('inert')">
        <button v-if="showBackToTop" type="button" class="playlist-scroll-button" aria-label="返回顶部" title="返回顶部" @click="scrollToPlaylistTop">
          <span class="playlist-scroll-icon back-to-top" aria-hidden="true"></span>
        </button>
      </Transition>
      <Transition name="ui-pop" @before-leave="$event.setAttribute('inert', '')" @before-enter="$event.removeAttribute('inert')" @leave-cancelled="$event.removeAttribute('inert')">
        <button v-if="currentPlayingIndex >= 0" type="button" class="playlist-scroll-button" aria-label="定位当前歌曲" title="定位当前歌曲" @click="jumpToCurrentSong">
          <span class="playlist-scroll-icon locate-song" aria-hidden="true"></span>
        </button>
      </Transition>
    </div>
    <div class="list-content">
      <header class="collection-hero">
        <ArtworkCover :src="favoriteList.find(song => song.cover)?.cover || ''" class="collection-art" mark="♥" />
        <div class="collection-copy">
          <p class="eyebrow">{{ isPlaylistView ? (isPublicPlaylist ? 'PLAYLIST / 公开歌单' : 'PLAYLIST / 我的歌单') : 'MY COLLECTION / 音乐收藏' }}</p>
          <h1 ref="playlistHeading" class="page-title" tabindex="-1">{{ pageTitle }}</h1>
          <p class="collection-description">{{ isPlaylistView ? '把此刻的心情，留在这一张歌单里。' : '反复聆听的旋律，组成属于你的音乐收藏。' }}</p>
          <div class="collection-meta"><span>{{ favoriteList.length }} 首歌曲</span><span v-if="isPlaylistView">{{ isPublicPlaylist ? '公开歌单' : '我的歌单' }}</span></div>
          <div class="collection-actions"><button type="button" class="play-all-btn" :disabled="favoriteList.length === 0" @click="playAll"><svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z" /></svg>播放全部</button>
            <button type="button" class="action-btn" :disabled="loading" @click="loadFavorites(true)">{{ loading ? '刷新中…' : '刷新歌单' }}</button>
            <button type="button" v-if="isPlaylistView" class="action-btn" @click="$emit('manage-playlist', playlistResource || { id: playlistId, globalCollectionId: playlistId, source: 'public', name: playlistName })">{{ playlistResource?.source === 'owned' ? '管理歌单' : '收藏歌单' }}</button>
          </div>
          <div v-if="offlineCacheAvailable" class="playlist-cache" aria-live="polite">
            <span>{{ playlistCacheState?.enabled === false ? '离线缓存已关闭' : `已听缓存 ${offlineCacheEntry?.cached || 0} / ${favoriteList.length} 首` }}</span>
            <span class="playlist-cache-hint">{{ offlineCacheStatusText }}</span>
            <button v-if="playlistCacheState?.enabled !== false && offlineCacheEntry?.status === 'paused'" type="button" class="cache-action" :disabled="cacheActionPending" @click="controlPlaylistCache('resume')">继续缓存</button>
            <button v-else-if="offlineCacheBusy" type="button" class="cache-action" :disabled="cacheActionPending" @click="controlPlaylistCache('pause')">暂停缓存</button>
            <button v-if="cacheWriteFailed" type="button" class="cache-action" :disabled="cacheActionPending" @click="retryPlaylistSnapshot">重试保存</button>
            <button v-else-if="offlineCacheCanRetry" type="button" class="cache-action" :disabled="cacheActionPending" @click="controlPlaylistCache('retry')">重试缓存</button>
          </div>
          <AppNotice :message="offlineCacheError" title="离线缓存" type="error" :actions="cacheWriteFailed ? [{ label: '重试保存', run: retryPlaylistSnapshot, disabled: cacheActionPending }] : offlineCacheCanRetry ? [{ label: '重试缓存', run: () => controlPlaylistCache('retry'), disabled: cacheActionPending }] : []" />
        </div>
      </header>

      <PlaylistOverview v-if="isPlaylistView" :resource="playlistResource || { id: playlistId, name: playlistName }" @navigate="(view, data) => $emit('navigate', view, data)" />
      <div class="section-heading"><h2>曲目</h2><span v-if="favoriteList.length && !selectionMode" class="selection-hint" title="用键盘操作时，可聚焦歌名并按住空格键">长按歌曲可批量操作</span></div>
      <div v-if="!isPlaylistView && !musicLibrary?.state.loaded && musicLibrary?.state.favoriteCandidates.length" class="favorite-binding">
        <span>请选择收藏歌单，之后的收藏操作会同步到所选歌单。</span>
        <button v-for="candidate in musicLibrary.state.favoriteCandidates" :key="candidate.listId" type="button" class="action-btn" @click="bindFavoritePlaylist(candidate)">{{ candidate.name }} · {{ candidate.listId }}</button>
      </div>

      <div class="playlist-search" role="search" aria-label="歌单内搜索">
        <div class="playlist-search-field">
          <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5" /><path d="m16 16 4 4" /></svg>
          <input ref="playlistSearch" v-model="searchQuery" type="search" aria-label="搜索此歌单的歌曲、歌手或专辑" placeholder="搜索此歌单的歌曲、歌手或专辑" autocomplete="off" @keydown.esc.stop.prevent="searchQuery = ''" />
          <Transition name="ui-pop" @before-leave="$event.setAttribute('inert', '')" @before-enter="$event.removeAttribute('inert')" @leave-cancelled="$event.removeAttribute('inert')"><button v-if="searchQuery" type="button" class="clear-search" aria-label="清空歌单搜索" @click="searchQuery = ''; $refs.playlistSearch?.focus()">×</button></Transition>
        </div>
        <p class="playlist-search-count" role="status" aria-live="polite">{{ hasSearchQuery ? `找到 ${filteredFavoriteList.length} 首 / 共 ${favoriteList.length} 首` : `共 ${favoriteList.length} 首歌曲` }}</p>
      </div>
      <div v-if="selectionMode" class="collection-actions selection-actions song-selection-toolbar">
        <button type="button" class="action-btn" @click="finishSelection(true)">完成</button>
        <label><input type="checkbox" :checked="selectedSongs.length === filteredFavoriteList.length && selectedSongs.length > 0" :indeterminate="selectedSongs.length > 0 && selectedSongs.length < filteredFavoriteList.length" @change="selectAll($event.target.checked)" />{{ hasSearchQuery ? '选择搜索结果' : '全选' }}</label>
        <span>已选择 {{ selectedSongs.length }} 首</span>
        <button v-if="selectedSongs.length" type="button" class="action-btn" @click="$emit('add-to-playlist', selectedSongs)">添加到歌单</button>
        <button v-if="selectedSongs.length" type="button" class="action-btn" @click="$emit('download', selectedSongs)">下载所选</button>
        <button v-if="selectedSongs.length && (!isPlaylistView || playlistResource?.isOwned)" type="button" class="action-btn" :disabled="!musicLibrary?.canWrite" @click="removeSelectedSongs()">从云端歌单移除</button>
      </div>

      <AppNotice :message="errorMessage" :title="pageTitle" type="error" :actions="[{ label: '重试', run: () => loadFavorites(true), disabled: loading }]" />
      <AppNotice :message="sortPreferenceError" title="歌单排序" type="warning" @close="sortPreferenceError = ''" />

      <Transition name="ui-fade" mode="out-in" @before-leave="$event.setAttribute('inert', '')" @before-enter="$event.removeAttribute('inert')" @leave-cancelled="$event.removeAttribute('inert')">
      <!-- 加载状态 -->
      <div v-if="loading && favoriteList.length === 0" class="loading-container">
        <span class="loading-spinner" role="status" aria-label="加载中"></span>
        <p>加载中...</p>
      </div>

      <!-- 加载失败 -->
      <div v-else-if="errorMessage && favoriteList.length === 0" class="empty-state">
        <button type="button" class="primary-btn" @click="loadFavorites(true)">重新加载</button>
      </div>

      <!-- 空状态 -->
      <div v-else-if="favoriteList.length === 0" class="empty-state">
        <svg viewBox="0 0 1024 1024" width="80" height="80" fill="currentColor" opacity="0.3">
          <path d="M923 283.6a260.04 260.04 0 00-56.9-82.8 264.4 264.4 0 00-84-55.5A265.34 265.34 0 00679.7 125c-49.3 0-97.4 13.5-139.2 39-10 6.1-19.5 12.8-28.5 20.1-9-7.3-18.5-14-28.5-20.1-41.8-25.5-89.9-39-139.2-39-35.5 0-69.9 6.8-102.4 20.3-31.4 13-59.7 31.7-84 55.5a258.44 258.44 0 00-56.9 82.8c-13.9 32.3-21 66.6-21 101.9 0 33.3 6.8 68 20.3 103.3 11.3 29.5 27.5 60.1 48.2 91 32.8 48.9 77.9 99.9 133.9 151.6 92.8 85.7 184.7 144.9 188.6 147.3l23.7 15.2c10.5 6.7 24 6.7 34.5 0l23.7-15.2c3.9-2.5 95.7-61.6 188.6-147.3 56-51.7 101.1-102.7 133.9-151.6 20.7-30.9 37-61.5 48.2-91 13.5-35.3 20.3-70 20.3-103.3.1-35.3-7-69.6-20.9-101.9z"/>
        </svg>
        <p class="empty-text">{{ isPlaylistView ? '歌单里还没有歌曲' : '还没有收藏的歌曲' }}</p>
        <p class="empty-hint">{{ isPlaylistView ? '稍后刷新看看，或去发现更多音乐' : '去发现页面找些喜欢的音乐吧' }}</p>
        <button type="button" class="primary-btn" @click="goToDiscover">
          去发现音乐
        </button>
      </div>

      <div v-else-if="filteredFavoriteList.length === 0" class="empty-state">
        <p class="empty-text">没有找到匹配的歌曲</p>
        <p class="empty-hint">试试其他歌名、歌手或专辑，或清空搜索查看全部歌曲。</p>
        <button type="button" class="action-btn" @click="searchQuery = ''">清空搜索</button>
      </div>

      <!-- 歌曲列表 -->
      <WindowedList v-else ref="songList" v-list-motion="filteredFavoriteList" class="song-list" :items="filteredFavoriteList" item-key="index">
        <template #header>
        <div class="list-header">
          <div class="col-index"><button type="button" class="sort-button" @click="toggleSortOrder" :aria-label="'切换曲目顺序，当前' + (sortOrder === 'desc' ? '倒序' : sortOrder === 'asc' ? '正序' : '原始顺序')">
            <span>#</span>
            <span class="sort-arrow" v-if="sortOrder === 'asc'">↑</span>
            <span class="sort-arrow" v-else-if="sortOrder === 'desc'">↓</span>
            <span class="sort-arrow" v-else>↕</span>
          </button></div>
          <div class="col-title">歌曲</div>
          <div class="col-artist">歌手</div>
          <div class="col-album">专辑</div>
          <div class="col-duration">时长</div>
          <div class="col-actions-label"><span class="visually-hidden">操作</span></div>
        </div>
        </template>

        <template #default="{ item: song, index }">
        <div
          :key="`${song.hash}:${song.index}`"
          :data-motion-key="`${song.hash}:${song.index}`"
          :data-window-index="index"
          class="song-item"
          :class="{ playing: index === currentPlayingIndex, 'is-striped': index % 2 === 1 }"
          :aria-current="index === currentPlayingIndex ? 'true' : undefined"
          @pointerdown="beginSelectionPress($event, song)"
          @keydown.space="beginSelectionPress($event, song)"
          @click.capture="selectionMode && handleSelectionClick($event, song)"
          @dblclick.capture="selectionMode && handleSelectionClick($event, song)"
          @dblclick="playSong(song)"
          @contextmenu.prevent.stop="showContextMenu($event, song)"
        >
          <div class="col-index">
            <input v-if="selectionMode" type="checkbox" :aria-label="`选择 ${getSongName(song)}`" :checked="selectedIndices.includes(song.index)" @change="toggleSelected(song, $event.target.checked)" @click.stop @dblclick.stop />
            <span v-else class="index-number">{{ String(song.index).padStart(2, '0') }}</span>
          </div>

          <div class="col-title">
            <ArtworkCover :src="song.cover || ''" viewport class="song-cover" />
            <div class="song-info">
              <div class="song-title-line">
                <SongTitle class="song-name" :song="song" @search="searchSong" @play="playSong" :title="getSongName(song)" aria-description="按住空格键进入批量操作">
                  {{ getSongName(song) }}
                  <span v-if="song.relate_goods && song.relate_goods.some(g => g.level >= 5)" class="quality-badge">SQ</span>
                </SongTitle>
                <SongBadges :song="song" />
                <span v-if="offlineSongHashes.has(String(song.hash || '').toLowerCase())" class="offline-song-badge" title="已保留音频，可离线播放">已缓存</span>
              </div>
              <ArtistLinks class="artist-link mobile-artist" :song="song" @select="$emit('navigate', 'artist', $event)" />
            </div>
          </div>

          <div class="col-artist">
            <ArtistLinks class="artist-link" :song="song" @select="$emit('navigate', 'artist', $event)" />
          </div>
    <div class="col-album"><button type="button" class="album-link" @click.stop="goAlbum(song)" @dblclick.stop>{{ song.albuminfo?.name || song.remark || '-' }}</button></div>
          <div class="col-duration">{{ formatDuration(song.timelen) }}</div>
            <div class="action-buttons">
              <button type="button" class="icon-btn play-btn-inline" @click.stop="playSong(song)" title="播放歌曲" @dblclick.stop>
                <svg viewBox="0 0 1024 1024" width="16" height="16" fill="currentColor">
                  <path d="M719.4 499.1l-296.1-215A15.9 15.9 0 00398 297v430c0 13.1 14.8 20.5 25.3 12.9l296.1-215a15.9 15.9 0 000-25.8z"/>
                </svg>
              </button>
              <LibraryActions :song="song" :play-next="playNext" />
            </div>
        </div>
        </template>
      </WindowedList>

      </Transition>
      <!-- 右键菜单 -->
      <ContextMenu
        :visible="contextMenuVisible"
        :position="contextMenuPosition"
        :items="contextMenuItems"
        @close="closeContextMenu"
      />
    </div>
  </div>
</template>

<script src="./logic/FavoriteView.js"></script>

<style src="./styles/ListPage.css" scoped></style>

<style src="./styles/FavoriteView.css" scoped></style>
