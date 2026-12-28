const { createHash } = require('node:crypto');

const CHECK_TIMEOUT_MS = 2500;
const BATCH_MS = 5000;
const MAX_SESSIONS = 32;

/** 短期合并只使用会话摘要。同一用户重新取得凭证后不继承上次校验。 */
function sessionKey(cookie) {
  const { token, userid } = cookie || {};
  if (typeof token !== 'string' || !token.trim() || token === '0' ||
      !['string', 'number'].includes(typeof userid) || !String(userid).trim() || String(userid) === '0') return null;
  return createHash('sha256').update(JSON.stringify([String(userid), token])).digest('hex');
}

/** 设备验证优先于同一响应中的失效码。27 为取址协议 bad behavior 的本地分类。 */
function inspect(response) {
  const { body, headers } = response || {};
  const layers = [body, body?.data];
  const codes = layers.flatMap(layer => [layer?.error_code, layer?.errcode, layer?.err_code])
    .filter(value => typeof value === 'number' || typeof value === 'string').map(Number);
  const challengeCode = codes.find(code => code === 20028 || code === 34139);
  const badBehavior = layers.some(layer => [layer?.error, layer?.msg, layer?.message]
    .some(value => typeof value === 'string' && /bad behavior/i.test(value)));
  const challenge = !!(challengeCode || badBehavior || headers?.['ssa-code'] || headers?.['SSA-CODE'] ||
    layers.some(layer => layer?.ssaCode));
  // 前端对 error_code 使用 Number，不能让 [20017] 等畸形字段绕过校验。
  const visibleCode = body?.error_code ?? body?.data?.error_code;
  return { challenge, code: challengeCode ?? (badBehavior ? 27 : 0),
    malformed: Array.isArray(visibleCode) && Number(visibleCode) === 20017,
    expired: codes.includes(20017), success: codes.every(code => code === 0) && [1, '1'].includes(body?.status) };
}

function failure(code) {
  const body = { status: 0, error_code: code };
  if (code === 'UPSTREAM_AUTH_UNCONFIRMED') body.msg = '暂时无法确认登录状态，请稍后重试';
  return { status: 502, body, cookie: [], headers: {} };
}

/** 桌面端的业务请求与只读校验必须分别报告失效。任何失败请求均不自动重放。 */
function createSessionGuard({ verify, onDiagnostic }) {
  const checks = new Map();

  function report({ route, source, deviceChanged }, result, code) {
    try {
      onDiagnostic?.({ type: 'backend:diagnostic', event: 'auth.check',
        route: typeof route === 'string' && route.length <= 96 && /^\/[a-z][a-z0-9_-]*(?:\/[a-z][a-z0-9_-]*)*$/.test(route) ? route : undefined,
        source: ['renderer', 'preload', 'cache', 'download'].includes(source) ? source : undefined,
        deviceChanged: deviceChanged === true, code, result });
    } catch {
      // 父进程退出后诊断通道可能已断开，不能影响会话判定。
    }
  }

  /** 共享校验有独立截止时间。即使模块未响应取消，也必须释放等待中的请求。 */
  async function check(context) {
    report(context, 'pending', 20017);
    const controller = new AbortController();
    let timer;
    const timeout = new Promise(resolve => {
      timer = setTimeout(() => { resolve(null); controller.abort(); }, CHECK_TIMEOUT_MS);
    });
    let response;
    let rejected = false;
    try {
      response = await Promise.race([verify(context, controller.signal), timeout]);
    } catch (error) {
      // 上游业务错误通常通过 rejected Promise 返回，仍需检查结构化业务码。
      response = error;
      rejected = true;
    } finally {
      clearTimeout(timer);
    }
    const { challenge, code, expired, success, malformed } = inspect(response);
    const userId = response?.body?.data?.userinfo?.userid ?? response?.body?.data?.userid;
    const matches = userId == null || String(userId) === String(context.cookie.userid);
    let result = 'unknown';
    if (challenge) result = 'challenge';
    else if (matches && !malformed && expired) result = 'expired';
    else if (matches && !malformed && !rejected && success && response.status === 200) result = 'valid';
    report(context, result, challenge ? code : 20017);
    return result;
  }

  /** 后到的同批异常复用结论。冷却期只合并异常，不拦截随后正常发出的操作。 */
  function confirm(key, context) {
    const existing = checks.get(key);
    if (existing) return existing.promise;
    if (!key || checks.size >= MAX_SESSIONS) {
      report(context, 'unknown', 20017);
      return 'unknown';
    }
    const entry = { pending: true };
    entry.promise = check(context).finally(() => {
      entry.pending = false;
      setTimeout(() => checks.delete(key), BATCH_MS).unref?.();
    });
    checks.set(key, entry);
    return entry.promise;
  }

  /** 同一会话只在校验中暂停新请求，其他账号与访客不参与等待。 */
  async function run(context, execute) {
    const key = context.login ? null : sessionKey(context.cookie);
    const active = checks.get(key);
    if (active?.pending) {
      const result = await active.promise;
      if (result !== 'valid') throw failure(result === 'expired' ? 20017 : 'UPSTREAM_AUTH_UNCONFIRMED');
    }
    let response;
    let rejected = false;
    try {
      response = await execute();
    } catch (error) {
      response = error;
      rejected = true;
    }
    const { challenge, code, expired, malformed } = inspect(response);
    if (challenge) report(context, 'challenge', code);
    // 登录流程只观察异常，保留验证码与扫码协议，不能用旧会话触发复核。
    if (context.login) {
      if (expired && !challenge) report(context, 'unknown', 20017);
    } else if (malformed) throw failure('UPSTREAM_AUTH_UNCONFIRMED');
    else if (expired) {
      if (challenge || await confirm(key, context) !== 'expired') throw failure('UPSTREAM_AUTH_UNCONFIRMED');
      // 旧版渲染器和两个 Worker 都按 error_code 处理登录失效。
      if (Number(response.body.error_code ?? response.body.data?.error_code) !== 20017) {
        response = { ...response, body: { ...response.body, error_code: 20017 } };
      }
    }
    if (rejected) throw response;
    return response;
  }

  return { run };
}

module.exports = { createSessionGuard };
