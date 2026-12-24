const { createRequire } = require('node:module')

let proxy = null

/** Resolve explicit ASAR paths in external workers and bundle the main process's normal imports. */
function configureMediaProxy(server, modules = {}) {
  if (proxy?.server === server) return
  if (!server) { proxy = null; return }
  const loadWorkerDependency = createRequire(__filename)
  const { HttpProxyAgent } = modules.http ? loadWorkerDependency(modules.http) : require('http-proxy-agent')
  const { HttpsProxyAgent } = modules.https ? loadWorkerDependency(modules.https) : require('https-proxy-agent')
  proxy = { server, http: new HttpProxyAgent(server), https: new HttpsProxyAgent(server) }
}

/** Pin the previously validated media DNS result even when connecting through a proxy. */
async function mediaRequestRoute(original, options, bypass) {
  const route = proxy
  if (!route || bypass || typeof options.lookup !== 'function') return { url: original, options }
  const target = new URL(original)
  const address = await new Promise((resolve, reject) => options.lookup(target.hostname, {}, (error, ip) => error ? reject(error) : resolve(ip)))
  if (options.signal?.aborted) throw Object.assign(new Error('Cancelled'), { name: 'AbortError' })
  const secure = target.protocol === 'https:'
  const routed = new URL(target)
  routed.hostname = address.includes(':') ? `[${address}]` : address
  const headers = { ...options.headers, Host: target.host }
  return { url: routed, options: { ...options, headers, servername: target.hostname, agent: secure ? route.https : route.http,
    ...(secure ? {} : { path: routed.href }) } }
}

module.exports = { configureMediaProxy, mediaRequestRoute }
