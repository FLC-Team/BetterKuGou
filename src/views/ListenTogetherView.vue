<script setup>
import { computed, inject, nextTick, onMounted, ref, watch } from 'vue'
import ArtistLinks from '../components/common/ArtistLinks.vue'
import ArtworkCover from '../components/common/ArtworkCover.vue'
import SongBadges from '../components/common/SongBadges.vue'
import SongTitle from '../components/common/SongTitle.vue'
import TogetherLogin from '../components/common/TogetherLogin.vue'
import WindowedList from '../components/common/WindowedList.vue'
import { filterSongs, getSongArtists, getSongSearchKeyword } from '../utils/songMetadata.js'

const props = defineProps({
  session: { type: Object, required: true },
  currentSong: { type: Object, default: null },
  playlist: { type: Array, default: () => [] }
})
const emit = defineEmits(['navigate', 'search'])
const ask = inject('askAppDialog')
const page = ref(null)
const roomId = ref('')
const roomName = ref('')
const showPicker = ref(false)
const query = ref('')
const picked = ref('')
const showOrders = ref(false)
const showPeople = ref(false)
const draft = ref('')
const chat = ref(null)
const domains = { music: '众乐房', study: '自习室' }
const room = computed(() => props.session.room)
const canControl = computed(() => room.value?.domain === 'music' && room.value.owner)
const pauseLabel = computed(() => {
  if (canControl.value) return props.session.paused ? '继续播放' : '暂停'
  return props.session.localPaused ? '恢复跟听' : '本地暂停'
})
const tracks = computed(() => showOrders.value ? props.session.orders : props.session.songs)
const songId = song => song ? [
  String(song.hash || song.Hash || song.FileHash).toLowerCase(),
  song.album_audio_id || song.mixsongid || song.MixSongID || song.mixSongId
].join(':') : ''
const songTitle = song => getSongSearchKeyword(song) || '未命名歌曲'
const artists = song => getSongArtists(song).map(item => item.name).join('、') || '未知歌手'
const pickAction = computed(() => !room.value ? '创建众乐房' : canControl.value ? '添加歌曲' : '点歌')

// 本地选歌与房间队列独立。筛选后清除不可见的选择，避免用户误提交其他歌曲。
const choices = computed(() => {
  const unique = new Map()
  for (const song of [props.currentSong, ...props.playlist]) {
    if (song && props.session.canOrder(song) && !unique.has(songId(song))) unique.set(songId(song), song)
  }
  return unique
})
const matches = computed(() => filterSongs([...choices.value.values()], query.value))
const selected = computed(() => choices.value.get(picked.value))
watch(query, () => {
  if (selected.value && !matches.value.includes(selected.value)) picked.value = ''
})

function togglePicker() {
  showPicker.value = !showPicker.value
  if (!showPicker.value) return
  query.value = ''
  picked.value = room.value ? '' : choices.value.keys().next().value || ''
}

/** 服务确认前保留房名与选曲，重复点击交给会话的忙碌状态拦截。 */
async function submitSong() {
  if (props.session.busy || !selected.value) return
  if (!room.value && roomName.value.trim()) {
    await props.session.create(roomName.value.trim(), selected.value)
  } else if (room.value && await props.session.order(selected.value)) {
    showPicker.value = false
  }
}

/** 确认框打开期间房间可能已失效，不能让迟到的确认作用于新的房间。 */
async function dismissRoom() {
  const original = room.value
  const result = await ask({
    title: '解散房间',
    message: '解散后，所有听众都会离开「' + original.name + '」。',
    actions: [{ id: 'cancel', label: '取消' }, { id: 'dismiss', label: '解散房间', variant: 'danger' }],
    defaultAction: 'cancel'
  })
  if (result?.action === 'dismiss' && room.value === original && room.value.owner) await props.session.leave(true)
}

/** 发送期间允许继续输入，仅清除服务端已确认且未再修改的草稿。 */
async function sendMessage() {
  const text = draft.value
  if (!text.trim() || props.session.sending || room.value?.allowChat === false) return
  if (await props.session.send(text.trim()) && text === draft.value) draft.value = ''
}

watch(() => room.value?.id, () => {
  roomId.value = roomName.value = draft.value = query.value = picked.value = ''
  showPicker.value = showOrders.value = showPeople.value = false
  if (page.value) page.value.scrollTop = 0
  // 从自习室列表直接创建众乐房后，返回大厅需要加载对应的房间列表。
  if (!room.value && !props.session.loaded && !props.session.loading) props.session.load()
})

// 正在翻阅旧消息时不抢滚动位置，初次打开和跟随末尾时才定位到最新消息。
watch([chat, () => props.session.messages.at(-1)?.id], async ([log], [previous]) => {
  if (!log || (log === previous && log.scrollHeight - log.scrollTop - log.clientHeight > 24)) return
  await nextTick()
  if (chat.value === log) log.scrollTop = log.scrollHeight
})

onMounted(() => {
  if (!room.value && !props.session.loaded && !props.session.loading) props.session.load()
})
</script>

<template>
  <div ref="page" class="list-page together-view">
    <div class="list-content">
      <header class="masthead">
        <div class="heading">
          <p class="eyebrow">LISTEN TOGETHER <span v-if="room"> / {{ domains[room.domain] }}</span></p>
          <h1 class="page-title">{{ room ? room.name : '一起听' }}<span v-if="!room">.</span></h1>
          <div v-if="room" class="inline muted">
            <span class="signal" :class="{ online: session.connected }" role="status">{{ session.connected ? '已连接' : session.syncing ? '同步中…' : '等待同步' }}</span>
            <span v-if="room.owner || room.host" class="truncate">{{ room.owner ? '我是房主' : '房主 ' + room.host }}</span>
            <span v-if="room.count > 0">{{ room.count }} 人在线</span>
            <button type="button" class="link copy" title="复制房号" @click="session.copyId()">
              房号 {{ room.id }}
              <svg viewBox="0 0 16 16" aria-hidden="true"><rect x="5" y="5" width="9" height="9" rx="2"/><path d="M10 3a1 1 0 0 0-1-1H4a2 2 0 0 0-2 2v5a1 1 0 0 0 1 1"/></svg>
            </button>
          </div>
          <div v-else class="inline muted">
            <span>需要酷狗概念版登录，连接失败时可用同一账号扫码授权。</span>
            <TogetherLogin :disabled="session.busy" @authorized="session.load(session.domain, 1)" />
          </div>
        </div>
        <div class="inline">
          <span v-if="session.busy" class="loading-spinner inline-spinner" role="status" aria-label="正在处理"></span>
          <button v-if="!room && session.existingId" type="button" class="action-btn" :disabled="session.busy" @click="session.join(session.existingId)">回到房间</button>
          <button v-if="!room || room.domain === 'music'" type="button" class="primary-btn" :aria-expanded="showPicker"
                  :disabled="session.busy" @click="togglePicker">
            <svg viewBox="0 0 16 16" aria-hidden="true" :class="{ rotated: showPicker }"><path d="M8 2v12M2 8h12"/></svg>
            {{ showPicker ? '收起' : pickAction }}
          </button>
          <template v-if="room">
            <button type="button" class="action-btn" :disabled="session.busy" @click="session.leave()">离开房间</button>
            <button v-if="room.owner" type="button" class="link danger" :disabled="session.busy" @click="dismissRoom">解散房间</button>
          </template>
        </div>
      </header>

      <Transition name="ui-fade">
        <section v-if="showPicker" class="picker" :aria-label="pickAction">
          <p class="muted">{{ room ? '从本地播放队列中选择一首歌。' : '创建最多 5 人的私密众乐房，只分享选中的一首歌。' }}</p>
          <form class="inline" @submit.prevent="submitSong">
            <input v-if="!room" v-model="roomName" placeholder="房间名称" aria-label="房间名称" :disabled="session.busy" required>
            <input v-if="choices.size" v-model="query" type="search" placeholder="在本地队列中搜索歌曲或歌手" aria-label="在本地队列中搜索歌曲或歌手" @keydown.enter.prevent>
            <button type="submit" class="primary-btn" :disabled="session.busy || !selected || (!room && !roomName.trim())">{{ room ? (canControl ? '加入队列' : '提交点歌') : '创建并进入' }}</button>
          </form>
          <p v-if="!choices.size" class="muted">暂无可选的曲库歌曲，请先将歌曲加入本地播放队列。</p>
          <template v-else>
            <p class="muted truncate" role="status">{{ selected ? '已选 · ' + songTitle(selected) + ' / ' + artists(selected) : '请选择一首歌' }}</p>
            <div class="picker-scroll">
              <WindowedList v-if="matches.length" :items="matches" item-key="hash" scroll-container-selector=".picker-scroll">
                <template #default="{ item, index }">
                  <button type="button" class="pick-row" :data-window-index="index" :aria-pressed="picked === songId(item)" :disabled="session.busy" @click="picked = songId(item)">
                    <span class="truncate">{{ songTitle(item) }}</span><span class="truncate">{{ artists(item) }}</span>
                    <svg v-if="picked === songId(item)" viewBox="0 0 16 16" aria-hidden="true"><path d="m2 8 4 4 8-8"/></svg>
                  </button>
                </template>
              </WindowedList>
              <p v-else class="placeholder">队列中没有匹配的歌曲</p>
            </div>
          </template>
        </section>
      </Transition>

      <Transition name="ui-fade" mode="out-in">
        <section v-if="!room" key="lobby" :aria-busy="session.loading">
          <div class="tools">
            <nav class="tabs" aria-label="房间类型">
              <button v-for="(label, key) in domains" :key="key" type="button" :aria-pressed="session.domain === key" :disabled="session.busy"
                      @click="session.domain !== key && session.load(key, 1)">{{ label }}</button>
            </nav>
            <form class="inline join" @submit.prevent="roomId.trim() && session.join(roomId.trim())">
              <input v-model="roomId" type="text" :placeholder="'输入' + domains[session.domain] + '房号'" aria-label="房号" :disabled="session.busy" required>
              <button type="submit" class="action-btn" :disabled="session.busy || !roomId.trim()">加入房间</button>
            </form>
          </div>
          <div class="tools">
            <h2>推荐房间</h2>
            <div class="inline muted">
              <button type="button" class="link" :disabled="session.loading || session.busy" @click="session.load(session.domain, session.page)">{{ session.loading ? '更新中…' : '刷新' }}</button>
              <button type="button" class="link" :disabled="session.loading || session.busy || session.page <= 1" @click="session.load(session.domain, session.page - 1)">上一页</button>
              <span>第 {{ session.page }} 页</span>
              <button type="button" class="link" :disabled="session.loading || session.busy || !session.hasMore" @click="session.load(session.domain, session.page + 1)">下一页</button>
            </div>
          </div>
          <p v-if="session.loading && !session.rooms.length" class="placeholder" role="status"><span class="loading-spinner inline-spinner"></span> 正在寻找房间…</p>
          <div v-else-if="!session.rooms.length" class="placeholder">
            <p>{{ session.loaded ? '暂无推荐房间，可以输入房号加入。' : '还没有加载房间。' }}</p>
            <button type="button" class="link" :disabled="session.busy" @click="session.load(session.domain, session.page)">重新加载</button>
          </div>
          <TransitionGroup v-else name="ui-list" tag="div" class="room-grid">
            <button v-for="item in session.rooms" :key="session.domain + ':' + item.id" type="button" class="room-card"
                    :disabled="session.busy || session.loading" :title="'加入 ' + item.name" @click="session.join(item.id)">
              <ArtworkCover class="room-art" :src="item.cover" />
              <span class="room-info">
                <strong class="truncate">{{ item.name }}</strong>
                <span class="truncate muted">{{ item.host || '房号 ' + item.id }}<template v-if="item.count > 0"> · {{ item.count }} 人</template></span>
                <span v-if="item.song" class="truncate muted">{{ item.song }}</span>
              </span>
              <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m6 3 5 5-5 5"/></svg>
            </button>
          </TransitionGroup>
        </section>

        <section v-else key="room" class="room">
          <div class="now">
            <ArtworkCover class="now-art" :src="session.song?.img || room.cover" />
            <div class="track-info">
              <p class="eyebrow">{{ !session.song ? '等待歌曲' : session.localPaused ? '本地已暂停' : session.paused ? '房间已暂停' : '正在听' }}</p>
              <template v-if="session.song">
                <button type="button" class="song-name track-name truncate" @click="emit('search', session.song)">{{ songTitle(session.song) }}</button>
                <ArtistLinks class="muted" :song="session.song" compact @select="emit('navigate', 'artist', $event)" />
              </template>
            </div>
            <div class="inline">
              <button v-if="session.song" type="button" class="primary-btn" :disabled="session.busy" @click="session.togglePause()">{{ pauseLabel }}</button>
              <button type="button" class="action-btn" :disabled="session.syncing || session.busy" @click="session.refresh()">{{ session.syncing ? '同步中…' : '重新同步' }}</button>
            </div>
          </div>
          <div class="room-panels">
            <section>
              <nav class="tabs" aria-label="房间音乐">
                <button type="button" :aria-pressed="!showOrders" @click="showOrders = false">播放队列 {{ session.songs.length }}</button>
                <button v-if="canControl" type="button" :aria-pressed="showOrders" @click="showOrders = true">点歌申请 {{ session.orders.length }}</button>
              </nav>
              <p v-if="!tracks.length" class="placeholder">{{ showOrders ? '暂无点歌申请' : '房间队列暂无歌曲' }}</p>
              <TransitionGroup v-else :key="showOrders" name="ui-list" tag="ol" class="scroll">
                <li v-for="(song, index) in tracks" :key="songId(song) + ':' + index" class="track" :class="{ current: !showOrders && songId(session.song) === songId(song) }">
                  <span class="muted">{{ String(index + 1).padStart(2, '0') }}</span>
                  <div class="track-info">
                    <div class="title-line">
                      <SongTitle v-if="canControl && !showOrders" :song="song" class="song-name track-name truncate" @search="emit('search', $event)"
                                 @play="!session.busy && session.switchSong(song)">{{ songTitle(song) }}</SongTitle>
                      <button v-else type="button" class="song-name track-name truncate" @click="emit('search', song)">{{ songTitle(song) }}</button>
                      <SongBadges :song="song" />
                    </div>
                    <ArtistLinks class="muted" :song="song" compact @select="emit('navigate', 'artist', $event)" />
                    <span v-if="showOrders && song.orderUserName" class="muted truncate">{{ song.orderUserName }} 点播</span>
                  </div>
                  <template v-if="canControl && showOrders">
                    <button type="button" class="link" :disabled="session.busy" @click="session.accept(song)">接受</button>
                    <button type="button" class="link secondary" :disabled="session.busy" @click="session.reject(song)">忽略</button>
                  </template>
                  <button v-else-if="canControl && songId(session.song) !== songId(song)" type="button" class="link" :disabled="session.busy" @click="session.switchSong(song)">切到这首</button>
                </li>
              </TransitionGroup>
            </section>
            <section>
              <nav class="tabs" aria-label="房间互动">
                <button type="button" :aria-pressed="!showPeople" @click="showPeople = false">聊天</button>
                <button type="button" :aria-pressed="showPeople" @click="showPeople = true">听众 {{ session.members.length }}</button>
              </nav>
              <template v-if="showPeople">
                <p v-if="!session.members.length" class="placeholder">暂无听众信息</p>
                <TransitionGroup v-else tag="ul" name="ui-list" class="scroll">
                  <li v-for="person in session.members" :key="person.id" class="person">
                    <ArtworkCover class="avatar" :src="person.avatar" :mark="person.name?.slice(0, 1)" />
                    <span class="truncate">{{ person.name }}</span>
                  </li>
                </TransitionGroup>
              </template>
              <template v-else>
                <div ref="chat" class="messages scroll" role="log" aria-label="聊天记录">
                  <p v-if="!session.messages.length" class="placeholder">还没有消息</p>
                  <TransitionGroup name="ui-list">
                    <p v-for="message in session.messages" :key="message.id" :class="{ mine: message.mine }"><b>{{ message.name }}</b>{{ message.text }}</p>
                  </TransitionGroup>
                </div>
                <p v-if="room.allowChat === false" class="muted send">房间已关闭聊天</p>
                <form v-else class="inline send" @submit.prevent="sendMessage">
                  <input v-model="draft" aria-label="聊天消息" placeholder="和大家聊聊…" autocomplete="off">
                  <button type="submit" class="primary-btn" :disabled="session.sending || !draft.trim()">{{ session.sending ? '发送中…' : '发送' }}</button>
                </form>
              </template>
            </section>
          </div>
        </section>
      </Transition>
    </div>
  </div>
</template>

<style scoped src="./styles/ListPage.css"></style>
<style scoped src="./styles/ListenTogetherView.css"></style>
