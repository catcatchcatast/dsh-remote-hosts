// Public change history: docs/PUBLIC-CHANGES.md
import { randomBytes } from 'node:crypto'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import http from 'node:http'
import https from 'node:https'
import { isIP } from 'node:net'
import { homedir, hostname } from 'node:os'
import { basename, join } from 'node:path'
import { validateTarget } from '../rc1-host-carriers/index.js'
import { publicErrorCode, publicHost } from './public.js'
import { DEFAULT_STANDARD_GATEWAY_HOST, DEFAULT_STANDARD_GATEWAY_PORT, loadUiState, mergeTargets, normalizeStandardGatewayState, saveUiState } from './store.js'
import {
  defaultGatewayTlsDir,
  detectTailscaleStatus,
  ensureTailscaleTlsCert,
  isLoopbackHost,
  localInterfaceAddresses,
  reconcileGatewayFirewall,
  resolveSmartBindHost,
  selfTestGatewayHttps,
} from './gateway-provision.js'

export const CHANNEL = '/remote-hosts'
const DEFAULT_GATEWAY_BOOT_RETRY_DELAYS_MS = Object.freeze([
  3000, 5000, 5000, 10000, 10000, 15000, 15000,
  30000, 30000, 30000, 30000, 30000, 30000, 30000, 30000, 30000,
])

function requireHostId(payload) {
  const hostId = payload?.hostId
  if (typeof hostId !== 'string' || hostId.length === 0) throw new Error('HOST_ID_INVALID')
  return hostId
}

function assertRestartPayload(payload) {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload) || Object.keys(payload).some(key => key !== 'hostId')) {
    throw new Error('HOST_RESTART_PARAMS_INVALID')
  }
}

function sanitizeHostId(raw) {
  const slug = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
  if (!slug || slug === 'local' || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(slug)) return ''
  return slug
}

function isConcretePeerIp(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text || isIP(text) === 0) return false
  return text !== '0.0.0.0' && text !== '::' && text !== '127.0.0.1' && text !== '::1'
}

export function parsePairingInput(rawInput) {
  const text = typeof rawInput === 'string' ? rawInput.trim() : ''
  if (!text || text.length > 4096) throw new Error('PAIRING_URI_INVALID')

  let uriString = text
  let jsonFallback = null
  if (text.startsWith('{')) {
    let parsedJson
    try { parsedJson = JSON.parse(text) } catch { throw new Error('PAIRING_URI_INVALID') }
    if (!parsedJson || typeof parsedJson !== 'object' || Array.isArray(parsedJson)) throw new Error('PAIRING_URI_INVALID')
    if (typeof parsedJson.uri === 'string' && parsedJson.uri.trim()) {
      uriString = parsedJson.uri.trim()
      jsonFallback = parsedJson
    } else {
      jsonFallback = parsedJson
      uriString = ''
    }
  }

  let rawUrl = ''
  let code = ''
  let rawId = ''
  let rawLabel = ''
  let rawIp = ''

  if (uriString) {
    let parsed
    try { parsed = new URL(uriString) } catch { throw new Error('PAIRING_URI_INVALID') }
    const validScheme = parsed.protocol === 'dsh-peer:' && (parsed.hostname === 'pair' || parsed.pathname === '//pair' || parsed.pathname === '/pair')
    if (!validScheme) throw new Error('PAIRING_URI_INVALID')
    rawUrl = (parsed.searchParams.get('url') ?? '').trim()
    code = (parsed.searchParams.get('code') ?? '').trim()
    rawId = (parsed.searchParams.get('id') ?? '').trim()
    rawLabel = (parsed.searchParams.get('label') ?? '').trim()
    rawIp = (parsed.searchParams.get('ip') ?? parsed.searchParams.get('connectIp') ?? '').trim()
  }

  if (jsonFallback) {
    if (!rawUrl) rawUrl = String(jsonFallback.url ?? jsonFallback.baseUrl ?? jsonFallback.gatewayUrl ?? '').trim()
    if (!code) code = String(jsonFallback.code ?? '').trim()
    if (!rawId) rawId = String(jsonFallback.id ?? jsonFallback.hostId ?? '').trim()
    if (!rawLabel) rawLabel = String(jsonFallback.label ?? '').trim()
    if (!rawIp) rawIp = String(jsonFallback.ip ?? jsonFallback.connectIp ?? '').trim()
  }

  let gatewayParsed
  try { gatewayParsed = new URL(rawUrl) } catch { throw new Error('PAIRING_URI_INVALID') }
  const validHttps = gatewayParsed.protocol === 'https:' && Boolean(gatewayParsed.hostname)
  const validLoopbackHttp = gatewayParsed.protocol === 'http:' && gatewayParsed.hostname === '127.0.0.1' && Boolean(gatewayParsed.port)
  if (!validHttps && !validLoopbackHttp) throw new Error('PAIRING_URI_INVALID')
  if (!code || code.length < 8 || /\s/.test(code)) throw new Error('PAIRING_URI_INVALID')

  const connectIp = rawIp ? (isIP(rawIp) !== 0 ? rawIp : (() => { throw new Error('PAIRING_URI_INVALID') })()) : ''
  const hostSlug = sanitizeHostId(rawId) || sanitizeHostId(gatewayParsed.hostname.split('.')[0])
  if (!hostSlug) throw new Error('HOST_ID_INVALID')
  const label = rawLabel || hostSlug

  return {
    id: hostSlug,
    label,
    gatewayUrl: gatewayParsed.origin,
    connectIp,
    code,
  }
}

export function defaultRedeemPairing({ gatewayUrl, connectIp = '', code, signal, timeoutMs = 15_000 }) {
  const url = new URL('/_gateway/pair', gatewayUrl)
  const isHttps = url.protocol === 'https:'
  const body = Buffer.from(JSON.stringify({ code }), 'utf8')
  const targetHost = (isHttps && connectIp) ? connectIp : url.hostname
  const port = Number(url.port) || (isHttps ? 443 : 80)

  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason ?? new Error('PAIRING_UNREACHABLE')); return }
    let settled = false
    const finish = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      error ? reject(error) : resolve(value)
    }
    const req = (isHttps ? https : http).request({
      host: targetHost,
      port,
      ...(isHttps ? { servername: url.hostname } : {}),
      method: 'POST',
      path: url.pathname,
      headers: {
        host: url.host,
        'content-type': 'application/json',
        'content-length': String(body.byteLength),
      },
    }, res => {
      const chunks = []
      let bytes = 0
      res.on('data', chunk => {
        bytes += chunk.length
        if (bytes > 16 * 1024) {
          res.destroy()
          finish(new Error('PAIRING_UNREACHABLE'))
          return
        }
        chunks.push(chunk)
      })
      res.on('end', () => {
        const status = res.statusCode ?? 0
        if (status === 401) { finish(new Error('PAIRING_CODE_INVALID')); return }
        if (status === 403) { finish(new Error('PAIRING_NODE_FORBIDDEN')); return }
        if (status === 429) { finish(new Error('PAIRING_RATE_LIMITED')); return }
        if (status !== 200) { finish(new Error('PAIRING_UNREACHABLE')); return }
        let json
        try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { finish(new Error('PAIRING_UNREACHABLE')); return }
        if (json?.ok !== true || typeof json.secret !== 'string' || json.secret.length < 16) {
          finish(new Error('PAIRING_CODE_INVALID'))
          return
        }
        if (json.scope !== 'peer') {
          finish(new Error('PAIRING_SCOPE_INVALID'))
          return
        }
        finish(null, { secret: json.secret, deviceId: String(json.deviceId ?? ''), scope: json.scope })
      })
      res.on('error', () => finish(new Error('PAIRING_UNREACHABLE')))
    })
    const onAbort = () => {
      req.destroy()
      finish(new Error('PAIRING_UNREACHABLE'))
    }
    const timer = setTimeout(() => {
      req.destroy()
      finish(new Error('PAIRING_UNREACHABLE'))
    }, timeoutMs)
    signal?.addEventListener('abort', onAbort, { once: true })
    req.on('error', () => finish(new Error('PAIRING_UNREACHABLE')))
    req.end(body)
  })
}

async function writePeerTokenFile(peerKeysDir, hostId, secret) {
  await mkdir(peerKeysDir, { recursive: true })
  const tokenFile = join(peerKeysDir, `${hostId}.token`)
  const tmp = `${tokenFile}.${process.pid}.${Date.now()}.tmp`
  await writeFile(tmp, `${secret.trim()}\n`, { encoding: 'utf8', mode: 0o600 })
  await rename(tmp, tokenFile)
  return tokenFile
}

export function createDispatcher(deps) {
  const {
    seedTargets,
    webPort,
    storeFile,
    helperReadable = () => false,
    control,
    standardGatewayControl,
    localRuntime,
    localRestartFallback,
    diagnostics,
    localLabel = 'Local',
    peerKeysDir = join(homedir(), '.dsh-mobile', 'peer-keys'),
    tlsDir = defaultGatewayTlsDir(),
    authFileDefault = join(homedir(), '.dsh-mobile', 'gateway-auth.json'),
    detectTailscale = detectTailscaleStatus,
    ensureTlsCert = ensureTailscaleTlsCert,
    reconcileFirewall = reconcileGatewayFirewall,
    selfTestGateway = selfTestGatewayHttps,
    getLocalAddresses = localInterfaceAddresses,
    gatewayBootRetryDelaysMs = DEFAULT_GATEWAY_BOOT_RETRY_DELAYS_MS,
    redeemPairing = defaultRedeemPairing,
    loadState = loadUiState,
    saveState = saveUiState,
  } = deps

  let cachedTailscale = null
  let cachedTailscaleAt = 0
  let lastProvision = null

  async function readTailscale(force = false) {
    const now = Date.now()
    if (!force && cachedTailscale && now - cachedTailscaleAt < 30_000) return cachedTailscale
    try {
      cachedTailscale = await detectTailscale()
    } catch {
      cachedTailscale = { running: false, tailscaleIp: '', dnsName: '', certDomains: [], hostName: '' }
    }
    cachedTailscaleAt = Date.now()
    return cachedTailscale
  }

  async function readState() {
    return loadState(storeFile)
  }

  async function merged() {
    const { targets, removed } = await readState()
    return mergeTargets(seedTargets, targets, removed)
  }

  async function persist(uiTargets, removed, standardGateway) {
    const list = mergeTargets(seedTargets, uiTargets, removed)
    const savedGateway = standardGateway === undefined ? (await readState()).standardGateway : standardGateway
    await saveState(storeFile, uiTargets, removed, savedGateway)
    await control.hydrate(list)
    return list
  }

  function gatewaySnapshot(persistedGateway, ts = cachedTailscale) {
    const ctrl = typeof standardGatewayControl === 'function' ? standardGatewayControl() : standardGatewayControl
    const base = (ctrl && typeof ctrl.snapshot === 'function')
      ? { ...ctrl.snapshot(), available: true }
      : {
          ...(persistedGateway ?? {
            enabled: false,
            host: DEFAULT_STANDARD_GATEWAY_HOST,
            port: DEFAULT_STANDARD_GATEWAY_PORT,
            tagRemoteWorkspaces: true,
          }),
          defaultPort: DEFAULT_STANDARD_GATEWAY_PORT,
          state: 'stopped',
          boundHost: null,
          boundPort: null,
          lastError: null,
          envManaged: false,
          available: false,
        }
    const tlsReady = base.protocol === 'https' && base.state === 'listening'
    const defaultHost = (!persistedGateway && base.enabled !== true && (!base.host || base.host === DEFAULT_STANDARD_GATEWAY_HOST) && ts?.tailscaleIp)
      ? ts.tailscaleIp
      : base.host
    return {
      ...base,
      host: defaultHost,
      ...(ts?.tailscaleIp ? { tailscaleIp: ts.tailscaleIp } : {}),
      ...(ts?.dnsName ? { tailscaleDns: ts.dnsName } : {}),
      tlsReady,
      ...(lastProvision?.firewallStatus ? { firewallStatus: lastProvision.firewallStatus } : {}),
      ...(typeof lastProvision?.selfTestOk === 'boolean' ? { selfTestOk: lastProvision.selfTestOk } : {}),
      ...(Number.isInteger(lastProvision?.cleanedCount) ? { cleanedCount: lastProvision.cleanedCount } : {}),
    }
  }

  function localRestartCapability() {
    if (typeof localRuntime?.status === 'function') {
      const capability = localRuntime.status()
      if (capability?.available === true || typeof localRestartFallback !== 'function') return capability
    }
    if (typeof localRestartFallback === 'function') return { available: true, state: 'ready' }
    return { available: false }
  }

  async function status({ skipTailscale = false } = {}) {
    const [uiState, ts] = await Promise.all([
      readState(),
      skipTailscale ? Promise.resolve(cachedTailscale) : readTailscale(false),
    ])
    const list = mergeTargets(seedTargets, uiState.targets, uiState.removed)
    const live = control.snapshot()
    const local = live.local ?? {}
    const localRestart = localRestartCapability()
    const hosts = [
      publicHost({
        kind: 'local',
        label: localLabel,
        state: local.state,
        lastError: local.lastError ? publicErrorCode(new Error(local.lastError)) : null,
        localPort: webPort,
        helperReadable: helperReadable(webPort),
        restartAvailable: localRestart.available === true,
        restartState: localRestart.state,
      }),
    ]
    for (const target of list) {
      const row = live.remotes?.[target.id] ?? {}
      hosts.push(publicHost({
        ...target,
        remotePort: row.remotePort ?? target.remotePort ?? null,
        kind: 'remote',
        state: row.state,
        lastError: row.lastError ? publicErrorCode(new Error(row.lastError)) : null,
        helperReadable: row.helperReadable === true,
      }))
    }
    return {
      hosts,
      suggestedLocalPort: 0,
      standardGateway: gatewaySnapshot(uiState.standardGateway, ts),
    }
  }

  async function discoverAliases() {
    return { aliases: [] }
  }

  async function add(payload, signal) {
    signal?.throwIfAborted()
    const parsed = parsePairingInput(payload?.pairingUri)
    const explicitId = typeof payload?.id === 'string' && payload.id.trim() ? sanitizeHostId(payload.id) : ''
    if (payload?.id !== undefined && String(payload.id).trim() && !explicitId) throw new Error('HOST_ID_INVALID')
    const id = explicitId || parsed.id
    if (!id || id === 'local') throw new Error('HOST_ID_INVALID')

    const state = await readState()
    const list = mergeTargets(seedTargets, state.targets, state.removed)
    if (list.some(item => item.id === id || item.gatewayUrl === parsed.gatewayUrl)) {
      throw new Error('DUPLICATE_HOST_TARGET')
    }

    const label = typeof payload?.label === 'string' && payload.label.trim() ? payload.label.trim() : parsed.label
    const connectIp = typeof payload?.connectIp === 'string' && payload.connectIp.trim()
      ? (isIP(payload.connectIp.trim()) !== 0 ? payload.connectIp.trim() : (() => { throw new Error('HOST_GATEWAY_URL_INVALID') })())
      : parsed.connectIp

    const redeemed = await redeemPairing({
      gatewayUrl: parsed.gatewayUrl,
      connectIp,
      code: parsed.code,
      signal,
    })
    signal?.throwIfAborted()

    const tokenFile = await writePeerTokenFile(peerKeysDir, id, redeemed.secret)
    const target = validateTarget({
      id,
      label,
      transport: 'gateway',
      gatewayUrl: parsed.gatewayUrl,
      ...(connectIp ? { connectIp } : {}),
      tokenFile,
      enabled: payload?.enabled !== false,
    })
    const nextUi = [
      ...state.targets.filter(item => item?.id !== id),
      { ...target, enabled: payload?.enabled !== false },
    ]
    await persist(nextUi, state.removed.filter(item => item !== id))
    return status()
  }

  async function update(payload, signal) {
    signal?.throwIfAborted()
    const hostId = requireHostId(payload)
    if (hostId === 'local') throw new Error('HOST_LOCAL_READONLY')
    const state = await readState()
    const list = mergeTargets(seedTargets, state.targets, state.removed)
    const current = list.find(target => target.id === hostId)
    if (!current) throw new Error('HOST_NOT_FOUND')

    const nextGatewayUrl = typeof payload.gatewayUrl === 'string' && payload.gatewayUrl.trim()
      ? payload.gatewayUrl.trim()
      : current.gatewayUrl
    const nextConnectIp = payload.connectIp === undefined
      ? current.connectIp
      : (typeof payload.connectIp === 'string' && payload.connectIp.trim()
        ? (isIP(payload.connectIp.trim()) !== 0 ? payload.connectIp.trim() : (() => { throw new Error('HOST_GATEWAY_URL_INVALID') })())
        : undefined)

    const nextTarget = validateTarget({
      ...current,
      label: typeof payload.label === 'string' && payload.label.trim() ? payload.label.trim() : current.label,
      transport: 'gateway',
      gatewayUrl: nextGatewayUrl,
      ...(nextConnectIp ? { connectIp: nextConnectIp } : { connectIp: '' }),
      tokenFile: current.tokenFile,
    })
    if (list.some(item => item.id !== hostId && item.gatewayUrl === nextTarget.gatewayUrl)) {
      throw new Error('DUPLICATE_HOST_TARGET')
    }
    const enabled = payload.enabled === undefined ? current.enabled : payload.enabled !== false
    const replacement = { ...nextTarget, enabled }
    const nextUi = state.targets.some(item => item?.id === hostId)
      ? state.targets.map(item => item?.id === hostId ? replacement : item)
      : [...state.targets, replacement]
    await persist(nextUi, state.removed.filter(item => item !== hostId))
    return status()
  }

  async function remove(payload, signal) {
    signal?.throwIfAborted()
    const hostId = requireHostId(payload)
    if (hostId === 'local') throw new Error('HOST_LOCAL_READONLY')
    const state = await readState()
    const list = mergeTargets(seedTargets, state.targets, state.removed)
    if (!list.some(target => target.id === hostId)) throw new Error('HOST_NOT_FOUND')
    const nextUi = state.targets.filter(item => item?.id !== hostId)
    await persist(nextUi, [...new Set([...state.removed, hostId])])
    return status()
  }

  async function retry(payload, signal) {
    signal?.throwIfAborted()
    const hostId = requireHostId(payload)
    if (hostId === 'local') throw new Error('HOST_LOCAL_READONLY')
    await control.retry(hostId, signal)
    return status()
  }

  async function disconnect(payload, signal) {
    signal?.throwIfAborted()
    const hostId = requireHostId(payload)
    if (hostId === 'local') throw new Error('HOST_LOCAL_READONLY')
    await control.disconnect(hostId, signal)
    return status()
  }

  async function restart(payload, signal) {
    signal?.throwIfAborted()
    assertRestartPayload(payload)
    const hostId = requireHostId(payload)
    if (hostId === 'local') {
      const nativeReady = typeof localRuntime?.restart === 'function'
        && (typeof localRuntime?.status !== 'function' || localRuntime.status()?.available === true)
      const doRestart = nativeReady
        ? () => localRuntime.restart()
        : (typeof localRestartFallback === 'function' ? () => localRestartFallback() : null)
      if (!doRestart) throw new Error('RESTART_UNSUPPORTED')
      const snapshot = await status({ skipTailscale: true })
      await doRestart()
      return {
        ...snapshot,
        hosts: snapshot.hosts.map(host => host.id === 'local' ? { ...host, restartState: 'requested' } : host),
      }
    }
    const list = await merged()
    const current = list.find(target => target.id === hostId)
    if (!current) throw new Error('HOST_NOT_FOUND')
    await control.restart(hostId, signal)
    const snapshot = await status({ skipTailscale: true })
    return {
      ...snapshot,
      hosts: snapshot.hosts.map(host => host.id === hostId ? { ...host, restartState: 'requested' } : host),
    }
  }

  async function updateStandardGateway(payload, signal) {
    signal?.throwIfAborted()
    cancelGatewayBootRetry()
    const ctrl = typeof standardGatewayControl === 'function' ? standardGatewayControl() : standardGatewayControl
    if (!ctrl || typeof ctrl.applyConfig !== 'function') throw new Error('GATEWAY_UNAVAILABLE')
    const state = await readState()
    const current = ctrl.snapshot?.() ?? state.standardGateway ?? {}
    const enabled = payload?.enabled === undefined ? current.enabled === true : payload.enabled === true
    const rawHostInput = payload?.host === undefined ? (current.host ?? DEFAULT_STANDARD_GATEWAY_HOST) : String(payload.host ?? '').trim()
    const tagRemoteWorkspaces = payload?.tagRemoteWorkspaces === undefined ? current.tagRemoteWorkspaces !== false : payload.tagRemoteWorkspaces !== false
    const requestedPort = payload?.port === undefined ? (current.port ?? DEFAULT_STANDARD_GATEWAY_PORT) : payload.port

    // Validate explicit host & port early before touching certs/firewall
    if (rawHostInput && rawHostInput.toLowerCase() !== 'auto') {
      normalizeStandardGatewayState({ enabled, host: rawHostInput, port: requestedPort, tagRemoteWorkspaces })
    } else {
      normalizeStandardGatewayState({ enabled, host: DEFAULT_STANDARD_GATEWAY_HOST, port: requestedPort, tagRemoteWorkspaces })
    }
    const normalizedPort = Number(requestedPort === '' || requestedPort === undefined || requestedPort === null ? DEFAULT_STANDARD_GATEWAY_PORT : requestedPort)
    if (enabled && normalizedPort === webPort) {
      throw new Error('DUPLICATE_HOST_TARGET')
    }

    const previousWasNetwork = current.enabled === true && !isLoopbackHost(current.boundHost || current.host)
    const hadStaleAllowedNodes = Array.isArray(current.allowedNodes) && current.allowedNodes.length > 0 && !Array.isArray(payload?.allowedNodes)
    let cleanedCount = hadStaleAllowedNodes ? 1 : 0

    // Case 1: Disabling gateway — stop listener, clear pending pairing codes, clean managed firewall rules
    if (!enabled) {
      const next = normalizeStandardGatewayState({
        enabled: false,
        host: rawHostInput && rawHostInput.toLowerCase() !== 'auto' ? rawHostInput : (current.host ?? DEFAULT_STANDARD_GATEWAY_HOST),
        port: normalizedPort,
        tagRemoteWorkspaces,
        requireTailscale: false,
        allowedNodes: [],
        authFile: payload?.authFile === undefined ? current.authFile : payload.authFile,
      })
      await ctrl.applyConfig({ ...next, tlsCertFile: '', tlsKeyFile: '', allowedNodes: [] })
      let fwStatus = 'ok'
      if (previousWasNetwork) {
        const fwRes = await reconcileFirewall({ enabled: false, host: next.host, port: next.port })
        fwStatus = fwRes.status
        cleanedCount += fwRes.cleanedRules?.length ?? 0
      }
      await saveState(storeFile, state.targets, state.removed, next)
      lastProvision = { tlsReady: false, firewallStatus: fwStatus, selfTestOk: false, cleanedCount }
      return status()
    }

    // Case 2: Enabling on explicit loopback (127.0.0.1 / ::1) — local testing mode, strip stale TLS/Tailscale/firewall residue
    if (rawHostInput && rawHostInput.toLowerCase() !== 'auto' && isLoopbackHost(rawHostInput)) {
      const next = normalizeStandardGatewayState({
        enabled: true,
        host: rawHostInput,
        port: normalizedPort,
        tagRemoteWorkspaces,
        requireTailscale: false,
        allowedNodes: [],
        authFile: payload?.authFile === undefined ? current.authFile : payload.authFile,
      })
      const applied = await ctrl.applyConfig({ ...next, tlsCertFile: '', tlsKeyFile: '', allowedNodes: [] })
      let fwStatus = 'ok'
      if (previousWasNetwork) {
        const fwRes = await reconcileFirewall({ enabled: false, host: next.host, port: next.port })
        fwStatus = fwRes.status
        cleanedCount += fwRes.cleanedRules?.length ?? 0
      }
      const probe = await selfTestGateway({ protocol: 'http', connectIp: '127.0.0.1', dnsName: '127.0.0.1', port: applied.boundPort })
      if (!probe.ok) throw new Error('GATEWAY_SELF_TEST_FAILED')
      await saveState(storeFile, state.targets, state.removed, next)
      lastProvision = { tlsReady: false, firewallStatus: fwStatus, selfTestOk: true, cleanedCount }
      return status()
    }

    // Case 3: Enabling network-facing multi-host gateway — full auto-provision:
    // detect Tailscale -> auto-heal host -> auto-issue/validate TLS & clean stale certs
    // -> reconcile OS firewall -> live rebind -> real HTTPS+SNI self-test -> persist clean state
    const ts = await readTailscale(true)
    signal?.throwIfAborted()
    if (!ts.running || !ts.tailscaleIp) {
      throw new Error('GATEWAY_TAILSCALE_UNAVAILABLE')
    }
    const resolvedHost = resolveSmartBindHost(rawHostInput, ts.tailscaleIp, getLocalAddresses())
    if (!ts.dnsName || (Array.isArray(ts.certDomains) && ts.certDomains.length === 0)) {
      throw new Error('GATEWAY_TAILSCALE_HTTPS_DISABLED')
    }

    let certFile = payload?.tlsCertFile
    let keyFile = payload?.tlsKeyFile
    let certRenewed = false
    let certDns = ts.dnsName
    if (!certFile || !keyFile) {
      const certRes = await ensureTlsCert({ dnsName: ts.dnsName, tlsDir })
      signal?.throwIfAborted()
      certFile = certRes.certFile
      keyFile = certRes.keyFile
      certRenewed = certRes.renewed === true
      certDns = certRes.dnsName || ts.dnsName
      cleanedCount += certRes.cleanedFiles?.length ?? 0
    }

    const fwRes = await reconcileFirewall({ enabled: true, host: resolvedHost, port: normalizedPort })
    signal?.throwIfAborted()
    cleanedCount += fwRes.cleanedRules?.length ?? 0

    const next = normalizeStandardGatewayState({
      enabled: true,
      host: resolvedHost,
      port: normalizedPort,
      tagRemoteWorkspaces,
      tlsCertFile: certFile,
      tlsKeyFile: keyFile,
      requireTailscale: payload?.requireTailscale === undefined ? true : payload.requireTailscale === true,
      allowedNodes: Array.isArray(payload?.allowedNodes) ? payload.allowedNodes : [],
      authFile: payload?.authFile === undefined ? (current.authFile || authFileDefault) : payload.authFile,
    })

    const applied = await ctrl.applyConfig({ ...next, allowedNodes: next.allowedNodes ?? [] }, { forceRebind: certRenewed })
    const probeIp = isConcretePeerIp(applied.boundHost) ? applied.boundHost : ts.tailscaleIp
    const probe = await selfTestGateway({
      protocol: 'https',
      connectIp: probeIp,
      dnsName: certDns,
      port: applied.boundPort,
    })
    if (!probe.ok) {
      throw new Error('GATEWAY_SELF_TEST_FAILED')
    }

    await saveState(storeFile, state.targets, state.removed, next)
    lastProvision = {
      tlsReady: true,
      firewallStatus: fwRes.status,
      selfTestOk: true,
      cleanedCount,
    }
    return status()
  }

  async function createPairingQr(payload, signal) {
    signal?.throwIfAborted()
    const requestedHostId = typeof payload?.hostId === 'string' ? payload.hostId.trim() : ''
    if (requestedHostId && requestedHostId !== 'local') {
      const list = await merged()
      const remoteTarget = list.find(target => target.id === requestedHostId)
      if (remoteTarget) {
        if (typeof control?.createPairingQr !== 'function') throw new Error('GATEWAY_UNAVAILABLE')
        return control.createPairingQr(remoteTarget.id, signal)
      }
    }
    const ctrl = typeof standardGatewayControl === 'function' ? standardGatewayControl() : standardGatewayControl
    if (!ctrl || typeof ctrl.createPairingCode !== 'function') throw new Error('GATEWAY_UNAVAILABLE')
    const snap = ctrl.snapshot?.() ?? {}
    if (snap.state !== 'listening' || !snap.boundPort) throw new Error('GATEWAY_UNAVAILABLE')

    const certBase = snap.tlsCertFile ? basename(String(snap.tlsCertFile)).replace(/\.(crt|pem|cer)$/i, '') : ''
    const hasDnsCert = /^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/i.test(certBase)
    const proto = snap.protocol === 'https' ? 'https' : 'http'
    const publicHost = (typeof payload?.publicHost === 'string' && payload.publicHost.trim())
      ? payload.publicHost.trim()
      : (hasDnsCert ? certBase : (snap.boundHost && snap.boundHost !== '0.0.0.0' ? snap.boundHost : hostname()))
    if (proto !== 'https' && !isLoopbackHost(publicHost) && !isLoopbackHost(snap.boundHost)) {
      throw new Error('GATEWAY_TLS_FILES_REQUIRED')
    }
    const baseUrl = `${proto}://${publicHost}:${snap.boundPort}`
    let connectIp = isConcretePeerIp(snap.boundHost) ? snap.boundHost : ''
    if (!connectIp && !isLoopbackHost(publicHost)) {
      const ts = await readTailscale(false)
      if (isConcretePeerIp(ts?.tailscaleIp)) connectIp = ts.tailscaleIp
    }

    const rawSlug = (hasDnsCert ? certBase.split('.')[0] : hostname())
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
    const hostId = (typeof payload?.hostId === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(payload.hostId.trim()))
      ? payload.hostId.trim()
      : (rawSlug || 'dsh-host')
    const defaultLabel = rawSlug
      ? rawSlug.split(/[-_]+/).filter(Boolean).map(p => p[0].toUpperCase() + p.slice(1)).join(' ')
      : localLabel
    const label = (typeof payload?.label === 'string' && payload.label.trim())
      ? payload.label.trim()
      : defaultLabel
    const deviceId = (typeof payload?.deviceId === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(payload.deviceId.trim()))
      ? payload.deviceId.trim()
      : `peer-${randomBytes(4).toString('hex')}`
    const ttlMs = 120_000
    const { code, expiresAt } = ctrl.createPairingCode({ deviceId, label: `Peer (${deviceId})`, scope: 'peer', ttlMs })
    const params = new URLSearchParams({ id: hostId, label, url: baseUrl, code })
    if (connectIp) params.set('ip', connectIp)
    return {
      uri: `dsh-peer://pair?${params.toString()}`,
      hostId,
      label,
      baseUrl,
      ...(connectIp ? { connectIp } : {}),
      deviceId,
      expiresAt,
      ttlSec: Math.round(ttlMs / 1000),
    }
  }

  async function exportDiagnostics() {
    if (typeof diagnostics?.snapshot !== 'function') throw new Error('HOST_UNAVAILABLE')
    return diagnostics.snapshot()
  }

  const handlers = { exportDiagnostics, status, discoverAliases, add, update, remove, retry, disconnect, restart, updateStandardGateway, createPairingQr }

  async function dispatch(endpoint, payload, signal) {
    try {
      signal?.throwIfAborted()
      const handler = handlers[endpoint]
      if (handler === undefined) throw new Error('HOST_UNAVAILABLE')
      return { ok: true, value: await handler(payload ?? {}, signal) }
    } catch (error) {
      const code = publicErrorCode(error)
      return { ok: false, error: { code, message: code, details: {} } }
    }
  }
  let gatewayHydrated = false
  let gatewayRetryTimer = null
  let gatewayRetryGen = 0
  let disposed = false

  function cancelGatewayBootRetry() {
    gatewayRetryGen += 1
    if (gatewayRetryTimer !== null) {
      clearTimeout(gatewayRetryTimer)
      gatewayRetryTimer = null
    }
  }

  function isLocalAddressReady(host) {
    const trimmed = typeof host === 'string' ? host.trim() : ''
    if (!trimmed || trimmed === '0.0.0.0' || trimmed === '::') return true
    if (isIP(trimmed) === 0) return true
    try {
      const addrs = getLocalAddresses()
      if (addrs instanceof Set) return addrs.size === 0 || addrs.has(trimmed)
      if (Array.isArray(addrs)) return addrs.length === 0 || addrs.includes(trimmed)
    } catch { /* fall through and let applyConfig probe */ }
    return true
  }

  function scheduleGatewayBootRetry(targetConfig, attempt = 0) {
    if (disposed || !targetConfig || targetConfig.enabled !== true) return
    const delays = Array.isArray(gatewayBootRetryDelaysMs) ? gatewayBootRetryDelaysMs : DEFAULT_GATEWAY_BOOT_RETRY_DELAYS_MS
    if (attempt >= delays.length) return
    cancelGatewayBootRetry()
    const gen = gatewayRetryGen
    const delayMs = Math.max(1, Number(delays[attempt]) || 3000)
    gatewayRetryTimer = setTimeout(() => {
      gatewayRetryTimer = null
      if (disposed || gen !== gatewayRetryGen) return
      void (async () => {
        const ctrl = typeof standardGatewayControl === 'function' ? standardGatewayControl() : standardGatewayControl
        if (!ctrl || typeof ctrl.applyConfig !== 'function') return
        const snap = ctrl.snapshot?.()
        if (snap?.envManaged === true || snap?.state === 'listening') return
        if (!isLocalAddressReady(targetConfig.host)) {
          scheduleGatewayBootRetry(targetConfig, attempt + 1)
          return
        }
        try {
          await ctrl.applyConfig(targetConfig, { preserveDesiredOnFailure: true })
        } catch (error) {
          if (disposed || gen !== gatewayRetryGen) return
          if (publicErrorCode(error) === 'GATEWAY_HOST_INVALID') {
            scheduleGatewayBootRetry(targetConfig, attempt + 1)
          }
        }
      })()
    }, delayMs)
    gatewayRetryTimer.unref?.()
  }

  async function hydrateStandardGateway() {
    if (gatewayHydrated) return
    const ctrl = typeof standardGatewayControl === 'function' ? standardGatewayControl() : standardGatewayControl
    if (!ctrl || typeof ctrl.applyConfig !== 'function') return
    gatewayHydrated = true
    const state = await readState()
    if (state.standardGateway && ctrl.snapshot?.()?.envManaged !== true) {
      try {
        await ctrl.applyConfig(state.standardGateway, { preserveDesiredOnFailure: true })
      } catch (error) {
        if (state.standardGateway.enabled === true && publicErrorCode(error) === 'GATEWAY_HOST_INVALID') {
          scheduleGatewayBootRetry(state.standardGateway, 0)
        }
      }
    }
  }
  dispatch.hydrateStandardGateway = hydrateStandardGateway
  dispatch.dispose = () => {
    disposed = true
    cancelGatewayBootRetry()
  }
  dispatch.boot = async () => {
    const state = await readState()
    await control.hydrate(mergeTargets(seedTargets, state.targets, state.removed))
    await hydrateStandardGateway()
  }
  return dispatch
}
