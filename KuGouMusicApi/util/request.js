/**
 * @fileoverview 酷狗音乐 API HTTP 请求封装
 *
 * 本模块是所有 API 请求的底层发送函数，负责：
 * 1. 构建请求参数（注入默认设备标识、时间戳等）
 * 2. 根据加密类型生成请求签名（signature/sign）
 * 3. 配置请求头（User-Agent、设备信息、IP 等）
 * 4. 发送 HTTP 请求（通过 axios）
 * 5. 处理响应（解析 Cookie、SSA 验证码、错误处理）
 * 6. 在需要二次验证时自动生成模拟行为指纹（sid/edt）
 *
 * 所有 API 模块（module/ 目录）通过 `useAxios(config)` 调用本函数发送请求。
 *
 * @module request
 * @requires axios - HTTP 客户端
 * @requires ./helper - 签名函数
 * @requires ./util - 工具函数（parseCookieString）
 * @requires ./config.json - 平台配置
 * @requires ./runtime - 代理配置解析
 * @requires ./generate_simulate - 行为指纹模拟生成
 */

const axios = require('axios');
const CryptoJS = require('crypto-js');
const { signKey, signatureAndroidParams, signatureConceptAndroidParams, signatureRegisterParams, signatureWebParams } = require('./helper');
const { parseCookieString } = require('./util');
const { appid, clientver, liteAppid, liteClientver } = require('./config.json');
const { getProxyRequestOptions } = require('./runtime');
const { getDeviceCookies } = require('./device');
const { generateSimulate } = require('./generate_simulate');
const { cryptoMd5, rsaEncrypt2, publicLiteRasKey, publicRasKey } = require('./crypto');

const MAX_RETRY_AFTER_SECONDS = 120;
const PLAYBACK_RETRY_WINDOW_MS = 3000;
const UPSTREAM_TIMEOUT = { status: 504, code: 'UPSTREAM_TIMEOUT', message: '酷狗请求超时，请稍后重试' };
const UPSTREAM_CONNECTION_RESET = { status: 502, code: 'UPSTREAM_CONNECTION_RESET', message: '与酷狗服务的连接中断，请稍后重试' };
const UPSTREAM_NETWORK_ERROR = { status: 502, code: 'UPSTREAM_NETWORK_ERROR', message: '暂时无法连接酷狗服务，请稍后重试' };

/** Keep only a bounded Retry-After delay, whether the upstream sent seconds or an HTTP date. */
function getRetryAfterSeconds(value) {
  if (typeof value !== 'string') return undefined;
  const header = value.trim();
  if (/^\d+$/.test(header)) return String(Math.min(Number(header), MAX_RETRY_AFTER_SECONDS));
  if (!header.endsWith(' GMT')) return undefined;
  const delay = Math.ceil((Date.parse(header) - Date.now()) / 1000);
  if (!Number.isFinite(delay)) return undefined;
  return String(Math.min(Math.max(0, delay), MAX_RETRY_AFTER_SECONDS));
}

/** Only connection resets and timeouts before an HTTP response qualify for a playback retry. */
function getPlaybackConnectionFailure(error) {
  if (error?.response) return null;
  const code = error?.code || error?.cause?.code;
  if (code === 'ECONNRESET') return UPSTREAM_CONNECTION_RESET;
  if (code === 'ETIMEDOUT' || code === 'ECONNABORTED') return UPSTREAM_TIMEOUT;
  return null;
}

/** A quick connection failure gets one fresh socket on the same gateway and configured proxy. */
async function requestPlaybackSource(options) {
  const retryBefore = performance.now() + PLAYBACK_RETRY_WINDOW_MS;
  try {
    return await axios(options);
  } catch (error) {
    if (options.signal.aborted || performance.now() >= retryBefore || !getPlaybackConnectionFailure(error)) throw error;
    return axios({ ...options, httpAgent: options.httpAgent || false, httpsAgent: options.httpsAgent || false });
  }
}

// 酷狗云歌单服务（cloudlist）加密协议配置，区分标准版/概念版 lite
// appkey/apprsa 为客户端内置配置（listen.usersdkparam.appkey / .apprsa）
const CLOUDLIST_CONF = {
  lite: {
    appid: liteAppid,
    clientver: liteClientver,
    appkey: 'LnT6xpN3khm36zse0QzvmgTZ3waWdRSA',
    publicKey: publicLiteRasKey,
  },
  default: {
    appid,
    clientver,
    appkey: 'OIlwieks28dk2k092lksi2UIkp',
    publicKey: publicRasKey,
  },
};

/**
 * @typedef {Object} UseAxiosResponse
 * @description API 请求的统一响应格式
 * @property {number} status - HTTP 状态码（200=成功，502=失败）
 * @property {any} body - 响应体（JSON 对象或原始数据）
 * @property {string[]} cookie - 响应中的 Set-Cookie 数组（已格式化）
 * @property {Record<string, string>} [headers] - 响应头（如 ssa-code）
 */

/**
 * 创建并发送 API 请求
 *
 * 完整流程：
 * 1. 从 cookie 中提取设备标识（dfid、mid、uuid、token、userid）
 * 2. 构建默认请求参数（dfid、mid、uuid、appid、clientver、clienttime）
 * 3. 根据 encryptType 生成签名（signature）
 * 4. 配置请求头（User-Agent、设备信息、IP 透传）
 * 5. 配置代理（如果设置了 KUGOU_API_PROXY 环境变量）
 * 6. 发送请求并处理响应
 * 7. 如果需要二次验证（SSA），自动生成模拟行为指纹
 *
 * @param {Object} options - 请求配置
 * @param {'get'|'GET'|'post'|'POST'} options.method - HTTP 请求方法
 * @param {string} options.url - 请求路径（如 "/v1/search"）
 * @param {string} [options.baseURL] - 基础 URL（默认 "https://gateway.kugou.com"）
 * @param {Record<string, any>} [options.params] - URL 查询参数
 * @param {Record<string, any>} [options.data] - 请求体（POST 数据）
 * @param {Record<string, string|number>} [options.headers] - 自定义请求头
 * @param {'android'|'web'|'register'} options.encryptType - 签名加密方式
 * @param {'lite'} [options.platform] - 仅此请求使用概念版应用参数和 Android 签名
 * @param {Object} options.cookie - 请求 Cookie 对象
 * @param {boolean} [options.encryptKey] - 是否生成 signKey
 * @param {boolean} [options.clearDefaultParams] - 是否清除默认参数
 * @param {boolean} [options.clearDefaultHeaders] - 仅使用模块声明的协议请求头
 * @param {boolean} [options.notSignature] - 是否跳过签名
 * @param {string} [options.ip] - 客户端 IP
 * @param {string} [options.realIP] - 真实 IP（优先级高于 ip）
 * @param {Object} [lifecycle] - 本地 HTTP 读取的生命周期
 * @param {AbortSignal} [lifecycle.signal] - 限定读取路由的取消信号，保留该路由收到的上游 HTTP 429
 * @param {boolean} [lifecycle.playbackRead] - 同一播放地址请求可对早期连接故障重试一次
 * @returns {Promise<UseAxiosResponse>} 统一格式的响应对象
 */
const createRequest = (options, { signal, playbackRead = false } = {}) => {
  return new Promise(async (resolve, reject) => {
    // 一起听与单独的概念版扫码可和普通播放并发，不改进程的默认平台。
    const useConcept = options.platform === 'lite';
    const isLite = useConcept || process.env.platform === 'lite';

    // ========== 从 Cookie 中提取设备标识 ==========
    const dfid = options?.cookie?.dfid || '-';            // 设备指纹 ID（register_dev 接口返回）
    const device = options?.cookie?.KUGOU_API_MID && options?.cookie?.KUGOU_API_WEBGL ? options.cookie : getDeviceCookies();
    const mid = String(options?.cookie?.KUGOU_API_MID || device.KUGOU_API_MID);
    const uuid = '-';                                     // 设备 UUID（当前固定为 '-'）
    const token = options?.cookie?.token || '';            // 用户登录令牌
    const userid = options?.cookie?.userid || 0;           // 用户 ID
    const clienttime = Math.floor(Date.now() / 1000);     // 当前时间戳（秒）
    const ip = options?.realIP || options?.ip || '';       // 客户端 IP（用于 IP 透传）
    const webglHash = options?.cookie?.KUGOU_API_WEBGL || device.KUGOU_API_WEBGL;

    // ========== 构建请求头 ==========
    // kg-rc / kg-thash / kg-rec / kg-rf: 酷狗内部标识头，用于服务端识别请求来源
    const headers = { dfid, clienttime, mid, 'kg-rc': '1', 'kg-thash': '5d816a0', 'kg-rec': 1, 'kg-rf': 'B9EDA08A64250DEFFBCADDEE00F8F25F' };

    // IP 透传：将客户端真实 IP 通过 X-Real-IP / X-Forwarded-For 传递给酷狗服务端
    if (ip) {
      headers['X-Real-IP'] = ip;
      headers['X-Forwarded-For'] = ip;
    }

    // ========== 构建默认请求参数 ==========
    // 这些参数会自动注入到每个请求中，模拟真实客户端行为
    const defaultParams = {
      dfid,                                           // 设备指纹 ID
      mid,                                            // 设备 MID
      uuid,                                           // 设备 UUID
      appid: isLite ? liteAppid : appid,              // 应用 ID（根据平台选择）
      clientver: isLite ? liteClientver : clientver,  // 客户端版本号（根据平台选择）
      clienttime,                                     // 请求时间戳（秒）
    };

    // 如果有登录令牌和用户 ID，也加入默认参数
    if (token) defaultParams['token'] = token;
    if (userid && userid !== 0) defaultParams['userid'] = userid;

    // 合并默认参数和自定义参数（clearDefaultParams 为 true 时仅使用自定义参数）
    const params = options?.clearDefaultParams ? options?.params || {} : Object.assign({}, defaultParams, options?.params || {});

    // 同步 clienttime 到请求头
    headers['clienttime'] = params.clienttime;

    // ========== 生成 signKey（可选） ==========
    // 某些接口需要额外的 key 参数作为签名验证
    if (options?.encryptKey) {
      params['key'] = signKey(params['hash'], params['mid'], params['userid'], params['appid']);
    }

    // ========== 序列化请求体 ==========
    const data = Buffer.isBuffer(options?.data) ? options.data : typeof options?.data === 'object' ? JSON.stringify(options.data) : options?.data || '';

    // ========== 生成请求签名 ==========
    // 根据 encryptType 选择不同的签名算法
    // - android: Android 版签名（默认，最常用）
    // - web: Web 版签名
    // - register: 设备注册签名
    if (!params['signature'] && !options.notSignature) {
      switch (options?.encryptType) {
        case 'register':
          params['signature'] = signatureRegisterParams(params);
          break;
        case 'web':
          // H5 的 kGRequest 对带请求体的 POST 会把请求体字符串拼进签名，GET 请求 data 为空串不受影响
          params['signature'] = signatureWebParams(params, data);
          break;
        case 'android':
        default:
          params['signature'] = useConcept ? signatureConceptAndroidParams(params, data) : signatureAndroidParams(params, data);
          break;
      }
    }

    // ========== 配置请求选项 ==========
    const explicitHeaders = options.headers || {};
    options['params'] = params;
    options['baseURL'] = options?.baseURL || 'https://gateway.kugou.com'; // 默认网关地址
    options['headers'] = options.clearDefaultHeaders ? { ...explicitHeaders } : Object.assign({ 'User-Agent': 'Android15-1070-11083-46-0-DiscoveryDRADProtocol-wifi' }, options?.headers || {}, {
      dfid,
      clienttime: params.clienttime,
      mid,
    });

    const requestOptions = {
      params,
      data: options?.data,
      method: options.method,
      baseURL: options?.baseURL,
      url: options.url,
      headers: options.clearDefaultHeaders
        ? { ...explicitHeaders }
        : Object.assign({}, options?.headers || {}, headers),
      withCredentials: true,               // 携带 Cookie
      responseType: options.responseType,  // 响应类型（如 'arraybuffer'）
    };
    if (signal) requestOptions.signal = signal;

    // ========== 代理配置 ==========
    Object.assign(requestOptions, getProxyRequestOptions());

    if (options.data) requestOptions.data = options.data;
    if (params) requestOptions.params = params;

    // ========== CDN 接口特殊处理 ==========
    // openapicdn 基础 URL 的接口需要将参数拼接到 URL 中
    if (options.baseURL?.includes('openapicdn')) {
      const url = requestOptions.url;
      const _params = Object.keys(params)
        .map((key) => `${key}=${params[key]}`)
        .join('&');
      requestOptions.url = `${url}?${_params}`;
      requestOptions.params = {};
    }

    // ========== 发送请求 ==========
    const answer = { status: 500, body: {}, cookie: [], headers: {} };
    try {
      const response = await (playbackRead ? requestPlaybackSource(requestOptions) : axios(requestOptions));

      let ssaCode = '';

      const body = response.data;

      // 解析响应中的 Set-Cookie（格式化为干净的 key=value 字符串）
      answer.cookie = (response.headers['set-cookie'] || []).map((x) => parseCookieString(x));

      // ========== SSA 验证码处理 ==========
      // ssa-code 响应头表示需要进行二次安全验证（如滑块验证码、短信验证码）
      if (response.headers['ssa-code'] || response.headers['SSA-CODE']) {
        const _ssaCode = response.headers['ssa-code'] || response.headers['SSA-CODE'];
        answer.headers['ssa-code'] = _ssaCode;
        ssaCode = _ssaCode;
      }

      // 解析响应体为 JSON
      try {
        answer.body = JSON.parse(body.toString());
      } catch (error) {
        answer.body = body;
      }

      // ========== 响应状态判断 ==========
      if (response.data.status === 0 || (response.data?.error_code && response.data.error_code !== 0)) {
        // 请求失败：status=0 或 error_code 非 0
        answer.status = 502;

        // 如果有 SSA 验证码，生成模拟行为指纹（sid/edt）附加到响应中
        // 客户端拿到 sid/edt 后可以用于后续的验证请求
        if (ssaCode) {
          const { edt, sid } = generateSimulate(mid, userid, dfid, webglHash);
          if (edt) answer.body.edt = edt;
          if (sid) answer.body.sid = sid;
          answer.body.ssaCode = ssaCode;
        }
        reject(answer);
      } else {
        // 请求成功
        answer.status = 200;

        // 同样在成功时附加 SSA 验证码信息（某些接口成功时也需要二次验证）
        if (ssaCode) {
          const { edt, sid } = generateSimulate(mid, userid, dfid, webglHash);
          if (edt) answer.body.edt = edt;
          if (sid) answer.body.sid = sid;
          answer.body.ssaCode = ssaCode;
        }
        resolve(answer);
      }
    } catch (e) {
      if (signal?.aborted) {
        reject(signal.reason);
        return;
      }
      if (signal && e?.response?.status === 429) {
        const retryAfter = getRetryAfterSeconds(e.response.headers?.['retry-after']);
        answer.status = 429;
        answer.body = { error_code: 'UPSTREAM_RATE_LIMITED', msg: '酷狗请求过于频繁，请稍后重试' };
        if (!playbackRead) answer.body.status = 0;
        if (retryAfter !== undefined) answer.headers['Retry-After'] = retryAfter;
        reject(answer);
        return;
      }
      if (playbackRead) {
        answer.cause = e;
        if (e?.response) {
          answer.status = 502;
          answer.body = { status: 0, msg: '酷狗服务请求失败' };
        } else {
          const failure = getPlaybackConnectionFailure(e) || UPSTREAM_NETWORK_ERROR;
          answer.status = failure.status;
          answer.body = { error_code: failure.code, msg: failure.message };
        }
        reject(answer);
        return;
      }
      // 网络错误或请求异常
      answer.status = 502;
      answer.body = { status: 0, msg: e };
      reject(answer);
    }
  });
};

/**
 * 创建并发送云歌单服务（cloudlist）请求
 *
 * 云歌单服务（cloudlist.service.kugou.com）使用与网关不同的加密协议：
 * 1. `key`: MD5(appid + appkey + clientver + clienttime) 请求签名
 * 2. `p`: RSA(PKCS1) 加密的会话串（随机6字符 aes + uid + token），Hex 大写
 * 3. 请求体: 用 MD5(aes)[0:16] 作为 key、MD5(aes)[16:32] 作为 IV 的 AES-CBC 加密
 * 4. 响应体同样使用该 AES key/iv 加密，需解密后返回
 *
 * @param {Object} options - 请求配置
 * @param {string} options.url - 请求路径（如 "/v1/modify_list_sort"）
 * @param {Object} options.data - 请求体（JSON 对象，会被加密）
 * @param {string} [options.baseURL] - 基础 URL（默认 "https://gateway.kugou.com"，通过 x-router 路由）
 * @param {Object} options.cookie - 请求 Cookie 对象（需含 userid/token）
 * @param {string} [options.ip] - 客户端 IP
 * @returns {Promise<UseAxiosResponse>} 统一格式的响应对象
 */
const createCloudRequest = (options) => {
  return new Promise(async (resolve, reject) => {
    const isLite = process.env.platform === 'lite';
    const conf = CLOUDLIST_CONF[isLite ? 'lite' : 'default'];
    const cookie = options?.cookie || {};
    const mid = `${cookie?.KUGOU_API_MID || cookie?.mid || ''}`;
    const dfid = cookie?.dfid || '-';
    const userid = cookie?.userid || 0;
    const token = cookie?.token || '';
    const ip = options?.realIP || options?.ip || '';

    // ========== 会话串与 AES key/iv ==========
    // 随机 6 字符会话串（与客户端 f() 一致），再由 MD5 推导 AES key/iv
    const aesAlphabet = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
    const aes = Array.from({ length: 6 }, () => aesAlphabet[Math.floor(Math.random() * 62)]).join('');
    const md5 = cryptoMd5(aes);
    const aesKey = md5.substring(0, 16);
    const aesIv = md5.substring(16, 32);

    // ========== 请求签名 key ==========
    // key = MD5(appid + appkey + clientver + clienttime).toLowerCase()
    const clienttime = Math.floor(Date.now() / 1000);
    const key = cryptoMd5(`${conf.appid}${conf.appkey}${conf.clientver}${clienttime}`).toLowerCase();

    // ========== 会话加密串 portrait (p) ==========
    // p = Hex(RSA-encrypt({"aes":..., "uid":..., "token":...})).toUpperCase()
    const portraitPlain = JSON.stringify({ aes, uid: userid, token });
    const portrait = rsaEncrypt2(portraitPlain).toUpperCase();

    const params = {
      appid: conf.appid,
      clientver: conf.clientver,
      mid,
      clienttime,
      key,
      dfid,
      p: portrait,
    };

    // ========== AES-CBC 加密请求体 ==========
    const data = typeof options?.data === 'object' ? JSON.stringify(options.data) : options?.data || '';
    const cipher = CryptoJS.AES.encrypt(CryptoJS.enc.Utf8.parse(data), CryptoJS.enc.Utf8.parse(aesKey), {
      iv: CryptoJS.enc.Utf8.parse(aesIv),
      mode: CryptoJS.mode.CBC,
      padding: CryptoJS.pad.Pkcs7,
    });
    const body = Buffer.from(cipher.ciphertext.toString(CryptoJS.enc.Hex), 'hex');

    // ========== 请求头 ==========
    const headers = {
      'x-router': 'cloudlist.service.kugou.com',
      dfid,
      clienttime: String(clienttime),
      mid,
      'kg-rc': '1',
      'kg-thash': '5d816a0',
      'kg-rec': 1,
      'kg-rf': 'B9EDA08A64250DEFFBCADDEE00F8F25F',
    };

    if (ip) {
      headers['X-Real-IP'] = ip;
      headers['X-Forwarded-For'] = ip;
    }

    const requestOptions = {
      method: 'post',
      // service 域名的证书不覆盖该主机名，使用正常校验证书的网关入口。
      baseURL: options?.baseURL || 'https://gateway.kugou.com',
      url: options.url,
      params,
      data: body,
      headers: Object.assign({ 'Content-Type': 'application/json;charset=utf-8' }, headers),
      responseType: 'arraybuffer',
    };

    Object.assign(requestOptions, getProxyRequestOptions());

    const answer = { status: 500, body: {}, cookie: [], headers: {} };
    try {
      const response = await axios(requestOptions);
      const raw = Buffer.from(response.data);

      // ========== AES-CBC 解密响应体 ==========
      let text = '';
      try {
        const decipher = CryptoJS.AES.decrypt(
          CryptoJS.lib.CipherParams.create({ ciphertext: CryptoJS.enc.Hex.parse(raw.toString('hex')) }),
          CryptoJS.enc.Utf8.parse(aesKey),
          { iv: CryptoJS.enc.Utf8.parse(aesIv), mode: CryptoJS.mode.CBC, padding: CryptoJS.pad.Pkcs7 }
        );
        text = decipher.toString(CryptoJS.enc.Utf8);
      } catch (e) {
        text = '';
      }
      // 服务端未加密时直接使用原始响应
      if (!text) text = raw.toString('utf8');

      try {
        answer.body = JSON.parse(text);
      } catch (e) {
        answer.body = { status: 0, msg: text };
        reject(answer);
        return;
      }

      if (answer.body.status === 0 || (answer.body?.error_code && answer.body.error_code !== 0)) {
        answer.status = 502;
        reject(answer);
      } else {
        answer.status = 200;
        resolve(answer);
      }
    } catch (e) {
      answer.status = 502;
      answer.body = { status: 0, msg: e };
      reject(answer);
    }
  });
};

module.exports = { createRequest, createCloudRequest, UPSTREAM_TIMEOUT };
