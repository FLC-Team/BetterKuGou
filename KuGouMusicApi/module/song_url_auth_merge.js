const songAuth = require('./song_auth');
const songAuthURL = require('./song_url_auth');

// 获取音乐urls
// quality 支持 魔法音乐
// piano 钢琴
// acappella 人声 伴奏 分离
// subwoofer 乐器
// ancient 尤克里里
// dj dj
module.exports = async (params, useAxios) => {
  const hash = (params?.hash || '').toLowerCase();
  const album_audio_id = Number(params.album_audio_id ?? 0);

  const cookie = params?.cookie || {};
  const authorization = params.auth || cookie.auth || '';

  // 授权失败直接交给会话判定，不能继续向取址接口发送请求。
  const authData = await songAuth({ hash, album_audio_id, auth: authorization, cookie }, useAxios);
  const { auth, open_time } = authData.body?.data || {};
  if (!auth && !open_time) {
    if (authData.body?.errcode || authData.body?.error_code) return authData;
    throw { status: 500, body: { error: '获取 auth 和 open_time 失败', status: 0 }, cookie: [] };
  }
  return songAuthURL({ ...params, auth, open_time, hash, album_audio_id, cookie }, useAxios);
};
