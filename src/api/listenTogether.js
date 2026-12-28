import { apiClient } from './music.js'

const operations = {
  room: ['create', 'join', 'state', 'heartbeat', 'status', 'leave', 'dismiss', 'update_chat', 'check_minor'],
  music: ['history', 'list', 'detail', 'members', 'initialize', 'sync_player', 'playback_url', 'switch_song',
    'player_operation', 'playlist', 'recent_playlist', 'order_song', 'song_order_list', 'remove_song', 'music_add'],
  study: ['created_rooms', 'list', 'detail', 'members', 'configure', 'sync_player', 'playlist'],
  chat: ['history', 'send']
}
const mutations = new Set(['create', 'join', 'heartbeat', 'leave', 'dismiss', 'update_chat', 'initialize', 'switch_song',
  'player_operation', 'order_song', 'remove_song', 'music_add', 'configure', 'send'])
const roomErrors = {
  20002: '房间不存在或已解散',
  20003: '房间配置不完整，请稍后重试',
  20006: '当前账号已有众乐房，请先退出原房间',
  55004: '已达到创建房间上限',
  55006: '房间不存在或已解散'
}

let authorization = null
let generation = 0
let timestamp = 0

const failure = (code, message) => Object.assign(new Error(message), { code })
const cancelled = () => failure('ERR_CANCELED', '请求已取消或账号已变化')
const sameAccount = account => account.userId === localStorage.getItem('kugou_userid') &&
  account.token === localStorage.getItem('kugou_token')
const errorCode = payload => payload?.error_code ?? payload?.errcode ?? payload?.err_code ??
  payload?.data?.error_code ?? payload?.data?.errcode ?? payload?.data?.err_code

/** 退出或切换主账号时废弃在途扫码和房间响应。概念版凭证仅保存在本模块内存中。 */
export function clearTogetherLogin() {
  authorization = null
  generation++
}

function captureAccount() {
  if (authorization && !sameAccount(authorization.account)) clearTogetherLogin()
  const userId = localStorage.getItem('kugou_userid')
  const token = localStorage.getItem('kugou_token')
  if (!token || !/^[1-9]\d*$/.test(userId) || !Number.isSafeInteger(Number(userId))) {
    throw failure('LOGIN_REQUIRED', '请先登录酷狗账号')
  }
  return { userId, token, generation }
}

/** 仅传递可展示的固定文案与数字错误码，不将请求配置、聊天内容和响应正文带出接口层。 */
function requestError(payload, network = false) {
  const code = errorCode(payload) ?? payload?.code
  const businessCode = /^-?\d{1,8}$/.test(String(code)) ? Number(code) : undefined
  const auth = [51002, 20017, 20018].includes(businessCode) || code === 'UPSTREAM_AUTH_UNCONFIRMED'
  if (auth) return Object.assign(failure('TOGETHER_AUTH_REQUIRED', '一起听需要酷狗概念版登录，请用同一账号扫码授权'), { businessCode })
  if (network || ['UPSTREAM_TIMEOUT', 'UPSTREAM_NETWORK_ERROR', 'UPSTREAM_CONNECTION_RESET'].includes(code)) {
    return failure('TOGETHER_NETWORK', '暂时无法连接一起听，请检查网络后刷新')
  }
  const message = roomErrors[businessCode] ?? (code === 'UPSTREAM_RATE_LIMITED' ? '请求过于频繁，请稍后重试' :
    `一起听操作失败${businessCode ? `（${businessCode}）` : ''}，请刷新后重试`)
  return Object.assign(failure('TOGETHER_FAILED', message), { businessCode })
}

/** 复用音乐请求的发送前身份核对，显式凭证只放 JSON body。独立扫码令牌失效不得登出主账号。 */
async function post(route, body, account, signal) {
  const check = () => {
    if (signal?.aborted || generation !== account.generation || !sameAccount(account)) throw cancelled()
  }
  check()
  timestamp = Math.max(timestamp + 1, Date.now())
  let result
  try {
    result = await apiClient.post(route, { ...body, noCookie: true }, {
      signal, libraryIdentity: account, skipKugouAuth: true, withCredentials: false, params: { timestamp }
    })
  } catch (error) {
    check()
    if (error?.code === 'ERR_CANCELED') throw cancelled()
    if (error?.code === 'KUGOU_AUTH_EXPIRED') throw requestError({ error_code: 20017 })
    throw requestError(error?.response?.data, !error?.response)
  }
  check()
  return result
}

/** 对应内置 API 的四类房间接口。写入必须有明确业务回执，任何写操作都不自动重放。 */
export async function listenTogetherRequest(domain, operation, params = {}, { signal } = {}) {
  if (!Object.hasOwn(operations, domain) || !operations[domain].includes(operation)) {
    throw failure('TOGETHER_INVALID', '不支持的一起听操作')
  }
  const account = captureAccount()
  const token = authorization?.token ?? account.token
  const body = { ...params, operation, cookie: `token=${encodeURIComponent(token)};userid=${account.userId}` }
  for (const key of ['token', 'userid', 'body', 'toJSON']) delete body[key]
  const result = await post(`/listen/together/${domain}`, body, account, signal)
  const error = errorCode(result)
  const status = result?.status
  const code = result?.code
  if (!result || typeof result !== 'object' || result.success === false ||
    (status != null && ![1, '1', 200, '200'].includes(status)) || (error != null && ![0, '0'].includes(error)) ||
    (code != null && ![0, '0', 1, '1', 200, '200'].includes(code))) throw requestError(result)
  if (mutations.has(operation) && status == null && error == null && code == null && result.success !== true) {
    throw failure('TOGETHER_UNKNOWN', '服务未确认一起听操作，请先刷新查看结果')
  }
  return Object.hasOwn(result, 'data') ? result.data : result
}

/** 用原有扫码接口获取概念版登录，二维码密钥和扫码回包不传给组件。只接受当前主账号。 */
export async function startTogetherLogin({ signal } = {}) {
  const account = captureAccount()
  const request = async (action, params) => {
    const response = await post(`/login/qr/${action}`, { ...params, platform: 'lite' }, account, signal)
    if (Number(errorCode(response) ?? 0) !== 0 || (response?.data != null && Number(response.status) === 0)) {
      throw requestError(response)
    }
    return response
  }
  const invalid = () => failure('TOGETHER_FAILED', '授权二维码无效，请重新生成')
  const answer = await request('key')
  const key = answer?.data?.qrcode ?? answer?.qrcode ?? answer?.data?.key ?? answer?.key
  if (typeof key !== 'string' || !key) throw invalid()
  const qr = await request('create', { key, qrimg: true })
  const image = qr?.data?.base64
  if (typeof image !== 'string' || !image.startsWith('data:image/png;base64,')) throw invalid()
  return {
    image,
    async poll() {
      const response = await request('check', { key })
      const data = response?.data ?? response
      switch (Number(data?.status)) {
        case 0: return 'expired'
        case 1: return 'waiting'
        case 2: return 'scanned'
        case 4:
          if (String(data.userid) !== account.userId) {
            throw failure('TOGETHER_ACCOUNT_MISMATCH', '扫码账号和当前酷狗账号不一致，请换用同一账号')
          }
          if (typeof data.token !== 'string' || !data.token.trim() || data.token === '0') throw invalid()
          if (signal?.aborted || generation !== account.generation || !sameAccount(account)) throw cancelled()
          authorization = { account, token: data.token }
          generation++
          return 'authorized'
        default: throw invalid()
      }
    }
  }
}
