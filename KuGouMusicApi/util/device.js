const { cryptoMd5 } = require('./crypto');
const { calculateMid, generateWebGLHash, getGuid, isUUIDv4, randomString } = require('./util');

/** Desktop installs can reuse saved defaults. Always derive MID from the effective GUID. */
function createDeviceCookies(saved = {}, env = process.env) {
  const guid = env.KUGOU_API_GUID || saved.KUGOU_API_GUID || cryptoMd5(getGuid());
  const deviceGuid = isUUIDv4(guid) ? cryptoMd5(guid) : guid;
  return {
    KUGOU_API_PLATFORM: env.platform || 'android',
    KUGOU_API_MID: String(calculateMid(deviceGuid)),
    KUGOU_API_GUID: deviceGuid,
    KUGOU_API_DEV: (env.KUGOU_API_DEV || saved.KUGOU_API_DEV || randomString(10)).toUpperCase(),
    KUGOU_API_MAC: (env.KUGOU_API_MAC || saved.KUGOU_API_MAC || '02:00:00:00:00:00').toUpperCase(),
    KUGOU_API_WEBGL: String(env.KUGOU_API_WEBGL || saved.KUGOU_API_WEBGL || generateWebGLHash()),
  };
}

// Standalone HTTP and programmatic calls continue to share process-local defaults.
const defaults = createDeviceCookies({}, {});
function getDeviceCookies() {
  return createDeviceCookies(defaults);
}

module.exports = { getDeviceCookies, createDeviceCookies };
