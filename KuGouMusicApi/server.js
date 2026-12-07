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

/** Bind a known read to the client response and enforce a full-request deadline, even during a partial upstream response. */
function trackUpstreamRead(req, res, playbackRead) {
  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) controller.abort();
  };
  res.once('close', onClose);
  const timer = setTimeout(() => {
    if (res.destroyed || res.writableEnded) return;
    controller.abort();
    const { status, code, message } = UPSTREAM_TIMEOUT;
    console.warn('[ERR]', getSafeRequestUrl(req.originalUrl), { status, code });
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
async function constructServer(moduleDefs) {
  const app = express();
  const { CORS_ALLOW_ORIGIN } = process.env;
  const deviceCookies = getDeviceCookies();
  app.set('trust proxy', true);

  /**
   * CORS & Preflight request
   */
  app.use((req, res, next) => {
    if (req.path !== '/' && !req.path.includes('.')) {
      res.set({
        'Access-Control-Allow-Credentials': true,
        'Access-Control-Allow-Origin': CORS_ALLOW_ORIGIN || req.headers.origin || '*',
        'Access-Control-Allow-Headers': 'X-Requested-With,Content-Type,Authorization,Cache-Control',
        'Access-Control-Allow-Methods': 'PUT,POST,GET,DELETE,OPTIONS',
        'Content-Type': 'application/json; charset=utf-8',
      });
    }
    req.method === 'OPTIONS' ? res.status(204).end() : next();
  });

  app.use((req, res, next) => {
    req.cookies = parseCookies(req.headers.cookie);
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
      const playbackRead = req.path === '/' && moduleDef.route === '/song/url' && req.method === 'GET';
      const catalogRead = req.path === '/' && BOUNDED_READ_ROUTES.has(moduleDef.route)
        && (req.method === 'GET' || req.method === 'POST');
      const read = playbackRead || catalogRead ? trackUpstreamRead(req, res, playbackRead) : null;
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
        const moduleResponse = await moduleDef.module(query, (config) => {
          let ip = req.ip;
          if (ip.substring(0, 7) === '::ffff:') {
            ip = ip.substring(7);
          }
          config.ip = ip;
          return createRequest(config, { signal: read?.signal, playbackRead });
        });
        if (read?.signal.aborted) return;

        if (process.env.DEBUG) console.debug('[OK]', getSafeRequestUrl(req.originalUrl));

        const cookies = moduleResponse.cookie;
        if (cookies?.length || moduleResponse.headers?.['ssa-code']) res.locals.skipPublicCache = true;
        if (!query.noCookie) {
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
        if (read?.signal.aborted) return;
        const moduleResponse = e || {};
        console.error('[ERR]', getSafeRequestUrl(req.originalUrl), {
          status: moduleResponse.status,
          code: moduleResponse.body?.error_code ?? moduleResponse.body?.code,
          name: moduleResponse.name,
          exception: getSafeErrorDetails(moduleResponse) || getSafeErrorDetails(moduleResponse.cause) || getSafeErrorDetails(moduleResponse.body?.msg),
        });

        if (!moduleResponse.body) {
          res.status(404).send({
            code: 404,
            data: null,
            msg: 'Not Found',
          });
          return;
        }

        const status = Number.isInteger(moduleResponse.status) && moduleResponse.status >= 400 && moduleResponse.status <= 599
          ? moduleResponse.status : 502;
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
async function startService({ retryBind = false, onBindConflict } = {}) {
  const port = Number(process.env.PORT || '6500');
  const host = process.env.HOST || '';

  const app = await constructServer();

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
