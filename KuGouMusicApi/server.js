const fs = require('node:fs');
const http = require('node:http');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const path = require('node:path');
const express = require('express');
const decode = require('safe-decode-uri-component');
const dotenv = require('dotenv');

const SENSITIVE_QUERY_KEYS = new Set(['token', 'vip_token', 'cookie', 'authorization', 'auth', 'password', 'pwd', 'key', 'accesskey', 'access_key', 'code', 'captcha', 'mobile', 'username', 'userid', 'nickname', 'signature', 'sex', 'birthday', 'dfid', 'mid', 'guid', 'uuid', 'dev', 'mac', 'sid', 'edt', 'ssacode', 'verifyid']);
const BOUNDED_READ_ROUTES = new Set([
  '/rank/list', '/everyday/recommend', '/ai/recommend', '/user/playlist',
  '/playlist/track/all', '/playlist/track/all/new',
]);
const UPSTREAM_READ_TIMEOUT_MS = 7500;
const DIAGNOSTIC_ERROR_CODES = new Set([
  'UPSTREAM_AUTH_UNCONFIRMED',
  'UPSTREAM_TIMEOUT', 'UPSTREAM_CONNECTION_RESET', 'UPSTREAM_NETWORK_ERROR', 'UPSTREAM_RATE_LIMITED',
  'ECONNABORTED', 'ECONNREFUSED', 'ECONNRESET', 'EAI_AGAIN', 'ENOTFOUND', 'ETIMEDOUT',
]);

/** 日志仅保留路由及非敏感查询参数，直接解析原始 URL 以免预解码改变参数边界。 */
function getSafeRequestUrl(originalUrl) {
  try {
    const parsed = new URL(originalUrl, 'http://localhost');
    for (const key of parsed.searchParams.keys()) {
      if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase()) || /^KUGOU_API_/i.test(key)) {
        parsed.searchParams.set(key, '[REDACTED]');
      }
    }
    return `${parsed.pathname}${parsed.search}`;
  } catch (_) {
    return originalUrl.split('?')[0];
  }
}

/** 保留标准异常诊断字段，不展开 Axios 的请求配置、Cookie 或响应正文。 */
function getSafeErrorDetails(error, depth = 0) {
  if (!error || typeof error.stack !== 'string' || depth > 2) return undefined;
  const redact = (value) => typeof value === 'string' ? value
    .replace(/Bearer\s+[\w.~+\/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(/\b([\w-]+)(=|%3D)[^&\s]+/gi, (match, key, separator) => (
      SENSITIVE_QUERY_KEYS.has(key.toLowerCase()) || /^KUGOU_API_/i.test(key) ? `${key}${separator}[REDACTED]` : match
    )) : value;
  return {
    name: error.name,
    code: error.code,
    message: redact(error.message),
    stack: redact(error.stack),
    cause: getSafeErrorDetails(error.cause, depth + 1),
  };
}

/** 将固定路由及有界状态交给桌面端，保留独立服务的控制台诊断。 */
function reportRequestFailure(onDiagnostic, req, { level, route, status, code, startedAt, error }) {
  if (!onDiagnostic) {
    const details = { status, code };
    if (error) {
      details.name = error.name;
      details.exception = getSafeErrorDetails(error) || getSafeErrorDetails(error.cause) || getSafeErrorDetails(error.body?.msg);
    }
    console[level]('[ERR]', getSafeRequestUrl(req.originalUrl), details);
    return;
  }

  const numericCode = typeof code === 'string' && /^-?\d{1,8}$/.test(code) ? Number(code) : code;
  const safeCode = (Number.isSafeInteger(numericCode) && Math.abs(numericCode) <= 99_999_999) || DIAGNOSTIC_ERROR_CODES.has(code)
    ? numericCode : undefined;
  try {
    onDiagnostic({ type: 'backend:diagnostic', level, route, status, code: safeCode, elapsedMs: Math.round(performance.now() - startedAt) });
  } catch {
    // 父进程消息通道关闭时也要正常完成 HTTP 响应。
  }
}

/** Bind a known read to the client response and enforce a full-request deadline, even during a partial upstream response. */
function trackUpstreamRead(res, playbackRead, reportTimeout) {
  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) controller.abort();
  };
  res.once('close', onClose);
  const timer = setTimeout(() => {
    if (res.destroyed || res.writableEnded) return;
    controller.abort();
    const { status, code, message } = UPSTREAM_TIMEOUT;
    reportTimeout(status, code);
    const body = { error_code: code, msg: message };
    if (!playbackRead) body.status = 0;
    res.status(status).send(body);
  }, UPSTREAM_READ_TIMEOUT_MS);
  return {
    signal: controller.signal,
    dispose() {
      clearTimeout(timer);
      res.off('close', onClose);
    },
  };
}

/**
 * @typedef {{
 * identifier?: string,
 * route: string,
 * module: any,
 * }}ModuleDefinition
 */

/**
 * @typedef {{
*  server?: import('http').Server,
* }} ExpressExtension
*/

const envPath = path.join(process.cwd(), '.env');
if (fs.existsSync(envPath)) {
  dotenv.config({path: envPath, quiet: true});
}

const { createRequest, UPSTREAM_TIMEOUT } = require('./util/request');
const { getDeviceCookies } = require('./util/device');
const cache = require('./util/apicache').options({ headerBlacklist: ['set-cookie'] }).middleware;

/** Read explicit credentials while preserving encoded delimiters in cookie values. */
function parseCookies(source = '') {
  const cookies = Object.create(null);
  for (const pair of source.split(';')) {
    const separator = pair.indexOf('=');
    if (separator < 1) continue;
    const key = decode(pair.slice(0, separator).trim());
    const value = decode(pair.slice(separator + 1).trim());
    if (key && value) cookies[key] = value;
  }
  return cookies;
}

function readCookieParam(value) {
  return typeof value === 'string' ? parseCookies(value.includes('=') ? value : decode(value)) : value;
}

/** Keep an explicit credential and its account together while retaining the device cookies. */
function mergeCookies(defaults, ...overrides) {
  const cookie = Object.assign(Object.create(null), defaults);
  const accountKeys = ['token', 'userid', 'vip_token'];
  for (const override of overrides) {
    if (!override || typeof override !== 'object') continue;
    if (accountKeys.some(key => Object.hasOwn(override, key))) {
      for (const key of accountKeys) delete cookie[key];
    }
    Object.assign(cookie, override);
  }
  return cookie;
}

/**
 *  描述：动态获取模块定义
 * @param {string}  modulesPath  模块路径(TS)
 * @param {Record<string, string>} specificRoute  特定模块定义
 * @param {boolean} doRequire  如果为 true，则使用 require 加载模块, 否则打印模块路径， 默认为true
 * @return { Promise<ModuleDefinition[]> }
 * @example getModuleDefinitions("./module", {"album_new.js": "/album/create"})
 */
async function getModulesDefinitions(modulesPath, specificRoute, doRequire = true) {
  const files = await fs.promises.readdir(modulesPath);
  const parseRoute = (fileName) =>
    specificRoute && fileName in specificRoute ? specificRoute[fileName] : `/${fileName.replace(/\.(js)$/i, '').replace(/_/g, '/')}`;

  return files
    .reverse()
    .filter((fileName) => fileName.endsWith('.js') && !fileName.startsWith('_'))
    .map((fileName) => {
      const identifier = fileName.split('.').shift();
      const route = parseRoute(fileName);
      const modulePath = path.resolve(modulesPath, fileName);
      const module = doRequire ? require(modulePath) : modulePath;
      return { identifier, route, module };
    });
}

/**
 * 创建服务
 * @param {ModuleDefinition[]} moduleDefs
 * @return {Promise<import('express').Express>}
 */
async function constructServer(moduleDefs, { onDiagnostic, desktop } = {}) {
  const app = express();
  const { CORS_ALLOW_ORIGIN } = process.env;
  const desktopApi = desktop && require('./util/desktopApi').createDesktopApi(desktop, onDiagnostic);
  const deviceCookies = desktopApi ? {} : getDeviceCookies();
  app.set('trust proxy', true);

  /**
   * CORS & Preflight request
   */
  app.use((req, res, next) => {
    if (req.path !== '/' && !req.path.includes('.')) {
      res.set({
        'Access-Control-Allow-Credentials': true,
        'Access-Control-Allow-Origin': CORS_ALLOW_ORIGIN || req.headers.origin || '*',
        'Access-Control-Allow-Headers': 'X-Requested-With,Content-Type,Authorization,Cache-Control,X-BK-Source',
        'Access-Control-Allow-Methods': 'PUT,POST,GET,DELETE,OPTIONS',
        'Content-Type': 'application/json; charset=utf-8',
      });
    }
    req.method === 'OPTIONS' ? res.status(204).end() : next();
  });

  app.use((req, res, next) => {
    // BK sends the current session explicitly. Ignore localhost's old device and account cookies.
    req.cookies = desktopApi ? Object.create(null) : parseCookies(req.headers.cookie);
    const cookieSuffix = req.protocol === 'https' ? '; PATH=/; SameSite=None; Secure' : '; PATH=/';
    for (const [key, value] of Object.entries(deviceCookies)) {
      if (Object.hasOwn(req.cookies, key)) continue;
      req.cookies[key] = value;
      res.append('Set-Cookie', `${key}=${encodeURIComponent(value)}${cookieSuffix}`);
    }
    next();
  });

  // Body Parser
  app.use(express.json({ limit: '16mb', reviver: (key, value) => (key === '__proto__' ? undefined : value) }));
  app.use(express.urlencoded({ extended: false, limit: '5mb' }));
  app.use(express.raw({ type: 'application/octet-stream', limit: '100mb' }));

  /**
   * Serving static files
   */
  app.use(express.static(path.join(__dirname, 'public')));

  /**
   * docs
   */

  app.use('/docs', express.static(path.join(__dirname, 'docs')));

  // Cache
  const publicCache = cache('2 minutes', (_, res) => res.statusCode === 200 && !res.locals.skipPublicCache, {
    appendKey: (req) => req.headers.origin || '',
  });
  app.use((req, res, next) => {
    // 缓存键不包含请求体/认证头；只缓存公开 GET，避免混用登录返回和用户数据。
    const hasCredentials = req.headers.authorization
      || Object.keys(req.query).some((key) => SENSITIVE_QUERY_KEYS.has(key.toLowerCase()) || /^KUGOU_API_/i.test(key))
      || Object.entries(req.cookies).some(([key, value]) => value !== deviceCookies[key]);
    const isPrivateRoute = /^\/(login|captcha|register|user|personal|everyday|playhistory|verify|get\/verify|blacklist|listen\/together|team|mv\/collect|youth\/(playhistory|listen|dynamic|user|vip|day|month|union)|playlist\/(add|del|tracks|pic|share|sort|update)|import\/playlist|artist\/(follow|unfollow)|comment\/(?:[^/]+\/)*(send|del)|(?:song|video)\/barrage\/send)(\/|$)/i.test(req.path);
    if (req.method !== 'GET' || (req.headers['content-length'] && req.headers['content-length'] !== '0')
        || req.headers['transfer-encoding'] || hasCredentials || isPrivateRoute) return next();
    return publicCache(req, res, next);
  });

  const moduleDefinitions = moduleDefs || (await getModulesDefinitions(path.join(__dirname, 'module'), {}));

  for (const moduleDef of moduleDefinitions) {
    app.use(moduleDef.route, async (req, res) => {
      const startedAt = onDiagnostic ? performance.now() : undefined;
      const playbackRead = req.path === '/' && moduleDef.route === '/song/url' && req.method === 'GET';
      const catalogRead = req.path === '/' && BOUNDED_READ_ROUTES.has(moduleDef.route)
        && (req.method === 'GET' || req.method === 'POST');
      // 一起听离开时终止在途轮询，限制上游等待时间。超时的写操作不重放。
      const together = moduleDef.route.startsWith('/listen/together/') ||
        (moduleDef.route.startsWith('/login/qr/') && req.body?.platform === 'lite');
      const read = playbackRead || catalogRead || together ? trackUpstreamRead(res, playbackRead, (status, code) => {
        reportRequestFailure(onDiagnostic, req, { level: 'warn', route: moduleDef.route, status, code, startedAt });
      }) : null;
      // 请求体映射到模块顶层，查询参数保留既有优先级，同时兼容直接读取 body 的调用。
      try {
        const body = Buffer.isBuffer(req.body) ? { data: req.body } : req.body;
        const authorization = req.headers.authorization;
        const cookie = mergeCookies(req.cookies, readCookieParam(body?.cookie), readCookieParam(req.query.cookie),
          authorization && !/^Bearer\s/i.test(authorization) ? parseCookies(authorization) : undefined);
        const query = Object.assign(Object.create(null), body, req.query, { cookie, body: req.body });
        if (moduleDef.identifier === 'playlist_pic_upload' && !Buffer.isBuffer(query.data)) {
          res.status(400).send({ status: 0, msg: '请通过请求体传入图片二进制数据' });
          return;
        }
        const ip = req.ip.replace(/^::ffff:/, '');
        const lifecycle = { signal: read?.signal, playbackRead };
        const moduleResponse = desktopApi
          ? await desktopApi.run(moduleDef, query, { ...lifecycle, ip, headers: req.headers, closed: () => res.destroyed })
          : await moduleDef.module(query, config => createRequest({ ...config, ip }, lifecycle));
        if (read?.signal.aborted || res.destroyed) return;

        if (process.env.DEBUG && !onDiagnostic) console.debug('[OK]', getSafeRequestUrl(req.originalUrl));

        const cookies = moduleResponse.cookie;
        if (cookies?.length || moduleResponse.headers?.['ssa-code']) res.locals.skipPublicCache = true;
        if (!desktopApi && !query.noCookie) {
          if (Array.isArray(cookies) && cookies.length > 0) {
            if (req.protocol === 'https') {
              // Try to fix CORS SameSite Problem
              res.append(
                'Set-Cookie',
                cookies.map((cookie) => {
                  return `${cookie}; PATH=/; SameSite=None; Secure`;
                })
              );
            } else {
              res.append(
                'Set-Cookie',
                cookies.map((cookie) => {
                  return `${cookie}; PATH=/`;
                })
              );
            }
          }
        }

        res.header(moduleResponse.headers).status(moduleResponse.status).send(moduleResponse.body);
      } catch (e) {
        if (read?.signal.aborted || res.destroyed) return;
        const moduleResponse = e || {};
        const upstreamStatus = moduleResponse.status;
        const validUpstreamStatus = Number.isInteger(upstreamStatus) && upstreamStatus >= 400 && upstreamStatus <= 599;
        let status = validUpstreamStatus ? upstreamStatus : 502;
        if (!moduleResponse.body) status = 404;
        const networkFailure = desktopApi && moduleResponse.body?.msg instanceof Error;
        const code = networkFailure ? 'UPSTREAM_NETWORK_ERROR' : moduleResponse.body?.error_code ?? moduleResponse.body?.code ?? moduleResponse.code;
        const level = onDiagnostic && moduleResponse.body && status < 500 ? 'warn' : 'error';
        reportRequestFailure(onDiagnostic, req, {
          level, route: moduleDef.route, status: onDiagnostic ? status : upstreamStatus, code, startedAt, error: moduleResponse,
        });

        if (!moduleResponse.body) {
          res.status(status).send({
            code: 404,
            data: null,
            msg: 'Not Found',
          });
          return;
        }

        // Axios errors can contain the full request, credentials and device identifiers.
        if (networkFailure) {
          res.status(status).send({ status: 0, error_code: 'UPSTREAM_NETWORK_ERROR', msg: '暂时无法连接酷狗服务，请稍后重试' });
          return;
        }
        if (read && status === 429) res.append('Access-Control-Expose-Headers', 'Retry-After');
        res.header(moduleResponse.headers).status(status).send(moduleResponse.body);
      } finally {
        read?.dispose();
      }
    });
  }

  return app;
}

/**
 * 启动 HTTP 服务。桌面重启时短暂等待旧监听退出，独立 API 仍立即报告绑定错误。
 * @returns {Promise<import('express').Express & ExpressExtension>}
 */
async function startService({ retryBind = false, onBindConflict, onDiagnostic, desktop } = {}) {
  const port = Number(process.env.PORT || '6500');
  const host = process.env.HOST || '';

  const app = await constructServer(undefined, { onDiagnostic, desktop });

  /** @type {import('express').Express & ExpressExtension} */
  const appExt = app;
  appExt.service = http.createServer(app);
  const deadline = performance.now() + 4000;
  let waitingForPort = false;
  for (;;) {
    try {
      await once(appExt.service.listen(port, host), 'listening');
      break;
    } catch (error) {
      if (!retryBind || error.code !== 'EADDRINUSE' || performance.now() >= deadline) throw error;
      if (!waitingForPort) {
        waitingForPort = true;
        onBindConflict?.();
      }
      await delay(100);
    }
  }
  console.log(`server running @ http://${host || 'localhost'}:${appExt.service.address().port}`);

  return appExt;
}

module.exports = { startService, getModulesDefinitions, constructServer };
