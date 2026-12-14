// Public change history: docs/PUBLIC-CHANGES.md
// 本隔离组合采用官方原生UI，仅保留多Host的读取/模型/预设绑定。
import { bindColdRestoreSelection } from './cold-restore.js'
import { sanitizeStreamFailure, sanitizeTransportDiagnostic } from '../stream-failure.js'
import { bindHostModelCatalogs } from './model-catalog.js'
import { bindAgentPresetTargets } from './agent-presets.js'

const CHANNEL = '/remote-hosts'
const METHODS = new Set(['status', 'discoverAliases', 'add', 'update', 'remove', 'retry', 'disconnect', 'restart', 'exportDiagnostics', 'updateStandardGateway', 'createPairingQr'])
const REQUEST_KEYS = new Set(['id', 'hostId', 'label', 'alias', 'localPort', 'remotePort', 'launch', 'enabled', 'host', 'port', 'tagRemoteWorkspaces', 'publicHost', 'deviceId', 'pairingUri', 'gatewayUrl', 'connectIp'])
const HOST_KEYS = ['id', 'kind', 'label', 'alias', 'transport', 'gatewayUrl', 'connectIp', 'state', 'lastError', 'localPort', 'remotePort', 'launch', 'enabled', 'restartAvailable', 'restartState', 'helperReadable']
const STANDARD_GATEWAY_KEYS = ['enabled', 'host', 'port', 'protocol', 'tagRemoteWorkspaces', 'defaultPort', 'state', 'boundHost', 'boundPort', 'lastError', 'envManaged', 'available', 'tailscaleIp', 'tailscaleDns', 'tlsReady', 'firewallStatus', 'selfTestOk', 'cleanedCount']
const PAIRING_QR_KEYS = ['uri', 'hostId', 'label', 'baseUrl', 'connectIp', 'deviceId', 'expiresAt', 'ttlSec']
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const failure = code => Object.assign(new Error(code), { code })

function responseValue(method, result) {
  if (!record(result) || result.ok !== true) {
    const code = result?.error?.code
    throw failure(typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,80}$/.test(code) ? code : 'HOST_UNAVAILABLE')
  }
  const value = result.value
  if (!record(value)) throw failure('HOST_UNAVAILABLE')
  if (method === 'exportDiagnostics') {
    if (value.schemaVersion !== 1 || value.scope !== 'local-hub-only' || !Array.isArray(value.events) || value.events.length > 512) throw failure('HOST_UNAVAILABLE')
    const fields = ['time', 'phase', 'endpoint', 'code', 'host', 'session', 'closeCode', 'count', 'durationMs', 'lastSeq']
    return Object.freeze({ schemaVersion: 1, scope: value.scope, generatedAt: value.generatedAt, limit: 512,
      dropped: value.dropped, persistenceAvailable: value.persistenceAvailable,
      events: Object.freeze(value.events.map(event => {
        if (!record(event)) throw failure('HOST_UNAVAILABLE')
        return Object.freeze({ ...Object.fromEntries(fields.filter(key => Object.hasOwn(event, key)).map(key => [key, event[key]])), ...sanitizeStreamFailure(event), ...sanitizeTransportDiagnostic(event) })
      })) })
  }
  if (method === 'discoverAliases') {
    if (!Array.isArray(value.aliases) || value.aliases.some(alias => typeof alias !== 'string' || alias.length > 256)) throw failure('HOST_UNAVAILABLE')
    return Object.freeze({ aliases: Object.freeze([...value.aliases]) })
  }
  if (method === 'createPairingQr') {
    if (typeof value.uri !== 'string' || value.uri.length === 0 || value.uri.length > 4096 || typeof value.baseUrl !== 'string' || typeof value.label !== 'string' || !Number.isFinite(value.expiresAt)) {
      throw failure('HOST_UNAVAILABLE')
    }
    return Object.freeze(Object.fromEntries(PAIRING_QR_KEYS.filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]])))
  }
  if (!Array.isArray(value.hosts) || !Number.isInteger(value.suggestedLocalPort)) throw failure('HOST_UNAVAILABLE')
  const hosts = value.hosts.map(host => {
    if (!record(host) || typeof host.id !== 'string' || !['local', 'remote'].includes(host.kind) || typeof host.state !== 'string') throw failure('HOST_UNAVAILABLE')
    return Object.freeze(Object.fromEntries(HOST_KEYS.filter(key => Object.hasOwn(host, key)).map(key => [key, host[key]])))
  })
  const out = { hosts: Object.freeze(hosts), suggestedLocalPort: value.suggestedLocalPort }
  if (record(value.standardGateway)) {
    out.standardGateway = Object.freeze(Object.fromEntries(STANDARD_GATEWAY_KEYS.filter(key => Object.hasOwn(value.standardGateway, key)).map(key => [key, value.standardGateway[key]])))
  }
  return Object.freeze(out)
}

/** Own the official browser RPC binding; UI gets only this stable, bounded API. */
export function createRemoteHostsClient(rpc) {
  if (typeof rpc?.call !== 'function') throw new TypeError('official client RPC binding is required')
  return Object.freeze({
    async call(method, payload = {}, signal) {
      signal?.throwIfAborted()
      if (!METHODS.has(method) || !record(payload) || Object.keys(payload).some(key => !REQUEST_KEYS.has(key))) throw failure('HOST_UNAVAILABLE')
      for (const [key, value] of Object.entries(payload)) {
        if (['localPort', 'remotePort', 'port'].includes(key)) {
          if (!Number.isInteger(value) || value < 1024 || value > 65535) throw failure('HOST_PORT_INVALID')
        } else if (['enabled', 'tagRemoteWorkspaces'].includes(key)) {
          if (typeof value !== 'boolean') throw failure('HOST_UNAVAILABLE')
        } else if (typeof value !== 'string' || value.length > 4096 || value.includes('\0')) throw failure('HOST_UNAVAILABLE')
      }
      return responseValue(method, await rpc.call(CHANNEL, method, { ...payload }, signal))
    },
  })
}

export const inject = ['connection']
export function apply(ctx) {
  const bridge = globalThis.__DSH_BROWSER_HOST_HUB__
  if (bridge) ctx.effect(() => bindColdRestoreSelection(ctx, bridge), 'runtime-interface: cold restore selection')
  ctx.provide('remoteHostsInterface', createRemoteHostsClient(ctx.get('connection').rpc))
  if (!bridge) return
  ctx.inject(['modelDirectories', 'remote', 'sessions'], scope => {
    scope.effect(() => bindHostModelCatalogs(scope, scope.get('modelDirectories'), ctx.get('connection').rpc), 'runtime-interface: host model catalogs')
  })
  ctx.inject(['slots', 'sessions', 'remote'], scope => {
    scope.effect(() => bindAgentPresetTargets({ slots: scope.slots, sessions: scope.sessions,
      rpc: ctx.get('connection').rpc, bridge, on: (...args) => scope.on(...args),
      onRemote: (...args) => scope.remote.$on(...args) }), 'runtime-interface: host agent preset choices')
  })
}
