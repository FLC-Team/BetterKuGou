import { reactive } from 'vue'
import { clearTogetherLogin, listenTogetherRequest } from '../api/listenTogether.js'
import { logger } from '../utils/logger.js'
import {
  findGroupId, matchRoomSong, roomAudio, roomId, roomInfo, roomList, roomMember,
  roomMessages, roomPlayback, roomSong, roomSongs
} from '../utils/listenTogether.js'

const biz = domain => domain === 'study' ? '1000' : '1009'
const modes = ['loop', 'single', 'shuffle']
const closed = error => [20002, 55006].includes(error?.businessCode)
const invalid = message => Object.assign(new Error(message), { code: 'TOGETHER_INVALID' })
const cancelled = () => Object.assign(new Error('房间已切换'), { code: 'ERR_CANCELED' })
const idle = () => ({
  room: null, song: null, songs: [], members: [], messages: [], orders: [], mode: 'loop',
  busy: false, sending: false, connected: false, syncing: false, paused: false, localPaused: false
})
const lobby = () => ({
  domain: 'music', existingId: '', rooms: [], page: 1, loading: false, loaded: false, hasMore: false
})

/** One account-scoped session outlives the view. Only the existing player owns media and output devices. */
export function createListenTogether({ user, player, notify, enter, exit, copy, request = listenTogetherRequest }) {
  const state = reactive({ ...lobby(), ...idle() })
  let scope = null
  let browsing = null
  let pending = null

  function report(error) {
    if (error?.code === 'ERR_CANCELED') return
    const safe = error?.code?.startsWith?.('TOGETHER_') || error?.code === 'LOGIN_REQUIRED'
    notify(safe ? error.message : '一起听暂时不可用，请稍后重试', 'error')
    logger.warn('ListenTogether', '房间请求未完成', { code: safe ? error.code : 'UNEXPECTED', businessCode: error?.businessCode })
  }

  /** A lost account or a dissolved room invalidates every outstanding read before local playback is restored. */
  function release() {
    const session = scope
    scope = null
    if (!session) return
    session.controller.abort()
    for (const timer of session.timers.values()) clearTimeout(timer)
    Object.assign(state, idle(), { existingId: '' })
    exit()
  }

  function reset() {
    browsing?.abort()
    pending?.abort()
    browsing = pending = null
    release()
    clearTogetherLogin()
    Object.assign(state, lobby(), idle())
  }

  function failed(error, session) {
    if (session !== scope || error?.code === 'ERR_CANCELED') return
    if (closed(error) || error?.code === 'TOGETHER_AUTH_REQUIRED' || error?.code === 'LOGIN_REQUIRED') release()
    report(error)
  }

  const current = session => session && scope === session && !session.controller.signal.aborted
  async function call(session, domain, operation, params = {}) {
    if (!current(session)) throw cancelled()
    const response = await request(domain, operation, { ...session.params, ...params }, { signal: session.controller.signal })
    if (!current(session)) throw cancelled()
    return response
  }

  /** Keep existing rooms visible on a failed refresh, but never under another domain's heading. */
  async function load(domain = state.domain, page = 1) {
    if (scope || pending || !['study', 'music'].includes(domain)) return false
    browsing?.abort()
    const controller = browsing = new AbortController()
    if (domain !== state.domain) Object.assign(state, lobby(), { domain })
    state.loading = true
    try {
      const data = await request(domain, 'list', { page, pagesize: 20 }, controller)
      if (controller !== browsing) return false
      const rows = roomList(data, ['rooms', 'room_list'])
      if (!rows) throw invalid('没有收到有效的房间列表，请刷新')
      const rooms = rows.map(row => roomInfo(row, domain, user()?.userid)).filter(room => room.id)
      Object.assign(state, { rooms, page, loaded: true, hasMore: data.is_end != null
        ? Number(data.is_end) === 0 : data.total != null ? page * 20 < Number(data.total) : rows.length >= 20 })
      return true
    } catch (error) {
      if (controller === browsing) report(error)
      return false
    } finally {
      if (controller === browsing) { browsing = null; state.loading = false }
    }
  }

  /** Probe the account's current group without joining it or changing another device's session. */
  async function status(domain, controller) {
    try {
      const result = await request('room', 'status', { biz: biz(domain), room_id: '' }, controller)
      if (pending !== controller) throw cancelled()
      return { id: Number(result?.room_state) === 0 ? '' : findGroupId(result),
        owner: Number(result?.is_owner) === 1, interval: result?.heartbeat_interval }
    } catch (error) {
      if (pending !== controller || error.code === 'ERR_CANCELED' || error.code === 'TOGETHER_AUTH_REQUIRED') throw error
      // A missing session may be reported as a business failure. The join/create result remains authoritative.
      logger.trace('ListenTogether', '未取得已有房间', { code: error.businessCode })
      return { id: '' }
    }
  }

  /** Initialize only the selected song. A failed second step may only dismiss the group created by this call. */
  async function open(id, creation) {
    if (pending || scope) return false
    const domain = creation ? 'music' : state.domain
    if (!creation && !roomId(id)) { notify('请输入有效的房号', 'warning'); return false }
    browsing?.abort()
    browsing = null
    const controller = pending = new AbortController()
    Object.assign(state, { busy: true, loading: false, existingId: '' })
    const action = async (method, params) => {
      if (pending !== controller) throw cancelled()
      const result = await request('room', method, { biz: biz(domain), ...params }, controller)
      if (pending !== controller) throw cancelled()
      return result
    }
    try {
      const existing = await status(domain, controller)
      if (pending !== controller) return false
      if (existing.id && existing.id !== id) {
        if (domain !== state.domain) Object.assign(state, lobby(), { domain })
        state.existingId = existing.id
        throw invalid('账号已有一起听会话，请先回到房间并离开')
      }
      let interval = existing.interval
      let version = ''
      if (creation) {
        const created = await action('create', { introduction: creation.name, room_privacy: 2, capacity: 5 })
        id = findGroupId(created)
        if (!id) throw invalid('酷狗未返回房号，请刷新后检查已有房间')
        interval = created?.heartbeat_interval
        const audio = roomAudio(creation.song)
        try {
          const initialized = await request('music', 'initialize', { room_id: id, sendall: 1, audios: [audio],
            progress_info: { hash: audio.hash, album_audio_id: audio.mixsongid, progress: 0, pause: 1, play_mode: '1' }
          }, controller)
          version = String(initialized?.list_version ?? '')
        } catch (error) {
          if (controller !== pending) return false
          try { await action('dismiss', { room_id: id }) }
          catch (cleanupError) {
            if (controller === pending && !closed(cleanupError)) {
              state.existingId = id
              throw invalid('房间初始化失败，未能确认解散结果，请回到房间检查')
            }
          }
          throw error
        }
      } else if (!existing.id) {
        const joined = await action('join', { room_id: id })
        interval = joined?.heartbeat_interval
      }
      if (pending !== controller) return false
      const base = domain === state.domain ? state.rooms.find(item => item.id === id) : null
      const room = roomInfo({}, domain, user()?.userid, { ...base, id,
        name: creation?.name || base?.name, owner: Boolean(creation || (existing.id && existing.owner) || base?.owner),
        host: creation ? '我' : base?.host })
      enter()
      const session = scope = {
        domain, controller, params: { room_id: id, biz: biz(domain) }, timers: new Map(),
        version, clock: null, revision: 0, commands: Promise.resolve(), queued: 0, failures: 0,
        details: 0, orders: 0, messages: 0
      }
      if (domain !== state.domain) Object.assign(state, lobby(), { domain })
      Object.assign(state, idle(), { room })
      if (creation) {
        const song = roomSong({ ...creation.song, ...roomAudio(creation.song) })
        state.songs = [song]
        applyClock(session, song, { at: Date.now(), position: 0, paused: false, mode: 1 })
      }
      startPolling(session, Number(interval))
      return true
    } catch (error) {
      if (pending === controller && error.businessCode === 20006) {
        const active = await status(domain, controller).catch(() => null)
        if (pending === controller && active?.id) {
          if (domain !== state.domain) Object.assign(state, lobby(), { domain })
          state.existingId = active.id
        }
      }
      if (pending === controller) report(error)
      return false
    } finally {
      if (pending === controller) { pending = null; state.busy = false }
    }
  }

  function create(name, song) {
    if (!name?.trim() || !roomAudio(song)) { notify('请填写房间名并选择一首酷狗曲库歌曲', 'warning'); return false }
    return open('', { name: name.trim(), song })
  }

  /** Each loop waits for its own request. Chat and member latency cannot delay heartbeats or playback. */
  function startPolling(session, interval) {
    function loop(key, delay, task, immediate = true) {
      const tick = async () => {
        if (!current(session)) return
        try { await task() }
        catch (error) {
          if (!current(session)) return
          if (closed(error) || error.code === 'TOGETHER_AUTH_REQUIRED') failed(error, session)
          else logger.trace('ListenTogether', '房间后台更新未完成', { key, code: error.code })
        }
        if (current(session)) schedule()
      }
      const schedule = () => session.timers.set(key, setTimeout(tick, delay()))
      if (immediate) void tick()
      else schedule()
    }
    loop('heartbeat', () => (interval > 0 ? Math.min(55, Math.max(2, interval * 0.85)) : 55) * 1000, async () => {
      const result = await call(session, 'room', 'heartbeat')
      if (result?.room_state != null && Number(result.room_state) === 0) throw Object.assign(invalid('房间已结束'), { businessCode: 55006 })
    }, false)
    loop('player', () => Math.min(30000, 3000 * 2 ** session.failures), () => synchronize(session))
    loop('chat', () => 5000, () => messages(session))
    loop('members', () => 15000, () => details(session))
  }

  async function messages(session) {
    const revision = ++session.messages
    const data = await call(session, 'chat', 'history', { pagesize: 50 })
    if (revision === session.messages) state.messages = roomMessages(data, user()?.userid)
  }

  async function orders(session) {
    if (!state.room?.owner) return
    const revision = ++session.orders
    const data = await call(session, 'music', 'song_order_list')
    if (revision !== session.orders) return
    state.orders = (roomList(data) || []).flatMap(row => {
      const member = roomMember(row?.user_info)
      const song = roomSong(row?.song_info)
      return song && member.id ? [{ ...song, orderUserId: member.id, orderUserName: member.name }] : []
    })
  }

  async function details(session) {
    const revision = ++session.details
    const results = await Promise.allSettled([call(session, session.domain, 'detail'), call(session, session.domain, 'members')])
    if (!current(session) || revision !== session.details) return
    const [info, members] = results
    if (info.status === 'fulfilled') {
      const data = info.value
      if (Number(data?.room_status) === 0) throw Object.assign(invalid('房间已结束'), { businessCode: 55006 })
      const room = roomInfo(data, session.domain, user()?.userid, state.room)
      if (room.owner !== state.room.owner) {
        session.loaded = false
        session.orders++
        state.orders = []
        state.localPaused = false
      }
      Object.assign(state.room, room)
    }
    if (members.status === 'fulfilled') {
      const rows = roomList(members.value, ['members', 'member_list', 'user_list'])
      if (rows) state.members = rows.map(roomMember).filter(item => item.id)
    }
    await orders(session)
    for (const result of results) if (result.status === 'rejected') throw result.reason
  }

  /** Guests use the recent queue. Owners use the API's 50-track cursor without advancing on repeated pages. */
  async function playlist(session) {
    if (session.domain === 'music' && !state.room.owner) {
      try {
        const recent = roomSongs(await call(session, 'music', 'recent_playlist'))
        if (recent.length) return recent
      } catch (error) {
        if (error.code !== 'TOGETHER_FAILED' || closed(error)) throw error
      }
    }
    const songs = new Map()
    let audio
    do {
      const data = await call(session, session.domain, 'playlist', { pagesize: 50, audio })
      const rows = roomSongs(data)
      const previous = songs.size
      for (const song of rows) songs.set(song.hash, song)
      if (session.domain !== 'music' || songs.size === previous || !(Number(data?.quantity) > songs.size)) break
      const last = rows.at(-1)
      audio = { hash: last.roomHash, mixsongid: last.roomMixId }
    } while (audio)
    return [...songs.values()]
  }

  /** Project a server clock onto the local player, including time spent preparing a new source. */
  function playbackState() {
    const clock = scope?.clock
    if (!clock || !state.song) return null
    return {
      songHash: state.song.hash, isPlaying: !state.localPaused && !clock.paused,
      currentTime: clock.position == null ? null : clock.position + (clock.paused ? 0 : Math.max(0, Date.now() - clock.at) / 1000)
    }
  }

  function applyClock(session, song, clock, force = false) {
    session.clock = clock
    state.paused = clock.paused
    if (modes[clock.mode - 1]) state.mode = modes[clock.mode - 1]
    if (song.hash !== state.song?.hash || (!state.song?.name && song.name)) state.song = song
    const target = player()
    if (target?.together) target.followRoom(playbackState(), force)
  }

  /** Ignore a slow poll if a host command, another room or an account change superseded it. */
  async function synchronize(session, force = false) {
    if (!current(session) || state.syncing || session.queued) return false
    const revision = session.revision
    state.syncing = true
    try {
      const data = await call(session, session.domain, 'sync_player')
      const clock = roomPlayback(data)
      if (!clock) throw invalid('房间尚未返回当前曲目，请稍后重新同步')
      if (session.revision !== revision || (!force && session.loaded && clock.at < session.clock?.at - 1000)) return false
      if (force || !session.loaded || (clock.version && clock.version !== session.version) ||
          !matchRoomSong(state.songs, clock.hash, clock.id)) {
        const songs = await playlist(session).catch(error => {
          if (closed(error) || error.code !== 'TOGETHER_FAILED') throw error
          logger.trace('ListenTogether', '房间队列暂不可用，尝试同步窗口', { code: error.businessCode })
          return []
        })
        if (!current(session) || revision !== session.revision) return false
        session.loaded = songs.length > 0
        if (session.loaded) {
          state.songs = songs
          if (clock.version) session.version = clock.version
        }
      }
      let song = matchRoomSong(state.songs, clock.hash, clock.id)
      if (!song) {
        song = matchRoomSong(roomSongs(data), clock.hash, clock.id) ||
          roomSong({ hash: clock.hash, album_audio_id: clock.id })
        if (!song) throw invalid('暂时无法识别房间歌曲，请重新同步')
        state.songs = [...state.songs, song]
      }
      applyClock(session, song, clock, force)
      state.connected = true
      session.failures = 0
      return true
    } catch (error) {
      if (current(session) && revision === session.revision) {
        state.connected = false
        if (++session.failures === 1 || force || closed(error) || error.code === 'TOGETHER_AUTH_REQUIRED') failed(error, session)
      }
      return false
    } finally {
      if (current(session)) state.syncing = false
    }
  }

  async function refresh() {
    const session = scope
    if (!session) return load()
    const [sync, ...others] = await Promise.allSettled([synchronize(session, true), details(session), messages(session)])
    if (!current(session)) return false
    const failure = others.find(task => task.status === 'rejected')
    if (failure) failed(failure.reason, session)
    return sync.value && !failure
  }

  /** The server acknowledges host actions in order. No reflected media event is published back. */
  function command(operation, build, commit) {
    const session = scope
    if (!session || !state.room.owner || session.leaving) return Promise.resolve(false)
    session.revision++
    session.queued++
    const task = session.commands.then(async () => {
      if (!current(session) || session.leaving || !state.room.owner) return false
      const result = await call(session, 'music', operation, build(session))
      if (session.leaving || !state.room.owner) return false
      if (result?.list_version) session.version = String(result.list_version)
      commit(session)
      return true
    }).catch(error => {
      failed(error, session)
      return false
    }).finally(() => {
      if (--session.queued === 0) {
        session.nextPaused = undefined
        session.nextSong = null
      }
    })
    session.commands = task
    return task
  }

  function control(data, change) {
    return command('player_operation', () => data, session => {
      if (state.song) applyClock(session, state.song, {
        ...session.clock, position: playbackState().currentTime, at: Date.now(), ...change
      }, true)
    })
  }

  function setPlaying(playing) {
    if (!scope || !state.song) return false
    if (state.room.owner) {
      scope.nextPaused = !playing
      return control({ action: 3, pause: playing ? 1 : 2 }, { paused: !playing })
    }
    state.localPaused = !playing
    if (playing && state.paused) notify('房主已暂停播放，恢复后会自动跟听')
    player()?.followRoom(playbackState(), true)
    return true
  }

  function onlyHost() {
    notify('当前正在跟听，只有众乐房房主可以控制房间播放', 'info')
    return false
  }

  function switchSong(song, automatic = false) {
    if (!scope || !state.room.owner) return automatic ? false : onlyHost()
    const audio = roomAudio(song)
    if (!audio || !state.songs.includes(song)) return false
    scope.nextSong = song
    scope.nextPaused = false
    return command('switch_song', session => ({ ...audio, list_version: session.version, act_type: 1, is_auto: automatic ? 1 : 0 }),
      session => applyClock(session, song, { ...session.clock, position: 0, paused: false, at: Date.now() }, true))
  }

  function advance(direction, automatic = false) {
    if (!state.room?.owner) return automatic ? false : onlyHost()
    const { songs, song, mode } = state
    if (!songs.length || !song) return false
    if (automatic && scope.nextSong) return false
    const index = songs.findIndex(item => (scope.nextSong || song).hash === item.hash)
    const step = automatic && mode === 'single' ? 0 :
      mode === 'shuffle' && songs.length > 1 ? 1 + Math.floor(Math.random() * (songs.length - 1)) : direction
    return switchSong(songs[(index + step + songs.length) % songs.length], automatic)
  }

  async function order(song, decision) {
    const session = scope
    if (state.busy || session?.domain !== 'music') return false
    const audio = roomAudio(song)
    if (!audio) { notify('这首歌缺少酷狗曲库标识，无法点歌', 'warning'); return false }
    const owner = state.room.owner
    if (decision && (!owner || !state.orders.includes(song) || !song.orderUserId)) return false
    state.busy = true
    try {
      if (!owner) await call(session, 'music', 'order_song', audio)
      else if (decision === 'reject') await call(session, 'music', 'remove_song', { ...audio, order_userid: song.orderUserId })
      else {
        const ok = await command('music_add', active => {
          const now = playbackState()
          return { audios: [audio], action: decision ? 4 : 1, sendall: 1, list_version: active.version,
            ...(decision ? { order_userid: song.orderUserId, source: 1 } : {}),
            ...(now ? { progress_info: { hash: now.songHash, album_audio_id: state.song.album_audio_id,
              progress: Math.floor(now.currentTime || 0), pause: state.paused ? 2 : 1, play_mode: String(modes.indexOf(state.mode) + 1) } } : {}) }
        }, active => { active.loaded = false })
        if (!ok || !current(session)) return false
      }
      notify(!owner ? '点歌申请已发送' : decision === 'reject' ? '已忽略点歌申请' : '已添加到房间队列', 'success')
      if (decision) {
        session.orders++
        state.orders = state.orders.filter(item => item.hash !== song.hash || item.orderUserId !== song.orderUserId)
      }
      if (owner && decision !== 'reject') await synchronize(session, true)
      return true
    } catch (error) { failed(error, session); return false }
    finally { if (current(session)) state.busy = false }
  }

  async function send(text) {
    const session = scope
    if (!session || !text?.trim() || !state.room.allowChat || state.sending || session.leaving) return false
    state.sending = true
    try {
      const member = state.members.find(person => person.id === String(user()?.userid))
      await call(session, 'chat', 'send', { message: text.trim(), nickname: member?.name || '', img: member?.avatar || '' })
      // Do not encourage duplicate sends when only the subsequent history read failed.
      await messages(session).catch(error => failed(error, session))
      return true
    } catch (error) { failed(error, session); return false }
    finally { if (current(session)) state.sending = false }
  }

  async function leave(dismiss = false) {
    const session = scope
    if (!session || state.busy || (dismiss && !state.room.owner)) return false
    session.leaving = state.busy = true
    try {
      await call(session, 'room', dismiss ? 'dismiss' : 'leave')
      release()
      notify(dismiss ? '房间已解散' : '已离开房间', 'success')
      return true
    } catch (error) {
      if (!current(session)) return false
      if (!dismiss && error.code === 'TOGETHER_NETWORK') {
        release()
        notify('已停止跟听，网络中断，酷狗尚未确认离房', 'warning')
        return true
      }
      failed(error, session)
      return false
    } finally { if (current(session)) session.leaving = state.busy = false }
  }

  return Object.assign(state, {
    load, join: value => open(roomId(value)), create, leave, reset, refresh, send, order, switchSong, advance,
    playbackState, setPlaying, togglePause: () => setPlaying(state.room?.owner ? scope.nextPaused ?? state.paused : state.localPaused),
    canOrder: song => Boolean(roomAudio(song)), accept: song => order(song, 'accept'), reject: song => order(song, 'reject'),
    seek: time => state.room?.owner ? control({ action: 2, progress: Math.floor(time) }, { position: time }) : onlyHost(),
    setMode: mode => state.room?.owner && modes.includes(mode)
      ? control({ action: 1, play_mode: modes.indexOf(mode) + 1 }, { mode: modes.indexOf(mode) + 1 }) : onlyHost(),
    async copyId() {
      if (!state.room) return false
      try { await copy(state.room.id); notify('已复制房号', 'success'); return true }
      catch { notify('复制房号失败，请重试', 'error'); return false }
    }
  })
}
