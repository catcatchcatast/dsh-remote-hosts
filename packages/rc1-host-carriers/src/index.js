// Public change history: docs/PUBLIC-CHANGES.md
// 只在连接参数变化时重建Host并释放旧生命周期链接；废弃SSH互联，统一走HTTPS/回环网关直连。
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { normalizeRuntimeVersion, createInteractionPeerClient, classifyStreamFailure, markStreamFailure } from 'dsh-runtime-interface'
import { lazyCarrier } from './lazy-carrier.js'

export const name = 'rc1-host-carriers'
export const inject = ['webServer', 'runtimeInterface']
export const OFFICIAL_UPSTREAM_VERSION = '0.1.5-rc.2'
export const REMOTE_UPSTREAM_VERSION = '0.1.2-rc.1'

export function isGatewayTarget(target) {
  return Boolean(
    target
    && typeof target === 'object'
    && (target.transport === 'gateway' || (target.transport === undefined && typeof target.gatewayUrl === 'string' && target.gatewayUrl.trim().length > 0))
    && typeof target.gatewayUrl === 'string'
    && target.gatewayUrl.trim().length > 0
    && typeof target.tokenFile === 'string'
    && target.tokenFile.trim().length > 0,
  )
}

export function validateTarget(target) {
  if (!target || typeof target !== 'object' || Array.isArray(target)) throw new Error('HOST_ID_INVALID')
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(target.id ?? '') || target.id === 'local') throw new Error('HOST_ID_INVALID')
  if (![undefined, 'gateway'].includes(target.transport)) throw new Error('HOST_TRANSPORT_INVALID')
  if (![undefined, 'desktop'].includes(target.runtime)) throw new Error('HOST_RUNTIME_INVALID')
  let parsed
  try { parsed = new URL(target.gatewayUrl ?? '') } catch { throw new Error('HOST_GATEWAY_URL_INVALID') }
  const validHttps = parsed.protocol === 'https:' && Boolean(parsed.hostname)
  const validLoopbackHttp = parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1' && Boolean(parsed.port)
  if (!validHttps && !validLoopbackHttp) throw new Error('HOST_GATEWAY_URL_INVALID')
  if (typeof target.tokenFile !== 'string' || !target.tokenFile.trim()) throw new Error('HOST_TOKEN_FILE_REQUIRED')
  const connectIp = typeof target.connectIp === 'string' ? target.connectIp.trim() : ''
  if (connectIp && /[\s/\\?#\0]/.test(connectIp)) throw new Error('HOST_GATEWAY_URL_INVALID')
  return {
    id: target.id,
    label: typeof target.label === 'string' && target.label.trim() ? target.label.trim() : target.id,
    transport: 'gateway',
    gatewayUrl: parsed.origin,
    ...(connectIp ? { connectIp } : {}),
    tokenFile: target.tokenFile.trim(),
    ...(target.runtime === 'desktop' ? { runtime: 'desktop' } : {}),
    ...(target.upstreamVersion === undefined ? {} : { upstreamVersion: target.upstreamVersion }),
    ...(target.enabled === undefined ? {} : { enabled: target.enabled !== false }),
  }
}

// 仅保旧配置比较/校验；传输实际版本必须来自该次已鉴权连接。
function configuredVersion(target) {
  return target?.upstreamVersion === undefined
    ? REMOTE_UPSTREAM_VERSION
    : normalizeRuntimeVersion(target.upstreamVersion)
}

/** Keep lifecycle and the legacy file proxy outside the runtime interface. */
function exposeCarrier({ hostId, carrier, label, version, raw, runtimeInterface }) {
  const wrapped = runtimeInterface.wrapHostCarrier({
    hostId,
    carrier,
    upstreamVersion: version,
    identity: { hostId },
  })
  return {
    ...wrapped,
    label,
    getState: carrier.getState?.bind(carrier),
    onStateChange: carrier.onStateChange?.bind(carrier),
    waitReady: carrier.waitReady?.bind(carrier),
    wake: carrier.wake?.bind(carrier),
    connect: carrier.connect?.bind(carrier),
    close: carrier.close?.bind(carrier),
    // file-proxy.js is the only existing raw transport consumer. Keep this
    // compatibility field on the carrier record while call/open stay wrapped.
    ...(typeof raw === 'function' ? { raw } : {}),
  }
}

export async function connectGatewayCarrier(target, lifetime, createCarrier, WebSocket, { diagnostics } = {}) {
  const validated = validateTarget(target)
  lifetime.throwIfAborted()
  const entryId = randomUUID()
  const controller = new AbortController()
  const signal = AbortSignal.any([lifetime, controller.signal])
  let resolveClosed
  const closed = new Promise(resolve => { resolveClosed = resolve })
  let ended = false
  const close = () => {
    if (ended) return
    ended = true
    controller.abort()
    resolveClosed()
  }
  const abort = () => close()
  lifetime.addEventListener('abort', abort, { once: true })
  closed.then(() => lifetime.removeEventListener('abort', abort))

  let secret = ''
  try {
    secret = readFileSync(validated.tokenFile, 'utf8').trim()
  } catch {
    close()
    throw new Error('HOST_CONNECTION_FAILED_BOOTSTRAP_READ')
  }
  if (!secret) {
    close()
    throw new Error('HOST_CONNECTION_FAILED_BOOTSTRAP_READ')
  }
  const url = new URL(validated.gatewayUrl)
  const origin = url.origin
  const remotePort = Number(url.port) || (url.protocol === 'https:' ? 443 : 80)
  try {
    const carrier = await createCarrier(origin, null, WebSocket, signal, {
      allowHttps: true,
      bearerToken: secret,
      extraHeaders: { 'X-DSH-Gateway-Scope': 'local' },
      connectIp: validated.connectIp ?? '',
      diagnostics,
      hostId: validated.id,
      entryId,
    })
    signal.throwIfAborted()
    return { carrier, closed, close, entryId, signal, localPort: null, remotePort }
  } catch (error) {
    const failure = classifyStreamFailure(error?.name === 'TimeoutError' ? { code: 'ETIMEDOUT' } : error)
    close()
    if (lifetime.aborted) lifetime.throwIfAborted()
    const wrapped = new Error('HOST_CONNECTION_FAILED_AUTHENTICATION')
    throw failure.reason === 'unknown' ? wrapped : markStreamFailure(wrapped, failure)
  }
}

function sanitizeGatewaySeeds(seedTargets) {
  const out = []
  for (const target of seedTargets ?? []) {
    if (!isGatewayTarget(target)) {
      console.warn(`[dsh-remote-hosts] ignoring retired non-gateway seed target: ${target?.id ?? '<unknown>'}`)
      continue
    }
    out.push(validateTarget(target))
  }
  return out
}

export function createRemoteHostControl({ seedTargets, createCarrier, WebSocket, perHost, localCarrier, lifetime, runtimeInterface, onHostAdded }) {
  const seed = sanitizeGatewaySeeds(seedTargets)
  const hostLife = new Map()
  const lastError = new Map()
  const resolvedPorts = new Map()
  let live = seed.map(target => ({ ...target, enabled: target.enabled !== false }))

  function sameConnection(before, after) {
    return before !== undefined
      && ['transport', 'gatewayUrl', 'connectIp', 'tokenFile', 'runtime'].every(key => before[key] === after[key])
      && configuredVersion(before) === configuredVersion(after)
  }

  function stop(id) {
    hostLife.get(id)?.abort()
    hostLife.delete(id)
    resolvedPorts.delete(id)
    const carrier = perHost.get(id)
    if (id !== 'local' && carrier) {
      carrier.close()
      perHost.delete(id)
    }
  }

  function attach(target) {
    if (target.enabled === false) return
    const added = !perHost.has(target.id)
    stop(target.id)
    const life = new AbortController()
    const linked = () => life.abort()
    if (lifetime.aborted) life.abort(lifetime.reason)
    else lifetime.addEventListener('abort', linked, { once: true, signal: life.signal })
    hostLife.set(target.id, life)
    configuredVersion(target)
    const lazy = lazyCarrier(async signal => {
      let entry
      try {
        entry = await connectGatewayCarrier(target, signal, createCarrier, WebSocket, { diagnostics: runtimeInterface.diagnostics })
        resolvedPorts.set(target.id, { localPort: null, remotePort: entry.remotePort })
        const version = await runtimeInterface.readHostRuntimeVersion(entry.carrier, signal)
        signal.throwIfAborted()
        const carrier = runtimeInterface.wrapHostCarrier({
          hostId: target.id,
          carrier: entry.carrier,
          upstreamVersion: version ?? configuredVersion(target),
          versionConfirmed: version !== undefined,
          versionSignal: entry.signal,
          identity: { hostId: target.id },
        })
        lastError.delete(target.id)
        return { ...entry, carrier }
      } catch (error) {
        entry?.close('runtime-version-unavailable')
        lastError.set(target.id, error?.message)
        throw error
      }
    }, life.signal, { diagnostics: runtimeInterface.diagnostics, hostId: target.id })
    const carrier = {
      ...lazy,
      hostId: target.id,
      label: target.label,
      signal: life.signal,
      runtimeInterfaceCarrier: true,
      get upstreamVersion() { return lazy.upstreamVersion },
      interactions: createInteractionPeerClient(lazy),
    }
    perHost.set(target.id, carrier)
    if (added) onHostAdded?.(target.id)
  }

  for (const target of live) attach(target)

  return {
    getConfiguredTargets: () => seed,
    snapshot() {
      const remotes = {}
      for (const target of live) {
        const state = perHost.get(target.id)?.getState?.() ?? (target.enabled === false ? 'disabled' : 'offline')
        remotes[target.id] = {
          state,
          lastError: lastError.get(target.id) ?? null,
          helperReadable: state === 'connected',
          localPort: null,
          remotePort: resolvedPorts.get(target.id)?.remotePort ?? null,
        }
      }
      return {
        local: { state: localCarrier.getState(), lastError: lastError.get('local') ?? null },
        remotes,
      }
    },
    async hydrate(list) {
      const previous = new Map(live.map(target => [target.id, target]))
      live = (list ?? []).filter(isGatewayTarget).map(target => ({ ...validateTarget(target), enabled: target.enabled !== false }))
      const keep = new Set(live.filter(target => target.enabled !== false).map(target => target.id))
      for (const id of [...perHost.keys()]) {
        if (id !== 'local' && !keep.has(id)) stop(id)
      }
      for (const target of live) {
        if (target.enabled === false) stop(target.id)
        else if (previous.get(target.id)?.enabled !== false && sameConnection(previous.get(target.id), target)) {
          const existing = perHost.get(target.id)
          if (existing) existing.label = target.label
        } else attach(target)
      }
    },
    async disconnect(id) {
      if (id === 'local') throw new Error('HOST_LOCAL_READONLY')
      if (!live.some(target => target.id === id)) throw new Error('HOST_NOT_FOUND')
      stop(id)
    },
    async retry(id, requestSignal) {
      if (id === 'local') throw new Error('HOST_LOCAL_READONLY')
      const target = live.find(item => item.id === id)
      if (!target || target.enabled === false) throw new Error('HOST_NOT_FOUND')
      requestSignal?.throwIfAborted()
      attach(target)
      await perHost.get(id).connect(requestSignal)
    },
    async restart(id, requestSignal) {
      if (id === 'local') throw new Error('HOST_LOCAL_READONLY')
      const target = live.find(item => item.id === id)
      if (!target) throw new Error('HOST_NOT_FOUND')
      const host = perHost.get(id)
      if (!host || typeof host.raw !== 'function') throw new Error('HOST_NOT_FOUND')
      if (typeof host.getState === 'function' && host.getState() !== 'connected') throw new Error('RESTART_FAILED')
      const rpcId = randomUUID()
      const timeoutSignal = AbortSignal.timeout(20_000)
      const signal = requestSignal ? AbortSignal.any([requestSignal, timeoutSignal]) : timeoutSignal
      const response = await host.raw('/remote-hosts/restart', {
        method: 'POST',
        signal,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId, method: 'restart', payload: { hostId: 'local' } }),
      })
      if (!response.ok) { await response.body?.cancel(); throw new Error('RESTART_FAILED') }
      const reply = await response.json()
      if (reply.result?.ok !== true || !reply.result.value?.hosts?.some(row => row.id === 'local' && row.restartState === 'requested')) {
        throw new Error(reply.result?.error?.code ?? 'RESTART_FAILED')
      }
    },
    async createPairingQr(id, requestSignal) {
      if (id === 'local') throw new Error('HOST_LOCAL_READONLY')
      const target = live.find(item => item.id === id)
      if (!target) throw new Error('HOST_NOT_FOUND')
      const host = perHost.get(id)
      if (!host || typeof host.raw !== 'function') throw new Error('GATEWAY_UNAVAILABLE')
      const rpcId = randomUUID()
      const response = await host.raw('/remote-hosts/createPairingQr', {
        method: 'POST',
        signal: requestSignal,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId, method: 'createPairingQr', payload: {} }),
      })
      if (!response.ok) { await response.body?.cancel(); throw new Error('GATEWAY_UNAVAILABLE') }
      const reply = await response.json()
      if (reply.result?.ok !== true || typeof reply.result.value?.uri !== 'string') {
        throw new Error(reply.result?.error?.code ?? 'GATEWAY_UNAVAILABLE')
      }
      return reply.result.value
    },
  }
}

export async function apply(ctx, config = {}) {
  const [{ createCarrier }, { default: WebSocket }] = await Promise.all([
    import('dsh-runtime-interface/http-carrier'), import('ws'),
  ])
  const runtimeInterface = ctx.runtimeInterface
  if (!runtimeInterface || typeof runtimeInterface.wrapHostCarrier !== 'function' || !runtimeInterface.connection || typeof runtimeInterface.connection.authenticatedUrl !== 'function') throw new TypeError('runtimeInterface with connection/wrapHostCarrier is required')
  const localVersion = config.upstreamVersion === undefined
    ? runtimeInterface.upstreamVersion
    : normalizeRuntimeVersion(config.upstreamVersion)
  if (localVersion !== runtimeInterface.upstreamVersion) throw new Error('LOCAL_UPSTREAM_VERSION_MISMATCH')
  const targets = sanitizeGatewaySeeds(config.targets ?? [])
  const ids = new Set(['local'])
  for (const target of targets) {
    if (ids.has(target.id)) throw new Error('DUPLICATE_HOST_TARGET')
    ids.add(target.id)
  }
  const lifetime = new AbortController()
  const perHost = new Map()
  const origin = `http://127.0.0.1:${ctx.webServer.port}`
  const localLazy = lazyCarrier(async signal => {
    const entryId = randomUUID()
    return { entryId, carrier: await createCarrier(origin, runtimeInterface.connection.authenticatedUrl(origin + '/'), WebSocket, signal, { diagnostics: runtimeInterface.diagnostics, hostId: 'local', entryId }), close() {} }
  }, lifetime.signal, { diagnostics: runtimeInterface.diagnostics, hostId: 'local' })
  const localCarrier = exposeCarrier({
    hostId: 'local',
    carrier: localLazy,
    label: 'Local',
    version: localVersion,
    raw: localLazy.raw.bind(localLazy),
    runtimeInterface,
  })
  perHost.set('local', localCarrier)
  ctx.provide('perHost', perHost)
  ctx.provide('remoteHostsControl', createRemoteHostControl({
    seedTargets: targets,
    createCarrier,
    WebSocket,
    perHost,
    localCarrier,
    lifetime: lifetime.signal,
    runtimeInterface,
    onHostAdded: id => ctx.emit('remote-hosts/host-added', id),
  }))
  ctx.effect(() => () => lifetime.abort(), 'rc1-host-carriers: close owned transports')
}
