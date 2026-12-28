const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createDeviceCookies } = require('./device');

const REGISTRATION_TIMEOUT_MS = 2500;
const RETRY_DELAY_MS = 5 * 60 * 1000;
const validField = (value, pattern) => typeof value === 'string' && pattern.test(value);
const validDfid = value => validField(value, /^[A-Za-z0-9._+\/=~-]{2,128}$/);
const deviceError = code => Object.assign(new Error(code), { code });

/** Read only our small regular file. Do not treat an inaccessible installation as a new device. */
function readDevice(filePath) {
  const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.size > 4096) throw deviceError('DESKTOP_DEVICE_INVALID');
  return fs.readFileSync(filePath, 'utf8');
}

/** Publish a complete snapshot, refusing a late registration if the install's identity changed. */
function saveDevice(filePath, previous, cookies) {
  const next = JSON.stringify({ version: 1, ...cookies });
  if (previous === next) return previous;
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temp = filePath + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temp, next, { flag: 'wx', mode: 0o600, flush: true });
    if (readDevice(filePath) !== previous) throw deviceError('DESKTOP_DEVICE_CHANGED');
    fs.renameSync(temp, filePath);
    return next;
  } catch (error) {
    if (error.code !== 'EEXIST') fs.rmSync(temp, { force: true });
    throw error;
  }
}

/** Salvage independently generated fields, derive MID anew and keep dfid only on an exact match. */
function loadDevice(filePath) {
  const previous = readDevice(filePath);
  let saved;
  try {
    saved = previous && JSON.parse(previous);
  } catch {
    // An interrupted legacy write may contain invalid JSON. Repair once before making any request.
  }
  if (Number.isInteger(saved?.version) && saved.version > 1) throw deviceError('DESKTOP_DEVICE_INVALID');
  const rules = {
    KUGOU_API_GUID: /^[a-zA-Z0-9._-]{1,128}$/,
    KUGOU_API_DEV: /^[a-zA-Z0-9._ -]{1,128}$/,
    KUGOU_API_WEBGL: /^\d{1,20}$/,
    KUGOU_API_MAC: /^(?:[A-F0-9]{2}[:-]?){5}[A-F0-9]{2}$/,
    KUGOU_API_PLATFORM: /^[a-zA-Z0-9_-]{1,32}$/,
  };
  const retained = {};
  for (const [key, pattern] of Object.entries(rules)) {
    if (validField(saved?.[key], pattern)) retained[key] = saved[key];
  }
  const device = createDeviceCookies(retained);
  if (Object.entries(rules).some(([key, pattern]) => !validField(device[key], pattern))) {
    throw deviceError('DESKTOP_DEVICE_INVALID');
  }
  const changed = Object.keys(device).some(key => saved?.[key] !== device[key]);
  const dfid = !changed && validDfid(saved.dfid) ? saved.dfid : '-';
  const cookies = { ...device, dfid };
  return { cookies, changed, snapshot: saveDevice(filePath, previous, cookies) };
}

/** Share one anonymous device registration. Failures leave a stable placeholder and bounded on-demand retries. */
function createDesktopDevice({ filePath, register, onRegistrationFailure = () => {} }) {
  if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) throw deviceError('DESKTOP_DEVICE_INVALID');
  let state;
  try {
    state = loadDevice(filePath);
  } catch (error) {
    // File system and JSON errors can contain the user directory or raw file contents.
    throw deviceError(error.code === 'DESKTOP_DEVICE_INVALID' ? error.code : 'DESKTOP_DEVICE_IO');
  }
  const getCookies = () => ({ ...state.cookies });
  let pending;
  let attempts = 0;
  let retryAt = 0;

  async function registerOnce() {
    const controller = new AbortController();
    let timer;
    let failure = 'DEVICE_REGISTRATION_FAILED';
    try {
      const timeout = new Promise(resolve => {
        timer = setTimeout(() => {
          failure = 'DEVICE_REGISTRATION_TIMEOUT';
          resolve(null);
          controller.abort();
        }, REGISTRATION_TIMEOUT_MS);
      });
      const response = await Promise.race([register(getCookies(), controller.signal), timeout]);
      const body = response?.body;
      if (!controller.signal.aborted && (response?.status ?? 200) === 200 && body?.status === 1 && Number(body.error_code ?? 0) === 0) {
        if (validDfid(body.data?.dfid)) {
          failure = 'DEVICE_REGISTRATION_SAVE_FAILED';
          const cookies = { ...state.cookies, dfid: body.data.dfid };
          state.snapshot = saveDevice(filePath, state.snapshot, cookies);
          state.cookies = cookies;
          return;
        }
        failure = 'DEVICE_REGISTRATION_INVALID';
      }
    } catch {
      // Never report the registration payload or upstream error text.
    } finally {
      clearTimeout(timer);
      retryAt = Date.now() + RETRY_DELAY_MS;
    }
    onRegistrationFailure(failure);
  }

  async function ensureRegistered() {
    if (!pending && state.cookies.dfid === '-' && attempts < 3 && Date.now() >= retryAt) {
      attempts++;
      pending = registerOnce().finally(() => { pending = null; });
    }
    if (pending) await pending;
    return getCookies();
  }

  return { getCookies, ensureRegistered, changed: state.changed };
}

module.exports = { createDesktopDevice };
