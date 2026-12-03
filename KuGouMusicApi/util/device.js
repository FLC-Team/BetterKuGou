const { cryptoMd5 } = require('./crypto');
const { calculateMid, generateWebGLHash, getGuid, isUUIDv4, randomString } = require('./util');

const defaultGuid = cryptoMd5(getGuid());
const defaultDev = randomString(10).toUpperCase();
const defaultWebGL = generateWebGLHash();

/** Supply the same device defaults to HTTP requests and programmatic module calls. */
function getDeviceCookies() {
  const guid = process.env.KUGOU_API_GUID || defaultGuid;
  const deviceGuid = isUUIDv4(guid) ? cryptoMd5(guid) : guid;
  return {
    KUGOU_API_PLATFORM: process.env.platform || 'android',
    KUGOU_API_MID: String(calculateMid(deviceGuid)),
    KUGOU_API_GUID: deviceGuid,
    KUGOU_API_DEV: (process.env.KUGOU_API_DEV || defaultDev).toUpperCase(),
    KUGOU_API_MAC: (process.env.KUGOU_API_MAC || '02:00:00:00:00:00').toUpperCase(),
    KUGOU_API_WEBGL: String(process.env.KUGOU_API_WEBGL || defaultWebGL),
  };
}

module.exports = { getDeviceCookies };
