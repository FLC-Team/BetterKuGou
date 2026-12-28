import { normalizeLibrarySong } from './libraryMetadata.js'

const firstText = (...values) => values.map(value =>
  typeof value === 'string' || typeof value === 'number' ? String(value).trim() : ''
).find(Boolean) || ''

// Some group responses embed the message or room information as JSON strings.
function unpack(value) {
  if (typeof value !== 'string' || !/^[\s]*[\[{]/.test(value)) return value
  try { return JSON.parse(value) } catch { return null } // Malformed optional fields are not display text.
}

function record(value) {
  const item = unpack(value)
  return item && typeof item === 'object' && !Array.isArray(item) ? item : {}
}

/** Read only named collections, so a list of listeners never becomes a playlist. */
export function roomList(payload, keys = [], depth = 0) {
  const data = unpack(payload)
  if (Array.isArray(data)) return data
  if (!data || typeof data !== 'object' || depth >= 4) return null
  for (const key of [...keys, 'list', 'items', 'data', 'info', 'room_info', 'member_info']) {
    if (data[key] == null) continue
    const items = roomList(data[key], keys, depth + 1)
    if (items) return items
  }
  return null
}

/** Room IDs are often 19-digit strings. Never round them or infer them from timestamps. */
export function roomId(value) {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) return ''
  const id = firstText(value)
  return /^[a-zA-Z0-9_-]{1,64}$/.test(id) && id !== '0' ? id : ''
}

export function findGroupId(payload, depth = 0) {
  if (depth > 4) return ''
  const data = unpack(payload)
  if (!data || typeof data !== 'object') return depth ? '' : roomId(data)
  const id = roomId(data.groupid ?? data.group_id ?? data.roomid ?? data.room_id)
  if (id) return id
  for (const value of Object.values(data)) {
    if (!value || typeof value !== 'object') continue
    const nested = findGroupId(value, depth + 1)
    if (nested) return nested
  }
  return ''
}

function imageUrl(...values) {
  const url = firstText(...values)
  return /^https?:\/\//i.test(url) ? url.replace(/^http:/i, 'https:').replace('{size}', '240') : ''
}

export function roomInfo(payload, domain, userId, base = {}) {
  const data = { ...record(payload?.extra_room_info), ...record(payload?.room_info), ...record(payload?.base_info), ...record(payload) }
  const user = { ...record(data.user_info), ...record(data.owner_info) }
  const song = record(data.song_info ?? data.current_audio)
  const ownerId = firstText(user.userid, user.uid, data.owner_id, data.owner_uid, data.userid)
  const host = firstText(user.nick_name, user.nickname, data.nick_name, data.nickname, data.owner_name, base.host)
  const chat = record(data.switch).chat
  return {
    id: roomId(data.roomid ?? data.room_id ?? data.groupid ?? data.id) || base.id || '',
    domain,
    name: firstText(data.room_theme, data.room_name, data.introduction, data.name, base.name) ||
      (domain === 'study' ? '自习室' : host ? host + '的众乐房' : '众乐房'),
    host,
    owner: domain === 'music' && (ownerId ? ownerId === String(userId) : Boolean(base.owner)),
    allowChat: chat != null ? Number(chat) === 1 : data.allow_chat != null ? Number(data.allow_chat) === 1 : base.allowChat !== false,
    count: Number(data.online_user_count ?? data.member_count ?? data.online_count ?? data.member_num ?? base.count) || 0,
    cover: imageUrl(data.room_bg, record(data.room_bg_content).bg_img, data.cover, user.user_pic, data.user_pic, base.cover),
    song: firstText(song.song_name, song.songname, song.audio_name, data.songname, base.song)
  }
}

export function roomMember(item) {
  const user = { ...record(item), ...record(item?.user_info), ...record(item?.member_info) }
  return {
    id: firstText(user.userid, user.user_id, user.uid, user.id),
    name: firstText(user.nick_name, user.nickname, user.username, user.user_name, user.name) || '听众',
    avatar: imageUrl(user.user_pic, user.avatar, user.headimg, user.img, user.pic)
  }
}

/** Render only ordinary chat messages. Group control packets are not user-authored chat. */
export function roomMessages(payload, userId) {
  const messages = new Map()
  for (const raw of roomList(payload, ['messages', 'msg_list', 'msgs']) || []) {
    const row = record(raw)
    const message = record(row.message ?? row.content ?? row.msg ?? row)
    const text = firstText(message.alert, message.text, message.content, message.message)
    if (Number(message.msgtype ?? message.msg_type ?? row.msgtype) !== 801 || !text) continue
    const member = roomMember({ ...row, ...message })
    const timestamp = Number(row.addtime ?? row.timestamp ?? row.time) || 0
    const time = timestamp < 1e10 ? timestamp * 1000 : timestamp
    const id = firstText(row.msgid, row.msg_id, row.id) || [member.id, time, text].join('-')
    messages.set(id, { id, time, name: member.name, text, mine: member.id === String(userId) })
  }
  return [...messages.values()].sort((a, b) => a.time - b.time)
}

/** Send just catalog identifiers. Local paths, cloud files and playback URLs never enter a room. */
export function roomAudio(song) {
  if (!song || song.source === 'cloud' || song.source === 'local') return null
  const hash = firstText(song.hash, song.Hash, song.FileHash)
  const mixsongid = firstText(song.album_audio_id, song.mixsongid, song.MixSongID, song.mixSongId)
  return /^[a-f0-9]{32}$/i.test(hash) && /^[1-9]\d*$/.test(mixsongid) ? { hash, mixsongid } : null
}

/** Project the catalog fields into the existing player model, keeping the room cursor separate. */
export function roomSong(raw) {
  const row = record(raw)
  const data = { ...record(row.audio), ...record(row.audio_info), ...record(row.song_info), ...record(row.base), ...row }
  const album = record(data.album_info)
  const hash = firstText(data.hash, data.file_hash, data.audio_hash, data.genting_hash).toLowerCase()
  if (!/^[a-f0-9]{32}$/.test(hash)) return null
  const song = normalizeLibrarySong({
    hash,
    name: firstText(data.song_name, data.songname, data.ori_audio_name, data.audio_name, data.title, data.name, data.filename),
    singername: firstText(data.singername, data.singer_name, data.author_name, data.author),
    authors: Array.isArray(data.authors) ? data.authors.map(artist => ({
      name: firstText(artist?.author_name, artist?.name, artist), id: firstText(artist?.author_id, artist?.id)
    })) : [],
    album_audio_id: firstText(data.album_audio_id, data.mixsongid, data.mixSongId, data.mix_song_id, data.genting_album_audio_id),
    album_id: firstText(data.album_id, album.album_id),
    album_name: firstText(data.album_name, album.album_name),
    cover: imageUrl(data.sizable_cover, album.sizable_cover, album.cover, data.img, data.cover),
    timelen: data.timelength ?? data.timelen,
    duration: data.duration,
    privilege: data.privilege
  })
  return {
    ...song, author: song.singername, img: song.cover,
    roomHash: firstText(data.genting_hash, data.original_hash, hash).toLowerCase(),
    roomMixId: firstText(data.genting_album_audio_id, data.original_album_audio_id, song.album_audio_id)
  }
}

export function roomSongs(data) {
  return (roomList(data, ['songs_info', 'songs', 'audios', 'playlist', 'song_info', 'audio_list', 'music_list']) || [])
    .map(roomSong).filter(Boolean)
}

/** Prefer exact catalog/room hashes, then the mix ID when the room uses another encoding. */
export function matchRoomSong(songs, hash, id) {
  return songs.find(song => song.hash === hash || song.roomHash === hash) ||
    (id && id !== '0' && songs.find(song => String(song.album_audio_id) === id || song.roomMixId === id)) || null
}

/** sync_player contains a window around the current track. progress_info selects the actual one. */
export function roomPlayback(payload, now = Date.now()) {
  const data = { ...record(payload), ...record(payload?.data), ...record(payload?.player), ...record(payload?.play_info) }
  const info = { ...data, ...record(data.current_audio), ...record(data.audio), ...record(data.progress_info) }
  const hash = firstText(info.cur_song, info.hash, info.file_hash).toLowerCase()
  const id = firstText(info.album_audio_id, info.mixsongid, info.mix_song_id)
  if (!/^[a-f0-9]{32}$/.test(hash) && !/^[1-9]\d*$/.test(id)) return null
  const timestamp = Number(info.timestamp ?? info.server_time)
  const time = timestamp < 1e10 ? timestamp * 1000 : timestamp
  const seconds = Number(info.progress ?? info.current_time ?? info.position)
  return {
    hash, id, version: firstText(info.list_version), mode: Number(info.play_mode),
    paused: info.pause != null ? Number(info.pause) === 2 : Number(info.is_playing) === 0,
    position: Number.isFinite(seconds) ? Math.max(0, seconds) : null,
    at: Math.abs(now - time) <= 60000 ? time : now
  }
}
