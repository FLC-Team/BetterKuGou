const { createDesktopDevice } = require('./desktopDevice');
const { createSessionGuard } = require('./sessionGuard');
const { createRequest } = require('./request');
const registerDev = require('../module/register_dev');
const userDetail = require('../module/user_detail');
const userPlaylist = require('../module/user_playlist');

/** Only local request metadata is used for diagnostics. Never forward it to the upstream. */
function requestSource(headers) {
  if (headers['user-agent'] === 'BetterKuGou/OfflineCache') return 'cache';
  if (headers['user-agent'] === 'BetterKuGou/Download') return 'download';
  return headers['x-bk-source'] === 'preload' ? 'preload' : 'renderer';
}

/** Bind all desktop clients to the same installation, including workers without a cookie jar. */
function createDesktopApi({ filePath, request = createRequest, registerDevice = registerDev }, onDiagnostic) {
  let registrationStarted;
  const device = createDesktopDevice({
    filePath,
    register(cookie, signal) {
      registrationStarted = performance.now();
      return registerDevice({ cookie }, config => request(config, { signal }));
    },
    onRegistrationFailure(code) {
      try {
        onDiagnostic?.({ type: 'backend:diagnostic', level: 'warn', route: '/register/dev',
          status: 502, code: 'UPSTREAM_' + code, elapsedMs: Math.round(performance.now() - registrationStarted) });
      } catch {
        // The parent can exit during registration.
      }
    },
  });
  const initialDfid = device.getCookies().dfid;
  const guard = createSessionGuard({
    onDiagnostic,
    // Use a different read-only business endpoint, with the original identity and no HTTP cache.
    verify({ route, cookie, ip }, signal) {
      const read = route === '/user/detail' ? userPlaylist : userDetail;
      return read({ cookie, page: 1, pagesize: 1 }, config => request({ ...config, ip }, { signal }));
    },
  });

  /** Resolve explicit account credentials before calling modules that only read params.cookie. */
  async function run({ route, module }, query, { headers, ip, signal, playbackRead, closed }) {
    const { cookie } = query;
    const login = /^\/(login|captcha|register)(\/|$)/.test(route);
    if (!login && !cookie.token && typeof query.token === 'string' && query.token) {
      cookie.token = query.token;
      cookie.userid = query.userid;
    }
    if (cookie.token && query.token) {
      query.token = cookie.token;
      query.userid = cookie.userid;
    }
    const needsDevice = cookie.token || (login && route !== '/register/dev') ||
      route.startsWith('/song/url') || route === '/user/cloud/url';
    const identity = needsDevice ? await device.ensureRegistered() : device.getCookies();
    Object.assign(cookie, identity);
    // A few modules also read the legacy, flat aliases ahead of the canonical fields.
    for (const key of ['mid', 'dfid']) {
      const value = key === 'mid' ? identity.KUGOU_API_MID : identity.dfid;
      if (Object.hasOwn(query, key)) query[key] = value;
      if (Object.hasOwn(cookie, key)) cookie[key] = value;
    }
    const execute = () => {
      // A queued write may have been cancelled while the shared check was running.
      if (closed()) return;
      signal?.throwIfAborted();
      return module(query, config => request({
        ...config, ip, cookie: { ...config.cookie, ...identity },
      }, { signal, playbackRead }));
    };
    return guard.run({
      route, source: requestSource(headers), ip, login,
      deviceChanged: device.changed || initialDfid !== identity.dfid,
      cookie: { ...identity, token: cookie.token, userid: cookie.userid },
    }, execute);
  }

  return { run };
}

module.exports = { createDesktopApi };
