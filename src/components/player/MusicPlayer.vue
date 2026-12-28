<template>
  <div class="music-player" :class="{ 'player-style-netease': playerStyle === 'netease', 'player-ready': Boolean(barSong), 'player-loading': isSongPending }">
    <!-- 默认样式：进度条在顶部 -->
    <div v-if="playerStyle !== 'netease'" class="progress-bar-container">
      <AnimatedSlider
        class="progress-bar"
        variant="seek"
        :max="barSongIsUnconfirmed ? 0 : duration"
        :disabled="(together && !together.room?.owner) || barSongIsUnconfirmed || isSongPending || !Number.isFinite(duration) || duration <= 0"
        :model-value="barSongIsUnconfirmed ? 0 : displayPlayTime"
        aria-label="歌曲进度"
        :aria-valuetext="barSongIsUnconfirmed ? '等待歌曲就绪' : `${formatTime(displayPlayTime)} / ${formatTime(duration)}`"
        @input="handleProgressDrag"
        @change="handleProgressChange"
        @pointercancel="cancelProgressDrag"
        @blur="cancelProgressDrag"
        @keydown.esc.stop.prevent="cancelProgressDrag"
      />
    </div>

    <!-- 播放器主体 -->
    <div class="player-main" :class="{ 'isPlaying': isPlaying }" v-if="barSong">
      <!-- 左侧：歌曲信息 -->
      <div class="song-info-section" :data-motion="barTrackTransition">
        <button
          type="button"
          class="song-cover-button"
          @click="showLyrics"
          :disabled="barSongIsUnconfirmed"
          title="点击查看歌词"
          :aria-label="`查看 ${getSongName(barSong)} 的歌词`"
        >
          <Transition name="song-meta">
            <span :key="barSong.hash" class="song-cover-frame">
              <ArtworkCover :src="barSong.cover" loading="eager" class="song-cover" />
            </span>
          </Transition>
          <span v-if="isSongPending" class="song-cover-loading" aria-hidden="true"><span class="song-loading-spinner"></span></span>
        </button>
        <div class="song-details">
          <div class="song-text-viewport song-title-viewport">
            <Transition name="song-meta" @before-enter="setSongTitleInteractivity($event, true)" @before-leave="setSongTitleInteractivity($event, false)">
              <button :key="barSong.hash" type="button" class="song-name" :title="`搜索 ${getSongName(barSong)}`" :aria-label="`搜索 ${getSongName(barSong)}`" @click.stop="searchSong(barSong)">{{ getSongName(barSong) }}</button>
            </Transition>
          </div>
          <div class="song-text-viewport song-artist-viewport">
            <Transition name="song-meta" @before-enter="setSongTitleInteractivity($event, true)" @before-leave="setSongTitleInteractivity($event, false)">
              <div :key="barSong.hash" class="song-artist"><ArtistLinks :song="barSong" compact @select="openArtist" /></div>
            </Transition>
          </div>
          <div v-if="isSongPending" class="song-load-status" role="status" aria-live="polite">{{ songLoadingText }}</div>
        </div>
        <button class="icon-btn favorite-btn" :class="{ active: !barSongIsUnconfirmed && isFavorite }" :disabled="barSongIsUnconfirmed || favoritePending" :aria-busy="favoritePending" @click="toggleFavorite">
          <svg viewBox="0 0 1024 1024" width="18" height="18" fill="currentColor">
            <path d="M923 283.6a260.04 260.04 0 00-56.9-82.8 264.4 264.4 0 00-84-55.5A265.34 265.34 0 00679.7 125c-49.3 0-97.4 13.5-139.2 39-10 6.1-19.5 12.8-28.5 20.1-9-7.3-18.5-14-28.5-20.1-41.8-25.5-89.9-39-139.2-39-35.5 0-69.9 6.8-102.4 20.3-31.4 13-59.7 31.7-84 55.5a258.44 258.44 0 00-56.9 82.8c-13.9 32.3-21 66.6-21 101.9 0 33.3 6.8 68 20.3 103.3 11.3 29.5 27.5 60.1 48.2 91 32.8 48.9 77.9 99.9 133.9 151.6 92.8 85.7 184.7 144.9 188.6 147.3l23.7 15.2c10.5 6.7 24 6.7 34.5 0l23.7-15.2c3.9-2.5 95.7-61.6 188.6-147.3 56-51.7 101.1-102.7 133.9-151.6 20.7-30.9 37-61.5 48.2-91 13.5-35.3 20.3-70 20.3-103.3.1-35.3-7-69.6-20.9-101.9z"/>
          </svg>
        </button>
        <!-- 默认样式：时间信息在这里 -->
        <div v-if="playerStyle !== 'netease'" class="time-info">
          <span class="current-time">{{ barSongIsUnconfirmed ? '--:--' : formatTime(displayPlayTime) }}</span>
          <span class="separator">/</span>
          <span class="total-time">{{ barSongIsUnconfirmed ? '--:--' : formatTime(duration) }}</span>
        </div>
      </div>

      <!-- 中间：播放控制 -->
      <div class="player-controls-section">
        <!-- 网易云样式：收藏和播放模式按钮与控制按钮在一起 -->
        <div v-if="playerStyle === 'netease'" class="control-buttons netease-controls">
          <button class="icon-btn favorite-btn" :class="{ active: !barSongIsUnconfirmed && isFavorite }" :disabled="barSongIsUnconfirmed || favoritePending" :aria-busy="favoritePending" @click="toggleFavorite">
            <svg viewBox="0 0 1024 1024" width="18" height="18" fill="currentColor">
              <path d="M923 283.6a260.04 260.04 0 00-56.9-82.8 264.4 264.4 0 00-84-55.5A265.34 265.34 0 00679.7 125c-49.3 0-97.4 13.5-139.2 39-10 6.1-19.5 12.8-28.5 20.1-9-7.3-18.5-14-28.5-20.1-41.8-25.5-89.9-39-139.2-39-35.5 0-69.9 6.8-102.4 20.3-31.4 13-59.7 31.7-84 55.5a258.44 258.44 0 00-56.9 82.8c-13.9 32.3-21 66.6-21 101.9 0 33.3 6.8 68 20.3 103.3 11.3 29.5 27.5 60.1 48.2 91 32.8 48.9 77.9 99.9 133.9 151.6 92.8 85.7 184.7 144.9 188.6 147.3l23.7 15.2c10.5 6.7 24 6.7 34.5 0l23.7-15.2c3.9-2.5 95.7-61.6 188.6-147.3 56-51.7 101.1-102.7 133.9-151.6 20.7-30.9 37-61.5 48.2-91 13.5-35.3 20.3-70 20.3-103.3.1-35.3-7-69.6-20.9-101.9z"/>
            </svg>
          </button>
          
          <button class="control-btn" @click="playPrevious" title="上一曲">
            <svg viewBox="0 0 1024 1024" width="20" height="20" fill="currentColor">
              <path d="M793.6 150.4c-12.8 0-25.6 4.8-35.2 14.4L416 480v-288c0-19.2-16-35.2-35.2-35.2s-35.2 16-35.2 35.2v646.4c0 19.2 16 35.2 35.2 35.2s35.2-16 35.2-35.2V544l342.4 315.2c9.6 9.6 22.4 14.4 35.2 14.4 19.2 0 35.2-16 35.2-35.2V185.6c0-19.2-16-35.2-35.2-35.2z"/>
            </svg>
          </button>
          
          <button class="control-btn play-btn" :disabled="!currentSong" @click="togglePlay" :aria-label="isPlaying ? '暂停' : '播放'" :aria-pressed="isPlaying" :aria-busy="isSongPending">
            <span class="control-state-stage" aria-hidden="true"><Transition name="control-state"><span :key="isPlaying" class="control-state-icon"><svg v-if="isPlaying" viewBox="0 0 1024 1024" width="24" height="24" fill="currentColor">
              <path d="M304 176h80v672h-80zm336 0h80v672h-80z"/>
            </svg>
            <svg v-else viewBox="0 0 1024 1024" width="24" height="24" fill="currentColor">
              <path d="M719.4 499.1l-296.1-215A15.9 15.9 0 00398 297v430c0 13.1 14.8 20.5 25.3 12.9l296.1-215a15.9 15.9 0 000-25.8z"/>
            </svg></span></Transition></span>
          </button>
          
          <button class="control-btn" @click="playNext" title="下一曲">
            <svg viewBox="0 0 1024 1024" width="20" height="20" fill="currentColor">
              <path d="M230.4 150.4c12.8 0 25.6 4.8 35.2 14.4L608 480v-288c0-19.2 16-35.2 35.2-35.2s35.2 16 35.2 35.2v646.4c0 19.2-16 35.2-35.2 35.2s-35.2-16-35.2-35.2V544L265.6 859.2c-9.6 9.6-22.4 14.4-35.2 14.4-19.2 0-35.2-16-35.2-35.2V185.6c0-19.2 16-35.2 35.2-35.2z"/>
            </svg>
          </button>
          
          <button 
            class="icon-btn" 
            @click="togglePlayMode" 
            @contextmenu.prevent.stop="showPlayModeMenu"
            :title="playModeText" :aria-label="playModeText"
          >
            <span class="control-state-stage" aria-hidden="true"><Transition name="control-state"><span :key="displayedMode" class="control-state-icon"><img v-if="displayedMode === 'loop'" :src="repeatAllIcon" alt="列表循环" width="18" height="18" />
            <img v-else-if="displayedMode === 'single'" :src="repeatOneIcon" alt="单曲循环" width="18" height="18" />
            <img v-else :src="shuffleIcon" alt="随机播放" width="18" height="18" /></span></Transition></span>
          </button>
        </div>
        
        <!-- 默认样式：只有播放控制按钮 -->
        <div v-else class="control-buttons">
          <button class="control-btn" @click="playPrevious" title="上一曲">
            <svg viewBox="0 0 1024 1024" width="20" height="20" fill="currentColor">
              <path d="M793.6 150.4c-12.8 0-25.6 4.8-35.2 14.4L416 480v-288c0-19.2-16-35.2-35.2-35.2s-35.2 16-35.2 35.2v646.4c0 19.2 16 35.2 35.2 35.2s35.2-16 35.2-35.2V544l342.4 315.2c9.6 9.6 22.4 14.4 35.2 14.4 19.2 0 35.2-16 35.2-35.2V185.6c0-19.2-16-35.2-35.2-35.2z"/>
            </svg>
          </button>
          
          <button class="control-btn play-btn" :disabled="!currentSong" @click="togglePlay" :aria-label="isPlaying ? '暂停' : '播放'" :aria-pressed="isPlaying" :aria-busy="isSongPending">
            <span class="control-state-stage" aria-hidden="true"><Transition name="control-state"><span :key="isPlaying" class="control-state-icon"><svg v-if="isPlaying" viewBox="0 0 1024 1024" width="24" height="24" fill="currentColor">
              <path d="M304 176h80v672h-80zm336 0h80v672h-80z"/>
            </svg>
            <svg v-else viewBox="0 0 1024 1024" width="24" height="24" fill="currentColor">
              <path d="M719.4 499.1l-296.1-215A15.9 15.9 0 00398 297v430c0 13.1 14.8 20.5 25.3 12.9l296.1-215a15.9 15.9 0 000-25.8z"/>
            </svg></span></Transition></span>
          </button>
          
          <button class="control-btn" @click="playNext" title="下一曲">
            <svg viewBox="0 0 1024 1024" width="20" height="20" fill="currentColor">
              <path d="M230.4 150.4c12.8 0 25.6 4.8 35.2 14.4L608 480v-288c0-19.2 16-35.2 35.2-35.2s35.2 16 35.2 35.2v646.4c0 19.2-16 35.2-35.2 35.2s-35.2-16-35.2-35.2V544L265.6 859.2c-9.6 9.6-22.4 14.4-35.2 14.4-19.2 0-35.2-16-35.2-35.2V185.6c0-19.2 16-35.2 35.2-35.2z"/>
            </svg>
          </button>
        </div>
        
        <!-- 网易云样式：进度条在播放按钮下方 -->
        <div v-if="playerStyle === 'netease'" class="netease-progress-wrapper">
          <span class="time-text">{{ barSongIsUnconfirmed ? '--:--' : formatTime(displayPlayTime) }}</span>
          <div class="progress-bar-container">
            <AnimatedSlider
              class="progress-bar"
              variant="seek"
              :max="barSongIsUnconfirmed ? 0 : duration"
              :disabled="(together && !together.room?.owner) || barSongIsUnconfirmed || isSongPending || !Number.isFinite(duration) || duration <= 0"
              :model-value="barSongIsUnconfirmed ? 0 : displayPlayTime"
              aria-label="歌曲进度"
              :aria-valuetext="barSongIsUnconfirmed ? '等待歌曲就绪' : `${formatTime(displayPlayTime)} / ${formatTime(duration)}`"
              @input="handleProgressDrag"
              @change="handleProgressChange"
              @pointercancel="cancelProgressDrag"
              @blur="cancelProgressDrag"
              @keydown.esc.stop.prevent="cancelProgressDrag"
            />
          </div>
          <span class="time-text">{{ barSongIsUnconfirmed ? '--:--' : formatTime(duration - displayPlayTime) }}</span>
        </div>
      </div>

      <!-- 右侧:音量和其他控制 -->
      <div class="player-extras-section">
        <div class="quality-control" :title="`音质偏好，${qualityStatus}；可用音质取决于歌曲与账号权限`">
          <AnimatedSelect class="quality-select" :model-value="qualityPreference"
                          :options="qualityDropdownOptions" label="音质偏好" placement="top"
                          :disabled="!qualitySwitchAvailable"
                          :busy="loadingQualityChange || Boolean(pendingSongOptions?.qualityChange)"
                          :status="qualityStatus" note="可用音质取决于歌曲与账号权限；同档重选可重试"
                          @change="changeQuality" />
        </div>
        <!-- 默认样式：显示播放模式按钮 -->
        <button 
          v-if="playerStyle !== 'netease'"
          class="icon-btn" 
          @click="togglePlayMode" 
          @contextmenu.prevent.stop="showPlayModeMenu"
          :title="playModeText" :aria-label="playModeText"
        >
          <span class="control-state-stage" aria-hidden="true"><Transition name="control-state"><span :key="displayedMode" class="control-state-icon"><img v-if="displayedMode === 'loop'" :src="repeatAllIcon" alt="列表循环" width="18" height="18" />
          <img v-else-if="displayedMode === 'single'" :src="repeatOneIcon" alt="单曲循环" width="18" height="18" />
          <img v-else :src="shuffleIcon" alt="随机播放" width="18" height="18" /></span></Transition></span>
        </button>

        <VolumeControl :volume="volume" :is-muted="isMuted" :active="!showLyricView"
                       @change="handleVolumeChange" @toggle-mute="toggleMute" />
        <button v-if="audioEffectsAvailable" class="icon-btn" :class="{ active: audioEffectsStatus?.enabled }"
                :title="audioEffectsError || 'VST3 音频效果'" aria-label="打开音频效果设置" @click="openAudioEffects">
          <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M5 3v6m0 4v8M12 3v10m0 4v4M19 3v2m0 4v12M2 9h6m1 4h6m1-8h6"/></svg>
        </button>
        <LibraryActions v-if="currentSong" :song="currentSong" more-only />

        <button class="icon-btn" :class="{ active: together }" @click="togglePlaylist" :title="together ? '返回一起听房间' : '播放列表'">
          <img :src="playlistIcon" :alt="together ? '返回一起听房间' : '播放列表'" width="18" height="18" />
        </button>
      </div>
    </div>

    <AppNotice :message="!songLoadError && !showLyricView ? qualityFeedback : ''" type="error" title="音质切换"
      :busy="loadingQualityChange || Boolean(pendingSongOptions?.qualityChange)"
      :actions="[{ label: loadingQualityChange || pendingSongOptions?.qualityChange ? '切换中…' : '重试', run: retryQualityChange }]"
      @close="qualityMessage = ''; qualitySaveMessage = ''" />
    <AppNotice :message="songLoadError" type="error" title="歌曲加载失败" :busy="isSongPending"
      :actions="[{ label: isSongPending ? '加载中…' : '重试', run: retrySongLoad }]" @close="songLoadError = ''" />
    <AppNotice :message="!songLoadError && !qualityFeedback ? audioEffectsError : ''" type="error" title="音频效果"
      :actions="[{ label: '音效设置', run: openAudioEffects }]" @close="audioEffectsError = ''" />

    <AppNotice :message="audioOutputError" type="warning" title="音频输出" />
    <!-- Stable decks alternate roles; only the confirmed deck may publish player state. -->
    <audio ref="audioPlayer" preload="auto"
      @loadedmetadata="handleDeckEvent"
      @ended="handleDeckEvent"
      @play="handleDeckEvent"
      @pause="handleDeckEvent"
      @timeupdate="handleDeckEvent"
      @waiting="handleDeckEvent"
      @playing="handleDeckEvent"
      @seeking="handleDeckEvent"
      @ratechange="handleDeckEvent"
      @seeked="handleDeckEvent"
      @error="handleDeckEvent"
    ></audio>
    <audio ref="audioStandby" preload="auto"
      @loadedmetadata="handleDeckEvent"
      @ended="handleDeckEvent"
      @play="handleDeckEvent"
      @pause="handleDeckEvent"
      @timeupdate="handleDeckEvent"
      @waiting="handleDeckEvent"
      @playing="handleDeckEvent"
      @seeking="handleDeckEvent"
      @ratechange="handleDeckEvent"
      @seeked="handleDeckEvent"
      @error="handleDeckEvent"
    ></audio>

    <!-- 播放列表抽屉 -->
    <Teleport to="body">
      <PlaylistDrawer
        v-if="!together"
        :visible="showPlaylist"
        :playlist="playlist"
        :upcoming="playNextQueue"
        :single-repeat="displayedMode === 'single'"
        :currentSong="currentSong"
        :current-index="currentIndex"
        :isPlaying="isPlaying"
        @close="showPlaylist = false"
        @open="showPlaylist = true"
        @play="handlePlaylistPlay"
        @play-next="$emit('play-next', $event)"
        @cancel-next="cancelQueuedSong"
        @remove="handleRemoveSong"
        @clear="handleClearPlaylist"
        @search="searchSong"
        @artist="openArtist"
      />

      <!-- 播放模式右键菜单 -->
      <ContextMenu
        :visible="playModeMenuVisible"
        :position="playModeMenuPosition"
        :items="playModeMenuItems"
        @close="playModeMenuVisible = false"
      />

      <!-- 歌词界面 -->
      <Transition name="lyric-view" @after-leave="handleLyricsHidden">
        <LyricView
          v-if="showLyricView"
          :visible="showLyricView"
          :song="presentedSong"
          :track-transition="presentedTrackTransition"
          :lyrics="displayLyric.content"
          :lyrics-interactive="!presentedLyricPlaceholder && !presentedPlaybackSnapshot"
          :lyric-data="displayLyric.rawData"
          :lyric-timing="presentedLyricTiming"
          :current-play-time="presentedTime"
          :read-playback-time="getAnimationPlaybackTime"
          :read-background-beat="readBackgroundBeat"
          :stop-background-beat="stopBackgroundBeat"
          :preview-time="seekPreviewTime"
          :duration="presentedDuration"
          :seek-enabled="!presentedPlaybackSnapshot && (!together || together.room?.owner)"
          :is-playing="isPlaying"
          :volume="volume"
          :is-muted="isMuted"
          :play-mode="displayedMode"
          :is-favorite="presentedPlaybackSnapshot ? Boolean(musicLibrary?.isFavorite(presentedSong)) : isFavorite"
          :favorite-pending="favoritePending || Boolean(presentedPlaybackSnapshot)"
          :quality-switch-available="qualitySwitchAvailable"
          :pause-updates="!windowVisible"
          :switching-track-name="isSongPending && barSongIsUnconfirmed ? getSongName(barSong) : ''"
          :quality-options="qualityOptions"
          :quality-preference="qualityPreference"
          :quality-status="qualityStatus"
          :quality-message="songLoadError ? '' : qualityFeedback"
          :quality-switching="loadingQualityChange || Boolean(pendingSongOptions?.qualityChange)"
          @close="closeLyrics"
          @toggle-play="togglePlay"
          @change-volume="handleVolumeChange"
          @toggle-mute="toggleMute"
          @previous="playPrevious"
          @next="playNext"
          @toggle-play-mode="cyclePlayMode"
          @toggle-favorite="toggleFavorite"
          @seek="handleSeek"
          @search="searchSong"
          @artist="openArtist"
          @change-quality="changeQuality"
          @retry-quality="retryQualityChange"
        />
      </Transition>
    </Teleport>
  </div>
</template>

<script src="./MusicPlayer.js"></script>

<style src="./styles/MusicPlayer.css" scoped></style>
