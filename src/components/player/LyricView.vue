<template>
  <div class="lyric-view" v-if="visible" :class="{ 'lyrics-on-left': fullscreenPreferences.position === 'left', 'whole-line-highlight': !karaokeEnabled, 'is-playing': isPlaying && !pauseUpdates }"
       :style="lyricTypography" :data-background-mode="backgroundMode" :data-background-motion="backgroundMotion"
       @pointermove="revealPlaybackControls" @focusin="revealPlaybackControls" @keydown.capture="revealPlaybackControls"
       @click="handleLyricBackdropClick" @keydown.esc.stop="handleLyricEscape" role="dialog" aria-label="歌曲歌词">
    <div ref="backgroundLayer" class="lyric-background" aria-hidden="true">
      <div class="background-motion">
        <Transition name="track-background">
          <div v-if="backgroundUrl" :key="backgroundUrl" class="background-art">
            <ArtworkCover v-if="backgroundUsesCover" image-only loading="eager" :src="backgroundUrl" alt="" class="background-image" />
            <img v-else :src="backgroundUrl" class="background-image" alt="" draggable="false" />
          </div>
        </Transition>
        <div v-if="backgroundMotion === 'beat'" class="background-flow"></div>
        <Transition name="track-background">
          <div v-if="backgroundMotion === 'quicksand' && coverUrl" :key="coverUrl" class="quicksand">
            <div v-for="layer in 2" :key="layer" class="quicksand-stream">
              <ArtworkCover image-only loading="eager" :src="coverUrl" alt="" class="quicksand-texture" />
            </div>
          </div>
        </Transition>
      </div>
      <div class="background-overlay"></div>
    </div>

    <!-- 主要内容 -->
    <div class="lyric-container" @click.stop @pointerdown.capture="revealPlaybackControlsOnTouch">
      <!-- 左侧专辑信息 -->
      <div ref="albumSection" class="album-section" :class="{ 'are-controls-hidden': playbackControlsHidden }">
        <div class="album-media">
          <!-- 专辑封面 -->
          <div class="album-cover-wrapper">
            <Transition :name="trackTransitionName" @before-leave="retireTrackLayer">
              <div :key="song?.hash || 'empty'" class="track-piece track-cover">
                <ArtworkCover v-if="coverUrl" image-only loading="eager"
                     :src="coverUrl"
                     :data-track-key="song?.hash"
                     label="专辑封面"
                     @error="handleCoverError"
                     class="album-cover" />
                <div v-else class="album-cover-placeholder">
                  <svg viewBox="0 0 1024 1024" width="120" height="120" fill="currentColor">
                    <path d="M512 64C264.6 64 64 264.6 64 512s200.6 448 448 448 448-200.6 448-448S759.4 64 512 64z"/>
                  </svg>
                </div>
              </div>
            </Transition>
          </div>
          <!-- 歌曲信息 -->
          <div class="song-info">
            <div class="track-text-stage">
              <Transition :name="trackTransitionName" @before-leave="retireTrackLayer">
                <h2 :key="song?.hash || 'empty'" class="song-title track-piece track-title"><button type="button" class="song-title-search" @click="searchSong" :aria-label="`搜索歌曲 ${getSongName(song)}`" title="搜索这首歌">{{ getSongName(song) }}</button></h2>
              </Transition>
            </div>
            <div class="track-text-stage">
              <Transition :name="trackTransitionName" @before-leave="retireTrackLayer">
                <div :key="song?.hash || 'empty'" class="song-artist track-piece track-artist"><ArtistLinks :song="song" @select="$emit('artist', $event)" /></div>
              </Transition>
            </div>
            <div class="track-switch-status-stage" role="status" aria-live="polite" aria-atomic="true">
              <Transition name="track-switch-status" @before-leave="retireTrackLayer">
                <p v-if="switchingTrackName" :key="switchingTrackName" class="track-switch-status" :title="`正在切换到 ${switchingTrackName}…`">正在切换到 {{ switchingTrackName }}…</p>
              </Transition>
            </div>
          </div>
        </div>
        <div v-if="showPlaybackControls" ref="playbackPanel" class="playback-panel"
             :class="{ 'is-auto-hidden': playbackControlsHidden, 'is-compact': compactPlaybackControls }"
             :inert="playbackControlsHidden" :aria-hidden="playbackControlsHidden || null"
             @pointerenter="setPlaybackControlsHover($event, true)" @pointerleave="setPlaybackControlsHover($event, false)"
             @pointerdown.capture="lockPlaybackControlPointer" @focusout="handlePlaybackControlsFocusout">
          <AnimatedSlider
            class="lyric-progress"
            variant="seek"
            :max="duration > 0 ? duration : 0"
            step="0.1"
            :model-value="displayPlayTime"
            :disabled="!seekEnabled || !Number.isFinite(duration) || duration <= 0"
            aria-label="歌曲进度"
            :aria-valuetext="`${formatTime(displayPlayTime)} / ${formatTime(duration)}`"
            @input="previewSeek"
            @change="commitSeek"
            @pointercancel="cancelSeek"
            @blur="cancelSeek"
            @keydown.esc.stop="handleProgressEscape"
          />
          <!-- 时间显示 -->
          <div class="time-display">
            <span>{{ formatTime(displayPlayTime) }}</span>
            <span>{{ formatTime(duration) }}</span>
          </div>

          <!-- 播放控制按钮 -->
          <div class="playback-controls">
            <!-- 收藏按钮 -->
            <button v-if="!compactPlaybackControls" type="button" class="control-btn favorite-btn" :class="{ active: isFavorite }" :disabled="favoritePending" :aria-busy="favoritePending" :aria-pressed="isFavorite" @click="toggleFavorite" :title="isFavorite ? '取消收藏' : '收藏'" :aria-label="isFavorite ? '取消收藏' : '收藏'">
              <svg viewBox="0 0 1024 1024" width="20" height="20" fill="currentColor">
                <path d="M923 283.6a260.04 260.04 0 00-56.9-82.8 264.4 264.4 0 00-84-55.5A265.34 265.34 0 00679.7 125c-49.3 0-97.4 13.5-139.2 39-10 6.1-19.5 12.8-28.5 20.1-9-7.3-18.5-14-28.5-20.1-41.8-25.5-89.9-39-139.2-39-35.5 0-69.9 6.8-102.4 20.3-31.4 13-59.7 31.7-84 55.5a258.44 258.44 0 00-56.9 82.8c-13.9 32.3-21 66.6-21 101.9 0 33.3 6.8 68 20.3 103.3 11.3 29.5 27.5 60.1 48.2 91 32.8 48.9 77.9 99.9 133.9 151.6 92.8 85.7 184.7 144.9 188.6 147.3l23.7 15.2c10.5 6.7 24 6.7 34.5 0l23.7-15.2c3.9-2.5 95.7-61.6 188.6-147.3 56-51.7 101.1-102.7 133.9-151.6 20.7-30.9 37-61.5 48.2-91 13.5-35.3 20.3-70 20.3-103.3.1-35.3-7-69.6-20.9-101.9z"/>
              </svg>
            </button>

            <!-- 上一首按钮 -->
            <button type="button" class="control-btn" @click="playPrevious" title="上一首" aria-label="上一首">
              <svg viewBox="0 0 1024 1024" width="24" height="24" fill="currentColor">
                <path d="M272.9 512l265.4-339.1c4.1-5.2.4-12.9-6.3-12.9h-77.3c-4.9 0-9.6 2.3-12.6 6.1L186.8 492.3a31.99 31.99 0 000 39.5l255.3 326.1c3 3.9 7.7 6.1 12.6 6.1H532c6.7 0 10.4-7.7 6.3-12.9L272.9 512zm304 0l265.4-339.1c4.1-5.2.4-12.9-6.3-12.9h-77.3c-4.9 0-9.6 2.3-12.6 6.1L490.8 492.3a31.99 31.99 0 000 39.5l255.3 326.1c3 3.9 7.7 6.1 12.6 6.1H836c6.7 0 10.4-7.7 6.3-12.9L576.9 512z"/>
              </svg>
            </button>

            <!-- 播放/暂停按钮 -->
            <button type="button" class="control-btn play-btn" @click="togglePlayPause" :title="isPlaying ? '暂停' : '播放'" :aria-label="isPlaying ? '暂停' : '播放'">
              <span class="control-state-stage" aria-hidden="true"><Transition name="control-state"><span :key="isPlaying" class="control-state-icon"><svg v-if="isPlaying" viewBox="0 0 1024 1024" width="32" height="32" fill="currentColor">
                <path d="M304 176h80v672h-80zm336 0h80v672h-80z"/>
              </svg>
              <svg v-else viewBox="0 0 1024 1024" width="32" height="32" fill="currentColor">
                <path d="M719.4 499.1l-296.1-215A15.9 15.9 0 00398 297v430c0 13.1 14.8 20.5 25.3 12.9l296.1-215a15.9 15.9 0 000-25.8z"/>
              </svg></span></Transition></span>
            </button>

            <!-- 下一首按钮 -->
            <button type="button" class="control-btn" @click="playNext" title="下一首" aria-label="下一首">
              <svg viewBox="0 0 1024 1024" width="24" height="24" fill="currentColor">
                <path d="M751.1 512L485.7 172.9c-4.1-5.2-.4-12.9 6.3-12.9h77.3c4.9 0 9.6 2.3 12.6 6.1l255.3 326.1c9.4 12.1 9.4 29.4 0 41.5L581.9 859.8c-3 3.9-7.7 6.1-12.6 6.1H492c-6.7 0-10.4-7.7-6.3-12.9L751.1 512zm-304 0L181.7 172.9c-4.1-5.2-.4-12.9 6.3-12.9h77.3c4.9 0 9.6 2.3 12.6 6.1l255.3 326.1c9.4 12.1 9.4 29.4 0 41.5L277.9 859.8c-3 3.9-7.7 6.1-12.6 6.1H188c-6.7 0-10.4-7.7-6.3-12.9L447.1 512z"/>
              </svg>
            </button>

            <!-- 播放模式按钮 -->
            <button v-if="!compactPlaybackControls" type="button" class="control-btn mode-btn" @click="togglePlayMode" :title="playModeText" :aria-label="playModeText">
              <span class="control-state-stage" aria-hidden="true"><Transition name="control-state"><span :key="playMode" class="mode-icon control-state-icon" :style="playModeIconStyle" aria-hidden="true"></span></Transition></span>
            </button>
          </div>
          <div v-if="!compactPlaybackControls" class="lyric-tools">
            <VolumeControl variant="lyric" :volume="volume" :is-muted="isMuted" :active="visible"
                           @change="$emit('change-volume', $event)" @toggle-mute="$emit('toggle-mute')" />
            <LibraryActions :song="song" more-only />
            <div ref="qualityControl" class="lyric-quality" @focusout="handleQualityFocusout" @keydown.stop>
              <button ref="qualityTrigger" type="button" class="lyric-tool quality-trigger"
                      :disabled="!qualitySwitchAvailable"
                      :class="{ 'is-open': qualityMenuOpen, 'is-switching': qualitySwitching }"
                      aria-haspopup="menu" :aria-expanded="qualityMenuOpen"
                      :aria-label="`音质偏好：${selectedQuality.label}，${qualityStatus}`"
                      :title="`音质偏好：${selectedQuality.label}；${qualityStatus}`"
                      @click="toggleQualityMenu" @keydown.down.prevent="openQualityMenu"
                      @keydown.esc.stop.prevent="closeQualityMenu(true)">
                <span class="quality-trigger-label">音质</span>
                <span class="quality-trigger-value">{{ qualitySwitchAvailable ? (selectedQuality.shortLabel || selectedQuality.label) : '原文件' }}</span>
                <span class="quality-chevron" aria-hidden="true"></span>
              </button>
              <Transition name="quality-menu" @before-enter="$event.inert = false; $event.removeAttribute('aria-hidden')" @before-leave="retireTrackLayer"><div v-if="qualityMenuOpen" ref="qualityMenu" class="lyric-quality-menu" role="menu" aria-label="音质偏好"
                   :style="{ '--quality-menu-x': qualityMenuPosition.x + 'px', '--quality-menu-y': qualityMenuPosition.y + 'px' }"
                   @keydown="handleQualityMenuKeydown">
                <div class="quality-menu-heading"><span>音质偏好</span><span>后续歌曲沿用</span></div>
                <button v-for="option in qualityOptions" :key="option.value" type="button"
                        class="quality-option" role="menuitemradio" :aria-checked="qualityPreference === option.value"
                        :data-quality="option.value" @click="selectQuality(option.value)">
                  <span class="quality-option-name">{{ option.name || option.label }}</span>
                  <span v-if="option.detail" class="quality-option-detail">{{ option.detail }}</span>
                  <span class="quality-option-check" aria-hidden="true"></span>
                </button>
                <div class="quality-menu-status" role="status" :class="{ 'is-switching': qualitySwitching }">{{ qualityStatus }}</div>
                <p class="quality-menu-note">可用音质取决于歌曲与账号权限</p>
              </div></Transition>
            </div>
            <!-- 翻译切换按钮 -->
            <button 
              type="button"
              v-if="hasTranslation"
              class="lyric-tool translation-btn"
              :class="{ active: showTranslation }" 
              @click="toggleTranslation" 
              :title="showTranslation ? '隐藏翻译' : '显示翻译'"
              :aria-label="showTranslation ? '隐藏翻译' : '显示翻译'"
              :aria-pressed="showTranslation"
            >
              <span>翻译</span>
              <span class="translation-indicator" aria-hidden="true"></span>
            </button>
          </div>
        </div>
        <AppNotice :message="qualityMessage" type="error" title="音质切换" :busy="qualitySwitching"
          :actions="[{ label: qualitySwitching ? '切换中…' : '重试', run: () => $emit('retry-quality') }]" />
        <AppNotice :message="translationMessage" type="error" title="歌词翻译偏好"
          :actions="[{ label: '重试', run: saveTranslationPreference }]" />
      </div>

      <!-- 右侧歌词 -->
      <div class="lyrics-section" ref="lyricsSection">
        <Transition :name="trackTransitionName" @before-leave="retireTrackLayer">
        <div :key="lyricContentKey" class="lyrics-container track-piece track-lyrics" :class="{ 'is-interactive': canBrowseLyrics, 'is-dragging': lyricPointer?.dragging, 'is-wheel': usesLyricWheel }"
             :style="lyricWheelContainerStyle" ref="lyricsContainer"
             @pointerdown="startLyricPointer($event, lyricContentKey)" @lostpointercapture="cancelLyricPointer"
             @wheel="handleLyricWheel($event, lyricContentKey)">
          <div v-if="!lyrics" class="lyric-loading" role="status">正在加载歌词…</div>
          
          <!-- 所有歌词行，通过transform控制位置实现动画 -->
          <div 
            v-for="(line, index) in (lyrics ? parsedLyrics : [])"
            :key="index"
            class="lyric-line"
            :class="{ 
              'current': !isBridgeActive && index === currentLyricIndex,
              'played': index < currentLyricIndex || (isBridgeActive && index === bridgeInfo?.startLyricIndex),
              'upcoming': index > currentLyricIndex || (isBridgeActive && bridgeInfo?.startLyricIndex === -1),
              'has-translation': showTranslation && line.translation
            }"
            :style="getLyricLineStyle(index)"
            :ref="createLyricLineRef(index, lyricContentKey)"
            :role="isLyricLineInteractive(index) ? 'button' : undefined"
            :tabindex="isLyricLineInteractive(index) ? 0 : undefined"
            :aria-hidden="usesLyricWheel && !isWheelPositionVisible(getLyricRelativePosition(index)) ? true : undefined"
            :aria-label="isLyricLineInteractive(index) ? `跳转至 ${formatTime(line.time)}，${line.text}` : undefined"
            @click.stop="recordLyricClick(index, $event, lyricContentKey)"
            @dblclick.stop="activateLyricLine(index, $event, lyricContentKey)"
            @keydown.enter.stop.prevent="activateLyricLine(index, $event, lyricContentKey)"
            @keydown.space.stop.prevent="activateLyricLine(index, $event, lyricContentKey)"
            @keydown.up="browseLyricWheelByKey(index, -1, $event, lyricContentKey)"
            @keydown.down="browseLyricWheelByKey(index, 1, $event, lyricContentKey)"
            @focus="focusLyricLine(index, lyricContentKey)"
            @contextmenu.prevent.stop="showLyricMenu($event, index, lyricContentKey)"
          >
            <!-- 主要歌词（原文） -->
            <div class="main-lyric">
              <div class="lyric-text">
                <span
                  v-for="(char, charIndex) in getLyricCharacters(line)"
                  :key="charIndex"
                  class="karaoke-char"
                  :data-char-index="charIndex"
                  :data-line-index="index"
                  :data-start="char.start"
                  :data-end="char.end"
                >{{ char.text }}</span>
              </div>
            </div>
            
            <div v-if="line.romanization" class="romanization-lyric" lang="ja-Latn">{{ line.romanization }}</div>
            <!-- 翻译歌词 -->
            <div v-if="line.translation" class="translation-stage" :class="{ 'is-visible': showTranslation }" :aria-hidden="!showTranslation"><div class="translation-clip"><div class="translation-lyric">{{ line.translation }}</div></div></div>
          </div>

          <Transition name="bridge-morph" @before-enter="updateBridgeAnimation" @before-leave="retireTrackLayer">
            <div 
              v-if="lyrics && isBridgeActive && bridgeInfo"
              :key="`${lyricContentKey}:${bridgeInfo.startTime}:${bridgeInfo.endTime}`"
              class="bridge-indicator"
              ref="bridgeIndicator"
              :style="bridgeIndicatorStyle"
              role="progressbar"
              :aria-label="bridgeInfo.startLyricIndex === -1 ? '前奏' : '间奏'"
              :aria-valuenow="Math.round(bridgeProgress)"
              :aria-valuetext="`距下一句 ${bridgeRemainingSeconds} 秒`"
              aria-valuemin="0"
              aria-valuemax="100"
            >
              <div class="bridge-body" aria-hidden="true">
                <span class="bridge-label">{{ bridgeInfo.startLyricIndex === -1 ? '前奏' : '间奏' }}</span>
                <span class="bridge-meter">
                  <span v-for="mark in 3" :key="mark" class="bridge-mark"></span>
                </span>
                <span class="bridge-countdown">{{ formatTime(bridgeRemainingSeconds) }}</span>
              </div>
            </div>
          </Transition>

        </div>
        </Transition>
        <Transition name="lyric-feedback" @before-enter="$event.inert = false; $event.removeAttribute('aria-hidden')" @before-leave="$event.inert = true; $event.setAttribute('aria-hidden', 'true')"><button v-if="browsePosition != null" type="button" class="return-current-lyric" @click="returnToCurrentLyric">回到当前歌词</button></Transition>
        <AppNotice :message="copyFeedback" :revision="copyRequestId" title="复制歌词"
          :type="copyFeedback.includes('失败') ? 'error' : copyFeedback.includes('正在') ? 'info' : 'success'"
          :duration="copyFeedback.includes('正在') || copyFeedback.includes('失败') ? 0 : 4500" />
      </div>

      <!-- 关闭按钮 -->
      <button ref="closeButton" type="button" class="close-btn" @click="closeLyricView" aria-label="收起歌词" title="收起歌词">
        <svg viewBox="0 0 1024 1024" width="24" height="24" fill="currentColor">
          <path d="M511.744 716.288l-316.8-316.672a32 32 0 0 1 45.248-45.248l271.488 271.36 272-271.808a32 32 0 0 1 45.312 45.248l-317.248 317.12z"/>
        </svg>
      </button>
    </div>
    <ContextMenu :visible="lyricMenuVisible" :position="lyricMenuPosition" :items="lyricMenuItems" @close="closeLyricMenu" />
  </div>
</template>

<script src="./LyricView.js"></script>

<style src="./styles/LyricView.css" scoped></style>
