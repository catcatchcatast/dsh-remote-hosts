// Public change history: docs/PUBLIC-CHANGES.md
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual, promisify } from 'node:util'
import { gzip as zlibGzip } from 'node:zlib'
import { InteractionView } from './interaction-view.js'
import { createDirectoryCache } from './directory-cache.js'
// Public change history: docs/PUBLIC-CHANGES.md
import { isCoreInteractionFrame, decodeBrowserInteractionResult, ADMIN_CATALOG_ENDPOINTS } from 'dsh-runtime-interface'
// Public change history: docs/PUBLIC-CHANGES.md
import { sessionAccountPath } from 'dsh-runtime-interface/http-carrier'
import { createFileProxyHandler, relayWorkspaceFileBytes, fileProxyBootstrap, FILE_PROXY_PREFIX, NATIVE_FILE_UPLOAD_PATH } from './file-proxy.js'
// Public change history: docs/PUBLIC-CHANGES.md
import { FilePreviewCache } from './file-preview-cache.js'
import { FILE_PREVIEW_PATH, createFilePreviewHandler } from './file-preview.js'
import { readBootstrapHostInventory, readInventory, registerHostInventory } from './host-selector.js'
import { BROWSER_STREAM_PATH, registerStreamMux, serveStreamSocket } from './stream-mux.js'
import { createStandardGateway, createStandardGatewayController, registerStandardGateway, resolveStandardGatewayConfig, DEFAULT_STANDARD_GATEWAY_HOST, DEFAULT_STANDARD_GATEWAY_PORT, OFFICIAL_REMOTE_MUX_PATH, tagWorkspaceFrame } from './standard-gateway.js'
import { attachDeviceHubBridge } from './device-hub-bridge.js'
// Public change history: docs/PUBLIC-CHANGES.md
import { CURRENT_RUNTIME_VERSION, LEGACY_RUNTIME_VERSION, canonicalToBrowserWire, createBrowserStreamEncoder, normalizeRuntimeVersion, upstreamToCanonicalWire, wrapHostCarrier, classifyStreamFailure, markStreamFailure, sanitizeStreamFailure, streamFailureDiagnosticCode } from 'dsh-runtime-interface'
import { WORKSPACE_FILE_ENDPOINTS, OFFICE_TO_PDF_ENDPOINTS, WORKSPACE_BINARY_ENDPOINTS, workspaceFileBytesRequest, workspaceIdentityReferences, mapWorkspaceRequest, scopeWorkspaceValue, scopeWorkspaceFrame } from 'dsh-runtime-interface'
import { canonicalControlFrames, isWeb022RuntimeVersion, isWeb040RuntimeVersion, scopeProjection, scopeJobFrame, createJobStreamEncoder, applyControlQueue } from 'dsh-runtime-interface'
import { decodeBrowserRequest, encodeBrowserResponse, browserStreamFailureCodecSource, browserColdRestoreReaderSource } from 'dsh-runtime-interface/browser'

export { BROWSER_STREAM_PATH, registerStreamMux, serveStreamSocket } from './stream-mux.js'
export { createStandardGateway, createStandardGatewayController, registerStandardGateway, resolveStandardGatewayConfig, classifyGatewayListenError, isNonRelativeWorkspacePath, resolveRelativeWorkspacePath, MAX_LOCAL_ADAPT_JSON_BYTES, DEFAULT_STANDARD_GATEWAY_HOST, DEFAULT_STANDARD_GATEWAY_PORT, OFFICIAL_REMOTE_MUX_PATH, tagWorkspaceFrame } from './standard-gateway.js'

const COLD_DIRECTORY_PHASE = Symbol('cold directory response phase')
const coldDirectoryHeaders = result => result?.[COLD_DIRECTORY_PHASE] ? { 'X-DSH-Cold-Directory': result[COLD_DIRECTORY_PHASE] } : {}
const DEFAULT_BASE_URL = 'http://dsh.invalid/'
const DEFAULT_API_PREFIX = '/api'
const DEFAULT_BFF_API_PREFIX = '/api/browser-host-hub-rc1'
const DEFAULT_RETRY_DELAY_MS = 25
const DEFAULT_MAX_RETRY_DELAY_MS = 30_000
const DEFAULT_INITIAL_BASELINE_TIMEOUT_MS = 100
const DEFAULT_MAX_REQUEST_BYTES = 64 * 1024 * 1024
const DEFAULT_CONTROL_COALESCE_MS = 1_000
const DEFAULT_ACTIVITY_COALESCE_MS = 2_500
const MAX_ACTIVITY_TRACKED_SESSIONS = 4096
const COALESCIBLE_CONTROL_PROJECTION_KEYS = new Set([
  'sessionStats',
  'tokenUsage',
  'contextPressure',
  'contextBreakdown',
  'turnOutline',
  'subagentCatalog',
  'subagentTiming',
  'sessionListMetadata',
])

function isCoalescibleControlProjection(frame) {
  if (!frame || frame.type !== 'projection' || typeof frame.sessionId !== 'string') return false
  if (Array.isArray(frame.changes)) {
    return frame.changes.length > 0 && frame.changes.every(change => change && COALESCIBLE_CONTROL_PROJECTION_KEYS.has(change.key))
  }
  return typeof frame.key === 'string' && COALESCIBLE_CONTROL_PROJECTION_KEYS.has(frame.key)
}

export const BROWSER_BOOTSTRAP_PATH = '/__dsh/browser-host-hub-rc1-bootstrap.js'
/** Independent server-side BFF prefix; the browser still addresses official `/api`. */
export const BROWSER_BFF_API_PREFIX = DEFAULT_BFF_API_PREFIX
/** Reserved browser-page selection hint; it is stripped before carrier calls. */
export const HOST_SELECTOR = '__hostId'

export const name = 'browser-host-hub-rc1'
// `perHost` is supplied by the server-side carrier package.  The other two
// services are intentionally injected instead of discovered from the global
// object so the BFF keeps the official auth and web-server ownership.
export const inject = ['perHost', 'webServer', 'runtimeInterface']

/**
 * Deliberately finite: this is the only RPC surface the browser hook may proxy.
 * Do not replace this set with a path prefix check.
 */
export const HOST_RPC_ALLOWLIST = Object.freeze([
  ...ADMIN_CATALOG_ENDPOINTS.filter(endpoint => !endpoint.startsWith('pluginManager/')),
  ...WORKSPACE_FILE_ENDPOINTS,
  ...OFFICE_TO_PDF_ENDPOINTS,
  'host/describe',
  'host.describe',
  'host/inventory',
  'workspace/initializeDefault',
  'workspace/create',
  'workspace/rename',
  'workspace/delete',
  'workspace/insertBefore',
  'workspace/insertSessionBefore',
  'workspace/archiveAllSessions',
  'workspace/archiveSession',
  'workspace/unarchiveSession',
  'workspace/pinSession',
  'workspace/unpinSession',
  'workspace/checkResources',
  'workspace/updateEnvironment',
  'workspace/follow',
  'session/create',
  'session/rename',
  'session/fork',
  'session/page',
  'session/events',
  'session/follow',
  'session/control',
  'session/projections',
  'session/state',
  'session/wait',
  'job/list',
  'job/follow',
  'job/kill',
  'session/list',
  'session/search',
  'session/searchStream',
  'session/prompt',
  'session/cancel',
  'models/catalog',
  'session/modelCatalog',
  'session/selectModel',
  'session/updateQueue',
  'session/resumeQueue',
  'session/attachment',
  'sessionStatus/mark',
  'sessionStatus/follow',
  'permissionPresets/set',
  'userQuestions/answer',
  'userQuestions/attachWait',
  'userQuestions/holdTimeout',
  'userQuestions/watchTimeout',
  'agentPresets/composed',
  'agentPresets/label',
  'agentPresets/list',
  'agentPresets/read',
  'agentPresets/select',
  'agentTeams/setEnabled',
  'agentPreset.list',
  'agentPreset.select',
  'subagents/interruptByParent',
  'subagents/interruptByUser',
  'subagents/list',
  'subagents/prompt',
  'subagents/selectModelByUser',
  'goals/clear',
  'goals/complete',
  'goals/create',
  'goals/edit',
  'goals/get',
  'goals/pause',
  'goals/resume',
  'messageFeedback/delete',
  'messageFeedback/list',
  'messageFeedback/put',
  'commands/execute',
  'commands/list',
  'fileReferences/list',
  'skills/list',
  'settings/canOpenAgentPresetDirectory',
  'settings/describe',
  'settings/mutate',
  'settings/openAgentPresetDirectory',
  'settings/openSettingsDocument',
  'settings/replace',
  'settings/update',
  'llm/discoverModels',
  'llm/listConfigurableProviders',
  'llm/listProviders',
  'pluginInventory/list',
  'dynamicCordisRunner/inventory',
  'dynamicCordisRunner/syncInspectManifest',
  'directoryPicker/pick',
  'directoryPicker/list',
  'directoryPicker/createDirectory',
  '$events',
  '$events/result'
])

const ALLOWLIST = new Set(HOST_RPC_ALLOWLIST)
const AGGREGATE_UNARY = new Set(['session/list', 'session/search'])
const MAX_SESSION_LIST_SNAPSHOTS = 64
const DEFAULT_AGGREGATE_HOST_TIMEOUT_MS = 2_500
const DEFAULT_HYDRATED_FAST_BOUNDARY_MS = 60
const DEFAULT_SESSION_LIST_REFRESH_TIMEOUT_MS = 60_000
const DIRECTORY_MUTATION_ENDPOINTS = new Set([
  'session/create',
  'session/rename',
  'session/fork',
  'workspace/archiveAllSessions',
  'workspace/archiveSession',
  'workspace/unarchiveSession',
  'workspace/pinSession',
  'workspace/unpinSession',
])

function isDefaultSessionListPayload(payload) {
  if (!isRecord(payload)) return false
  const args = payload.args
  if (args === undefined) return true
  if (!isRecord(args)) return false
  const keys = Object.keys(args)
  if (keys.length === 0) return true
  if (keys.length === 1 && keys[0] === '_request') {
    const req = args._request
    return req === undefined || (isRecord(req) && Object.keys(req).length === 0)
  }
  return false
}
const STREAM_ENDPOINTS = new Set(['workspaceFiles/changes', 'workspace/follow', 'session/control', 'session/follow', 'session/searchStream', 'sessionStatus/follow', 'job/list', 'job/follow', 'userQuestions/attachWait', 'userQuestions/watchTimeout', '$events', 'host/inventory'])
const EVENT_RESULT_ENDPOINT = '$events/result'
const DIAGNOSTIC_ENDPOINTS = new Set([
  '$events/result',
  'session/follow',
  'session/control',
  'workspace/follow',
  '$events',
  'session/list',
  'workspace/archiveSession',
  'host/describe'
])
const DIAGNOSTIC_PHASES = new Set([
  'request_start',
  'request_success',
  'request_error',
  'stream_open',
  'stream_snapshot',
  'stream_end',
  'stream_error',
  'stream_cancel',
  'interaction_delivery', 'interaction_deferred', 'interaction_retry_limit',
  'interaction_answer', 'interaction_rejected'
])
const DIAGNOSTIC_CODES = new Set(['unknown', 'timeout', 'aborted', 'transport', 'protocol', 'unauthorized', 'forbidden', 'overflow'])
const SESSION_ENDPOINTS = new Set([
  'session/create',
  'session/rename',
  'session/fork',
  'session/page',
  'session/events',
  'session/follow',
  'session/state',
  'session/wait',
  'session/prompt',
  'session/cancel',
  'session/selectModel',
  'session/updateQueue',
  'session/resumeQueue',
  'session/attachment',
  'permissionPresets/set',
  'agentPresets/select',
  'agentPreset.select'
])
const DIRECT_AGENT_ENDPOINTS = new Set([
  'agentTeams/setEnabled',
  'userQuestions/answer',
  'userQuestions/attachWait',
  'userQuestions/holdTimeout',
  'userQuestions/watchTimeout',
  'agentPresets/composed',
  'agentPresets/label',
  'agentPresets/select',
  'agentPreset.select',
  'commands/execute',
  'commands/list',
  'fileReferences/list',
  'goals/clear',
  'goals/complete',
  'goals/create',
  'goals/edit',
  'goals/get',
  'goals/pause',
  'goals/resume',
])
const DIRECT_SESSION_ID_ENDPOINTS = new Set(['sessionStatus/mark'])
const DIRECT_SUBAGENT_ENDPOINTS = new Set([
  'subagents/interruptByParent',
  'subagents/interruptByUser',
  'subagents/list',
])
const SUBAGENT_REQUEST_ENDPOINTS = new Set([
  'subagents/prompt',
  'subagents/selectModelByUser',
])
const SESSION_REQUEST_ID_ENDPOINTS = new Set([
  'session/projections', 'job/list', 'job/follow', 'job/kill',
  ...SESSION_ENDPOINTS,
  'messageFeedback/delete',
  'messageFeedback/list',
  'messageFeedback/put',
  'skills/list',
])


const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const own = (value, key) => isRecord(value) && Object.hasOwn(value, key)

function diagnosticEndpoint(endpoint) {
  return DIAGNOSTIC_ENDPOINTS.has(endpoint) ? endpoint : 'other'
}

function diagnosticCode(error, signal) {
  if (signal?.aborted || error?.name === 'AbortError') return 'aborted'
  const code = typeof error?.code === 'string' ? error.code.toLowerCase() : ''
  const message = typeof error?.message === 'string' ? error.message.toLowerCase() : ''
  const value = `${code} ${message}`
  if (value.includes('timeout') || value.includes('timed out')) return 'timeout'
  if (value.includes('unauthorized') || code === '401') return 'unauthorized'
  if (value.includes('forbidden') || code === '403') return 'forbidden'
  if (value.includes('overflow') || value.includes('too-large') || value.includes('too large')) return 'overflow'
  if (value.includes('protocol') || value.includes('invalid')) return 'protocol'
  if (value.includes('transport') || value.includes('disconnect') || value.includes('network')) return 'transport'
  return 'unknown'
}

function diagnosticSequence(value) {
  const candidates = [value?.cursor, value?.seq, value?.event?.seq, value?.value?.cursor]
  return candidates.find(candidate => Number.isSafeInteger(candidate))
}

function defaultBaseUrl() {
  return typeof location !== 'undefined' && typeof location.origin === 'string' ? `${location.origin}/` : DEFAULT_BASE_URL
}

function assertString(value, label) {
  if (typeof value !== 'string' || value.length === 0) throw new TypeError(`${label} must be a non-empty string`)
  return value
}

function jsonSafeError(error, fallbackCode = 'browser-host-hub-rc1/host-unavailable') {
  if (error instanceof BrowserHostHubError) return { code: error.code, message: error.message, details: error.details }
  if (isRecord(error) && typeof error.code === 'string' && typeof error.message === 'string' && isRecord(error.details)) return { code: error.code, message: error.message, details: error.details }
  return {
    code: fallbackCode,
    message: error instanceof Error && error.message ? error.message : 'Host carrier unavailable',
    details: {}
  }
}

function failure(error, fallbackCode) {
  const fault = classifyStreamFailure(error)
  return { ok: false, error: { ...jsonSafeError(error, fallbackCode), ...(fault.reason === 'unknown' ? {} : { streamFailure: fault }) } }
}

function success(value) {
  return { ok: true, value }
}

export class BrowserHostHubError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'BrowserHostHubError'
    this.code = code
    this.details = isRecord(details) ? details : {}
  }
}

export class HostRpcNotAllowedError extends BrowserHostHubError {
  constructor(endpoint) {
    super('browser-host-hub-rc1/endpoint-not-allowed', `RPC endpoint is not allowlisted: ${endpoint}`, { endpoint })
  }
}

export class SelectedHostRequiredError extends BrowserHostHubError {
  constructor(endpoint) {
    super('browser-host-hub-rc1/selected-host-required', `RPC endpoint requires an explicitly selected Host: ${endpoint}`, { endpoint })
  }
}

export class CrossHostIdentityError extends BrowserHostHubError {
  constructor(endpoint, hostIds) {
    super('browser-host-hub-rc1/cross-host-identity', `RPC payload contains identities from multiple Hosts: ${endpoint}`, { endpoint, hostIds: [...hostIds] })
  }
}

export class HostUnavailableError extends BrowserHostHubError {
  constructor(hostId) {
    super('browser-host-hub-rc1/host-unavailable', `Host is not available: ${hostId}`, { hostId })
  }
}

export class SessionFollowBootstrapError extends BrowserHostHubError {
  constructor(hostId, reason, failure) {
    super('browser-host-hub-rc1/session-follow-bootstrap-failed', 'Session follow failed before the initial snapshot', { hostId, reason })
    markStreamFailure(this, failure ?? classifyStreamFailure({ reason: 'invalid-snapshot' }, { source: 'hub', stage: 'bootstrap' }))
  }
}

const HOST_PREFIX_CACHE = new Map()
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/
const COMPOSITE_HOST_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/

function hostCompositePrefix(hostId) {
  let prefix = HOST_PREFIX_CACHE.get(hostId)
  if (prefix === undefined) {
    prefix = `rh1.${Buffer.from(hostId, 'utf8').toString('base64url')}.`
    if (HOST_PREFIX_CACHE.size > 256) HOST_PREFIX_CACHE.clear()
    HOST_PREFIX_CACHE.set(hostId, prefix)
  }
  return prefix
}

function encodeLegacyRh1(hostId, rawId) {
  return hostCompositePrefix(hostId) + Buffer.from(rawId, 'utf8').toString('base64url')
}

function isPlainRawId(rawId) {
  return typeof rawId === 'string' && rawId.length > 0 && !rawId.includes('__') && !rawId.includes('@') && !rawId.includes('\0') && !rawId.includes('[') && !rawId.includes('"') && !rawId.startsWith('rh1.')
}

function isPlainHostId(hostId) {
  return COMPOSITE_HOST_RE.test(hostId) && !hostId.includes('__')
}

/**
 * Readable, plugin-compatible multi-host identity codec:
 * - Local plain official IDs stay pure official IDs (`<rawId>`) for full plugin compatibility.
 * - Remote plain official IDs use `<rawId>__<hostId>` (human-readable, zero decoding, and passes
 *   strict `/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/` plugin validators like dsh-rerun-turn / dsh-edit-turn).
 * - Non-plain / synthetic payloads (e.g. JSON arrays, IDs containing `__`/`@`) fall back to canonical `rh1.`.
 */
export function encodeCompositeId(hostId, rawId) {
  assertString(hostId, 'hostId')
  assertString(rawId, 'rawId')
  if (isPlainHostId(hostId) && isPlainRawId(rawId)) {
    return hostId === 'local' ? rawId : `${rawId}__${hostId}`
  }
  return encodeLegacyRh1(hostId, rawId)
}

export function decodeCompositeId(value) {
  assertString(value, 'compositeId')
  if (value.startsWith('rh1.')) {
    const secondDot = value.indexOf('.', 4)
    if (secondDot <= 4 || secondDot >= value.length - 1 || value.indexOf('.', secondDot + 1) !== -1) {
      throw new TypeError('invalid rh1 composite id')
    }
    const hostSeg = value.slice(4, secondDot)
    const rawSeg = value.slice(secondDot + 1)
    if (!BASE64URL_RE.test(hostSeg) || !BASE64URL_RE.test(rawSeg)) throw new TypeError('invalid rh1 composite id')
    const hostId = Buffer.from(hostSeg, 'base64url').toString('utf8')
    const rawId = Buffer.from(rawSeg, 'base64url').toString('utf8')
    if (!hostId || !rawId || encodeLegacyRh1(hostId, rawId) !== value) throw new TypeError('non-canonical rh1 composite id')
    return { hostId, rawId }
  }
  const dunder = value.indexOf('__')
  if (dunder > 0 && dunder < value.length - 2 && value.indexOf('__', dunder + 2) === -1) {
    const rawId = value.slice(0, dunder)
    const hostId = value.slice(dunder + 2)
    if (!rawId.includes('\0') && !rawId.startsWith('rh1.') && isPlainHostId(hostId)) {
      return { hostId, rawId }
    }
  }
  const at = value.indexOf('@')
  if (at > 0 && at < value.length - 1 && value.indexOf('@', at + 1) === -1) {
    const rawId = value.slice(0, at)
    const hostId = value.slice(at + 1)
    if (!rawId.includes('\0') && !rawId.startsWith('rh1.') && COMPOSITE_HOST_RE.test(hostId)) {
      return { hostId, rawId }
    }
  }
  throw new TypeError('invalid composite id')
}

export function isCompositeId(value) {
  if (typeof value !== 'string' || (!value.startsWith('rh1.') && !value.includes('__') && !value.includes('@'))) return false
  try {
    decodeCompositeId(value)
    return true
  } catch {
    return false
  }
}

export function resolveSessionHostIdentity(value) {
  assertString(value, 'sessionId')
  if (value.startsWith('rh1.') || value.includes('__') || value.includes('@')) return decodeCompositeId(value)
  if (value.includes('\0')) throw new TypeError('invalid session id')
  return { hostId: 'local', rawId: value }
}

function normalizeCodec(codec) {
  if (codec === undefined) return { encodeCompositeId, decodeCompositeId, isCompositeId }
  if (!isRecord(codec) || typeof codec.encodeCompositeId !== 'function' || typeof codec.decodeCompositeId !== 'function') throw new TypeError('codec must expose encodeCompositeId/decodeCompositeId')
  return {
    encodeCompositeId: codec.encodeCompositeId.bind(codec),
    decodeCompositeId: codec.decodeCompositeId.bind(codec),
    isCompositeId: typeof codec.isCompositeId === 'function' ? codec.isCompositeId.bind(codec) : value => {
      try { codec.decodeCompositeId(value); return true } catch { return false }
    }
  }
}

export function encodeSyntheticEventId(hostId, clientId, eventId, codec) {
  const normalized = normalizeCodec(codec)
  assertString(clientId, 'clientId')
  assertString(eventId, 'eventId')
  return normalized.encodeCompositeId(hostId, JSON.stringify([clientId, eventId]))
}

export function decodeSyntheticEventId(value, codec) {
  const normalized = normalizeCodec(codec)
  const decoded = normalized.decodeCompositeId(value)
  let pair
  try { pair = JSON.parse(decoded.rawId) } catch { throw new TypeError('invalid synthetic event id payload') }
  if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || !pair[0] || typeof pair[1] !== 'string' || !pair[1]) throw new TypeError('invalid synthetic event id payload')
  return { hostId: decoded.hostId, clientId: pair[0], eventId: pair[1] }
}

function makeId(prefix) {
  const random = globalThis.crypto?.randomUUID?.()
  if (random) return `${prefix}-${random}`
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
}

function abortSignalOf(signal) {
  if (signal === undefined) return new AbortController().signal
  if (signal === null || typeof signal !== 'object' || typeof signal.aborted !== 'boolean' || typeof signal.addEventListener !== 'function') throw new TypeError('signal must be an AbortSignal')
  return signal
}

function wait(ms, signal) {
  if (signal.aborted || ms <= 0) return Promise.resolve()
  return new Promise(resolve => {
    let timer
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    timer = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
  })
}

// 终态不轮询；用户的既有重连操作释放旧Host生命周期，或该Host从离线恢复为 connected 时，原读泵才继续。
async function waitForHostReplacement(entry, signal, { wasDisconnected = false } = {}) {
  const carrier = entry?.carrier
  const hostSignal = carrier?.signal
  const readState = typeof carrier?.getState === 'function' ? () => carrier.getState() : null
  const subscribeState = typeof carrier?.onStateChange === 'function' ? listener => carrier.onStateChange(listener) : null
  if ((!hostSignal && !subscribeState) || signal.aborted) return false
  if (hostSignal?.aborted) return !signal.aborted
  if (wasDisconnected && readState?.() === 'connected') return !signal.aborted
  let sawDisconnected = wasDisconnected || (readState ? readState() !== 'connected' : false)
  await new Promise(resolve => {
    let settled = false
    let stopState = null
    const done = () => {
      if (settled) return
      settled = true
      hostSignal?.removeEventListener('abort', done)
      signal.removeEventListener('abort', done)
      try { stopState?.() } catch { /* state observer cleanup must not affect lifecycle */ }
      stopState = null
      resolve()
    }
    hostSignal?.addEventListener('abort', done, { once: true })
    signal.addEventListener('abort', done, { once: true })
    if (subscribeState) {
      stopState = subscribeState(phase => {
        if (phase === 'connected') {
          if (sawDisconnected) done()
        } else {
          sawDisconnected = true
        }
      })
    }
    if (hostSignal?.aborted || signal.aborted || (sawDisconnected && readState?.() === 'connected')) done()
  })
  return !signal.aborted
}

class AsyncQueue {
  #items = []
  #waiters = []
  #closed = false

  push(value) {
    if (this.#closed) return
    const waiter = this.#waiters.shift()
    if (waiter === undefined) this.#items.push(value)
    else {
      clearTimeout(waiter.timer)
      waiter.signal?.removeEventListener('abort', waiter.onAbort)
      waiter.resolve({ done: false, value })
    }
  }

  close() {
    this.#closed = true
    for (const waiter of this.#waiters.splice(0)) {
      clearTimeout(waiter.timer)
      waiter.signal?.removeEventListener('abort', waiter.onAbort)
      waiter.resolve({ done: true, value: undefined })
    }
  }

  next(signal, timeoutMs) {
    if (this.#items.length > 0) return Promise.resolve({ done: false, value: this.#items.shift() })
    if (this.#closed || signal?.aborted) return Promise.resolve({ done: true, value: undefined })
    return new Promise(resolve => {
      const waiter = { resolve, signal, onAbort: undefined, timer: undefined }
      const finish = result => {
        const index = this.#waiters.indexOf(waiter)
        if (index !== -1) this.#waiters.splice(index, 1)
        clearTimeout(waiter.timer)
        signal?.removeEventListener('abort', waiter.onAbort)
        resolve(result)
      }
      waiter.onAbort = () => finish({ done: true, value: undefined })
      if (timeoutMs !== undefined) waiter.timer = setTimeout(() => finish({ done: true, timeout: true, value: undefined }), Math.max(0, timeoutMs))
      signal?.addEventListener('abort', waiter.onAbort, { once: true })
      this.#waiters.push(waiter)
    })
  }
}

function cloneArgsPayload(payload, updateArgs) {
  if (!isRecord(payload) || !isRecord(payload.args)) return payload
  return { ...payload, args: updateArgs({ ...payload.args }) }
}

function cloneRequestPayload(payload, updateRequest) {
  return cloneArgsPayload(payload, args => {
    const key = isRecord(args.request) ? 'request' : isRecord(args._request) ? '_request' : undefined
    if (key === undefined) return args
    return { ...args, [key]: updateRequest({ ...args[key] }) }
  })
}

function requestOf(payload) {
  if (isRecord(payload?.args?.request)) return payload.args.request
  // session/list is the one generated remote whose parameter is named
  // `_request` on the wire.  Keep that spelling when forwarding it.
  if (isRecord(payload?.args?._request)) return payload.args._request
  return undefined
}

function addReference(references, value, path) {
  if (typeof value === 'string' && value.length > 0) references.push({ value, path })
}

function compositeValue(value, codec) {
  if (typeof value !== 'string' || (!value.startsWith('rh1.') && !value.includes('__') && !value.includes('@'))) return false
  if (!codec.isCompositeId(value)) throw new TypeError('invalid composite id')
  return true
}

function identityReferences(endpoint, payload) {
  const references = []
  const args = isRecord(payload?.args) ? payload.args : undefined
  const request = requestOf(payload)
  if (DIRECT_AGENT_ENDPOINTS.has(endpoint)) addReference(references, args?.agentId, 'args.agentId')
  if (DIRECT_SESSION_ID_ENDPOINTS.has(endpoint)) addReference(references, args?.sessionId, 'args.sessionId')
  if (DIRECT_SUBAGENT_ENDPOINTS.has(endpoint)) {
    addReference(references, args?.parentSessionId, 'args.parentSessionId')
    addReference(references, args?.childSessionId, 'args.childSessionId')
  }
  if (SUBAGENT_REQUEST_ENDPOINTS.has(endpoint) && request !== undefined) {
    addReference(references, request.parentSessionId, 'args.request.parentSessionId')
    addReference(references, request.childSessionId, 'args.request.childSessionId')
  }
  if (SESSION_REQUEST_ID_ENDPOINTS.has(endpoint) && request !== undefined) {
    addReference(references, request.sessionId, 'args.request.sessionId')
    addReference(references, request.parentSessionId, 'args.request.parentSessionId')
    addReference(references, request.beforeSessionId, 'args.request.beforeSessionId')
    addReference(references, request.workspaceId, 'args.request.workspaceId')
    addReference(references, request.itemId, 'args.request.itemId')
    if (endpoint.startsWith('job/')) addReference(references, request.jobId, 'args.request.jobId')
    if (isRecord(request.address)) {
      addReference(references, request.address.parentSessionId, 'args.request.address.parentSessionId')
      addReference(references, request.address.sessionId, 'args.request.address.sessionId')
      addReference(references, request.address.childSessionId, 'args.request.address.childSessionId')
    }
  }
  references.push(...workspaceIdentityReferences(endpoint, (WORKSPACE_FILE_ENDPOINTS.includes(endpoint) || OFFICE_TO_PDF_ENDPOINTS.includes(endpoint)) ? args : request))
  return references
}

function identityHostInfo(endpoint, payload, codec) {
  const hosts = new Set()
  let hasBareIdentity = false
  for (const reference of identityReferences(endpoint, payload)) {
    if (!compositeValue(reference.value, codec)) {
      hasBareIdentity = true
      continue
    }
    const decoded = codec.decodeCompositeId(reference.value)
    hosts.add(decoded.hostId)
  }
  return { hosts, hasBareIdentity }
}

function rawIdentity(codec, hostId, value) {
  if (typeof value !== 'string') return value
  if (!compositeValue(value, codec)) return value
  const decoded = codec.decodeCompositeId(value)
  if (decoded.hostId !== hostId) throw new CrossHostIdentityError('payload', [hostId, decoded.hostId])
  return decoded.rawId
}

function updateAddress(address, hostId, codec) {
  if (!isRecord(address)) return address
  const result = { ...address }
  if (typeof result.parentSessionId === 'string') result.parentSessionId = rawIdentity(codec, hostId, result.parentSessionId)
  if (typeof result.sessionId === 'string') result.sessionId = rawIdentity(codec, hostId, result.sessionId)
  if (typeof result.childSessionId === 'string') result.childSessionId = rawIdentity(codec, hostId, result.childSessionId)
  return result
}

function mapPayloadForHost(endpoint, payload, hostId, codec) {
  if (!isRecord(payload)) return payload
  // `__hostId` is a browser-page selection hint, never an official wire
  // parameter.  Strip it before invoking a Host carrier.
  let result = { ...payload }
  delete result.__hostId
  delete result.__pageId
  delete result.__directoryRefresh
  delete result.__coldRestore
  if (!isRecord(result.args)) return result
  if (DIRECT_AGENT_ENDPOINTS.has(endpoint)) result = cloneArgsPayload(result, args => ({ ...args, ...typeof args.agentId === 'string' ? { agentId: rawIdentity(codec, hostId, args.agentId) } : {} }))
  if (DIRECT_SESSION_ID_ENDPOINTS.has(endpoint)) result = cloneArgsPayload(result, args => ({ ...args, ...typeof args.sessionId === 'string' ? { sessionId: rawIdentity(codec, hostId, args.sessionId) } : {} }))
  if (DIRECT_SUBAGENT_ENDPOINTS.has(endpoint)) result = cloneArgsPayload(result, args => ({
    ...args,
    ...typeof args.parentSessionId === 'string' ? { parentSessionId: rawIdentity(codec, hostId, args.parentSessionId) } : {},
    ...typeof args.childSessionId === 'string' ? { childSessionId: rawIdentity(codec, hostId, args.childSessionId) } : {},
  }))
  if (WORKSPACE_FILE_ENDPOINTS.includes(endpoint) || OFFICE_TO_PDF_ENDPOINTS.includes(endpoint)) result = cloneArgsPayload(result, args => mapWorkspaceRequest(endpoint, args, hostId, codec))
  const request = requestOf(result)
  if (request === undefined) return result
  if (SESSION_REQUEST_ID_ENDPOINTS.has(endpoint) || SUBAGENT_REQUEST_ENDPOINTS.has(endpoint)) {
    result = cloneRequestPayload(result, next => {
      if (typeof next.sessionId === 'string') next.sessionId = rawIdentity(codec, hostId, next.sessionId)
      if (typeof next.parentSessionId === 'string') next.parentSessionId = rawIdentity(codec, hostId, next.parentSessionId)
      if (typeof next.childSessionId === 'string') next.childSessionId = rawIdentity(codec, hostId, next.childSessionId)
      if (typeof next.beforeSessionId === 'string') next.beforeSessionId = rawIdentity(codec, hostId, next.beforeSessionId)
      if (typeof next.workspaceId === 'string') next.workspaceId = rawIdentity(codec, hostId, next.workspaceId)
      if (typeof next.itemId === 'string') next.itemId = rawIdentity(codec, hostId, next.itemId)
      if (endpoint.startsWith('job/') && typeof next.jobId === 'string') next.jobId = rawIdentity(codec, hostId, next.jobId)
      if (isRecord(next.address)) next.address = updateAddress(next.address, hostId, codec)
      return next
    })
  }
  if (endpoint.startsWith('workspace/')) result = cloneRequestPayload(result, next => mapWorkspaceRequest(endpoint, next, hostId, codec))
  return result
}

export function mapWorkspaceFrame(frame, hostId, codec = undefined) {
  return scopeWorkspaceFrame(frame, hostId, normalizeCodec(codec))
}

function mapQueueItem(item, hostId, codec) {
  if (!isRecord(item)) return item
  const result = { ...item }
  if (typeof result.id === 'string') result.id = codec.encodeCompositeId(hostId, result.id)
  if (isRecord(result.message)) {
    result.message = { ...result.message }
    if (typeof result.message.id === 'string') result.message.id = codec.encodeCompositeId(hostId, result.message.id)
    // message.content is deliberately opaque and is not traversed.
  }
  return result
}

function mapJob(job, hostId, codec) {
  if (!isRecord(job)) return job
  return typeof job.id === 'string' ? { ...job, id: codec.encodeCompositeId(hostId, job.id) } : job
}

function mapSessionRecordById(value, hostId, codec, mapper) {
  if (!isRecord(value)) return value
  const result = {}
  for (const [rawSessionId, rows] of Object.entries(value)) Object.defineProperty(result, codec.encodeCompositeId(hostId, rawSessionId), { value: mapper(rows), enumerable: true, configurable: true, writable: true })
  return result
}

export function mapControlFrame(frame, hostId, codec = undefined) {
  if (!isRecord(frame)) return frame
  const normalized = normalizeCodec(codec)
  if (frame.type === 'baseline' && isRecord(frame.value)) {
    const value = { ...frame.value }
    if (isRecord(value.queues)) value.queues = mapSessionRecordById(value.queues, hostId, normalized, rows => Array.isArray(rows) ? rows.map(item => mapQueueItem(item, hostId, normalized)) : rows)
    if (isRecord(value.jobs)) value.jobs = mapSessionRecordById(value.jobs, hostId, normalized, rows => Array.isArray(rows) ? rows.map(job => mapJob(job, hostId, normalized)) : rows)
    if (isRecord(value.projections)) value.projections = mapSessionRecordById(value.projections, hostId, normalized, projection => scopeProjection(projection, hostId, normalized))
    return { ...frame, value }
  }
  if (typeof frame.sessionId === 'string') {
    const result = { ...frame, sessionId: normalized.encodeCompositeId(hostId, frame.sessionId) }
    if (frame.type === 'projection' && Array.isArray(frame.changes)) result.changes = frame.changes.map(({ key, val }) => ({
      key, val: scopeProjection({ values: { [key]: val } }, hostId, normalized).values[key],
    }))
    if (frame.type === 'projection' && typeof frame.key === 'string') result.value = scopeProjection({ values: { [frame.key]: frame.value } }, hostId, normalized).values[frame.key]
    if (frame.type === 'queue' && Array.isArray(frame.items)) result.items = frame.items.map(item => mapQueueItem(item, hostId, normalized))
    if (frame.type === 'jobs' && Array.isArray(frame.jobs)) result.jobs = frame.jobs.map(job => mapJob(job, hostId, normalized))
    return result
  }
  return frame
}

export function mapSessionFollowFrame(frame, hostId, codec = undefined) {
  if (!isRecord(frame) || frame.type !== 'snapshot' || !isRecord(frame.header)) return frame
  const normalized = normalizeCodec(codec)
  const header = { ...frame.header }
  if (typeof header.id === 'string') header.id = normalized.encodeCompositeId(hostId, header.id)
  if (typeof header.parentSession === 'string') header.parentSession = normalized.encodeCompositeId(hostId, header.parentSession)
  // The carrier has already converted its upstream records through the
  // runtime interface.  This mapping only scopes Host identities.
  return { ...frame, header, ...(frame.projections === undefined ? {} : { projections: scopeProjection(frame.projections, hostId, normalized) }) }
}

/**
 * Carriers are converted before this Hub maps Host IDs. Direct helper callers
 * may explicitly supply a source version, but the normal Hub path preserves
 * the already-targeted record objects and their opaque data references.
 */
export function mapHistoryRecords(records, { upstreamVersion, hostId, browserVersion = LEGACY_RUNTIME_VERSION } = {}) {
  if (!Array.isArray(records) || upstreamVersion === undefined) return records
  return canonicalToBrowserWire(upstreamToCanonicalWire({ records }, {
    upstreamVersion,
    hostId,
    endpoint: 'session/events',
  }), browserVersion).records
}
export const decodeHistoryRecords = mapHistoryRecords

const IDLE_LIST_OMITTED_PROJECTION_KEYS = new Set([
  'tokenUsage',
  'modelSelection',
  'subagentTiming',
  'permissions',
])

function isEmptyUserQuestionsProjection(value) {
  return isRecord(value)
    && Array.isArray(value.active) && value.active.length === 0
    && (!Array.isArray(value.settled) || value.settled.length === 0)
}

function isEmptyInboxProjection(value) {
  return isRecord(value)
    && (!Array.isArray(value['next-turn']) || value['next-turn'].length === 0)
    && (!Array.isArray(value['next-step']) || value['next-step'].length === 0)
}

function slimIdleListProjections(projections, activeRawIds) {
  if (!isRecord(projections) || !isRecord(projections.values)) return projections
  const rawValues = projections.values
  let trimmed = false
  const nextValues = {}
  for (const [key, val] of Object.entries(rawValues)) {
    if (IDLE_LIST_OMITTED_PROJECTION_KEYS.has(key)) {
      trimmed = true
      continue
    }
    if (key === 'userQuestions' && isEmptyUserQuestionsProjection(val)) {
      trimmed = true
      continue
    }
    if (key === 'inbox' && isEmptyInboxProjection(val)) {
      trimmed = true
      continue
    }
    if (key === 'subagentCatalog' && Array.isArray(val)) {
      const hasActiveChild = activeRawIds !== undefined && val.some(entry => typeof entry?.id === 'string' && activeRawIds.has(entry.id))
      if (!hasActiveChild) {
        trimmed = true
        continue
      }
    }
    nextValues[key] = val
  }
  return trimmed ? { ...projections, values: nextValues } : projections
}

function isHistoricalStoppedSubagent(item) {
  return isRecord(item)
    && item.origin === 'subagent'
    && item.running !== true
    && item.agentAvailable !== true
}

function mapSessionListItem(item, hostId, codec, { slimIdle = false, activeRawIds } = {}) {
  if (!isRecord(item)) return item
  const result = { ...item }
  if (typeof result.sessionId === 'string') result.sessionId = codec.encodeCompositeId(hostId, result.sessionId)
  if (typeof result.parentSessionId === 'string') result.parentSessionId = codec.encodeCompositeId(hostId, result.parentSessionId)
  if (result.projections !== undefined) {
    const baseProjections = slimIdle && item.running !== true && item.agentAvailable !== true
      ? slimIdleListProjections(result.projections, activeRawIds)
      : result.projections
    result.projections = scopeProjection(baseProjections, hostId, codec)
  }
  return result
}

export function mapSessionListValue(value, hostId, codec) {
  if (!isRecord(value) || !Array.isArray(value.items)) return value
  const activeRawIds = new Set()
  for (const item of value.items) {
    if (isRecord(item) && (item.running === true || item.agentAvailable === true) && typeof item.sessionId === 'string') {
      activeRawIds.add(item.sessionId)
    }
  }
  const items = []
  for (const item of value.items) {
    if (isHistoricalStoppedSubagent(item)) continue
    items.push(mapSessionListItem(item, hostId, codec, { slimIdle: true, activeRawIds }))
  }
  return { ...value, items }
}

function mapSessionEvent(raw, hostId, codec) {
  if (raw.type !== 'emit' || !Array.isArray(raw.args)) return raw
  if (raw.event === 'api-session/added') {
    if (!isRecord(raw.args[0])) return raw
    const args = [...raw.args]
    args[0] = mapSessionListItem(raw.args[0], hostId, codec)
    return { ...raw, args }
  }
  if (raw.event === 'api-session/status' || raw.event === 'api-session/removed' || raw.event === 'api-session/error' || raw.event === 'api-session/activity') {
    if (typeof raw.args[0] !== 'string') return raw
    const args = [...raw.args]
    args[0] = codec.encodeCompositeId(hostId, raw.args[0])
    return { ...raw, args }
  }
  return raw
}

function rawSessionIdentity(value, hostId, codec) {
  if (typeof value !== 'string') return undefined
  if (!value.startsWith('rh1.') && !value.includes('__') && !value.includes('@')) return value
  try {
    const decoded = codec.decodeCompositeId(value)
    return decoded.hostId === hostId ? decoded.rawId : undefined
  } catch {
    return value
  }
}

function sessionIdFromEvent(raw) {
  if (!isRecord(raw) || raw.type !== 'emit' || !Array.isArray(raw.args)) return undefined
  if (raw.event === 'api-session/added') return raw.args[0]?.sessionId
  if (raw.event === 'api-session/status' || raw.event === 'api-session/removed' || raw.event === 'api-session/error' || raw.event === 'api-session/activity') return raw.args[0]
  return undefined
}

function mapSessionSearchValue(value, hostId, codec) {
  if (!isRecord(value) || !Array.isArray(value.items)) return value
  return { ...value, items: value.items.map(item => isRecord(item) && typeof item.sessionId === 'string' ? { ...item, sessionId: codec.encodeCompositeId(hostId, item.sessionId) } : item) }
}

function mapSubagentValue(value, hostId, codec) {
  if (!isRecord(value) || !Array.isArray(value.entries)) return value
  return {
    ...value,
    entries: value.entries.map(entry => isRecord(entry) && typeof entry.id === 'string'
      ? { ...entry, id: codec.encodeCompositeId(hostId, entry.id) }
      : entry)
  }
}

function mapDynamicCordisInventoryValue(value, hostId, codec) {
  if (!Array.isArray(value)) return value
  return value.map(row => isRecord(row) && typeof row.agentId === 'string'
    ? { ...row, agentId: codec.encodeCompositeId(hostId, row.agentId) }
    : row)
}

function mapUnaryValue(endpoint, value, hostId, codec) {
  if (endpoint === 'session/projections') return scopeProjection(value, hostId, codec)
  if (value === undefined) return value
  if (endpoint === 'session/list') return mapSessionListValue(value, hostId, codec)
  if (endpoint === 'session/search') return mapSessionSearchValue(value, hostId, codec)
  if (endpoint.startsWith('workspace/')) return scopeWorkspaceValue(value, hostId, codec)
  if (endpoint === 'session/create' || endpoint === 'session/fork') {
    if (!isRecord(value)) return value
    return typeof value.sessionId === 'string' ? { ...value, sessionId: codec.encodeCompositeId(hostId, value.sessionId) } : value
  }
  if (endpoint === 'subagents/list') return mapSubagentValue(value, hostId, codec)
  if (endpoint === 'dynamicCordisRunner/inventory') return mapDynamicCordisInventoryValue(value, hostId, codec)
  return value
}

function mergeWorkspaceBaselines(values) {
  const items = []
  const environments = []
  let hasEnvironments = false
  const archivedSessionIds = []
  const pins = []
  const seenPins = new Set()
  const seenItems = new Set()
  const seenEnvironments = new Set()
  const seenArchived = new Set()
  for (const value of values) {
    if (!isRecord(value)) continue
    for (const item of value.items ?? []) {
      const key = isRecord(item) && typeof item.workspaceId === 'string' ? item.workspaceId : `${items.length}`
      if (seenItems.has(key)) continue
      seenItems.add(key)
      items.push(item)
    }
    if (Array.isArray(value.environments)) {
      hasEnvironments = true
      for (const env of value.environments) {
        const key = isRecord(env) && typeof env.environmentId === 'string' ? env.environmentId : `${environments.length}`
        if (seenEnvironments.has(key)) continue
        seenEnvironments.add(key)
        environments.push(env)
      }
    }
    for (const id of value.pins ?? []) if (!seenPins.has(id)) { seenPins.add(id); pins.push(id) }
    for (const id of value.archivedSessionIds ?? []) if (!seenArchived.has(id)) {
      seenArchived.add(id)
      archivedSessionIds.push(id)
    }
  }
  return { items, ...(hasEnvironments ? { environments } : {}), archivedSessionIds, pins, workspaceState: true }
}

function mergeControlBaselines(values) {
  const queues = {}
  const jobs = {}
  const projections = {}
  const copyOwn = (target, source) => {
    for (const [key, value] of Object.entries(source)) Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable: true })
  }
  for (const value of values) {
    if (!isRecord(value)) continue
    if (isRecord(value.queues)) copyOwn(queues, value.queues)
    if (isRecord(value.jobs)) copyOwn(jobs, value.jobs)
    if (isRecord(value.projections)) copyOwn(projections, value.projections)
  }
  return { queues, jobs, projections }
}

function cloneMutableBaseline(endpoint, value) {
  if (endpoint === 'workspace/follow') {
    return {
      items: Array.isArray(value?.items) ? [...value.items] : [],
      ...(Array.isArray(value?.environments) ? { environments: [...value.environments] } : {}),
      archivedSessionIds: Array.isArray(value?.archivedSessionIds) ? [...value.archivedSessionIds] : [],
      pins: Array.isArray(value?.pins) ? [...value.pins] : [],
    }
  }
  return {
    queues: { ...(value?.queues ?? {}) },
    jobs: { ...(value?.jobs ?? {}) },
    projections: { ...(value?.projections ?? {}) },
  }
}

// The official RemoteSnapshotStream accepts one baseline per browser generation.
// Mutate private per-Host state in-place in O(1) instead of cloning 2,000+ keys per delta frame.
function applyAggregateIncrement(endpoint, state, frame) {
  if (endpoint === 'workspace/follow') {
    if (frame.type === 'upsert') {
      const index = state.items.findIndex(item => item.workspaceId === frame.workspace.workspaceId)
      if (index < 0) state.items.push(frame.workspace)
      else state.items[index] = frame.workspace
    } else if (frame.type === 'remove') {
      state.items = state.items.filter(item => item.workspaceId !== frame.workspaceId)
    } else if (frame.type === 'order') {
      const byId = new Map(state.items.map(item => [item.workspaceId, item]))
      const ordered = frame.workspaceIds.flatMap(id => byId.has(id) ? [byId.get(id)] : [])
      const included = new Set(frame.workspaceIds)
      state.items = [...ordered, ...state.items.filter(item => !included.has(item.workspaceId))]
    } else if (frame.type === 'archived') {
      state.archivedSessionIds = frame.archivedSessionIds
    } else if (frame.type === 'pins') {
      state.pins = frame.pins
    } else if (frame.type === 'environment' && isRecord(frame.environment)) {
      if (!Array.isArray(state.environments)) state.environments = []
      const index = state.environments.findIndex(item => item.environmentId === frame.environment.environmentId)
      if (index < 0) state.environments.push(frame.environment)
      else state.environments[index] = frame.environment
    } else if (frame.type === 'environmentRemoved') {
      if (Array.isArray(state.environments)) state.environments = state.environments.filter(item => item.environmentId !== frame.environmentId)
    }
    return state
  }
  if (frame.type === 'projection' && Array.isArray(frame.changes)) {
    for (const change of canonicalControlFrames(frame)) applyAggregateIncrement(endpoint, state, change)
    return state
  }
  if (frame.type === 'queue') {
    state.queues[frame.sessionId] = frame.items
    if (Number.isSafeInteger(frame.seq) && frame.seq >= 0) {
      const previous = state.projections[frame.sessionId]
      state.projections[frame.sessionId] = previous
        ? { asOfSeq: Math.max(previous.asOfSeq, frame.seq), values: { ...previous.values, inbox: frame.items } }
        : { asOfSeq: frame.seq, values: { inbox: frame.items } }
    }
    return state
  }
  if (frame.type === 'jobs') {
    state.jobs[frame.sessionId] = frame.jobs
    return state
  }
  if (frame.type === 'projection') {
    const previous = state.projections[frame.sessionId]
    state.projections[frame.sessionId] = previous
      ? { asOfSeq: Math.max(previous.asOfSeq, frame.seq), values: { ...previous.values, [frame.key]: frame.value } }
      : { asOfSeq: frame.seq, values: { [frame.key]: frame.value } }
    return state
  }
  return state
}

function replacementIncrements(endpoint, previous, next, combined, batchedControl) {
  const updates = []
  if (endpoint === 'workspace/follow') {
    const prevById = new Map(previous.items.map(item => [item.workspaceId, item]))
    const nextIds = new Set(next.items.map(item => item.workspaceId))
    for (const item of previous.items) if (!nextIds.has(item.workspaceId)) updates.push({ type: 'remove', workspaceId: item.workspaceId })
    for (const workspace of next.items) {
      if (!isDeepStrictEqual(prevById.get(workspace.workspaceId), workspace)) updates.push({ type: 'upsert', workspace })
    }
    if (Array.isArray(previous.environments) || Array.isArray(next.environments)) {
      const prevEnvs = Array.isArray(previous.environments) ? previous.environments : []
      const nextEnvs = Array.isArray(next.environments) ? next.environments : []
      const prevEnvById = new Map(prevEnvs.map(item => [item.environmentId, item]))
      const nextEnvIds = new Set(nextEnvs.map(item => item.environmentId))
      for (const env of prevEnvs) if (!nextEnvIds.has(env.environmentId)) updates.push({ type: 'environmentRemoved', environmentId: env.environmentId })
      for (const environment of nextEnvs) {
        if (!isDeepStrictEqual(prevEnvById.get(environment.environmentId), environment)) updates.push({ type: 'environment', environment })
      }
    }
    updates.push({ type: 'order', workspaceIds: combined.items.map(item => item.workspaceId) })
    updates.push({ type: 'archived', archivedSessionIds: combined.archivedSessionIds })
    updates.push({ type: 'pins', pins: combined.pins })
    return updates
  }
  // Reconnect baseline diffing for session/control:
  // - Idle/evicted sessions absent from `next.projections` are normal after a
  //   remote host reconnect; official `replaceControlBaseline` leaves them untouched.
  // - True sequence rewind (`asOfSeq` decreased) requires retiring `$events` so
  //   the SDK resets its per-session watermarks.
  // - Cleared projection keys or dynamic in-memory projection value updates at
  //   the same `asOfSeq` (e.g. `sessionStats`, `subagentTiming`, `inbox`) must
  //   NOT retire `$events` (which clears `SessionManager.sessions` and flashes
  //   "未命名" / "Reconnecting..." in the UI); reconcile silently by reopening
  //   ONLY `session/control` so `RemoteSnapshotStream` calls `seed()`.
  let needsControlReopen = false
  for (const [sessionId, projection] of Object.entries(previous.projections)) {
    const nextProjection = next.projections[sessionId]
    if (nextProjection === undefined) continue
    const values = nextProjection.values ?? {}
    if (nextProjection.asOfSeq < projection.asOfSeq) return { resetConnection: true }
    if (nextProjection.asOfSeq === projection.asOfSeq && Object.keys(projection.values).some(key => own(values, key) && !isDeepStrictEqual(projection.values[key], values[key]))) {
      needsControlReopen = true
      continue
    }
    if (Object.keys(projection.values).some(key => !own(values, key))) needsControlReopen = true
  }
  if (needsControlReopen) return { reopenControl: true }
  for (const sessionId of new Set([...Object.keys(previous.queues), ...Object.keys(next.queues)])) {
    if (batchedControl && next.projections[sessionId]?.values.inbox !== undefined) continue
    const nextQueue = next.queues[sessionId] ?? []
    if (isDeepStrictEqual(previous.queues[sessionId] ?? [], nextQueue)) continue
    const seq = next.projections[sessionId]?.asOfSeq
    updates.push({ type: 'queue', sessionId, items: nextQueue,
      ...(Number.isSafeInteger(seq) && seq >= 0 ? { seq } : {}) })
  }
  for (const sessionId of new Set([...Object.keys(previous.jobs), ...Object.keys(next.jobs)])) {
    const nextJobs = next.jobs[sessionId] ?? []
    if (isDeepStrictEqual(previous.jobs[sessionId] ?? [], nextJobs)) continue
    updates.push({ type: 'jobs', sessionId, jobs: nextJobs })
  }
  for (const [sessionId, projection] of Object.entries(next.projections)) {
    const prior = previous.projections[sessionId]
    if (prior?.asOfSeq === projection.asOfSeq && isDeepStrictEqual(prior.values, projection.values)) continue
    if (batchedControl) {
      const changes = Object.entries(projection.values).map(([key, val]) => ({ key, val }))
      if (changes.length) updates.push({ type: 'projection', sessionId, seq: projection.asOfSeq, changes })
      continue
    }
    for (const [key, value] of Object.entries(projection.values)) updates.push({ type: 'projection', sessionId, key, value, seq: projection.asOfSeq })
  }
  return updates
}

function mergeListValues(endpoint, values) {
  const items = []
  let hasMore = false
  for (const value of values) {
    if (Array.isArray(value)) items.push(...value)
    else if (isRecord(value)) {
      if (Array.isArray(value.items)) items.push(...value.items)
      if (value.hasMore === true) hasMore = true
    }
  }
  if (values.some(value => Array.isArray(value))) return items
  return endpoint === 'session/search' ? { items, hasMore } : { items }
}

function resultOfCarrier(result) {
  if (isRecord(result) && result.ok === true) return result
  if (isRecord(result) && result.ok === false && isRecord(result.error)) return result
  throw new TypeError('Host carrier returned an invalid RPC result')
}

function mergeError(results) {
  const firstFailure = results.find(result => result.ok === false)
  return firstFailure ?? failure(new BrowserHostHubError('browser-host-hub-rc1/host-unavailable', 'No Host returned a result'))
}

function errorResponse(status, error) {
  return new Response(JSON.stringify({ error: jsonSafeError(error) }), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
  })
}

function mapSessionStatusRecord(record, hostId, codec) {
  if (!isRecord(record) || typeof record.sessionId !== 'string') return record
  return { ...record, sessionId: codec.encodeCompositeId(hostId, record.sessionId) }
}

function mapSessionStatusFrame(frame, hostId, codec) {
  if (!isRecord(frame)) return frame
  if (frame.type === 'baseline' && Array.isArray(frame.items)) {
    return { ...frame, items: frame.items.map(item => mapSessionStatusRecord(item, hostId, codec)) }
  }
  if (frame.type === 'changed' && isRecord(frame.state)) {
    return { ...frame, state: mapSessionStatusRecord(frame.state, hostId, codec) }
  }
  return frame
}

function normalizePathPrefix(value, label) {
  assertString(value, label)
  if (!value.startsWith('/') || value.includes('?') || value.includes('#') || value.includes('..')) throw new TypeError(`${label} must be an absolute path without query or traversal`)
  const normalized = value.replace(/\/+$/g, '')
  return normalized || '/'
}

function routePath(prefix, endpoint) {
  return prefix === '/' ? `/${endpoint}` : `${prefix}/${endpoint}`
}

function requestHeader(request, name) {
  const headers = request?.headers
  if (headers && typeof headers.get === 'function') return headers.get(name)
  if (!headers || typeof headers !== 'object') return undefined
  if (headers[name] !== undefined) return headers[name]
  if (headers[name.toLowerCase()] !== undefined) return headers[name.toLowerCase()]
  if (headers[name.toUpperCase()] !== undefined) return headers[name.toUpperCase()]
  const key = Object.keys(headers).find(candidate => candidate.toLowerCase() === name.toLowerCase())
  return key === undefined ? undefined : headers[key]
}

function isByteChunk(value) {
  return typeof value === 'string' || value instanceof Uint8Array || value instanceof ArrayBuffer
}

function asBytes(value) {
  if (typeof value === 'string') return new TextEncoder().encode(value)
  if (value instanceof Uint8Array) return value
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
  throw new TypeError('request body must contain text or bytes')
}

async function readBffBody(request, maxBytes, signal) {
  const contentLength = Number(requestHeader(request, 'content-length'))
  if (Number.isFinite(contentLength) && contentLength > maxBytes) throw new BrowserHostHubError('browser-host-hub-rc1/request-too-large', 'Request body exceeds the configured limit', { maxBytes })
  const chunks = []
  let bytes = 0
  const append = chunk => {
    if (!isByteChunk(chunk)) throw new TypeError('request body must contain text or bytes')
    const encoded = asBytes(chunk)
    bytes += encoded.byteLength
    if (bytes > maxBytes) throw new BrowserHostHubError('browser-host-hub-rc1/request-too-large', 'Request body exceeds the configured limit', { maxBytes })
    chunks.push(encoded)
  }
  if (signal.aborted) throw signal.reason ?? new Error('request aborted')
  if (isByteChunk(request)) append(request)
  else if (request && typeof request[Symbol.asyncIterator] === 'function') {
    for await (const chunk of request) {
      if (signal.aborted) throw signal.reason ?? new Error('request aborted')
      append(chunk)
    }
  } else if (isByteChunk(request?.body)) append(request.body)
  else if (request?.body && typeof request.body[Symbol.asyncIterator] === 'function') {
    for await (const chunk of request.body) {
      if (signal.aborted) throw signal.reason ?? new Error('request aborted')
      append(chunk)
    }
  } else if (request && typeof request.text === 'function') append(await request.text())
  else throw new TypeError('request body is unavailable')
  const result = new Uint8Array(bytes)
  let offset = 0
  for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.byteLength }
  return new TextDecoder().decode(result)
}

function bffLifetime(request, response) {
  const controller = new AbortController()
  const abort = () => controller.abort(new Error('browser RPC request closed'))
  const requestClosed = () => { if (request?.complete === false) abort() }
  const responseClosed = () => { if (response?.writableEnded !== true) abort() }
  request?.once?.('aborted', abort)
  request?.once?.('close', requestClosed)
  response?.once?.('close', responseClosed)
  return {
    signal: controller.signal,
    dispose() {
      request?.off?.('aborted', abort)
      request?.off?.('close', requestClosed)
      response?.off?.('close', responseClosed)
    }
  }
}

function responseHeadersSent(response) {
  return response?.headersSent === true
}

function startResponse(response, status, headers) {
  if (!responseHeadersSent(response)) response.writeHead(status, headers)
}

function writeResponse(response, status, headers, body = '') {
  startResponse(response, status, headers)
  response.end(body)
}

function errorStatus(error) {
  if (error instanceof HostRpcNotAllowedError) return 404
  if (error instanceof SelectedHostRequiredError || error instanceof CrossHostIdentityError) return 400
  if (error instanceof SyntaxError || error instanceof TypeError || error?.code === 'browser-host-hub-rc1/invalid-request') return 400
  if (error?.code === 'browser-host-hub-rc1/request-too-large') return 413
  if (error?.code === 'browser-host-hub-rc1/method-not-allowed') return 405
  if (error?.code === 'browser-host-hub-rc1/invalid-content-type') return 415
  return 502
}

const gzipAsync = promisify(zlibGzip)
const DEFAULT_GZIP_MIN_BYTES = 1024

function acceptsGzip(request) {
  const header = requestHeader(request, 'accept-encoding')
  if (typeof header !== 'string' || !header) return false
  for (const part of header.split(',')) {
    const [rawEnc, ...params] = part.split(';')
    const enc = rawEnc.trim().toLowerCase()
    if (enc !== 'gzip' && enc !== 'x-gzip') continue
    let q = 1
    for (const p of params) {
      const m = /^q\s*=\s*([0-9.]+)$/i.exec(p.trim())
      if (m) q = Number(m[1])
    }
    if (Number.isFinite(q) && q > 0) return true
  }
  return false
}

function jsonBytes(value) {
  const text = JSON.stringify(value)
  const bytes = new TextEncoder().encode(text)
  return { text, bytes }
}

function rejectionResponse(response, rejection) {
  if (rejection === 401 || rejection === 403) {
    writeResponse(response, rejection, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }, rejection === 401 ? 'unauthorized' : 'forbidden')
  } else writeResponse(response, 503, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }, 'service unavailable')
}

function isAdmittedPeer(peer) {
  return Boolean(peer && typeof peer === 'object' && peer.principal && !peer.signal?.aborted)
}

/** Handle one authenticated official `/api/<endpoint>` BFF request. */
export async function handleBffRequest(ctx, hub, endpoint, request, response, options = {}, peer) {
  if (!isAdmittedPeer(peer)) {
    if (typeof ctx?.authorizeRequest !== 'function') throw new TypeError('interface authorization port is required')
    let rejection
    try { rejection = await ctx.authorizeRequest(request) } catch { rejection = 503 }
    if (rejection !== undefined) { rejectionResponse(response, rejection); return }
  }
  if (!ALLOWLIST.has(endpoint)) { writeResponse(response, 404, { 'Cache-Control': 'no-store' }); return }
  const method = String(request?.method ?? '').toUpperCase()
  if (method !== 'POST') {
    writeResponse(response, 405, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', Allow: 'POST' }, 'method not allowed')
    return
  }
  const contentType = requestHeader(request, 'content-type')
  if (typeof contentType !== 'string' || contentType.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
    writeResponse(response, 415, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }, 'content type must be application/json')
    return
  }
  const maxRequestBytes = Number.isFinite(options.maxRequestBytes) ? Math.max(1, options.maxRequestBytes) : DEFAULT_MAX_REQUEST_BYTES
  const maxResponseBytes = Number.isFinite(options.maxResponseBytes) ? Math.max(1, options.maxResponseBytes) : undefined
  const lifetime = bffLifetime(request, response)
  let headersWritten = false
  try {
    const body = await readBffBody(request, maxRequestBytes, lifetime.signal)
    const message = decodeBrowserRequest(JSON.parse(body), endpoint)
    if (WORKSPACE_BINARY_ENDPOINTS.includes(endpoint)) {
      await hub.relayWorkspaceFileBytes(message, response, lifetime.signal)
      return
    }
    if (STREAM_ENDPOINTS.has(endpoint)) {
      const stream = hub.openStream(endpoint, message.payload, lifetime.signal)
      startResponse(response, 200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-store',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no'
      })
      headersWritten = true
      for await (const frame of stream) {
        if (lifetime.signal.aborted) break
        const line = `data: ${JSON.stringify(frame)}\n\n`
        if (maxResponseBytes !== undefined && Buffer.byteLength(line, 'utf8') > maxResponseBytes) throw new BrowserHostHubError('browser-host-hub-rc1/response-too-large', 'Stream frame exceeds the configured limit', { maxResponseBytes })
        if (response.write(line) === false) await once(response, 'drain', { signal: lifetime.signal })
      }
      if (!response.writableEnded) response.end()
      return
    }
    const result = await hub.call(endpoint, message.payload, lifetime.signal)
    if (!isRecord(result) || typeof result.ok !== 'boolean') throw new TypeError('Hub returned an invalid RPC result')
    const envelope = encodeBrowserResponse(message.rpcId, result)
    const text = JSON.stringify(envelope)
    const rawBuf = Buffer.from(text, 'utf8')
    const rawBytes = rawBuf.byteLength
    if (Number.isFinite(options.maxResponseBytes) && rawBytes > maxResponseBytes) throw new BrowserHostHubError('browser-host-hub-rc1/response-too-large', 'RPC response exceeds the configured limit', { maxResponseBytes })
    const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...coldDirectoryHeaders(result) }
    const serverCompresses = options.serverCompresses ?? (typeof ctx?.webServer?.getOrigin === 'function')
    if (!serverCompresses && rawBytes >= DEFAULT_GZIP_MIN_BYTES && acceptsGzip(request)) {
      const compressed = await gzipAsync(rawBuf, { level: 1 })
      if (lifetime.signal.aborted || response.writableEnded) return
      writeResponse(response, 200, { ...headers, 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding', 'Content-Length': String(compressed.byteLength) }, compressed)
    } else {
      writeResponse(response, 200, headers, rawBuf)
    }
    headersWritten = true
  } catch (error) {
    if (headersWritten || responseHeadersSent(response)) {
      if (!response.writableEnded) response.destroy?.()
      return
    }
    const status = errorStatus(error)
    const payload = { error: jsonSafeError(error, status >= 500 ? 'browser-host-hub-rc1/bff-failure' : 'browser-host-hub-rc1/invalid-request') }
    let encoded
    try { encoded = jsonBytes(payload) } catch { encoded = { text: '{"error":{"code":"browser-host-hub-rc1/bff-failure","message":"BFF failure","details":{}}}' } }
    writeResponse(response, status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, encoded.text)
  } finally {
    lifetime.dispose()
  }
}

function bootstrapScriptResponse(ctx, request, response, createScript, peer) {
  return (async () => {
    if (!isAdmittedPeer(peer)) {
      if (typeof ctx?.authorizeRequest !== 'function') throw new TypeError('interface authorization port is required')
      let rejection
      try { rejection = await ctx.authorizeRequest(request) } catch { rejection = 503 }
      if (rejection !== undefined) { rejectionResponse(response, rejection); return }
    }
    if (String(request?.method ?? '').toUpperCase() !== 'GET') {
      writeResponse(response, 405, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', Allow: 'GET' }, 'method not allowed')
      return
    }
    const script = createScript()
    writeResponse(response, 200, {
      'Content-Type': 'application/javascript; charset=utf-8',
      'Cache-Control': 'no-store'
    }, script)
  })().catch(() => {
    if (!responseHeadersSent(response)) writeResponse(response, 503, { 'Cache-Control': 'no-store' }, 'service unavailable')
  })
}

/** Register the exact BFF routes. No arbitrary endpoint or proxy URL is exposed. */
export function registerBff(ctx, hub, options = {}) {
  if (!ctx?.webServer || typeof ctx.webServer.register !== 'function') throw new TypeError('webServer.register is required')
  if (typeof ctx?.authorizeRequest !== 'function') throw new TypeError('interface authorization port is required')
  // `apiPrefix` remains the legacy one-prefix override.  With no override the
  // browser accepts the official `/api` input, while this BFF owns an
  // independent prefix so its Host carriers can still call official `/api`
  // without recursing into these routes.
  const legacyApiPrefix = options.apiPrefix
  const browserApiPrefix = normalizePathPrefix(options.browserApiPrefix ?? legacyApiPrefix ?? DEFAULT_API_PREFIX, 'browserApiPrefix')
  const bffApiPrefix = normalizePathPrefix(options.bffApiPrefix ?? options.bffPrefix ?? legacyApiPrefix ?? DEFAULT_BFF_API_PREFIX, 'bffApiPrefix')
  const bootstrapPath = normalizePathPrefix(options.bootstrapPath ?? BROWSER_BOOTSTRAP_PATH, 'bootstrapPath')
  let cachedScriptKey = null
  let cachedScript = ''
  const createScript = () => {
    const hosts = options.perHost === undefined ? [] : readBootstrapHostInventory(options.perHost)
    const key = JSON.stringify(hosts)
    if (key === cachedScriptKey && cachedScript) return cachedScript
    cachedScript = createBrowserBootstrapScript({
      browserApiPrefix,
      bffApiPrefix,
      streamPath: options.streamPath,
      hosts,
    })
    cachedScriptKey = key
    return cachedScript
  }
  const disposers = []
  try {
    disposers.push(ctx.webServer.register({ kind: 'exact', path: bootstrapPath, handler: (request, response, peer) => bootstrapScriptResponse(ctx, request, response, createScript, peer) }))
    disposers.push(registerStreamMux(ctx, hub, options))
    for (const endpoint of HOST_RPC_ALLOWLIST) {
      disposers.push(ctx.webServer.register({
        kind: 'exact',
        path: routePath(bffApiPrefix, endpoint),
        handler: (request, response, peer) => handleBffRequest(ctx, hub, endpoint, request, response, options, peer)
      }))
    }
  } catch (error) {
    for (const dispose of disposers.reverse()) { try { dispose?.() } catch { /* preserve registration failure */ } }
    throw error
  }
  return () => disposers.reverse().forEach(dispose => { try { dispose?.() } catch { /* preserve teardown */ } })
}

function scriptLiteral(value) {
  return JSON.stringify(value).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e').replaceAll('&', '\\u0026')
}

/**
 * Self-contained browser bootstrap. It is served as a script-src before the
 * official boot-ready tail, and only adds a page-local Host selector to RPC
 * envelopes. The server remains the authority for allowlisting and mapping.
 */
export function createBrowserBootstrapScript(options = {}) {
  // Keep direct callers of the old `apiPrefix` option compatible, but make the
  // default browser-facing and server-facing prefixes distinct.
  const legacyApiPrefix = options.apiPrefix
  const browserApiPrefix = normalizePathPrefix(options.browserApiPrefix ?? legacyApiPrefix ?? DEFAULT_API_PREFIX, 'browserApiPrefix')
  const bffApiPrefix = normalizePathPrefix(options.bffApiPrefix ?? options.bffPrefix ?? (legacyApiPrefix ?? DEFAULT_BFF_API_PREFIX), 'bffApiPrefix')
  const streamPath = normalizePathPrefix(options.streamPath ?? BROWSER_STREAM_PATH, 'streamPath')
  const stallTimeoutMs = Number.isFinite(options.stallTimeoutMs) && options.stallTimeoutMs >= 10 ? Math.floor(options.stallTimeoutMs) : 3000
  const hosts = []
  const hostIds = new Set()
  for (const item of Array.isArray(options.hosts) ? options.hosts : []) {
    if (!isRecord(item) || typeof item.hostId !== 'string' || !item.hostId || typeof item.label !== 'string' || !item.label.trim() || hostIds.has(item.hostId)) continue
    hostIds.add(item.hostId)
    hosts.push({ hostId: item.hostId, label: item.label })
  }
  return `(function(){
  'use strict';
  const API_PREFIX=${scriptLiteral(browserApiPrefix)};
  const BFF_PREFIX=${scriptLiteral(bffApiPrefix)};
  const STREAM_PATH=${scriptLiteral(streamPath)};
  const STALL_TIMEOUT_MS=${stallTimeoutMs};
  const DIRECT_CHANNELS=Object.freeze([
    {prefix:'/codex-subscription/',kind:'subscription'},
    {prefix:'/subscriptions-auth/',kind:'subscription'},
    {prefix:'/api/subscriptions-auth.',kind:'subscription',methodPrefix:'subscriptions-auth.'},
    {prefix:'/api/account/',kind:'account',methodPrefix:'account/'},
    {prefix:'/remote-hosts/',kind:'management'}
  ]);
  const DIRECT_LOCAL_API_PREFIXES=Object.freeze([
    'account/',
    'actionCards/',
    'agentTeams/',
    'appCast/',
    'connectorAccounts/',
    'connectors/',
    'cotTranslation/',
    'credentials/',
    'credentialsController/',
    'cuaAccess/',
    'deepseekAccount/',
    'deepseekChatImport/',
    'desktopFiles/',
    'deviceHub/',
    'directoryPickerController/',
    'dynamicCordisRunner/',
    'execHostOption/',
    'fileReferences/',
    'fileUploads/',
    'forgePanel/',
    'frameForwarding/',
    'liveshareShares/',
    'mcpManager/',
    'messageFeedback/',
    'modelController/',
    'models/',
    'officePreview/',
    'pluginEvents/',
    'pluginInventory/',
    'pluginManager/',
    'pluginMarket/',
    'pluginRecommendations/',
    'pluginRegistryProbe/',
    'productAnalytics/',
    'readAloud/',
    'remoteAccess/',
    'remoteConnection/',
    'remotes/',
    'schedule/',
    'sessionAutoResume/',
    'sessionFeedback/',
    'sessionReferenceResolver/',
    'sessionSkillCatalog/',
    'sessionToolResults/',
    'settingsController/',
    'speech/',
    'speechController/',
    'terminal/',
    'terminalController/',
    'toolResults/',
    'userQuestions/',
    'web/',
    'workspaceChanges/',
    'worktreeUi/'
  ]);
  const DIRECT_LOCAL_API_NAMESPACES=new Set(DIRECT_LOCAL_API_PREFIXES.map(prefix=>prefix.slice(0,-1)));
  const isDirectLocalApi=endpoint=>{
    if(typeof endpoint!=='string') return false;
    const slash=endpoint.indexOf('/');
    return slash>0 && slash<endpoint.length-1 && DIRECT_LOCAL_API_NAMESPACES.has(endpoint.slice(0,slash));
  };
  const SELECTOR=${scriptLiteral(HOST_SELECTOR)};
  const ALLOWLIST=new Set(${scriptLiteral(HOST_RPC_ALLOWLIST)});
  const STREAM_ENDPOINTS=new Set(${scriptLiteral([...STREAM_ENDPOINTS])});
  const DIAGNOSTIC_ENDPOINTS=new Set(${scriptLiteral([...STREAM_ENDPOINTS])});
  const DIAGNOSTIC_CODES=new Set(['unknown','timeout','aborted','transport','protocol','unauthorized','forbidden','overflow']);
  const HOSTS=Object.freeze(${scriptLiteral(hosts)}.map(item=>Object.freeze(item)));
  const stateKey='__DSH_BROWSER_HOST_HUB__';
  const previousState=globalThis[stateKey];
  let selectedHost=previousState && typeof previousState.getSelectedHost==='function' ? previousState.getSelectedHost() : 'local';
  const listeners=new Set();
  const streamObservers=new Set();
  const notifyStreamObserver=(kind,detail)=>{
    if(streamObservers.size===0) return;
    for(const listener of [...streamObservers]){try{listener(kind,detail);}catch{}}
  };
  let coldRestoreReader;
  let coldRestoreConsumed;
  let refreshDirectory;
  let directoryRevision=0;
  let directoryReadRevision=0;
  let directoryAccepted=0;
  const recoveryRequest=Symbol();
  let refreshing=false;
  const refreshInvalidatedDirectory=async()=>{
    if(refreshing || !refreshDirectory || directoryAccepted>=directoryRevision) return;
    refreshing=true;
    try{
      const refresh=refreshDirectory;
      while(refresh===refreshDirectory && directoryAccepted<directoryRevision){
        const wanted=directoryRevision;
        await refresh();
        // Join an older SDK single flight, then start the read for this signal.
        if(refresh===refreshDirectory && directoryReadRevision<wanted) await refresh();
        if(directoryRevision===wanted) break;
      }
    }catch(error){console.error('[browser-host-hub-rc1] directory refresh failed',error);}
    finally{refreshing=false;}
  };
  let coldDirectoryPending=false;
  let coldDirectoryRead;
  const coldRequest=Symbol();
  const state={
    bindColdRestoreReader(reader,consumed,refresh){
      if(typeof reader!=='function') throw new TypeError('cold restore reader must be a function');
      coldRestoreReader=reader;
      coldRestoreConsumed=consumed;
      refreshDirectory=refresh;
      return ()=>{if(coldRestoreReader===reader){coldRestoreReader=undefined;coldRestoreConsumed=undefined;refreshDirectory=undefined;coldDirectoryPending=false;coldDirectoryRead=undefined;}};
    },
    getSelectedHost(){return selectedHost;},
    setSelectedHost(value){
      if(value!==undefined && value!==null && (typeof value!=='string' || value.length===0)) throw new TypeError('selectedHost must be a non-empty string');
      selectedHost=value===null ? undefined : value;
      for(const listener of [...listeners]){try{listener(selectedHost);}catch(error){console.error('[browser-host-hub-rc1] selected Host listener failed',error);}}
      return selectedHost;
    },
    onSelectedHost(listener){
      if(typeof listener!=='function') throw new TypeError('listener must be a function');
      listeners.add(listener);
      return function(){return listeners.delete(listener);};
    },
    onStreamHealth(listener){
      if(typeof listener!=='function') throw new TypeError('listener must be a function');
      streamObservers.add(listener);
      return function(){return streamObservers.delete(listener);};
    },
    getHosts(){return HOSTS.map(item=>({hostId:item.hostId,label:item.label}));}
  };
  Object.defineProperty(state,'selectedHost',{enumerable:true,get(){return selectedHost;}});
  globalThis[stateKey]=state;
  const nativeFetch=globalThis.fetch.bind(globalThis);
  const previousTransport=globalThis.__DSH_TRANSPORT__;
  const randomId=()=>globalThis.crypto && typeof globalThis.crypto.randomUUID==='function' ? globalThis.crypto.randomUUID() : 'bff-'+Date.now().toString(36)+'-'+Math.random().toString(36).slice(2);
  const own=(value,key)=>value!==null && typeof value==='object' && Object.prototype.hasOwnProperty.call(value,key);
  const targetUrl=input=>{
    const raw=typeof input==='string' ? input : input && (typeof input.href==='string' ? input.href : input.url);
    const url=new URL(raw, globalThis.location && globalThis.location.href || 'http://dsh.invalid/');
    if(globalThis.location && url.origin!==globalThis.location.origin) throw new TypeError('transport URL origin is not allowed');
    for(const channel of DIRECT_CHANNELS){
      if(url.pathname.startsWith(channel.prefix)){
        const endpoint=decodeURIComponent(url.pathname.slice(channel.prefix.length));
        if(endpoint.length===0 || url.pathname!==channel.prefix+endpoint) throw new TypeError(channel.kind+' transport path is not allowed');
        return {url,endpoint,direct:true,kind:channel.kind,envelopeMethod:channel.methodPrefix ? channel.methodPrefix+endpoint : endpoint};
      }
    }
    if(!url.pathname.startsWith(API_PREFIX+'/')) throw new TypeError('transport path is not allowed');
    const endpoint=decodeURIComponent(url.pathname.slice(API_PREFIX.length+1));
    if(url.pathname!==API_PREFIX+'/'+endpoint) throw new TypeError('RPC endpoint is not allowlisted: '+endpoint);
    if(ALLOWLIST.has(endpoint)) return {url,endpoint};
    if(isDirectLocalApi(endpoint)) return {url,endpoint,direct:true,kind:'local-api',envelopeMethod:endpoint};
    throw new TypeError('RPC endpoint is not allowlisted: '+endpoint);
  };
  const validateDirectRequest=(target,init)=>{
    const label=target.kind;
    const body=init && own(init,'body') ? init.body : undefined;
    if(typeof body!=='string') throw new TypeError(label+' transport request body must be JSON');
    let message;
    try{message=JSON.parse(body);}catch{throw new TypeError(label+' transport request body must be JSON');}
    const method=String(init && own(init,'method') ? init.method : 'GET').toUpperCase();
    if(method!=='POST') throw new TypeError(label+' transport requires POST');
    if(!message || message.type!=='client-request' || typeof message.rpcId!=='string' || message.rpcId.length===0 || message.method!==target.envelopeMethod) throw new TypeError('invalid '+label+' client-request envelope');
  };
  const readColdRestoreSession=${browserColdRestoreReaderSource()};
  let firstSessionList=true;
  const decorate=(target,init)=>{
    const body=init && own(init,'body') ? init.body : undefined;
    if(typeof body!=='string') throw new TypeError('transport request body must be JSON');
    let message;
    try{message=JSON.parse(body);}catch{throw new TypeError('transport request body must be JSON');}
    if(!message || message.type!=='client-request' || typeof message.rpcId!=='string' || message.method!==target.endpoint) throw new TypeError('invalid client-request envelope');
    if(message.payload && typeof message.payload==='object' && !Array.isArray(message.payload)){
      const payload={...message.payload};
      let read;
      if(selectedHost!==undefined && !own(payload,SELECTOR)) payload[SELECTOR]=selectedHost;
      if(target.endpoint==='$events' || target.endpoint==='session/list' || target.endpoint==='session/control') payload.__pageId=pageId;
      if(target.endpoint==='$events' && refreshDirectory) payload.__directoryRefresh=true;
      let recovery;
      if(target.endpoint==='session/list' && directoryAccepted<directoryRevision){
        recovery=directoryRevision;
        firstSessionList=false;
        directoryReadRevision=directoryRevision;
        payload.__coldRestore={orderedRefresh:'complete'};
      }
      if(target.endpoint==='session/list' && firstSessionList && !payload.__coldRestore){
        firstSessionList=false;
        let id,value; try{value=coldRestoreReader?.();id=readColdRestoreSession(()=>value);}catch{}
        if(id!==undefined){
          payload.__coldRestore={sessionId:id};
          if(typeof coldRestoreConsumed==='function' && value?.signal){
            coldDirectoryPending=true;payload.__coldRestore.orderedRefresh='target';
            read={consume:coldRestoreConsumed,signal:value.signal};coldDirectoryRead=read;
          }
        }
      }
      if(target.endpoint==='session/list' && coldDirectoryPending && !payload.__coldRestore){payload.__coldRestore={orderedRefresh:'complete'};read=coldDirectoryRead&&!coldDirectoryRead.signal.aborted?{...coldDirectoryRead,completion:true}:undefined;}
      const decorated={...init,body:JSON.stringify({...message,payload})};
      if(recovery) decorated[recoveryRequest]=recovery;
      if(read){decorated[coldRequest]=read;if(!read.completion)decorated.signal=init.signal?AbortSignal.any([init.signal,read.signal]):read.signal;}
      return decorated;
    }
    return init;
  };
  let socket;
  let socketPromise;
  let socketEpoch=0;
  let streamCounter=0;
  const pageId=randomId();
  const streams=new Map();
  const diagnosticEntries=[];
  const streamFailureCodec=${browserStreamFailureCodecSource()};
  const diagnosticCode=value=>streamFailureCodec.diagnosticCode(value);
  const DIAGNOSTIC_CLIENT_PHASES=new Set(['resync','running-sync','unhandled-rejection']);
  const scrubDiagText=value=>{
    if(typeof value!=='string') return undefined;
    const cleaned=value.replace(/([?&](?:token|key|secret|auth)=)[^&#\\s]+/gi,'$1[redacted]').replace(/(Bearer\\s+)\\S+/gi,'$1[redacted]').replace(/[\\r\\n\\t]+/g,' ').trim();
    return cleaned.length>120 ? cleaned.slice(0,120) : cleaned;
  };
  const diagnosticRecord=event=>{
    if(!event || (event.type!=='socket' && event.type!=='logical' && event.type!=='client')) return;
    const item={type:event.type,phase:event.phase,time:Date.now()};
    if(event.type==='client'){
      if(!DIAGNOSTIC_CLIENT_PHASES.has(event.phase)) return;
      if(typeof event.code==='string' && /^[A-Za-z0-9_./-]{1,64}$/.test(event.code)) item.code=event.code;
      if(typeof event.name==='string' && /^[A-Za-z0-9_$-]{1,48}$/.test(event.name)) item.name=event.name;
      const msg=scrubDiagText(event.message);
      if(msg) item.message=msg;
      if(Number.isFinite(event.queued)) item.queued=Math.max(0,Math.floor(event.queued));
      if(Number.isFinite(event.count)) item.count=Math.max(0,Math.floor(event.count));
      if(Number.isFinite(event.durationMs)) item.durationMs=Math.max(0,Math.floor(event.durationMs));
      diagnosticEntries.push(Object.freeze(item));
      if(diagnosticEntries.length>200) diagnosticEntries.splice(0,diagnosticEntries.length-200);
      return;
    }
    const endpoint=DIAGNOSTIC_ENDPOINTS.has(event.endpoint) ? event.endpoint : '$events';
    const phases=event.type==='socket' ? new Set(['open','close','error']) : new Set(['open','end','error','abort','stall']);
    if(!phases.has(event.phase)) return;
    item.endpoint=endpoint;
    if(event.type==='logical' && typeof event.streamId==='string' && event.streamId.startsWith(pageId+':')) item.streamId=event.streamId;
    if(event.phase==='error') item.code=DIAGNOSTIC_CODES.has(event.code) ? event.code : diagnosticCode(event.error);
    if(Number.isFinite(event.closeCode)) item.closeCode=Math.max(0,Math.floor(event.closeCode));
    if(Number.isFinite(event.count)) item.count=Math.max(0,Math.floor(event.count));
    if(Number.isFinite(event.queued)) item.queued=Math.max(0,Math.floor(event.queued));
    if(Number.isFinite(event.durationMs)) item.durationMs=Math.max(0,Math.floor(event.durationMs));
    if(event.error) Object.assign(item,streamFailureCodec.metadata(event.error));
    diagnosticEntries.push(Object.freeze(item));
    if(diagnosticEntries.length>200) diagnosticEntries.splice(0,diagnosticEntries.length-200);
  };
  const diagnostics=Object.freeze({
    snapshot:()=>Object.freeze(diagnosticEntries.map(item=>Object.freeze({...item}))),
    recordClient:event=>{if(event && typeof event==='object') diagnosticRecord({...event,type:'client'});}
  });
  try{Object.defineProperty(globalThis,'__DSH_REMOTE_DIAGNOSTICS__',{value:diagnostics,configurable:true});}catch{}
  const streamCarrierFailure=(value,reason='transport-disconnected',stage='live')=>streamFailureCodec.fromWire({
    message:value instanceof Error ? value.message : 'browser stream carrier failed',
    streamFailure:{source:'carrier',reason,stage}
  });
  const recoverableStreamCloseCode=code=>code===1001 || code===1006;
  const streamFailure=value=>streamFailureCodec.fromWire(value);
  const clearStallWatch=record=>{
    if(record.stallTimer!==undefined){
      if(typeof globalThis.clearTimeout==='function') globalThis.clearTimeout(record.stallTimer);
      record.stallTimer=undefined;
    }
  };
  const armStallWatch=record=>{
    if(record.terminal || record.stallTimer!==undefined || typeof globalThis.setTimeout!=='function') return;
    const armedPulls=record.pulls;
    record.stallTimer=globalThis.setTimeout(()=>{
      record.stallTimer=undefined;
      if(record.terminal || record.items.length===0) return;
      if(record.pulls!==armedPulls){armStallWatch(record);return;}
      const queued=record.items.length;
      diagnosticRecord({type:'logical',phase:'stall',endpoint:record.endpoint,streamId:record.streamId,count:record.count,queued,durationMs:Date.now()-record.startedAt});
      if(record.opened && socket && record.epoch===socketEpoch && socket.readyState===globalThis.WebSocket.OPEN){
        try{socket.send(JSON.stringify({type:'cancel',streamId:record.streamId}));}catch{}
      }
      record.items.length=0;
      finishRecord(record,streamCarrierFailure(new Error('browser stream consumer stalled'),'transport-disconnected','live'));
      notifyStreamObserver('stall',{endpoint:record.endpoint,sessionId:record.sessionId,streamId:record.streamId,queued});
    },STALL_TIMEOUT_MS);
  };
  const followSessionIdOf=(endpoint,payload)=>{
    if(endpoint!=='session/follow') return undefined;
    const req=payload && payload.args && payload.args.request;
    if(!req || typeof req!=='object') return undefined;
    const addr=req.address;
    if(addr && typeof addr==='object'){
      if(addr.kind==='session' && typeof addr.sessionId==='string' && addr.sessionId) return addr.sessionId;
      if(addr.kind==='subagent' && typeof addr.childSessionId==='string' && addr.childSessionId) return addr.childSessionId;
    }
    return typeof req.sessionId==='string' && req.sessionId ? req.sessionId : undefined;
  };
  const removeAbort=record=>{if(record.signal && record.onAbort) record.signal.removeEventListener('abort',record.onAbort);};
  const finishRecord=(record,error)=>{
    if(record.terminal) return;
    record.terminal=true;
    record.error=error;
    clearStallWatch(record);
    if(record.aborted) record.items.length=0;
    streams.delete(record.streamId);
    removeAbort(record);
    diagnosticRecord({type:'logical',phase:record.aborted?'abort':error?'error':'end',endpoint:record.endpoint,streamId:record.streamId,error,count:record.count,durationMs:Date.now()-record.startedAt});
    for(const waiter of record.waiters.splice(0)) error ? waiter.reject(error) : waiter.resolve({done:true,value:undefined});
  };
  const deliver=(record,frame)=>{
    if(record.terminal) return;
    if(frame.type==='item'){
      const value=frame.value;
      if(record.endpoint==='$events' && value?.type==='directory-refresh'){directoryRevision++;void refreshInvalidatedDirectory();return;}
      const waiter=record.waiters.shift();
      record.count++;
      if(waiter) waiter.resolve({done:false,value});
      else{
        record.items.push(value);
        if(record.stallTimer===undefined && (record.endpoint==='session/follow' || record.endpoint==='$events')) armStallWatch(record);
      }
      if(record.sessionId!==undefined && value && value.type!=='assistant-stream'){
        const evType=value.event?.type;
        if(evType==='turn/start' || evType==='turn/end') notifyStreamObserver('turn',{sessionId:record.sessionId,eventType:evType,streamId:record.streamId});
      }
      return;
    }
    if(frame.type==='end') finishRecord(record);
    else if(frame.type==='error') finishRecord(record,streamFailure(frame.error));
  };
  const failEpoch=(epoch,error)=>{
    for(const record of [...streams.values()]) if(record.epoch===epoch) {
      const failure=streamFailureCodec.metadata(error);
      finishRecord(record,failure ? streamFailureCodec.fromWire({code:error.code,message:error.message,streamFailure:{...failure,stage:record.count?'live':'bootstrap'}}) : error);
    }
  };
  const socketUrl=()=>{
    const url=new URL(STREAM_PATH,previousTransport?.streamBaseUrl || globalThis.location && globalThis.location.href || 'http://dsh.invalid/');
    url.protocol=url.protocol==='https:'?'wss:':'ws:';
    return url.href;
  };
  const ensureSocket=()=>{
    if(socket && socket.readyState===globalThis.WebSocket.OPEN) return Promise.resolve({socket,epoch:socketEpoch});
    if(socketPromise) return socketPromise;
    const epoch=++socketEpoch;
    const candidate=new globalThis.WebSocket(socketUrl());
    socket=candidate;
    socketPromise=new Promise((resolve,reject)=>{
      let opened=false;
      candidate.addEventListener('open',()=>{
        if(epoch!==socketEpoch || socket!==candidate) return;
        opened=true;
        diagnosticRecord({type:'socket',phase:'open',endpoint:'$events'});
        socketPromise=undefined;
        resolve({socket:candidate,epoch});
      });
      candidate.addEventListener('message',event=>{
        if(epoch!==socketEpoch || socket!==candidate || typeof event.data!=='string') return;
        let frame;
        try{frame=JSON.parse(event.data);}catch{return;}
        if(!frame || typeof frame.streamId!=='string') return;
        const record=streams.get(frame.streamId);
        if(record && record.epoch===epoch) deliver(record,frame);
      });
      candidate.addEventListener('close',event=>{
        if(epoch!==socketEpoch || socket!==candidate) return;
        diagnosticRecord({type:'socket',phase:'close',endpoint:'$events',closeCode:event?.code});
        socket=undefined;
        socketPromise=undefined;
        const disconnected=new Error('browser stream WebSocket disconnected');
        const error=recoverableStreamCloseCode(event?.code) ? streamCarrierFailure(disconnected,'transport-disconnected',opened?'live':'bootstrap') : disconnected;
        failEpoch(epoch,error);
        if(!opened) reject(error);
      });
      candidate.addEventListener('error',event=>{
        diagnosticRecord({type:'socket',phase:'error',endpoint:'$events',code:'transport',error:event});
        if(epoch!==socketEpoch || socket!==candidate || opened) return;
        const error=streamCarrierFailure(new Error('browser stream WebSocket connection failed'),'connect-failed','bootstrap');
        socket=undefined;
        socketPromise=undefined;
        failEpoch(epoch,error);
        reject(error);
      });
    });
    return socketPromise;
  };
  const cancelRecord=record=>{
    if(record.terminal) return;
    record.aborted=true;
    if(record.opened && socket && record.epoch===socketEpoch && socket.readyState===globalThis.WebSocket.OPEN){
      try{socket.send(JSON.stringify({type:'cancel',streamId:record.streamId}));}catch{}
    }
    finishRecord(record);
  };
  const protocolStream=(endpoint,payload,signal)=>{
    const streamId=pageId+':'+(++streamCounter).toString(36);
    const record={streamId,endpoint,sessionId:followSessionIdOf(endpoint,payload),epoch:undefined,opened:false,terminal:false,aborted:false,error:undefined,items:[],waiters:[],pulls:0,stallTimer:undefined,signal,onAbort:undefined,count:0,startedAt:Date.now()};
    streams.set(streamId,record);
    if(signal){
      if(signal.aborted) cancelRecord(record);
      else{record.onAbort=()=>cancelRecord(record);signal.addEventListener('abort',record.onAbort,{once:true});}
    }
    record.ready=ensureSocket().then(current=>{
      if(record.terminal) return;
      record.epoch=current.epoch;
      record.opened=true;
      diagnosticRecord({type:'logical',phase:'open',endpoint,streamId});
      current.socket.send(JSON.stringify({type:'open',streamId,endpoint,payload}));
    });
    void record.ready.catch(error=>finishRecord(record,error));
    return {
      ready:record.ready,
      next(){
        record.pulls++;
        if(record.items.length) return Promise.resolve({done:false,value:record.items.shift()});
        if(record.terminal) return record.error ? Promise.reject(record.error) : Promise.resolve({done:true,value:undefined});
        return new Promise((resolve,reject)=>record.waiters.push({resolve,reject}));
      },
      return(){cancelRecord(record);return Promise.resolve({done:true,value:undefined});},
      [Symbol.asyncIterator](){return this;}
    };
  };
  const selectedPayload=(endpoint,payload)=>{
    const decorated=decorate({endpoint},{body:JSON.stringify({type:'client-request',rpcId:randomId(),method:endpoint,payload})});
    return JSON.parse(decorated.body).payload;
  };
  const streamResponse=async(message,signal)=>{
    const stream=protocolStream(message.method,message.payload,signal);
    await stream.ready;
    const encoder=new TextEncoder();
    return new Response(new ReadableStream({
      async pull(controller){
        try{
          const item=await stream.next();
          if(item.done){controller.close();return;}
          controller.enqueue(encoder.encode('data: '+JSON.stringify(item.value)+'\\n\\n'));
        }catch(error){controller.error(error);}
      },
      cancel(){return stream.return();}
    }),{status:200,headers:{'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-cache, no-store','X-Accel-Buffering':'no'}});
  };
  const fetchHook=(input,init={})=>{
    const target=targetUrl(input);
    if(target.direct){
      validateDirectRequest(target,init);
      if(target.url.pathname===${scriptLiteral(sessionAccountPath)}) return globalThis.fetch(input,init);
      return nativeFetch(input,init);
    }
    const decorated=decorate(target,init);
    if(STREAM_ENDPOINTS.has(target.endpoint)) return streamResponse(JSON.parse(decorated.body),decorated.signal);
    const path=BFF_PREFIX==='/' ? '/'+target.endpoint : BFF_PREFIX+'/'+target.endpoint;
    const read=decorated[coldRequest];
    const recovery=decorated[recoveryRequest];
    const request=nativeFetch(new URL(path,target.url.origin).href,decorated);
    if(target.endpoint!=='session/list') return request;
    return request.then(response=>{
      const phase=response.headers.get('X-DSH-Cold-Directory');
      const json=response.json;let consumed=false;
      if(!read && !recovery && phase!=='complete') return response;
      response.json=function(...args){
        return json.apply(this,args).then(value=>{
          if(this===response && !consumed){
            consumed=true;
            if(recovery && phase==='complete' && value?.result?.ok===true && !decorated.signal?.aborted) directoryAccepted=Math.max(directoryAccepted,recovery);
            if(read?.signal.aborted && !read.completion){if(coldRestoreConsumed===read.consume) read.consume(undefined,'failed');throw read.signal.reason;}
            if((phase==='complete' && value?.result?.ok===true && !decorated.signal?.aborted) || (read && !read.completion && phase!=='target')) coldDirectoryPending=false;
            if(read && (!read.completion || !decorated.signal?.aborted) && coldRestoreConsumed===read.consume) read.consume(value,phase);
          }
          return value;
        },error=>{if(this===response && !consumed){consumed=true;if(read && coldRestoreConsumed===read.consume) read.consume(undefined,'failed');}throw error;});
      };
      return response;
    },error=>{if(read && coldRestoreConsumed===read.consume) read.consume(undefined,'failed');throw error;});
  };
  async function* openStream(endpoint,payload,signal){
    if(isDirectLocalApi(endpoint) && !STREAM_ENDPOINTS.has(endpoint)){
      if(typeof state.openLocalAccountStream!=='function') throw new Error('local official stream is not initialized');
      yield* state.openLocalAccountStream(endpoint,payload,signal);
      return;
    }
    if(!ALLOWLIST.has(endpoint)) throw new TypeError('RPC endpoint is not allowlisted: '+endpoint);
    if(!STREAM_ENDPOINTS.has(endpoint)) throw new TypeError('RPC endpoint is not streaming: '+endpoint);
    const stream=protocolStream(endpoint,selectedPayload(endpoint,payload),signal);
    try{for await(const item of stream) yield item;}
    finally{await stream.return();}
  }
  const transport={...(previousTransport && typeof previousTransport==='object' ? previousTransport : {}),fetch:fetchHook,openStream};
  globalThis.__DSH_TRANSPORT__=transport;
  state.transport=transport;
  const hostInventoryListeners=new Set();
  let hostInventoryLatest;
  let hostInventoryAbort;
  let hostInventoryRunning=false;
  const startHostInventoryLoop=()=>{
    if(hostInventoryRunning || hostInventoryListeners.size===0) return;
    hostInventoryRunning=true;
    const ctrl=new AbortController();
    hostInventoryAbort=ctrl;
    (async()=>{
      let retryMs=500;
      try{
        while(!ctrl.signal.aborted && hostInventoryListeners.size>0){
          try{
            const stream=protocolStream('host/inventory',{},ctrl.signal);
            try{
              for await(const item of stream){
                if(ctrl.signal.aborted) break;
                retryMs=500;
                if(item && Array.isArray(item.hosts)){
                  hostInventoryLatest=item.hosts;
                  for(const fn of [...hostInventoryListeners]){try{fn(item.hosts);}catch{}}
                }
              }
            }finally{await stream.return().catch(()=>{});}
          }catch{}
          if(ctrl.signal.aborted || hostInventoryListeners.size===0) break;
          await new Promise(resolve=>{
            const t=typeof globalThis.setTimeout==='function' ? globalThis.setTimeout(resolve,retryMs) : undefined;
            const onAbort=()=>{if(t!==undefined && typeof globalThis.clearTimeout==='function') globalThis.clearTimeout(t);resolve();};
            ctrl.signal.addEventListener('abort',onAbort,{once:true});
            if(t===undefined) resolve();
          });
          retryMs=Math.min(30000,retryMs*2);
        }
      }finally{
        if(hostInventoryAbort===ctrl) hostInventoryAbort=undefined;
        hostInventoryRunning=false;
        if(hostInventoryListeners.size>0) startHostInventoryLoop();
      }
    })();
  };
  state.subscribeHostInventory=listener=>{
    if(typeof listener!=='function') return ()=>{};
    hostInventoryListeners.add(listener);
    if(Array.isArray(hostInventoryLatest)){try{listener(hostInventoryLatest);}catch{}}
    startHostInventoryLoop();
    return ()=>{
      hostInventoryListeners.delete(listener);
      if(hostInventoryListeners.size===0 && hostInventoryAbort){
        try{hostInventoryAbort.abort();}catch{}
        hostInventoryAbort=undefined;
      }
    };
  };
  state.shutdown=()=>{
    try{hostInventoryAbort && hostInventoryAbort.abort();}catch{}
    hostInventoryAbort=undefined;
    for(const record of [...streams.values()]) cancelRecord(record);
    try{socket && socket.close();}catch{}
    socket=undefined;
    socketPromise=undefined;
  };
  state.restore=()=>{state.shutdown();if(globalThis.__DSH_TRANSPORT__===transport) globalThis.__DSH_TRANSPORT__=previousTransport;};
})();\n` + fileProxyBootstrap()
}

export function registerBrowserBootstrap(ctx, options = {}) {
  if (!ctx || typeof ctx.on !== 'function') throw new TypeError('ctx.on is required for browser bootstrap injection')
  const bootstrapPath = normalizePathPrefix(options.bootstrapPath ?? BROWSER_BOOTSTRAP_PATH, 'bootstrapPath')
  const listener = table => { if (Array.isArray(table)) table.unshift({ kind: 'script-src', placement: 'head', src: bootstrapPath }) }
  const dispose = ctx.on('webserver/index-inject', listener, { prepend: true })
  return typeof dispose === 'function' ? dispose : () => {}
}

export class BrowserHostHub {
  #perHost
  #runtimeInterface
  #browserVersion
  #codec
  #selectedHost
  #officeGeneration = makeId('dsh-hub-office-generation')
  #listeners = new Set()
  #events = new Map()
  #hostMembership = new AbortController()
  #baseUrl
  #baseOrigin
  #homeValue
  #retryDelayMs
  #maxRetryDelayMs
  #initialBaselineTimeoutMs
  #sessionListSnapshots = new Map()
  #sessionListRefreshes = new Map()
  #sessionListSessionVersions = new Map()
  #archivedSessionIds = new Map()
  #archiveReplyOrder = new WeakMap()
  #archiveRequestOrder = 0
  #workspacePins = new Map()
  #aggregateHostTimeoutMs
  #sessionListRefreshTimeoutMs
  #filePreviewCache
  #directoryCache
  #directoryCacheTtlMs = 0
  #prewarmLifetime
  #prewarmedHosts = new Set()
  #controlCoalesceMs = DEFAULT_CONTROL_COALESCE_MS
  #activityCoalesceMs = DEFAULT_ACTIVITY_COALESCE_MS
  #followedLocalSessions
  #followLocalSessionListeners

  filePreviewCache() { return this.#filePreviewCache ??= new FilePreviewCache() }
  closeFilePreviews() { this.#filePreviewCache?.close() }
  closeDirectoryCache() {
    this.#prewarmLifetime?.abort()
    this.#prewarmLifetime = undefined
    this.#prewarmedHosts.clear()
    this.#directoryCache?.close()
  }

  prewarmDirectory() {
    if (!this.#prewarmLifetime) this.#prewarmLifetime = new AbortController()
    const signal = this.#prewarmLifetime.signal
    const payload = { args: { _request: {} } }
    const requestKey = JSON.stringify(payload)
    for (const entry of this.#entries()) {
      if (this.#prewarmedHosts.has(entry.hostId)) continue
      this.#prewarmedHosts.add(entry.hostId)
      void this.#boundedSessionListHostCall(payload, signal, entry.hostId, requestKey, undefined, true, false).catch(() => {})
    }
  }

  refreshHostSubscriptions() {
    const previous = this.#hostMembership
    this.#hostMembership = new AbortController()
    previous.abort()
  }

  constructor(options = {}) {
    if (!isRecord(options) || options.perHost === undefined) throw new TypeError('perHost carrier map is required')
    this.#perHost = options.perHost
    if (options.runtimeInterface !== undefined && (typeof options.runtimeInterface?.wrapHostCarrier !== 'function' || typeof options.runtimeInterface?.encodeBrowser !== 'function')) throw new TypeError('runtimeInterface.wrapHostCarrier/encodeBrowser must be functions')
    this.#runtimeInterface = options.runtimeInterface
    this.#browserVersion = normalizeRuntimeVersion(options.browserVersion ?? options.runtimeInterface?.browserVersion ?? LEGACY_RUNTIME_VERSION)
    this.#codec = normalizeCodec(options.codec)
    this.#selectedHost = options.selectedHost
    if (this.#selectedHost !== undefined && (typeof this.#selectedHost !== 'string' || this.#selectedHost.length === 0)) throw new TypeError('selectedHost must be a non-empty string')
    this.#baseUrl = new URL(options.baseUrl ?? defaultBaseUrl()).toString()
    this.#baseOrigin = new URL(this.#baseUrl).origin
    if (options.home !== undefined && typeof options.home !== 'string') throw new TypeError('home must be a string')
    this.#homeValue = options.home
    this.#retryDelayMs = Math.max(0, Number.isFinite(options.retryDelayMs) ? options.retryDelayMs : DEFAULT_RETRY_DELAY_MS)
    this.#maxRetryDelayMs = Math.max(this.#retryDelayMs, Number.isFinite(options.maxRetryDelayMs) ? options.maxRetryDelayMs : DEFAULT_MAX_RETRY_DELAY_MS)
    this.#initialBaselineTimeoutMs = Math.max(0, Number.isFinite(options.initialBaselineTimeoutMs) ? options.initialBaselineTimeoutMs : DEFAULT_INITIAL_BASELINE_TIMEOUT_MS)
    this.#followedLocalSessions = options.followedLocalSessions instanceof Map ? options.followedLocalSessions : new Map()
    this.#followLocalSessionListeners = options.followLocalSessionListeners instanceof Set ? options.followLocalSessionListeners : new Set()
    this.#aggregateHostTimeoutMs = Math.max(1, Number.isFinite(options.aggregateHostTimeoutMs) ? options.aggregateHostTimeoutMs : DEFAULT_AGGREGATE_HOST_TIMEOUT_MS)
    this.#sessionListRefreshTimeoutMs = Math.max(this.#aggregateHostTimeoutMs, Number.isFinite(options.sessionListRefreshTimeoutMs) ? options.sessionListRefreshTimeoutMs : DEFAULT_SESSION_LIST_REFRESH_TIMEOUT_MS)
    this.#controlCoalesceMs = Math.max(0, Number.isFinite(options.controlCoalesceMs) ? options.controlCoalesceMs : DEFAULT_CONTROL_COALESCE_MS)
    this.#activityCoalesceMs = Math.max(0, Number.isFinite(options.activityCoalesceMs) ? options.activityCoalesceMs : DEFAULT_ACTIVITY_COALESCE_MS)
    this.#directoryCacheTtlMs = Number.isFinite(options.directoryCacheTtlMs) ? options.directoryCacheTtlMs : 0
    this.#directoryCache = options.directoryCache === false
      ? undefined
      : createDirectoryCache({
          cacheFile: options.directoryCacheFile,
          ttlMs: this.#directoryCacheTtlMs,
          persistDelayMs: Number.isFinite(options.directoryCachePersistDelayMs) ? options.directoryCachePersistDelayMs : 2_000,
        })
    this.transport = Object.freeze({ fetch: this.fetch.bind(this), openStream: this.openStream.bind(this) })
  }

  hostIds() { return this.#entries().map(entry => entry.hostId) }

  getSelectedHost() { return this.#selectedHost }

  get selectedHost() { return this.#selectedHost }

  setSelectedHost(hostId) {
    if (hostId !== undefined && hostId !== null) assertString(hostId, 'selectedHost')
    const next = hostId === null ? undefined : hostId
    if (next !== undefined && !this.hostIds().includes(next)) throw new HostUnavailableError(next)
    this.#selectedHost = next
    for (const listener of this.#listeners) listener(next)
    return next
  }

  onSelectedHost(listener) {
    if (typeof listener !== 'function') throw new TypeError('listener must be a function')
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  #entries() {
    const source = typeof this.#perHost === 'function' ? this.#perHost() : this.#perHost
    const entries = source instanceof Map ? [...source.entries()] : isRecord(source) ? Object.entries(source) : []
    return entries.map(([hostId, value]) => {
      assertString(hostId, 'hostId')
      const carrier = isRecord(value) && own(value, 'carrier') && isRecord(value.carrier) ? value.carrier : value
      if (!isRecord(carrier) || typeof carrier.call !== 'function' || typeof carrier.open !== 'function') throw new TypeError(`perHost[${hostId}] must expose call/open`)
      if (carrier.runtimeInterfaceCarrier === true) return { hostId, carrier }
      const upstreamVersion = typeof value?.upstreamVersion === 'string'
        ? value.upstreamVersion
        : typeof carrier.upstreamVersion === 'string'
          ? carrier.upstreamVersion
          : this.#runtimeInterface?.upstreamVersion ?? this.#browserVersion
      const factory = this.#runtimeInterface?.wrapHostCarrier?.bind(this.#runtimeInterface) ?? wrapHostCarrier
      return { hostId, carrier: factory({ hostId, carrier, upstreamVersion }) }
    })
  }

  #entry(hostId) {
    const entry = this.#entries().find(candidate => candidate.hostId === hostId)
    if (entry === undefined) throw new HostUnavailableError(hostId)
    return entry
  }

  #encodeBrowser(value) {
    return this.#runtimeInterface?.encodeBrowser?.(value, this.#browserVersion)
      ?? canonicalToBrowserWire(value, this.#browserVersion)
  }

  #recordDiagnostic(event) {
    const record = this.#runtimeInterface?.diagnostics?.record
    if (typeof record !== 'function' || !isRecord(event) || !DIAGNOSTIC_PHASES.has(event.phase)) return
    const output = { phase: event.phase, endpoint: diagnosticEndpoint(event.endpoint) }
    for (const key of ['hostId', 'sessionId']) if (typeof event[key] === 'string' && event[key]) output[key] = event[key]
    if (DIAGNOSTIC_CODES.has(event.code)) output.code = event.code
    if (Number.isFinite(event.closeCode)) output.closeCode = event.closeCode
    if (Number.isFinite(event.count)) output.count = Math.max(0, Math.floor(event.count))
    if (Number.isFinite(event.durationMs)) output.durationMs = Math.max(0, Math.floor(event.durationMs))
    if (Number.isSafeInteger(event.lastSeq)) output.lastSeq = event.lastSeq
    Object.assign(output, sanitizeStreamFailure(event))
    try { record.call(this.#runtimeInterface.diagnostics, output) } catch { /* diagnostics must never affect transport */ }
  }

  #recordAggregateTerminal(endpoint, outerSignal, error, stage, completed, startedAt) {
    const failure = outerSignal.reason?.streamFailure
      ? classifyStreamFailure(outerSignal.reason, { stage })
      : error ? classifyStreamFailure(error, { stage, signal: outerSignal })
        : !completed ? classifyStreamFailure({ reason: 'aborted' }, { source: 'hub', stage }) : undefined
    this.#recordDiagnostic({ endpoint, durationMs: Date.now() - startedAt,
      phase: failure ? failure.reason === 'aborted' ? 'stream_cancel' : 'stream_error' : 'stream_end',
      ...(failure ? { ...failure, code: streamFailureDiagnosticCode(failure.reason) } : {}),
    })
  }

  #diagnosticSessionId(endpoint, payload) {
    const request = requestOf(payload)
    const value = request?.sessionId ?? request?.address?.sessionId
    if (typeof value !== 'string' || !value) return undefined
    try {
      if (isCompositeId(value)) return this.#codec.decodeCompositeId(value).rawId
    } catch { /* preserve an opaque identifier for the runtime diagnostic sanitizer */ }
    return value
  }

  #selectHost(endpoint, payload) {
    const { hosts, hasBareIdentity } = identityHostInfo(endpoint, payload, this.#codec)
    const hasLocal = this.hostIds().includes('local')
    if (hosts.size > 1) throw new CrossHostIdentityError(endpoint, hosts)
    // A browser-page selector is only a fallback for requests without a
    // resource identity. A single composite resource must route to its Host,
    // even when the bootstrap supplied the default local selector.
    if (hosts.size === 1) {
      const target = [...hosts][0]
      if (hasBareIdentity && target !== 'local' && hasLocal) {
        throw new CrossHostIdentityError(endpoint, ['local', target])
      }
      return target
    }
    if (hasBareIdentity && hasLocal) return 'local'
    if (own(payload, HOST_SELECTOR)) {
      const selected = payload[HOST_SELECTOR]
      assertString(selected, `${HOST_SELECTOR}`)
      this.#entry(selected)
      return selected
    }
    if (this.#selectedHost === undefined) throw new SelectedHostRequiredError(endpoint)
    return this.#selectedHost
  }

  async #callHost(endpoint, payload, signal, hostId) {
    const startedAt = Date.now()
    const sessionId = this.#diagnosticSessionId(endpoint, payload)
    const archiveOperation = endpoint === 'workspace/archiveSession' || endpoint === 'workspace/unarchiveSession'
    const archiveSet = this.#archivedSessionIds.get(hostId)
    const archiveStamp = this.#archiveReplyOrder.get(archiveSet)
    const archiveRequest = archiveOperation ? { generation: archiveStamp ? archiveStamp.generation : archiveSet, order: ++this.#archiveRequestOrder } : undefined
    let carrierStarted = false
    this.#recordDiagnostic({ phase: 'request_start', endpoint, hostId, sessionId })
    try {
      const entry = this.#entry(hostId)
      const request = mapPayloadForHost(endpoint, payload, hostId, this.#codec)
      carrierStarted = true
      const result = resultOfCarrier(await entry.carrier.call(endpoint, request, signal))
      if (result.ok !== true) {
        // An acknowledged refusal is not a newer write. Explicit transport
        // uncertainty still fences older replies, using the interface vocabulary.
        // Cancellation cannot change an already acknowledged refusal's outcome.
        const fault = sanitizeStreamFailure(result.error?.streamFailure ?? result.error)
        if (archiveRequest && fault && ['unknown', 'first-frame-timeout', 'transport-timeout', 'transport-disconnected', 'connect-failed', 'stream-ended', 'aborted'].includes(fault.reason)) this.#fenceArchiveReply(hostId, archiveRequest)
        this.#recordDiagnostic({ phase: 'request_error', endpoint, hostId, sessionId, code: diagnosticCode(result.error, signal), durationMs: Date.now() - startedAt })
        return result
      }
      let mapped = mapUnaryValue(endpoint, result.value, hostId, this.#codec)
      if (endpoint.startsWith('workspace/') && Array.isArray(mapped?.pins)) {
        this.#workspacePins.set(hostId, mapped.pins)
        mapped = { ...mapped, pins: this.#combinedWorkspacePins() }
      }
      if (archiveOperation && Array.isArray(mapped?.archivedSessionIds)) {
        if (this.#acceptArchiveReply(hostId, archiveRequest)) {
          this.#recordArchivedSessionIds(hostId, mapped.archivedSessionIds, archiveRequest)
          const archived = new Set(mapped.archivedSessionIds)
          this.#workspacePins.set(hostId, (this.#workspacePins.get(hostId) ?? []).filter(id => !archived.has(id)))
        }
        mapped = { ...mapped, archivedSessionIds: this.#combinedArchivedSessionIds() }
      }
      const value = this.#encodeBrowser(mapped)
      if (DIRECTORY_MUTATION_ENDPOINTS.has(endpoint)) this.#directoryCache?.markDirty(hostId)
      this.#recordDiagnostic({ phase: 'request_success', endpoint, hostId, sessionId, durationMs: Date.now() - startedAt })
      return { ok: true, value }
    } catch (error) {
      // Preserve the error's write outcome; a cancelled read lifetime cannot
      // turn an interface capability refusal into an uncertain write.
      if (archiveRequest && carrierStarted && !['unauthorized', 'incompatible'].includes(classifyStreamFailure(error).reason)) this.#fenceArchiveReply(hostId, archiveRequest)
      this.#recordDiagnostic({ phase: 'request_error', endpoint, hostId, sessionId, code: diagnosticCode(error, signal), durationMs: Date.now() - startedAt })
      return failure(error)
    }
  }

  async #aggregateCall(endpoint, payload, signal) {
    const entries = this.#entries()
    if (entries.length === 0) return failure(new BrowserHostHubError('browser-host-hub-rc1/host-unavailable', 'No Host carrier is configured'))
// Public change history: docs/PUBLIC-CHANGES.md
    const pageId = typeof payload?.__pageId === 'string' && payload.__pageId.length <= 128 && payload.__pageId.length > 0 ? payload.__pageId : undefined
    let preferred
    const orderedTarget = pageId && payload?.__coldRestore?.orderedRefresh === 'target'
    const orderedComplete = pageId && payload?.__coldRestore?.orderedRefresh === 'complete'
    let targetOnly = false
    if (endpoint === 'session/list' && pageId && typeof payload?.__coldRestore?.sessionId === 'string') {
      try {
        const sid = payload.__coldRestore.sessionId
        preferred = this.#codec.isCompositeId(sid)
          ? this.#codec.decodeCompositeId(sid)
          : (entries.some(entry => entry.hostId === 'local') ? { hostId: 'local', rawId: sid } : undefined)
        if (preferred && !entries.some(entry => entry.hostId === preferred.hostId)) preferred = undefined
      } catch { /* unknown identities keep the complete aggregate policy */ }
    }
    payload = { ...payload }
    delete payload.__pageId
    delete payload.__coldRestore
    // Aggregate lists visit every Host; the page selector is not a Host argument
    // and must not split identical per-Host in-flight directory work.
    delete payload[HOST_SELECTOR]
    const requestKey = endpoint === 'session/list' ? JSON.stringify(payload) : undefined
    const results = new Array(entries.length)
    const reads = new Array(entries.length)
    const calls = entries.map((entry, index) => (requestKey === undefined
      ? this.#boundedAggregateHostCall(endpoint, payload, signal, entry.hostId)
      : this.#boundedSessionListHostCall(payload, signal, entry.hostId, requestKey, pageId, orderedComplete, false, read => { reads[index] = read }))
      .then(result => { results[index] = result; return result }))
    const all = Promise.all(calls)
    // The remaining read lifetimes continue after an early reply; observe refusals.
    void all.catch(() => {})
    let retiredRead
    try {
      if (preferred) {
        const index = entries.findIndex(entry => entry.hostId === preferred.hostId)
        const result = await calls[index]
        const refresh = reads[index]
        const item = result.ok === true ? result.value?.items?.find(item => item.sessionId === this.#codec.encodeCompositeId(preferred.hostId, preferred.rawId)) : undefined
        const archived = this.#archivedSessionIds.get(preferred.hostId)
        const unchanged = (this.#sessionListSessionVersions.get(preferred.hostId)?.get(preferred.rawId) ?? 0) === (refresh?.startVersions.get(preferred.rawId) ?? 0)
        if (item?.blank !== false || item.origin === 'subagent' || orderedTarget && item.parentSessionId !== undefined || !archived || archived.has(preferred.rawId) || !unchanged || signal.aborted) await all
        else targetOnly = orderedTarget
      } else await all
    } finally {
      if (requestKey !== undefined && pageId) entries.forEach((entry, index) => {
        const key = `${entry.hostId}\u0000${requestKey}`
        const refresh = reads[index]
        const page = refresh?.targets.find(target => target.pageId === pageId)
        if (refresh?.invalidated || refresh?.expired || page?.hostState && page.hostState.generation !== page.generation) {
          retiredRead = failure(new HostUnavailableError(entry.hostId))
          if (refresh?.expired && !signal.aborted) {
            const active = [...this.#events.values()].find(state => state.pageId === pageId)?.hostStates?.get(entry.hostId)
            if (active) { active.directoryPending = true; active.restoreDirectory?.() }
          }
          return
        }
        if (!refresh) {
          if (!signal.aborted && results[index]?.ok === false) {
            const state = [...this.#events.values()].find(state => state.pageId === pageId)
            state?.hostStates?.get(entry.hostId)?.restoreDirectory?.()
          }
          return
        }
        for (const target of refresh.targets) if (target.pageId === pageId) {
          target.waiting = false
          if (targetOnly || results[index]?.ok === true) {
            target.delivered = true
            if (results[index]?.ok === true && target.hostState && target.hostState.generation === target.generation) target.hostState.directoryPending = false
          }
          else {
            target.deferred = true
            refresh.deferred = true
            if (!signal.aborted && target.hostState) {
              target.hostState.directoryPending = true
              target.hostState.restoreDirectory?.()
            }
          }
        }
        this.#publishSessionListRefresh(key, refresh)
      })
    }
    if (retiredRead) return retiredRead
    let unsafeFallback
    const usable = results.flatMap((result, index) => {
      if (requestKey === undefined) return result?.ok === true ? [result] : []
      const hostId = entries[index].hostId
      const cacheKey = `${hostId}\u0000${requestKey}`
      if (result?.ok === true) return [result]
      const snapshot = this.#sessionListSnapshots.get(cacheKey)
      if (snapshot !== undefined) {
        const versions = this.#sessionListSessionVersions.get(hostId)
        const items = snapshot.value.items.filter(item => {
          const rawId = rawSessionIdentity(item.sessionId, hostId, this.#codec)
          if ((versions?.get(rawId) ?? 0) !== (snapshot.versions.get(rawId) ?? 0)) {
            unsafeFallback ??= result?.ok === false ? result : failure(new HostUnavailableError(hostId))
            return false
          }
          return true
        })
        return [{ ok: true, value: { ...snapshot.value, items } }]
      }
      if (isDefaultSessionListPayload(payload)) {
        const hydrated = this.#directoryCache?.getFallback(hostId)
        if (hydrated && (hydrated.hydratedFromDisk || this.#directoryCacheTtlMs > 0)) return [{ ok: true, value: { items: hydrated.items } }]
      }
      return []
    })
    const successful = usable.filter(result => result.ok === true)
    if (successful.length === 0) return mergeError(results)
    const value = mergeListValues(endpoint, successful.map(result => result.value))
// Public change history: docs/PUBLIC-CHANGES.md
    // Check entries, not the sparse result array: pending hosts must never count as complete.
// Public change history: docs/PUBLIC-CHANGES.md
    // Early target eligibility does not restrict an all-success full fallback.
    const complete = (orderedComplete || (orderedTarget && preferred)) && entries.every((_, index) => results[index]?.ok === true) && !signal.aborted
    if (targetOnly && !complete && value.items.length <= 1) {
      value.items = value.items.filter(item => item.sessionId === this.#codec.encodeCompositeId(preferred.hostId, preferred.rawId))
      return Object.assign(success(value), { [COLD_DIRECTORY_PHASE]: 'target' })
    }
    // The public list consumer treats success as a complete replacement, so a
    // version-fenced cache omission must preserve its current summaries via failure.
    if (unsafeFallback) return unsafeFallback
    const result = success(value)
    if (complete) result[COLD_DIRECTORY_PHASE] = 'complete'
    return result
  }

  #rememberSessionListSnapshot(cacheKey, value, hostId, startVersions) {
    // Keep the existing bounded cache, with the same mutation fence as delivery.
    const versions = new Map((value.items ?? []).map(item => {
      const rawId = rawSessionIdentity(item.sessionId, hostId, this.#codec)
      return [rawId, startVersions.get(rawId) ?? 0]
    }))
    this.#sessionListSnapshots.delete(cacheKey)
    this.#sessionListSnapshots.set(cacheKey, { value, versions })
    while (this.#sessionListSnapshots.size > MAX_SESSION_LIST_SNAPSHOTS) {
      this.#sessionListSnapshots.delete(this.#sessionListSnapshots.keys().next().value)
    }
  }

  #bumpSessionListSessionVersion(hostId, sessionId) {
    if (typeof sessionId !== 'string') return
    let versions = this.#sessionListSessionVersions.get(hostId)
    if (versions === undefined) {
      versions = new Map()
      this.#sessionListSessionVersions.set(hostId, versions)
    }
    versions.set(sessionId, (versions.get(sessionId) ?? 0) + 1)
  }

  #recordSessionEvent(hostId, raw) {
    // Defer api-session/removed eviction from directoryCache until #reconcileRemovedSessions
    // verifies the session is truly absent on disk (not just evicted from RAM by memory guard).
    if (!(raw?.type === 'emit' && raw.event === 'api-session/removed')) {
      const mappedAdded = raw?.type === 'emit' && raw.event === 'api-session/added' && isRecord(raw.args?.[0])
        ? mapSessionListItem(raw.args[0], hostId, this.#codec)
        : undefined
      this.#directoryCache?.applySessionEvent(hostId, raw, mappedAdded)
    }
    const sessionId = rawSessionIdentity(sessionIdFromEvent(raw), hostId, this.#codec)
    if (sessionId !== undefined) this.#bumpSessionListSessionVersion(hostId, sessionId)
  }

  #recordControlFrame(hostId, frame) {
    // A complete baseline seeds the consumer; only a later delta is newer than
    // the list request and can invalidate its summary for this session.
    if (frame?.type !== 'projection') return
    const rawId = rawSessionIdentity(frame.sessionId, hostId, this.#codec)
    if (rawId !== undefined) this.#bumpSessionListSessionVersion(hostId, rawId)
  }

  #acceptArchiveReply(hostId, request) {
    const current = this.#archivedSessionIds.get(hostId)
    const stamp = this.#archiveReplyOrder.get(current)
    return request.generation === (stamp ? stamp.generation : current) && request.order > (stamp?.order ?? 0)
  }

  #fenceArchiveReply(hostId, request) {
    if (!this.#acceptArchiveReply(hostId, request)) return
    const current = new Set(this.#archivedSessionIds.get(hostId))
    this.#archiveReplyOrder.set(current, request)
    this.#archivedSessionIds.set(hostId, current)
  }

  #recordArchivedSessionIds(hostId, sessionIds, request) {
    if (!Array.isArray(sessionIds)) return
    const next = new Set()
    for (const sessionId of sessionIds) {
      const rawId = rawSessionIdentity(sessionId, hostId, this.#codec)
      if (rawId === undefined) continue
      next.add(rawId)
    }
    // Stream replacements have a fresh Set identity; control acknowledgements
    // carry only ordering metadata, never another copy of archive business state.
    if (request) this.#archiveReplyOrder.set(next, request)
    const previous = this.#archivedSessionIds.get(hostId) ?? new Set()
    for (const rawId of new Set([...previous, ...next])) {
      if (previous.has(rawId) !== next.has(rawId)) this.#bumpSessionListSessionVersion(hostId, rawId)
    }
    this.#archivedSessionIds.set(hostId, next)
  }

  #combinedArchivedSessionIds() {
    return this.#entries().flatMap(entry => [...this.#archivedSessionIds.get(entry.hostId) ?? []].map(rawId => this.#codec.encodeCompositeId(entry.hostId, rawId)))
  }

  #combinedWorkspacePins() {
    return this.#entries().flatMap(entry => this.#workspacePins.get(entry.hostId) ?? [])
  }

  #recordWorkspaceFrame(hostId, frame) {
    if (frame?.type === 'baseline' || frame?.type === 'replace') this.#workspacePins.set(hostId, frame.value?.pins ?? [])
    else if (frame?.type === 'pins') this.#workspacePins.set(hostId, frame.pins)
    if (frame?.type === 'baseline' || frame?.type === 'replace') this.#recordArchivedSessionIds(hostId, frame.value?.archivedSessionIds)
    else if (frame?.type === 'archived') this.#recordArchivedSessionIds(hostId, frame.archivedSessionIds)
  }

  #captureSessionListTargets(hostId, startVersions) {
    const targets = []
    for (const state of this.#events.values()) {
      const hostState = state.hostStates?.get(hostId)
      if (state.queue === undefined || hostState?.ready !== true || hostState.generation === undefined) continue
      targets.push({ state, hostState, generation: hostState.generation, versions: new Map(startVersions) })
    }
    return targets
  }

  #registerSessionListTargets(hostId, state, hostState, generation) {
    if (generation === undefined) return
    for (const [key, refresh] of this.#sessionListRefreshes) {
      if (refresh.hostId !== hostId || refresh.expired || refresh.invalidated) continue
      const cold = refresh.targets.filter(target => target.pageId && target.pageId === state.pageId)
      for (const target of cold) if (!target.delivered && target.state === undefined) {
        Object.assign(target, { state, hostState, generation })
        if (target.deferred) hostState.directoryPending = true
      }
      if (cold.length === 0 && !refresh.completed && hostState.ready === true && !refresh.targets.some(target => target.state === state && target.hostState === hostState && target.generation === generation)) {
        refresh.targets.push({ state, hostState, generation, versions: new Map(refresh.startVersions) })
      }
      this.#publishSessionListRefresh(key, refresh)
    }
  }

  #publishSessionListRefresh(key, refresh) {
    if (!refresh.completed || refresh.expired || refresh.invalidated) return
    for (const target of refresh.targets) {
      if (target.delivered || target.waiting) continue
      if (target.pageId && target.deferred && (target.state === undefined || target.hostState?.ready !== true)) continue
      if (refresh.deferred && !refresh.unchangedFromHydrated && (!target.pageId || target.deferred) && refresh.result?.ok === true) {
        if (target.state?.directoryRefresh) {
          if ((target.deferred || target.hostState.directoryPending) && target.hostState.ready && target.hostState.generation === target.generation) {
            target.state.queue.push({ hostId: refresh.hostId, generation: target.generation, frame: { type: 'directory-refresh' } })
          }
        } else for (const item of refresh.result.value?.items ?? []) {
          if (!this.#canPublishLateSessionItem(target, refresh.hostId, item)) continue
          const rawId = rawSessionIdentity(item.sessionId, refresh.hostId, this.#codec)
          const version = this.#sessionListSessionVersions.get(refresh.hostId)?.get(rawId) ?? 0
          let serialized
          try { serialized = JSON.stringify(item) } catch {}
          const pending = target.hostState.pendingLateItems.get(rawId)
          if (serialized !== undefined && pending?.version === version && pending.serialized === serialized) continue
          const packet = { hostId: refresh.hostId, generation: target.generation, frame: { type: 'emit', event: 'api-session/added', args: [serialized === undefined ? item : JSON.parse(serialized)] } }
          target.state.queue.push(packet)
          if (serialized === undefined) target.hostState.pendingLateItems.delete(rawId)
          else target.hostState.pendingLateItems.set(rawId, { packet, version, serialized })
        }
      }
      target.delivered = true
      if (refresh.result?.ok === true && target.hostState && target.hostState.generation === target.generation) target.hostState.directoryPending = false
    }
    if (refresh.targets.every(target => target.delivered)) {
      clearTimeout(refresh.timer)
      if (this.#sessionListRefreshes.get(key) === refresh) this.#sessionListRefreshes.delete(key)
    }
  }

  #retireSessionListPage(state, hostState, generation) {
    if (!state.pageId) return
    for (const [key, refresh] of this.#sessionListRefreshes) {
      let retired = false
      for (const target of refresh.targets) if ((target.state === state || target.pageId === state.pageId && target.state === undefined) && (!hostState || target.hostState === hostState && target.generation === generation)) {
        target.delivered = true
        retired = true
      }
      if (hostState && retired) {
        // New generations must not join this read. Other pages that still own
        // the old read retain its response and its original lifetime.
        if (this.#sessionListRefreshes.get(key) === refresh) this.#sessionListRefreshes.delete(key)
        if (refresh.targets.every(target => target.delivered)) refresh.invalidated = true
      }
      this.#publishSessionListRefresh(key, refresh)
    }
  }

  #canPublishLateSessionItem(target, hostId, item) {
    if (this.#events.get(target.state.clientId) !== target.state) return false
    const hostState = target.state.hostStates?.get(hostId)
    if (hostState !== target.hostState || hostState?.ready !== true || hostState.generation !== target.generation) return false
    const rawId = rawSessionIdentity(item?.sessionId, hostId, this.#codec)
    if (rawId === undefined) return false
    const versions = this.#sessionListSessionVersions.get(hostId)
    if ((versions?.get(rawId) ?? 0) !== (target.versions.get(rawId) ?? 0)) return false
    return this.#archivedSessionIds.get(hostId)?.has(rawId) !== true
  }

  async #boundedSessionListHostCall(payload, outerSignal, hostId, requestKey, pageId, orderedComplete = false, restoreDirectory = false, onRead) {
    const defaultList = isDefaultSessionListPayload(payload)
    if (defaultList && !restoreDirectory && this.#directoryCache) {
      const fresh = this.#directoryCache.getFresh(hostId)
      if (fresh !== undefined) return { ok: true, value: fresh }
    }
    const cacheKey = `${hostId}\u0000${requestKey}`
    let refresh = this.#sessionListRefreshes.get(cacheKey)
    if (refresh?.expired || refresh?.invalidated) {
      clearTimeout(refresh.timer)
      refresh.controller.abort()
      this.#sessionListRefreshes.delete(cacheKey)
      refresh = undefined
    }
    if (refresh === undefined) {
      const controller = new AbortController()
      let promise
      const versions = this.#sessionListSessionVersions.get(hostId)
      const startVersions = versions === undefined ? new Map() : new Map(versions)
      const targets = this.#captureSessionListTargets(hostId, startVersions)
      refresh = { hostId, controller, promise: undefined, deferred: false, completed: false, startVersions, targets, expired: false, result: undefined, timer: undefined }
      this.#sessionListRefreshes.set(cacheKey, refresh)
      promise = this.#callHost('session/list', payload, controller.signal, hostId)
        .then(result => {
          refresh.completed = true
          refresh.result = result
          if (this.#sessionListRefreshes.get(cacheKey) === refresh && !refresh.expired && !refresh.invalidated && result.ok === true) {
            this.#rememberSessionListSnapshot(cacheKey, result.value, hostId, startVersions)
            if (defaultList && this.#directoryCache) {
              const wasHydrated = this.#directoryCache.getFallback(hostId)?.hydratedFromDisk === true
              const { changed } = this.#directoryCache.recordAuthoritative(hostId, result.value)
              if (wasHydrated && !changed) refresh.unchangedFromHydrated = true
            }
          }
          this.#publishSessionListRefresh(cacheKey, refresh)
          return result
        })
      refresh.promise = promise
      refresh.timer = setTimeout(() => {
        refresh.expired = true
        refresh.targets.length = 0
        controller.abort()
        if (this.#sessionListRefreshes.get(cacheKey) === refresh) this.#sessionListRefreshes.delete(cacheKey)
      }, this.#sessionListRefreshTimeoutMs)
      refresh.timer.unref?.()
    }
    onRead?.(refresh)
    if (restoreDirectory) refresh.deferred = true
    let pageTarget
    if (pageId) {
      let target = refresh.targets.find(target => target.pageId === pageId && !target.delivered)
      if (!target) {
        const state = [...this.#events.values()].find(state => state.pageId === pageId)
        const hostState = state?.hostStates?.get(hostId)
        target = refresh.targets.find(target => state && target.state === state)
        if (!target) { target = { versions: new Map(refresh.startVersions) }; refresh.targets.push(target) }
        Object.assign(target, { pageId, state, hostState, generation: hostState?.generation, waiting: true, delivered: false })
      } else target.waiting = true
      pageTarget = target
    }

    let timer
    let stop
    const fastHydrated = defaultList && !orderedComplete && !restoreDirectory && this.#directoryCache?.getFallback(hostId)?.hydratedFromDisk === true
    const hostWaitMs = orderedComplete
      ? this.#sessionListRefreshTimeoutMs
      : fastHydrated
        ? Math.min(this.#aggregateHostTimeoutMs, DEFAULT_HYDRATED_FAST_BOUNDARY_MS)
        : this.#aggregateHostTimeoutMs
    const boundary = new Promise(resolve => {
      stop = () => resolve(failure(new BrowserHostHubError('browser-host-hub-rc1/host-unavailable', `Host unavailable: ${hostId}`, { hostId })))
      if (outerSignal.aborted) return stop()
      outerSignal.addEventListener('abort', stop, { once: true })
      timer = setTimeout(() => {
        refresh.deferred = true
        resolve(failure(new BrowserHostHubError('browser-host-hub-rc1/host-timeout', `Host timed out: ${hostId}`, { hostId })))
      }, hostWaitMs)
      timer.unref?.()
    })
    try {
      const result = await Promise.race([refresh.promise, boundary])
      if (refresh.invalidated || pageTarget?.hostState && pageTarget.hostState.generation !== pageTarget.generation || orderedComplete && (refresh.expired || outerSignal.aborted)) return failure(markStreamFailure(
        new BrowserHostHubError('browser-host-hub-rc1/host-unavailable', 'Directory read was retired'),
        { source: 'hub', reason: outerSignal.aborted ? 'aborted' : refresh.expired ? 'transport-timeout' : 'transport-disconnected', stage: 'live' }
      ))
      return result
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      if (stop !== undefined) outerSignal.removeEventListener('abort', stop)
    }
  }

  async #boundedAggregateHostCall(endpoint, payload, outerSignal, hostId) {
    const controller = new AbortController()
    let timer
    let stop
    const boundary = new Promise(resolve => {
      stop = () => {
        controller.abort(outerSignal.reason)
        resolve(failure(new BrowserHostHubError('browser-host-hub-rc1/host-unavailable', `Host unavailable: ${hostId}`, { hostId })))
      }
      if (outerSignal.aborted) return stop()
      outerSignal.addEventListener('abort', stop, { once: true })
      timer = setTimeout(() => {
        controller.abort()
        resolve(failure(new BrowserHostHubError('browser-host-hub-rc1/host-timeout', `Host timed out: ${hostId}`, { hostId })))
      }, this.#aggregateHostTimeoutMs)
      timer.unref?.()
    })
    try {
      return await Promise.race([this.#callHost(endpoint, payload, controller.signal, hostId), boundary])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      if (stop !== undefined) outerSignal.removeEventListener('abort', stop)
    }
  }

  async relayWorkspaceFileBytes(message, response, signal) {
    const hostId = this.#selectHost(message.method, message.payload)
    const entry = this.#entry(hostId)
    const callSignal = abortSignalOf(signal)
    if (typeof entry.carrier.connect === 'function') await entry.carrier.connect(callSignal)
// Public change history: docs/PUBLIC-CHANGES.md
    if (typeof entry.carrier.ensureCapability === 'function') await entry.carrier.ensureCapability(message.method, callSignal)
    callSignal.throwIfAborted()
    const request = workspaceFileBytesRequest(message, hostId, this.#codec, entry.carrier.upstreamVersion)
    return relayWorkspaceFileBytes(this.#perHost, hostId, request, response, callSignal, () => this.filePreviewCache())
  }

  async call(endpoint, payload, signal) {
    if (endpoint === EVENT_RESULT_ENDPOINT) return this.#eventResult(payload, signal)
    if (WORKSPACE_BINARY_ENDPOINTS.includes(endpoint)) throw new BrowserHostHubError('browser-host-hub-rc1/binary-http-only', 'Workspace bytes require their original HTTP response')
    if (!ALLOWLIST.has(endpoint) || STREAM_ENDPOINTS.has(endpoint)) {
      if (STREAM_ENDPOINTS.has(endpoint)) throw new BrowserHostHubError('browser-host-hub-rc1/stream-only', `Endpoint is stream-only: ${endpoint}`, { endpoint })
      throw new HostRpcNotAllowedError(endpoint)
    }
    const callSignal = abortSignalOf(signal)
    if (endpoint === 'officeToPdf/generation' || endpoint === 'officeKit/generation') {
      try {
        callSignal.throwIfAborted()
        workspaceIdentityReferences(endpoint, payload?.args)
        // 原生查询无file上下文：Hub独立代次不匹配Host UUID，保原pending合并但不retain完成PDF。
        return success(this.#officeGeneration)
      } catch (error) { return failure(error) }
    }
    if (endpoint === 'session/search') return this.#aggregateSearchUnary(payload, callSignal)
    if (AGGREGATE_UNARY.has(endpoint)) return this.#aggregateCall(endpoint, payload, callSignal)
    let hostId
    try { hostId = this.#selectHost(endpoint, payload) } catch (error) { return failure(error) }
    try { this.#entry(hostId).carrier.wake?.() } catch { /* host lookup handled in #callHost */ }
    return this.#callHost(endpoint, payload, callSignal, hostId)
  }

  async #eventResult(payload, signal) {
    let args
    try { args = decodeBrowserInteractionResult(payload) }
    catch { return failure(new BrowserHostHubError('browser-host-hub-rc1/invalid-event-result', 'Invalid $events/result payload')) }
    const state = this.#events.get(args.clientId)
    if (state === undefined) return failure(new BrowserHostHubError('gateway/invocation-unavailable', 'Synthetic event clientId is not active'))
    const interaction = state.mappings.get(args.eventId)
    if (interaction?.interaction === true) {
      // A browser without a matching UI listener may decline this delivery.
      // That is not a decision on the peer-owned business interaction.
      if (args.decision === 'defer') {
        const diagnostic = interaction.defer()
        if (diagnostic) this.#recordDiagnostic({ ...diagnostic, endpoint: EVENT_RESULT_ENDPOINT })
        return { ok: true, value: undefined }
      }
      if (!interaction.confirmed) return failure(new BrowserHostHubError('INTERACTION_UNCONFIRMED', 'Interaction is awaiting confirmation after reconnect'))
      if (args.decision === 'reject') this.#recordDiagnostic({ phase: 'interaction_rejected', endpoint: EVENT_RESULT_ENDPOINT, hostId: interaction.hostId, sessionId: interaction.sessionId, count: interaction.count })
      try {
        await this.#entry(interaction.hostId).carrier.interactions.respond({ runtimeEpoch: interaction.runtimeEpoch,
          ownerInstanceId: interaction.ownerInstanceId, interactionId: interaction.interactionId, outcome: args.outcome }, abortSignalOf(signal))
        interaction.retryAt = Infinity // An accepted answer must not be presented again before owner reconciliation.
        this.#recordDiagnostic({ phase: 'interaction_answer', endpoint: EVENT_RESULT_ENDPOINT, hostId: interaction.hostId, sessionId: interaction.sessionId, count: interaction.count })
        return { ok: true, value: undefined }
      } catch (error) { return failure(error) }
    }
    let decoded
    try { decoded = decodeSyntheticEventId(args.eventId, this.#codec) } catch (error) { return failure(error, 'browser-host-hub-rc1/invalid-event-id') }
    const mapping = state.mappings.get(args.eventId)
    if (mapping === undefined || decoded.hostId !== mapping.hostId || decoded.clientId !== mapping.remoteClientId || decoded.eventId !== mapping.remoteEventId) return failure(new BrowserHostHubError('gateway/invocation-unavailable', 'Synthetic eventId does not belong to this event stream'))
    try {
      const entry = this.#entry(mapping.hostId)
      // The browser uses the official Typert payload envelope (`args`), while
      // the injected Host carrier already targets the endpoint's decoded
      // method and therefore receives the named parameters directly.
      const result = resultOfCarrier(await entry.carrier.call(EVENT_RESULT_ENDPOINT, { args: { clientId: mapping.remoteClientId, eventId: mapping.remoteEventId, outcome: args.outcome } }, abortSignalOf(signal)))
      return result.ok === true ? { ok: true, value: this.#encodeBrowser(result.value) } : result
    } catch (error) {
      return failure(error)
    }
  }

  async #pumpHost(hostId, endpoint, payload, signal, queue, mapper) {
    let retry = this.#retryDelayMs
    while (!signal.aborted) {
      const startedAt = Date.now()
      let count = 0
      let lastSeq
      let generationBaseline = false
      let entry
      this.#recordDiagnostic({ phase: 'stream_open', endpoint, hostId, sessionId: this.#diagnosticSessionId(endpoint, payload) })
      try {
        entry = this.#entry(hostId)
        const source = await entry.carrier.open(endpoint, mapPayloadForHost(endpoint, payload, hostId, this.#codec), signal, {
          diagnosticOwner: 'consumer', batchedControl: endpoint === 'session/control' && isWeb022RuntimeVersion(this.#browserVersion),
        })
        for await (const raw of source) {
          const sequence = diagnosticSequence(raw)
          if (sequence !== undefined) lastSeq = sequence
          const mapped = mapper(raw, hostId)
          const frame = endpoint === 'session/control' || endpoint === 'workspace/follow' ? mapped : this.#encodeBrowser(mapped)
          count++
          if (!generationBaseline) {
            if (frame?.type !== 'baseline') throw markStreamFailure(new TypeError(`${endpoint} generation must begin with baseline`), classifyStreamFailure({ reason: 'invalid-snapshot' }, { source: 'hub', stage: 'bootstrap' }))
            generationBaseline = true
            retry = this.#retryDelayMs
            this.#recordDiagnostic({ phase: 'stream_snapshot', endpoint, hostId, sessionId: this.#diagnosticSessionId(endpoint, payload), count, lastSeq, durationMs: Date.now() - startedAt })
          }
          queue.push({ hostId, frame })
        }
        if (!signal.aborted) this.#recordDiagnostic({ phase: 'stream_end', endpoint, hostId, sessionId: this.#diagnosticSessionId(endpoint, payload), count, lastSeq, durationMs: Date.now() - startedAt })
        retry = this.#retryDelayMs
      } catch (error) {
        if (signal.aborted) break
        const failure = classifyStreamFailure(signal.reason?.streamFailure ? signal.reason : error, { stage: generationBaseline ? 'live' : 'bootstrap', ...signal.reason?.streamFailure ? {} : { signal } })
        this.#recordDiagnostic({ phase: failure.reason === 'aborted' ? 'stream_cancel' : 'stream_error', endpoint, hostId, sessionId: this.#diagnosticSessionId(endpoint, payload), ...failure, code: streamFailureDiagnosticCode(failure.reason), count, lastSeq, durationMs: Date.now() - startedAt })
        // Only this Host stops on a terminal protocol/auth/resource error.
        if (!failure.recoverable && !await waitForHostReplacement(entry, signal)) break
      }
      if (signal.aborted) break
      if (entry?.carrier?.signal?.aborted) {
        if (!this.#perHost.has(hostId)) break
        if (this.#perHost.get(hostId) === entry) {
          await wait(Math.max(100, retry), signal)
          retry = Math.min(this.#maxRetryDelayMs, Math.max(100, retry * 2))
          continue
        }
      }
      if (typeof entry?.carrier?.waitReady === 'function') {
        try {
          await entry.carrier.waitReady(signal)
        } catch {
          if (signal.aborted || !this.#perHost.has(hostId)) break
          await wait(Math.max(100, retry), signal)
          retry = Math.min(this.#maxRetryDelayMs, Math.max(100, retry * 2))
        }
      } else {
        await wait(retry, signal)
        retry = retry === 0 ? 0 : Math.min(this.#maxRetryDelayMs, Math.max(this.#retryDelayMs, retry * 2))
      }
    }
  }

  async *#aggregateBaselineStream(endpoint, payload, signal, mapper, emptyValue, merge) {
    const outerSignal = AbortSignal.any([abortSignalOf(signal), this.#hostMembership.signal])
    const entries = this.#entries()
    if (entries.length === 0) {
      yield this.#encodeBrowser({ type: 'baseline', value: emptyValue() })
      return
    }
    const startedAt = Date.now()
    const mergeCurrent = values => {
      const value = merge(values)
      return endpoint === 'workspace/follow' ? { ...value, pins: this.#combinedWorkspacePins(), archivedSessionIds: this.#combinedArchivedSessionIds() } : value
    }
    let terminalError
    let completed = false
    const lifetime = new AbortController()
    const stop = () => lifetime.abort(outerSignal.reason)
    outerSignal.addEventListener('abort', stop, { once: true })
    const queue = new AsyncQueue()
// Public change history: docs/PUBLIC-CHANGES.md
    if (endpoint === 'workspace/follow') {
      const currentHosts = new Set(entries.map(entry => entry.hostId))
      for (const hostId of this.#workspacePins.keys()) if (!currentHosts.has(hostId)) this.#workspacePins.delete(hostId)
      for (const hostId of this.#archivedSessionIds.keys()) if (!currentHosts.has(hostId)) this.#archivedSessionIds.delete(hostId)
    }
    const baselineByHost = new Map()
    const baselineHosts = new Set()
    if (endpoint === 'workspace/follow') for (const entry of entries) {
      baselineByHost.set(entry.hostId, {
        items: [],
        workspaceState: true,
        pins: this.#workspacePins.get(entry.hostId) ?? [],
        archivedSessionIds: [...this.#archivedSessionIds.get(entry.hostId) ?? []].map(rawId => this.#codec.encodeCompositeId(entry.hostId, rawId)),
      })
    }
    const running = entries.map(entry => this.#pumpHost(entry.hostId, endpoint, payload, lifetime.signal, queue, mapper))
    let initial = false
    let deadline = Date.now() + this.#initialBaselineTimeoutMs
    const coalesceControl = endpoint === 'session/control' && this.#controlCoalesceMs > 0
    const batchedBrowserControl = isWeb022RuntimeVersion(this.#browserVersion)
    const pendingControl = new Map()
    const emittedControlValues = new Map()
    let controlFlushTimer
    const clearControlTimer = () => {
      if (controlFlushTimer !== undefined) { clearTimeout(controlFlushTimer); controlFlushTimer = undefined }
    }
    const recordEmittedControl = (hostId, sid, key, val) => {
      if (emittedControlValues.size >= MAX_ACTIVITY_TRACKED_SESSIONS && !emittedControlValues.has(sid)) emittedControlValues.clear()
      let record = emittedControlValues.get(sid)
      if (record === undefined) {
        record = { hostId, values: new Map() }
        emittedControlValues.set(sid, record)
      } else {
        record.hostId = hostId
      }
      record.values.set(key, val)
    }
    const seedEmittedControlFromBaseline = (hostId, value) => {
      for (const [sid, record] of emittedControlValues) {
        if (record.hostId === hostId) emittedControlValues.delete(sid)
      }
      if (!isRecord(value?.projections)) return
      for (const [sid, proj] of Object.entries(value.projections)) {
        if (!isRecord(proj?.values)) continue
        for (const [key, val] of Object.entries(proj.values)) recordEmittedControl(hostId, sid, key, val)
      }
    }
    const armControlFlush = () => {
      if (controlFlushTimer !== undefined || outerSignal.aborted) return
      controlFlushTimer = setTimeout(() => {
        controlFlushTimer = undefined
        if (!outerSignal.aborted) queue.push({ flushControl: true })
      }, this.#controlCoalesceMs)
      controlFlushTimer.unref?.()
    }
    const materializeControlEntry = (sessionId, entry) => {
      for (const [key, val] of entry.changes) recordEmittedControl(entry.hostId, sessionId, key, val)
      if (batchedBrowserControl) {
        const changes = [...entry.changes.entries()].map(([key, val]) => ({ key, val }))
        if (changes.length === 0) return []
        const encoded = this.#encodeBrowser({ type: 'projection', sessionId, seq: entry.seq, changes })
        return encoded === undefined ? [] : [encoded]
      }
      const out = []
      for (const [key, value] of entry.changes) {
        const encoded = this.#encodeBrowser({ type: 'projection', sessionId, key, value, seq: entry.seq })
        if (encoded !== undefined) out.push(encoded)
      }
      return out
    }
    const drainControlSession = sessionId => {
      if (typeof sessionId !== 'string' || !pendingControl.has(sessionId)) return []
      const entry = pendingControl.get(sessionId)
      pendingControl.delete(sessionId)
      if (pendingControl.size === 0) clearControlTimer()
      return materializeControlEntry(sessionId, entry)
    }
    const dropControlHost = hostId => {
      for (const [sid, record] of emittedControlValues) {
        if (record.hostId === hostId) emittedControlValues.delete(sid)
      }
      if (pendingControl.size === 0) return
      for (const [sid, entry] of pendingControl) {
        if (entry.hostId === hostId) pendingControl.delete(sid)
      }
      if (pendingControl.size === 0) clearControlTimer()
    }
    const enqueueCoalescedControl = (hostId, frame) => {
      const sid = frame.sessionId
      const list = Array.isArray(frame.changes) ? frame.changes : [{ key: frame.key, val: frame.value }]
      const emitted = emittedControlValues.get(sid)?.values
      let entry = pendingControl.get(sid)
      let mutated = false
      for (const change of list) {
        const hasEmitted = emitted !== undefined && emitted.has(change.key)
        const matchesEmitted = hasEmitted && isDeepStrictEqual(emitted.get(change.key), change.val)
        if (matchesEmitted) {
          if (entry !== undefined && entry.changes.has(change.key)) {
            entry.changes.delete(change.key)
            if (entry.changes.size === 0) {
              pendingControl.delete(sid)
              entry = undefined
            }
          }
          continue
        }
        if (entry === undefined) {
          entry = { hostId, seq: Number.isSafeInteger(frame.seq) ? frame.seq : 0, changes: new Map() }
          pendingControl.set(sid, entry)
        } else {
          entry.hostId = hostId
          if (Number.isSafeInteger(frame.seq) && frame.seq > entry.seq) entry.seq = frame.seq
        }
        entry.changes.set(change.key, change.val)
        mutated = true
      }
      if (pendingControl.size === 0) clearControlTimer()
      else if (mutated) armControlFlush()
    }
    try {
      while (!outerSignal.aborted) {
        let item
        if (!initial && baselineHosts.size < entries.length && baselineHosts.size > 0 && this.#initialBaselineTimeoutMs === 0) {
          initial = true
          yield this.#encodeBrowser({ type: 'baseline', value: mergeCurrent([...baselineByHost.values()]) })
          continue
        }
        if (!initial && baselineHosts.size < entries.length && baselineHosts.size > 0 && this.#initialBaselineTimeoutMs > 0) {
          const remaining = Math.max(0, deadline - Date.now())
          item = await queue.next(outerSignal, remaining)
          if (item?.timeout) {
            initial = true
            yield this.#encodeBrowser({ type: 'baseline', value: mergeCurrent([...baselineByHost.values()]) })
            continue
          }
        } else item = await queue.next(outerSignal)
        if (outerSignal.aborted || item?.done) break
        const packet = item.value
        if (packet?.flushControl) {
          if (initial && pendingControl.size > 0) {
            const entriesToFlush = [...pendingControl.entries()]
            pendingControl.clear()
            for (const [sid, entry] of entriesToFlush) {
              for (const out of materializeControlEntry(sid, entry)) yield out
            }
          }
          continue
        }
        const frame = packet.frame
        if (endpoint === 'workspace/follow') this.#recordWorkspaceFrame(packet.hostId, frame)
        if (endpoint === 'session/control') this.#recordControlFrame(packet.hostId, frame)
        if (frame?.type === 'baseline' || (endpoint === 'workspace/follow' && frame?.type === 'replace')) {
          if (coalesceControl) {
            dropControlHost(packet.hostId)
            seedEmittedControlFromBaseline(packet.hostId, frame.value)
          }
          const previous = baselineByHost.get(packet.hostId) ?? emptyValue()
          baselineByHost.set(packet.hostId, cloneMutableBaseline(endpoint, frame.value))
          baselineHosts.add(packet.hostId)
          if (!initial && baselineHosts.size === entries.length) {
            initial = true
            yield this.#encodeBrowser({ type: 'baseline', value: mergeCurrent([...baselineByHost.values()]) })
          } else if (initial) {
            const combined = endpoint === 'workspace/follow' ? mergeCurrent([...baselineByHost.values()]) : undefined
            const updates = replacementIncrements(endpoint, previous, frame.value, combined, batchedBrowserControl)
            if (updates === undefined || !Array.isArray(updates)) {
              // Only a genuine sequence rewind retires the browser `$events`
              // generation; cleared keys reconcile by silently reopening only
              // `session/control` so the UI never flashes "Reconnecting...".
              if (updates?.resetConnection === true && payload?.__pageId) {
                const page = [...this.#events.values()].find(state => state.pageId === payload.__pageId)
                page?.queue.push({ resetConnection: true })
              }
              completed = true
              return
            }
            for (const update of updates) {
              const encoded = this.#encodeBrowser(update)
              if (encoded !== undefined) yield encoded
            }
          }
        } else {
          baselineByHost.set(packet.hostId, applyAggregateIncrement(endpoint, baselineByHost.get(packet.hostId), frame))
          if (initial) {
            if (endpoint === 'workspace/follow' && frame.type === 'order') {
              yield { type: 'order', workspaceIds: merge([...baselineByHost.values()]).items.map(item => item.workspaceId) }
            } else if (endpoint === 'workspace/follow' && frame.type === 'archived') {
              yield { type: 'archived', archivedSessionIds: this.#combinedArchivedSessionIds() }
            } else if (endpoint === 'workspace/follow' && frame.type === 'pins') {
              const encoded = this.#encodeBrowser({ type: 'pins', pins: this.#combinedWorkspacePins() })
              if (encoded !== undefined) yield encoded
            } else if (coalesceControl && isCoalescibleControlProjection(frame)) {
              enqueueCoalescedControl(packet.hostId, frame)
            } else {
              if (coalesceControl && typeof frame?.sessionId === 'string') {
                for (const flushed of drainControlSession(frame.sessionId)) yield flushed
                if (frame.type === 'projection') {
                  if (Array.isArray(frame.changes)) {
                    for (const change of frame.changes) recordEmittedControl(packet.hostId, frame.sessionId, change.key, change.val)
                  } else if (typeof frame.key === 'string') {
                    recordEmittedControl(packet.hostId, frame.sessionId, frame.key, frame.value)
                  }
                }
              }
              const encoded = this.#encodeBrowser(frame)
              if (encoded !== undefined) yield encoded
            }
          }
        }
      }
    } catch (error) {
      terminalError = error
      throw error
    } finally {
      clearControlTimer()
      pendingControl.clear()
      this.#recordAggregateTerminal(endpoint, outerSignal, terminalError, initial ? 'live' : 'bootstrap', completed, startedAt)
      outerSignal.removeEventListener('abort', stop)
      lifetime.abort()
      queue.close()
      await Promise.allSettled(running)
    }
  }

  async *#openSessionFollow(hostId, payload, signal) {
    let retry = this.#retryDelayMs
    let firstAttempt = true
    while (!signal.aborted) {
      let opened = false
      let entry
      try {
        entry = this.#entry(hostId)
        if (firstAttempt) { firstAttempt = false; entry.carrier.wake?.() }
        const source = await entry.carrier.open('session/follow', mapPayloadForHost('session/follow', payload, hostId, this.#codec), signal, { diagnosticOwner: 'consumer' })
        for await (const frame of source) { opened = true; yield frame }
        return
      } catch (error) {
        if (signal.aborted) return
        if (opened || !classifyStreamFailure(error).recoverable) throw error
      }
      // 首帧前的只读连接使用既有Host读泵的退避，首帧后由官方流生命周期重开。
      if (typeof entry?.carrier?.waitReady === 'function') {
        try { await entry.carrier.waitReady(signal) } catch { if (signal.aborted) return }
      } else {
        await wait(retry, signal)
        retry = retry === 0 ? 0 : Math.min(this.#maxRetryDelayMs, Math.max(this.#retryDelayMs, retry * 2))
      }
    }
  }

  async *#singleHostStream(endpoint, payload, signal, hostId, mapper) {
    const outerSignal = abortSignalOf(signal)
    const lifetime = new AbortController()
    const stop = () => lifetime.abort(outerSignal.reason)
    outerSignal.addEventListener('abort', stop, { once: true })
    if (outerSignal.aborted) stop()
    let hasSnapshot = false
    let completedNormally = false
    let terminalError
    let streamEncoder
    const startedAt = Date.now()
    let count = 0
    let lastSeq
    const sessionId = this.#diagnosticSessionId(endpoint, payload)
    const trackedLocalFollowId = endpoint === 'session/follow' && hostId === 'local' && typeof sessionId === 'string' && sessionId ? sessionId : undefined
    if (trackedLocalFollowId !== undefined) {
      const nextCount = (this.#followedLocalSessions.get(trackedLocalFollowId) ?? 0) + 1
      this.#followedLocalSessions.set(trackedLocalFollowId, nextCount)
      for (const listener of this.#followLocalSessionListeners) { try { listener(trackedLocalFollowId, nextCount) } catch {} }
    }
    const makeStreamEncoder = this.#runtimeInterface?.createBrowserStreamEncoder?.bind(this.#runtimeInterface) ?? createBrowserStreamEncoder
    this.#recordDiagnostic({ phase: 'stream_open', endpoint, hostId, sessionId })
    try {
      // One upstream generation per consumer subscription. Official consumers
      // own recovery and cancellation; transport progress has no first-frame budget.
      streamEncoder = endpoint.startsWith('job/') ? createJobStreamEncoder(endpoint, value => this.#encodeBrowser(value)) : makeStreamEncoder({
        upstreamVersion: CURRENT_RUNTIME_VERSION,
        targetVersion: this.#browserVersion,
        request: payload,
        encodeFrame: value => this.#encodeBrowser(value),
      })
      const entry = this.#entry(hostId)
      const source = endpoint === 'session/follow' ? this.#openSessionFollow(hostId, payload, lifetime.signal)
        : await entry.carrier.open(endpoint, mapPayloadForHost(endpoint, payload, hostId, this.#codec), lifetime.signal, { diagnosticOwner: 'consumer' })
      for await (const raw of source) {
        if (outerSignal.aborted) break
        const sequence = diagnosticSequence(raw)
        if (sequence !== undefined) lastSeq = sequence
        for (const frame of streamEncoder.push(mapper(raw, hostId))) {
          if (outerSignal.aborted) break
          count++
          if (!hasSnapshot) {
            if (streamEncoder.isOpening ? !streamEncoder.isOpening(frame) : frame?.type !== 'snapshot') throw new SessionFollowBootstrapError(hostId, 'invalid-first-frame')
            hasSnapshot = true
            this.#recordDiagnostic({ phase: 'stream_snapshot', endpoint, hostId, sessionId, count, lastSeq, durationMs: Date.now() - startedAt })
          }
          yield frame
        }
      }
      if (!outerSignal.aborted) {
        if (!hasSnapshot) throw new SessionFollowBootstrapError(hostId, 'stream-ended-before-snapshot')
        streamEncoder.end?.()
        completedNormally = true
      }
    } catch (error) {
      if (!outerSignal.aborted) {
        const fault = classifyStreamFailure(error, { stage: hasSnapshot ? 'live' : 'bootstrap' })
        if (endpoint === 'session/follow' && hasSnapshot && fault.recoverable) {
          // 官方 ended(true) 产生其原生CarrierError，沿原消费者的恢复流程重开。
          completedNormally = true
          return
        }
        if (outerSignal.aborted) return
        terminalError = markStreamFailure(error, fault)
        throw terminalError
      }
    } finally {
      if (trackedLocalFollowId !== undefined) {
        const nextCount = Math.max(0, (this.#followedLocalSessions.get(trackedLocalFollowId) ?? 1) - 1)
        if (nextCount === 0) this.#followedLocalSessions.delete(trackedLocalFollowId)
        else this.#followedLocalSessions.set(trackedLocalFollowId, nextCount)
        for (const listener of this.#followLocalSessionListeners) { try { listener(trackedLocalFollowId, nextCount) } catch {} }
      }
      outerSignal.removeEventListener('abort', stop)
      lifetime.abort()
      streamEncoder?.close?.()
      // The Hub owns one terminal per logical subscription. The interface only
      // attaches metadata here; it must not journal this same subscription again.
      const failure = outerSignal.reason?.streamFailure
        ? classifyStreamFailure(outerSignal.reason, { stage: hasSnapshot ? 'live' : 'bootstrap' })
        : terminalError ? classifyStreamFailure(terminalError, { stage: hasSnapshot ? 'live' : 'bootstrap', signal: outerSignal })
          : !completedNormally ? classifyStreamFailure({ reason: 'aborted' }, { source: 'hub', stage: hasSnapshot ? 'live' : 'bootstrap' }) : undefined
      this.#recordDiagnostic({
        phase: failure ? failure.reason === 'aborted' ? 'stream_cancel' : 'stream_error' : 'stream_end',
        endpoint, hostId, sessionId, count, lastSeq, durationMs: Date.now() - startedAt,
        ...(failure ? { ...failure, code: streamFailureDiagnosticCode(failure.reason) } : {}),
      })
    }
  }

  async *#eventsStream(payload, signal) {
    const outerSignal = AbortSignal.any([abortSignalOf(signal), this.#hostMembership.signal])
    const clientId = makeId('bff-client')
    const state = { clientId, mappings: new Map(), directoryRefresh: payload?.__directoryRefresh === true, pageId: typeof payload?.__pageId === 'string' && payload.__pageId.length > 0 && payload.__pageId.length <= 128 ? payload.__pageId : undefined }
    this.#events.set(clientId, state)
    const entries = this.#entries()
    if (entries.length === 0) {
      try { yield { type: 'ready', clientId, host: { home: this.#home() } } } finally { this.#events.delete(clientId) }
      return
    }
    const startedAt = Date.now()
    let terminalError
    let completed = false
    const lifetime = new AbortController()
    const stop = () => lifetime.abort(outerSignal.reason)
    outerSignal.addEventListener('abort', stop, { once: true })
    const queue = new AsyncQueue()
    state.queue = queue
    const hostStates = new Map(entries.map(entry => [entry.hostId, { remoteClientId: undefined, byRawEventId: new Map(), pendingLateItems: new Map(), ready: false, generation: undefined }]))
    state.hostStates = hostStates
    const running = entries.flatMap(entry => [
      this.#pumpEventsHost(entry.hostId, payload, lifetime.signal, queue, hostStates.get(entry.hostId), state),
      this.#pumpInteractions(entry.hostId, lifetime.signal, queue, state),
    ])
    let ready = false
    const coalesceActivity = this.#activityCoalesceMs > 0
    const lastActivitySentAt = new Map()
    const pendingActivity = new Map()
    const lastEmittedStatus = new Map()
    const lastEmittedAdded = new Map()
    const lastEmittedActivityKey = new Map()
    let activityFlushTimer
    let activityFlushDueAt = Infinity
    const serializeEventKey = value => {
      try { return JSON.stringify(value) } catch { return undefined }
    }
    const setBoundedDedupe = (map, sid, hostId, key) => {
      if (key === undefined) return
      if (map.size >= MAX_ACTIVITY_TRACKED_SESSIONS && !map.has(sid)) map.clear()
      map.set(sid, { hostId, key })
    }
    const clearHostDedupe = hostId => {
      for (const map of [lastEmittedStatus, lastEmittedAdded, lastEmittedActivityKey]) {
        for (const [sid, entry] of map) if (entry.hostId === hostId) map.delete(sid)
      }
    }
    const clearActivityTimer = () => {
      if (activityFlushTimer !== undefined) { clearTimeout(activityFlushTimer); activityFlushTimer = undefined }
      activityFlushDueAt = Infinity
    }
    const scheduleActivityFlush = () => {
      if (outerSignal.aborted || pendingActivity.size === 0) return
      let earliest = Infinity
      for (const entry of pendingActivity.values()) {
        if (entry.dueAt < earliest) earliest = entry.dueAt
      }
      if (!Number.isFinite(earliest)) return
      clearActivityTimer()
      activityFlushDueAt = earliest
      const delay = Math.max(1, earliest - Date.now())
      activityFlushTimer = setTimeout(() => {
        activityFlushTimer = undefined
        activityFlushDueAt = Infinity
        if (!outerSignal.aborted) queue.push({ flushActivity: true })
      }, delay)
      activityFlushTimer.unref?.()
    }
    const recordActivitySent = (sid, ts, hostId, key) => {
      if (lastActivitySentAt.size >= MAX_ACTIVITY_TRACKED_SESSIONS) lastActivitySentAt.clear()
      lastActivitySentAt.set(sid, ts)
      if (key !== undefined) setBoundedDedupe(lastEmittedActivityKey, sid, hostId, key)
    }
    try {
      while (!outerSignal.aborted) {
        const item = await queue.next(outerSignal)
        if (item.done) break
        const packet = item.value
        if (packet?.resetConnection) { completed = true; return }
        if (packet?.flushActivity) {
          if (ready && pendingActivity.size > 0) {
            const now = Date.now()
            for (const [sid, entry] of [...pendingActivity.entries()]) {
              if (entry.dueAt <= now) {
                pendingActivity.delete(sid)
                if (entry.key !== undefined && lastEmittedActivityKey.get(sid)?.key === entry.key) continue
                recordActivitySent(sid, now, entry.hostId, entry.key)
                yield entry.frame
              }
            }
            if (pendingActivity.size > 0) scheduleActivityFlush()
          }
          continue
        }
        if (packet?.generation !== undefined) {
          const hostState = state.hostStates?.get(packet.hostId)
          const rawId = rawSessionIdentity(sessionIdFromEvent(packet.frame), packet.hostId, this.#codec)
          if (hostState?.pendingLateItems.get(rawId)?.packet === packet) hostState.pendingLateItems.delete(rawId)
          if (hostState?.ready !== true || hostState.generation !== packet.generation) continue
        }
        if (packet?.frame === undefined) continue
        if (packet.frame.type === 'ready') {
          if (packet.hostId !== undefined) clearHostDedupe(packet.hostId)
          const hostHome = packet.frame.host.home
          if (!ready) {
            ready = true
            yield { type: 'ready', clientId, host: { home: this.#home(hostHome) } }
          }
          continue
        }
        if (!ready) {
          ready = true
          yield { type: 'ready', clientId, host: { home: this.#home() } }
        }
        if (packet.frame.type === 'emit' && Array.isArray(packet.frame.args)) {
          if (packet.frame.event === 'api-session/added' && typeof packet.frame.args[0]?.sessionId === 'string') {
            const sid = packet.frame.args[0].sessionId
            const key = serializeEventKey(packet.frame.args[0])
            if (key !== undefined && lastEmittedAdded.get(sid)?.key === key) continue
            setBoundedDedupe(lastEmittedAdded, sid, packet.hostId, key)
          } else if (typeof packet.frame.args[0] === 'string') {
            const sid = packet.frame.args[0]
            if (packet.frame.event === 'api-session/removed') {
              pendingActivity.delete(sid)
              lastActivitySentAt.delete(sid)
              lastEmittedActivityKey.delete(sid)
              lastEmittedStatus.delete(sid)
              lastEmittedAdded.delete(sid)
            } else if (packet.frame.event === 'api-session/status') {
              const key = serializeEventKey(packet.frame.args.slice(1))
              if (key !== undefined && lastEmittedStatus.get(sid)?.key === key) continue
              setBoundedDedupe(lastEmittedStatus, sid, packet.hostId, key)
              lastEmittedAdded.delete(sid)
              if (coalesceActivity && pendingActivity.has(sid)) {
                const pending = pendingActivity.get(sid)
                pendingActivity.delete(sid)
                if (pending.key === undefined || lastEmittedActivityKey.get(sid)?.key !== pending.key) {
                  recordActivitySent(sid, Date.now(), pending.hostId, pending.key)
                  yield pending.frame
                }
              }
            } else if (packet.frame.event === 'api-session/activity') {
              const key = serializeEventKey(packet.frame.args.slice(1))
              if (key !== undefined && !pendingActivity.has(sid) && lastEmittedActivityKey.get(sid)?.key === key) continue
              if (coalesceActivity) {
                const now = Date.now()
                const last = lastActivitySentAt.get(sid)
                if (last === undefined || now - last >= this.#activityCoalesceMs) {
                  pendingActivity.delete(sid)
                  recordActivitySent(sid, now, packet.hostId, key)
                  yield packet.frame
                } else {
                  const prev = pendingActivity.get(sid)
                  const dueAt = prev ? prev.dueAt : last + this.#activityCoalesceMs
                  pendingActivity.set(sid, { hostId: packet.hostId, frame: packet.frame, dueAt, key })
                  if (activityFlushTimer === undefined || dueAt < activityFlushDueAt) scheduleActivityFlush()
                }
                continue
              }
              setBoundedDedupe(lastEmittedActivityKey, sid, packet.hostId, key)
            }
          }
        }
        yield packet.frame
      }
    } catch (error) {
      terminalError = error
      throw error
    } finally {
      clearActivityTimer()
      pendingActivity.clear()
      lastActivitySentAt.clear()
      lastEmittedStatus.clear()
      lastEmittedAdded.clear()
      lastEmittedActivityKey.clear()
      this.#recordAggregateTerminal('$events', outerSignal, terminalError, ready ? 'live' : 'bootstrap', completed, startedAt)
      outerSignal.removeEventListener('abort', stop)
      lifetime.abort()
      queue.close()
      await Promise.allSettled(running)
      this.#retireSessionListPage(state)
      this.#events.delete(clientId)
    }
  }

  #home(fallback = '') {
    return this.#homeValue === undefined ? fallback : this.#homeValue
  }

  #reconcileRemovedSessions(hostId, state, signal, queue) {
    if (state.removalRefresh || state.removedIds?.size === 0 || !state.removedIds) return
    const generation = state.generation
    let applied = false
    state.removalRefresh = Promise.resolve().then(async () => {
      const ids = new Map(state.removedIds)
      let result, retry = this.#retryDelayMs
      do {
        result = await this.#callHost('session/list', { args: { _request: {} } }, signal, hostId)
        if (result.ok || !classifyStreamFailure(result.error).recoverable || signal.aborted || state.generation !== generation) break
        await wait(retry, signal)
        retry = retry === 0 ? 0 : Math.min(this.#maxRetryDelayMs, Math.max(this.#retryDelayMs, retry * 2))
      } while (!signal.aborted)
      if (!result.ok || signal.aborted || state.generation !== generation || !state.ready) return
      const items = new Map(result.value.items.map(item => [rawSessionIdentity(item.sessionId, hostId, this.#codec), item]))
      for (const [id, version] of ids) {
        if (state.removedIds.get(id) !== version) continue
        state.removedIds.delete(id)
        if ((this.#sessionListSessionVersions.get(hostId)?.get(id) ?? 0) !== version) continue
        const item = items.get(id)
        const frame = item
          ? { type: 'emit', event: 'api-session/added', args: [item] }
          : { type: 'emit', event: 'api-session/removed', args: [this.#codec.encodeCompositeId(hostId, id)] }
        this.#directoryCache?.applySessionEvent(hostId, frame, item)
        queue.push({ hostId, generation, frame })
      }
      applied = true
    }).finally(() => {
      state.removalRefresh = undefined
      if (!signal.aborted && state.ready && (applied || state.generation !== generation)) this.#reconcileRemovedSessions(hostId, state, signal, queue)
    })
  }

  async #pumpInteractions(hostId, signal, queue, state) {
    const view = new InteractionView({ hostId, codec: this.#codec, mappings: state.mappings })
    let query = { waitMs: 10000 }
    let retry = this.#retryDelayMs
    let failed = false
    while (!signal.aborted) {
      let entry
      try {
        entry = this.#entry(hostId)
        if (typeof entry.carrier.waitReady === 'function') await entry.carrier.waitReady(signal)
        const snapshot = await entry.carrier.interactions.read(query, signal)
        if (signal.aborted) break
        for (const frame of view.accept(snapshot)) {
          const delivery = state.mappings.get(frame.eventId)
          if (delivery) this.#recordDiagnostic({ phase: 'interaction_delivery', endpoint: '$events', hostId, sessionId: delivery.sessionId, count: delivery.count })
          queue.push({ hostId, frame })
        }
        query = { ownerInstanceId: snapshot.ownerInstanceId, afterRevision: snapshot.revision, waitMs: 10000 }
        if (failed) this.#recordDiagnostic({ phase: 'stream_snapshot', endpoint: 'hostInteractions/v1/read', hostId })
        failed = false
        retry = this.#retryDelayMs
      } catch (error) {
        if (signal.aborted) break
        view.unavailable()
        if (!failed) this.#recordDiagnostic({ phase: 'stream_error', endpoint: 'hostInteractions/v1/read', hostId,
          ...classifyStreamFailure(error, { source: 'interface', stage: 'live' }), code: /^INTERACTION_[A-Z_]+$/.test(error?.code ?? '') ? error.code : 'INTERACTION_PEER_UNAVAILABLE' })
        failed = true
        if (error?.recoverable !== true && !await waitForHostReplacement(entry, signal)) break
        await wait(Math.max(25, retry), signal)
        retry = Math.min(Math.max(25, this.#maxRetryDelayMs), Math.max(25, retry * 2))
      }
    }
  }

  async #restoreHostDirectory(hostId, hostState, generation, signal) {
    const request = { args: { _request: {} } }
    let retry = this.#retryDelayMs
    while (!signal.aborted && hostState.generation === generation) {
      const result = await this.#boundedSessionListHostCall(request, signal, hostId, JSON.stringify(request), undefined, true, true)
      if (signal.aborted || hostState.generation !== generation) return
      if (!hostState.directoryPending) return
      if (!result.ok && !classifyStreamFailure(result.error).recoverable && !await waitForHostReplacement(this.#entry(hostId), signal)) return
      await wait(retry, signal)
      retry = retry === 0 ? 0 : Math.min(this.#maxRetryDelayMs, Math.max(this.#retryDelayMs, retry * 2))
    }
  }

  async #pumpEventsHost(hostId, payload, signal, queue, hostState, aggregateState) {
// Public change history: docs/PUBLIC-CHANGES.md
    let retry = this.#retryDelayMs
// Public change history: docs/PUBLIC-CHANGES.md
    let restoreDirectory = false
    while (!signal.aborted) {
      const generation = {}
      const directoryLife = new AbortController()
      const directorySignal = AbortSignal.any([signal, directoryLife.signal])
      let directoryRecovery
      hostState.remoteClientId = undefined
      hostState.byRawEventId.clear()
      hostState.pendingLateItems.clear()
      hostState.ready = false
      hostState.generation = generation
      hostState.restoreDirectory = () => {
        if (!hostState.ready || directorySignal.aborted || hostState.generation !== generation || directoryRecovery) return
        hostState.directoryPending = true
        directoryRecovery = (async () => {
          try { await this.#restoreHostDirectory(hostId, hostState, generation, directorySignal) }
          finally { directoryRecovery = undefined }
        })()
      }
      this.#registerSessionListTargets(hostId, aggregateState, hostState, generation)
      const startedAt = Date.now()
      let count = 0
      let lastSeq
      let generationReady = false
      let recover = true
      let wasDisconnected = false
      let entry
      try {
        entry = this.#entry(hostId)
        let snapshot = false
        this.#recordDiagnostic({ phase: 'stream_open', endpoint: '$events', hostId })
        const source = await entry.carrier.open('$events', mapPayloadForHost('$events', payload, hostId, this.#codec), signal, { diagnosticOwner: 'consumer' })
        for await (const raw of source) {
          if (!isRecord(raw)) continue
          count++
          const sequence = diagnosticSequence(raw)
          if (sequence !== undefined) lastSeq = sequence
          if (raw.type === 'ready') {
            if (typeof raw.clientId !== 'string' || raw.clientId.length === 0 || !isRecord(raw.host) || typeof raw.host.home !== 'string') throw markStreamFailure(new TypeError('invalid Host $events ready frame'), classifyStreamFailure({ reason: 'invalid-snapshot' }, { source: 'hub', stage: 'bootstrap' }))
            hostState.remoteClientId = raw.clientId
            hostState.byRawEventId.clear()
            generationReady = true
            retry = this.#retryDelayMs
            hostState.ready = true
            this.#reconcileRemovedSessions(hostId, hostState, signal, queue)
            if (!snapshot) {
              snapshot = true
              this.#recordDiagnostic({ phase: 'stream_snapshot', endpoint: '$events', hostId, count, lastSeq, durationMs: Date.now() - startedAt })
            }
            this.#registerSessionListTargets(hostId, aggregateState, hostState, generation)
            queue.push({ hostId, frame: { type: 'ready', clientId: raw.clientId, host: { home: raw.host.home } } })
            this.#directoryCache?.setLiveEventsHealthy(hostId, true)
            if (restoreDirectory) this.#directoryCache?.markDirty(hostId)
            if (restoreDirectory && aggregateState.directoryRefresh) {
              queue.push({ hostId, generation, frame: { type: 'directory-refresh' } })
              restoreDirectory = false
            } else if (restoreDirectory || hostState.directoryPending) hostState.restoreDirectory()
            continue
          }
          if (!generationReady || typeof hostState.remoteClientId !== 'string') throw markStreamFailure(new TypeError('Host $events frame arrived before ready'), classifyStreamFailure({ reason: 'invalid-snapshot' }, { source: 'hub', stage: 'bootstrap' }))
          if (isCoreInteractionFrame(raw)) continue
          if (raw.type === 'waterfall') {
            if (typeof raw.eventId !== 'string' || typeof raw.event !== 'string') throw markStreamFailure(new TypeError('invalid Host waterfall frame'), classifyStreamFailure({ reason: 'invalid-frame' }, { source: 'hub', stage: 'live' }))
            const synthetic = encodeSyntheticEventId(hostId, hostState.remoteClientId, raw.eventId, this.#codec)
            const mapping = { hostId, remoteClientId: hostState.remoteClientId, remoteEventId: raw.eventId }
            hostState.byRawEventId.set(raw.eventId, synthetic)
            aggregateState.mappings.set(synthetic, mapping)
            queue.push({ hostId, generation, frame: { ...raw, eventId: synthetic, ...typeof raw.agentId === 'string' ? { agentId: this.#codec.encodeCompositeId(hostId, raw.agentId) } : {} } })
          } else if (raw.type === 'cancel') {
            const synthetic = hostState.byRawEventId.get(raw.eventId)
            if (synthetic !== undefined) {
              hostState.byRawEventId.delete(raw.eventId)
              aggregateState.mappings.delete(synthetic)
              queue.push({ hostId, frame: { ...raw, eventId: synthetic } })
            }
          } else {
            this.#recordSessionEvent(hostId, raw)
            if (raw.type === 'emit' && raw.event === 'api-session/removed' && typeof raw.args?.[0] === 'string') {
              (hostState.removedIds ??= new Map()).set(raw.args[0], this.#sessionListSessionVersions.get(hostId)?.get(raw.args[0]) ?? 0)
              this.#reconcileRemovedSessions(hostId, hostState, signal, queue)
              continue
            }
            queue.push({ hostId, frame: mapSessionEvent(raw, hostId, this.#codec) })
          }
        }
        if (!signal.aborted) this.#recordDiagnostic({ phase: 'stream_end', endpoint: '$events', hostId, count, lastSeq, durationMs: Date.now() - startedAt })
        retry = this.#retryDelayMs
      } catch (error) {
        if (signal.aborted) break
        const failure = classifyStreamFailure(signal.reason?.streamFailure ? signal.reason : error, { stage: generationReady ? 'live' : 'bootstrap', ...signal.reason?.streamFailure ? {} : { signal } })
        recover = failure.recoverable
        wasDisconnected = typeof entry?.carrier?.getState === 'function' && entry.carrier.getState() !== 'connected'
        this.#recordDiagnostic({ phase: failure.reason === 'aborted' ? 'stream_cancel' : 'stream_error', endpoint: '$events', hostId, ...failure, code: streamFailureDiagnosticCode(failure.reason), count, lastSeq, durationMs: Date.now() - startedAt })
        // Do not retry terminal errors or close another Host's global queue.
      } finally {
        directoryLife.abort()
        restoreDirectory = true
        this.#directoryCache?.setLiveEventsHealthy(hostId, false)
        if (hostState.generation === generation) {
          this.#retireSessionListPage(aggregateState, hostState, generation)
          hostState.generation = undefined
          hostState.restoreDirectory = undefined
          hostState.ready = false
          hostState.remoteClientId = undefined
          // Retire interactions before backoff, even when the error is terminal.
          // Cancels intentionally outlive the retired generation's queued frames.
          for (const synthetic of hostState.byRawEventId.values()) {
            aggregateState.mappings.delete(synthetic)
            if (!signal.aborted) queue.push({ hostId, frame: { type: 'cancel', eventId: synthetic } })
          }
          hostState.byRawEventId.clear()
          hostState.pendingLateItems.clear()
        }
        if (directoryRecovery) await directoryRecovery
      }
      if (signal.aborted || (!recover && !await waitForHostReplacement(entry, signal, { wasDisconnected }))) break
      if (entry?.carrier?.signal?.aborted) {
        if (!this.#perHost.has(hostId)) break
        if (this.#perHost.get(hostId) === entry) {
          await wait(Math.max(100, retry), signal)
          retry = Math.min(this.#maxRetryDelayMs, Math.max(100, retry * 2))
          continue
        }
      }
      if (typeof entry?.carrier?.waitReady === 'function') {
        try {
          await entry.carrier.waitReady(signal)
        } catch {
          if (signal.aborted || !this.#perHost.has(hostId)) break
          await wait(Math.max(100, retry), signal)
          retry = Math.min(this.#maxRetryDelayMs, Math.max(100, retry * 2))
        }
      } else {
        await wait(retry, signal)
        retry = retry === 0 ? 0 : Math.min(this.#maxRetryDelayMs, Math.max(this.#retryDelayMs, retry * 2))
      }
    }
  }

  async *#hostInventoryStream(signal) {
    const queue = new AsyncQueue()
    let lastJson = ''
    let unsubs = []
    let membershipSignal
    const emit = () => {
      if (signal.aborted) return
      const hosts = readInventory(this.#perHost)
      const json = JSON.stringify(hosts)
      if (json === lastJson) return
      lastJson = json
      queue.push({ type: 'host-inventory', hosts })
    }
    const rebind = () => {
      for (const stop of unsubs) { try { stop() } catch {} }
      unsubs = []
      if (signal.aborted) return
      const source = typeof this.#perHost === 'function' ? this.#perHost() : this.#perHost
      const entries = source instanceof Map ? [...source.values()] : isRecord(source) ? Object.values(source) : []
      for (const value of entries) {
        const target = isRecord(value) && own(value, 'carrier') && isRecord(value.carrier) ? value.carrier : value
        if (typeof target?.onStateChange === 'function') unsubs.push(target.onStateChange(emit))
        else if (typeof value?.onStateChange === 'function') unsubs.push(value.onStateChange(emit))
      }
      membershipSignal = this.#hostMembership.signal
      const onMembership = () => { rebind(); emit() }
      membershipSignal.addEventListener('abort', onMembership, { once: true })
      unsubs.push(() => membershipSignal.removeEventListener('abort', onMembership))
    }
    const onAbort = () => queue.close()
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      rebind()
      emit()
      while (!signal.aborted) {
        const item = await queue.next(signal)
        if (signal.aborted || item?.done) break
        yield item.value
      }
    } finally {
      signal.removeEventListener('abort', onAbort)
      for (const stop of unsubs) { try { stop() } catch {} }
      queue.close()
    }
  }

  async *#aggregateSessionStatusStream(payload, signal) {
    const outerSignal = AbortSignal.any([abortSignalOf(signal), this.#hostMembership.signal])
    const entries = this.#entries()
    if (entries.length === 0) {
      yield this.#encodeBrowser({ type: 'baseline', items: [] })
      return
    }
    const lifetime = new AbortController()
    const stop = () => lifetime.abort(outerSignal.reason)
    outerSignal.addEventListener('abort', stop, { once: true })
    const queue = new AsyncQueue()
    const itemsByHost = new Map()
    const settledHosts = new Set()
    const pump = async hostId => {
      let retry = this.#retryDelayMs
      while (!lifetime.signal.aborted) {
        const entry = this.#perHost.get(hostId)
        if (!entry) break
        let sawBaseline = false
        try {
          const source = await entry.carrier.open('sessionStatus/follow', mapPayloadForHost('sessionStatus/follow', payload, hostId, this.#codec), lifetime.signal, { diagnosticOwner: 'consumer' })
          for await (const raw of source) {
            const frame = mapSessionStatusFrame(raw, hostId, this.#codec)
            if (frame?.type === 'baseline') { sawBaseline = true; retry = this.#retryDelayMs }
            queue.push({ hostId, frame })
          }
          retry = this.#retryDelayMs
        } catch (error) {
          if (lifetime.signal.aborted) break
          const code = error?.code ?? error?.streamFailure?.code
          const failure = classifyStreamFailure(error, { stage: sawBaseline ? 'live' : 'bootstrap', signal: lifetime.signal })
          if (!failure.recoverable || ['gateway/not-found', 'gateway/method-not-found', 'runtime-interface/capability-unavailable'].includes(code)) {
            if (!settledHosts.has(hostId)) queue.push({ hostId, unsupported: true })
            break
          }
        }
        if (lifetime.signal.aborted || !this.#perHost.has(hostId)) break
        if (typeof entry?.carrier?.waitReady === 'function') {
          try { await entry.carrier.waitReady(lifetime.signal) }
          catch {
            if (lifetime.signal.aborted || !this.#perHost.has(hostId)) break
            await wait(Math.max(100, retry), lifetime.signal)
            retry = Math.min(this.#maxRetryDelayMs, Math.max(100, retry * 2))
          }
        } else {
          await wait(retry, lifetime.signal)
          retry = retry === 0 ? 0 : Math.min(this.#maxRetryDelayMs, Math.max(this.#retryDelayMs, retry * 2))
        }
      }
    }
    const running = entries.map(entry => pump(entry.hostId))
    let initial = false
    const deadline = Date.now() + this.#initialBaselineTimeoutMs
    const mergedBaseline = () => {
      const items = []
      for (const list of itemsByHost.values()) items.push(...list)
      return this.#encodeBrowser({ type: 'baseline', items })
    }
    try {
      while (!outerSignal.aborted) {
        let item
        if (!initial && settledHosts.size < entries.length && settledHosts.size > 0 && this.#initialBaselineTimeoutMs === 0) {
          initial = true
          yield mergedBaseline()
          continue
        }
        if (!initial && settledHosts.size < entries.length && settledHosts.size > 0 && this.#initialBaselineTimeoutMs > 0) {
          const remaining = Math.max(0, deadline - Date.now())
          item = await queue.next(outerSignal, remaining)
          if (item?.timeout) {
            initial = true
            yield mergedBaseline()
            continue
          }
        } else item = await queue.next(outerSignal)
        if (outerSignal.aborted || item?.done) break
        const packet = item.value
        if (packet?.unsupported) {
          settledHosts.add(packet.hostId)
          itemsByHost.set(packet.hostId, [])
          if (!initial && settledHosts.size === entries.length) { initial = true; yield mergedBaseline() }
          continue
        }
        const frame = packet?.frame
        if (frame?.type === 'baseline' && Array.isArray(frame.items)) {
          itemsByHost.set(packet.hostId, frame.items)
          settledHosts.add(packet.hostId)
          if (!initial && settledHosts.size === entries.length) {
            initial = true
            yield mergedBaseline()
          } else if (initial) {
            for (const state of frame.items) yield this.#encodeBrowser({ type: 'changed', state })
          }
          continue
        }
        if (frame?.type === 'changed' && isRecord(frame.state)) {
          const list = itemsByHost.get(packet.hostId) ?? []
          const idx = list.findIndex(row => row?.sessionId === frame.state.sessionId)
          if (idx >= 0) list[idx] = frame.state
          else list.push(frame.state)
          itemsByHost.set(packet.hostId, list)
          if (initial) yield this.#encodeBrowser(frame)
        }
      }
    } finally {
      outerSignal.removeEventListener('abort', stop)
      lifetime.abort()
      queue.close()
      await Promise.allSettled(running)
    }
  }

  async #aggregateSearchUnary(payload, signal) {
    const entries = this.#entries()
    if (entries.length === 0) return failure(new BrowserHostHubError('browser-host-hub-rc1/host-unavailable', 'No Host carrier is configured'))
    const rawRequest = requestOf(payload) ?? (isRecord(payload?.args) ? payload.args : {})
    const baseRequest = isRecord(rawRequest) ? rawRequest : {}
    const query = typeof baseRequest.query === 'string' ? baseRequest.query.trim() : ''
    if (!query) return success({ items: [], hasMore: false })

    const limit = Number.isInteger(baseRequest.limit) && baseRequest.limit > 0 ? baseRequest.limit : undefined
    const seenList = Array.isArray(baseRequest.seen) ? baseRequest.seen : undefined
    const seenForHost = hostId => {
      if (!seenList) return undefined
      const scoped = []
      for (const value of seenList) {
        if (typeof value !== 'string' || !value) continue
        if (!value.startsWith('rh1.') && !value.includes('__') && !value.includes('@')) {
          if (hostId === 'local') scoped.push(value)
          continue
        }
        try {
          const decoded = this.#codec.decodeCompositeId(value)
          if (decoded.hostId === hostId) scoped.push(decoded.rawId)
        } catch {}
      }
      return scoped
    }

    const isNotFoundResult = res => {
      if (!res || res.ok === true) return false
      const err = res.error
      const text = `${err?.code ?? ''} ${err?.message ?? ''}`
      return /404|not[_ -]?found|unknown method|unsupported/i.test(text)
    }

    const normalizeSearchItem = (hostId, item) => {
      if (!isRecord(item) || typeof item.sessionId !== 'string') return null
      return {
        sessionId: this.#codec.encodeCompositeId(hostId, item.sessionId),
        ...(typeof item.title === 'string' ? { title: item.title } : {}),
        ...(typeof item.field === 'string' ? { field: item.field } : {}),
        snippet: typeof item.snippet === 'string' ? item.snippet : (typeof item.title === 'string' ? item.title : ''),
        ...(Array.isArray(item.highlights) ? { highlights: item.highlights } : {}),
      }
    }

    const hostTimeoutMs = Math.max(this.#aggregateHostTimeoutMs * 2, 5_000)
    const runViaStream = async (entry, hostRequest, hostSignal) => {
      const items = []
      let hasMore = false
      const source = await entry.carrier.open(
        'session/searchStream',
        { args: { request: hostRequest } },
        hostSignal,
        { diagnosticOwner: 'consumer' },
      )
      for await (const raw of source) {
        if (hostSignal.aborted) break
        if (raw?.type === 'matches' && Array.isArray(raw.items)) {
          for (const item of raw.items) {
            const normalized = normalizeSearchItem(entry.hostId, item)
            if (normalized) items.push(normalized)
          }
        } else if (raw?.type === 'done') {
          if (raw.hasMore === true) hasMore = true
        }
      }
      return { ok: true, value: { items, hasMore } }
    }

    const runViaLegacy = async (entry, hostRequest, hostSignal) => {
      const legacyReq = {
        args: {
          request: {
            query,
            ...(hostRequest.archived !== undefined ? { archived: hostRequest.archived } : {}),
            ...(limit !== undefined ? { limit } : {}),
          },
        },
      }
      const res = resultOfCarrier(await entry.carrier.call('session/search', legacyReq, hostSignal))
      if (res.ok !== true) return res
      const rawItems = Array.isArray(res.value?.items) ? res.value.items : []
      const seenSet = new Set(hostRequest.seen ?? [])
      const items = []
      for (const item of rawItems) {
        if (!isRecord(item) || typeof item.sessionId !== 'string' || seenSet.has(item.sessionId)) continue
        const normalized = normalizeSearchItem(entry.hostId, item)
        if (normalized) items.push(normalized)
      }
      return { ok: true, value: { items, hasMore: res.value?.hasMore === true } }
    }

    const results = await Promise.all(entries.map(async entry => {
      const hostController = new AbortController()
      const onOuterAbort = () => hostController.abort(signal.reason)
      if (signal.aborted) return failure(signal.reason ?? new Error('aborted'))
      signal.addEventListener('abort', onOuterAbort, { once: true })
      const timer = setTimeout(() => hostController.abort(new Error('session/search host timeout')), hostTimeoutMs)
      timer.unref?.()
      try {
        const hostSeen = seenForHost(entry.hostId)
        const hostRequest = {
          ...baseRequest,
          query,
          ...(hostSeen !== undefined ? { seen: hostSeen } : {}),
        }
        const canStream = typeof entry.carrier.open === 'function'
        const preferStream = canStream && isWeb040RuntimeVersion(entry.carrier.upstreamVersion)
        if (preferStream) {
          return await runViaStream(entry, hostRequest, hostController.signal)
        }
        const legacyRes = await runViaLegacy(entry, hostRequest, hostController.signal)
        if (legacyRes.ok !== true && canStream && isNotFoundResult(legacyRes)) {
          return await runViaStream(entry, hostRequest, hostController.signal)
        }
        return legacyRes
      } catch (error) {
        if (!hostController.signal.aborted && typeof entry.carrier.open === 'function' && /404|not[_ -]?found/i.test(String(error?.message ?? ''))) {
          try {
            const hostSeen = seenForHost(entry.hostId)
            const hostRequest = { ...baseRequest, query, ...(hostSeen !== undefined ? { seen: hostSeen } : {}) }
            return await runViaStream(entry, hostRequest, hostController.signal)
          } catch (streamErr) {
            return failure(streamErr)
          }
        }
        return failure(error)
      } finally {
        clearTimeout(timer)
        signal.removeEventListener('abort', onOuterAbort)
      }
    }))

    const successful = results.filter(res => res?.ok === true)
    if (successful.length === 0) return mergeError(results)

    const items = []
    const seenIds = new Set()
    let hasMore = false
    for (const res of successful) {
      if (res.value?.hasMore === true) hasMore = true
      for (const item of res.value?.items ?? []) {
        if (!item?.sessionId || seenIds.has(item.sessionId)) continue
        seenIds.add(item.sessionId)
        items.push(item)
      }
    }
    if (limit !== undefined && items.length > limit) {
      items.length = limit
      hasMore = true
    }
    return success({ items, hasMore })
  }

  async *#aggregateSearchStream(payload, outerSignal) {
    const entries = this.#entries()
    if (entries.length === 0) {
      yield { type: 'done', hasMore: false, available: false, complete: true }
      return
    }
    const queue = new AsyncQueue()
    const lifetime = new AbortController()
    const stop = () => { lifetime.abort(outerSignal.reason); queue.close() }
    if (outerSignal.aborted) { stop(); return }
    outerSignal.addEventListener('abort', stop, { once: true })

    const rawRequest = requestOf(payload)
    const baseRequest = isRecord(rawRequest) ? rawRequest : {}
    const seenList = Array.isArray(baseRequest.seen) ? baseRequest.seen : undefined
    const seenForHost = hostId => {
      if (!seenList) return undefined
      const scoped = []
      for (const value of seenList) {
        if (typeof value !== 'string' || !value) continue
        if (!value.startsWith('rh1.') && !value.includes('__') && !value.includes('@')) {
          if (hostId === 'local') scoped.push(value)
          continue
        }
        try {
          const decoded = this.#codec.decodeCompositeId(value)
          if (decoded.hostId === hostId) scoped.push(decoded.rawId)
        } catch {}
      }
      return scoped
    }

    const hostTimeoutMs = Math.max(this.#aggregateHostTimeoutMs * 2, 5_000)
    let remaining = entries.length
    let anyHasMore = false
    let anyAvailable = false
    let allComplete = true
    let progress
    const markDone = (info = {}) => {
      if (info.hasMore === true) anyHasMore = true
      if (info.available === true) anyAvailable = true
      if (info.complete === false) allComplete = false
      if (isRecord(info.progress) && typeof info.progress.state === 'string') {
        if (info.progress.state === 'indexing' || (!progress && info.progress.state === 'failed')) {
          progress = info.progress
        }
      }
      if (--remaining === 0) queue.close()
    }

    const running = entries.map(async entry => {
      const hostId = entry.hostId
      const hostController = new AbortController()
      const onOuterAbort = () => hostController.abort(lifetime.signal.reason)
      lifetime.signal.addEventListener('abort', onOuterAbort, { once: true })
      const timer = setTimeout(() => hostController.abort(new Error('searchStream host timeout')), hostTimeoutMs)
      timer.unref?.()
      let hostDone = { hasMore: false, available: false, complete: true }
      try {
        const hostSeen = seenForHost(hostId)
        const hostRequest = { ...baseRequest, ...(hostSeen !== undefined ? { seen: hostSeen } : {}) }
        const hostPayload = { args: { request: hostRequest } }
        const upstreamVersion = entry.carrier.upstreamVersion
        if (upstreamVersion === undefined || isWeb040RuntimeVersion(upstreamVersion)) {
          const source = await entry.carrier.open('session/searchStream', hostPayload, hostController.signal, { diagnosticOwner: 'consumer' })
          for await (const raw of source) {
            if (hostController.signal.aborted) break
            if (raw?.type === 'matches' && Array.isArray(raw.items)) {
              const items = raw.items.map(item => isRecord(item) && typeof item.sessionId === 'string'
                ? { ...item, sessionId: this.#codec.encodeCompositeId(hostId, item.sessionId) }
                : item)
              if (items.length > 0) queue.push({ type: 'matches', items })
              hostDone.available = true
            } else if (raw?.type === 'done') {
              hostDone = {
                hasMore: raw.hasMore === true,
                available: raw.available === true || hostDone.available,
                complete: raw.complete !== false,
                ...(isRecord(raw.progress) ? { progress: raw.progress } : {}),
              }
            }
          }
        } else if (typeof baseRequest.query === 'string' && baseRequest.query.trim()) {
          const legacyReq = {
            args: {
              request: {
                query: baseRequest.query,
                ...(baseRequest.archived !== undefined ? { archived: baseRequest.archived } : {}),
              },
            },
          }
          const res = resultOfCarrier(await entry.carrier.call('session/search', legacyReq, hostController.signal))
          if (res.ok === true && Array.isArray(res.value?.items)) {
            hostDone.available = true
            const seenSet = new Set(hostSeen ?? [])
            const items = res.value.items
              .filter(item => isRecord(item) && typeof item.sessionId === 'string' && !seenSet.has(item.sessionId))
              .map(item => ({
                sessionId: this.#codec.encodeCompositeId(hostId, item.sessionId),
                ...(typeof item.title === 'string' ? { title: item.title } : {}),
                field: typeof item.field === 'string' ? item.field : 'prompt',
                snippet: typeof item.snippet === 'string' ? item.snippet : (typeof item.title === 'string' ? item.title : ''),
                highlights: Array.isArray(item.highlights) ? item.highlights : [],
              }))
            if (items.length > 0) queue.push({ type: 'matches', items })
            if (res.value.hasMore === true) hostDone.hasMore = true
          }
        }
      } catch {
        // Offline or unsupported peer should not block search results from healthy hosts.
      } finally {
        clearTimeout(timer)
        lifetime.signal.removeEventListener('abort', onOuterAbort)
        markDone(hostDone)
      }
    })

    try {
      while (!outerSignal.aborted) {
        const item = await queue.next(outerSignal)
        if (outerSignal.aborted || item?.done) break
        yield item.value
      }
      if (!outerSignal.aborted) {
        yield {
          type: 'done',
          hasMore: anyHasMore,
          available: anyAvailable,
          complete: allComplete,
          ...(progress ? { progress } : {}),
        }
      }
    } finally {
      outerSignal.removeEventListener('abort', stop)
      lifetime.abort()
      queue.close()
      await Promise.allSettled(running)
    }
  }

  #validateOpenPayload(endpoint, payload) {
    if (endpoint === '$events' || endpoint === 'workspace/follow' || endpoint === 'session/control' || endpoint === 'session/follow') {
      if (!isRecord(payload) || !isRecord(payload.args)) throw new TypeError(`invalid ${endpoint} payload`)
    }
  }

  openStream(endpoint, payload, signal) {
    if (!ALLOWLIST.has(endpoint)) throw new HostRpcNotAllowedError(endpoint)
    if (!STREAM_ENDPOINTS.has(endpoint)) throw new BrowserHostHubError('browser-host-hub-rc1/not-a-stream', `Endpoint is not a stream: ${endpoint}`, { endpoint })
    this.#validateOpenPayload(endpoint, payload)
    const streamSignal = abortSignalOf(signal)
    if (endpoint === 'userQuestions/attachWait' || endpoint === 'userQuestions/watchTimeout' || endpoint === 'workspaceFiles/changes') {
      const hostId = this.#selectHost(endpoint, payload)
      const lifetime = new AbortController()
      const ownedSignal = AbortSignal.any([streamSignal, lifetime.signal])
      const hub = this
      const iterator = (async function* () {
        try {
          ownedSignal.throwIfAborted()
          const source = await hub.#entry(hostId).carrier.open(endpoint, mapPayloadForHost(endpoint, payload, hostId, hub.#codec), ownedSignal, { diagnosticOwner: 'consumer' })
          for await (const frame of source) {
            if (ownedSignal.aborted) return
            yield hub.#encodeBrowser(frame)
          }
        } finally { lifetime.abort() }
      })()
      // Release the finite wait before AsyncIteratorClose waits for a pending read.
      return {
        next: (...args) => iterator.next(...args),
        return(value) { lifetime.abort(); return iterator.return(value) },
        throw(error) { lifetime.abort(error); return iterator.throw(error) },
        [Symbol.asyncIterator]() { return this },
      }
    }
    if (endpoint === 'host/inventory') return this.#hostInventoryStream(streamSignal)
    if (endpoint === 'workspace/follow') return this.#aggregateBaselineStream(endpoint, payload, streamSignal, (frame, hostId) => mapWorkspaceFrame(frame, hostId, this.#codec), () => ({ items: [], archivedSessionIds: [], pins: [], workspaceState: true }), mergeWorkspaceBaselines)
    if (endpoint === 'session/control') return this.#aggregateBaselineStream(endpoint, payload, streamSignal, (frame, hostId) => mapControlFrame(frame, hostId, this.#codec), () => ({ queues: {}, jobs: {}, projections: {} }), mergeControlBaselines)
    if (endpoint === 'sessionStatus/follow') return this.#aggregateSessionStatusStream(payload, streamSignal)
    if (endpoint === 'session/searchStream') return this.#aggregateSearchStream(payload, streamSignal)
    if (endpoint === 'job/list' || endpoint === 'job/follow') {
      const hostId = this.#selectHost(endpoint, payload)
      return this.#singleHostStream(endpoint, payload, streamSignal, hostId, (frame, id) => scopeJobFrame(frame, id, this.#codec))
    }
    if (endpoint === 'session/follow') {
      let hostId
      try { hostId = this.#selectHost(endpoint, payload) } catch (error) { throw error }
      return this.#singleHostStream(endpoint, payload, streamSignal, hostId, (frame, id) => mapSessionFollowFrame(frame, id, this.#codec))
    }
    return this.#eventsStream(payload, streamSignal)
  }

  open(endpoint, payload, signal) { return this.openStream(endpoint, payload, signal) }

  async fetch(input, init = {}) {
    let endpoint
    try {
      const rawUrl = typeof input === 'string' ? input : typeof input?.href === 'string' ? input.href : input?.url
      const url = new URL(rawUrl, this.#baseUrl)
      if (url.origin !== this.#baseOrigin) return errorResponse(403, new BrowserHostHubError('browser-host-hub-rc1/origin-not-allowed', 'Transport URL origin is not configured', { origin: url.origin }))
      if (!url.pathname.startsWith('/api/') || url.pathname.endsWith('/')) return errorResponse(404, new HostRpcNotAllowedError(url.pathname))
      endpoint = decodeURIComponent(url.pathname.slice('/api/'.length))
      if (!ALLOWLIST.has(endpoint) || url.pathname !== `/api/${endpoint}`) return errorResponse(404, new HostRpcNotAllowedError(endpoint))
      const requestMethod = String(init.method ?? input?.method ?? 'GET').toUpperCase()
      if (requestMethod !== 'POST') return errorResponse(405, new BrowserHostHubError('browser-host-hub-rc1/method-not-allowed', 'RPC transport requires POST', { method: requestMethod }))
      const body = init.body ?? (typeof input === 'object' && typeof input.clone === 'function' ? await input.clone().text() : undefined)
      if (typeof body !== 'string') return errorResponse(400, new BrowserHostHubError('browser-host-hub-rc1/invalid-request', 'Transport request body must be JSON'))
      let message
      try { message = JSON.parse(body) } catch { return errorResponse(400, new BrowserHostHubError('browser-host-hub-rc1/invalid-request', 'Request body must be valid JSON')) }
      message = decodeBrowserRequest(message, endpoint)
      const result = await this.call(endpoint, message.payload, init.signal)
      return new Response(JSON.stringify(encodeBrowserResponse(message.rpcId, result)), { status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...coldDirectoryHeaders(result) } })
    } catch (error) {
      return errorResponse(error instanceof HostRpcNotAllowedError ? 404 : 400, error)
    }
  }
}

export function createBrowserHostHub(options) { return new BrowserHostHub(options) }

export function installTransportHook(hub, target = globalThis) {
  if (!(hub instanceof BrowserHostHub) && (!hub || typeof hub.fetch !== 'function' || typeof hub.openStream !== 'function')) throw new TypeError('hub must expose fetch/openStream')
  const previous = target.__DSH_TRANSPORT__
  const transport = {
    ...(isRecord(previous) ? previous : {}),
    fetch: hub.fetch.bind(hub),
    openStream: hub.openStream.bind(hub)
  }
  target.__DSH_TRANSPORT__ = transport
  return () => {
    if (target.__DSH_TRANSPORT__ === transport) target.__DSH_TRANSPORT__ = previous
  }
}

export function createTransportHook(hub) {
  if (!hub || typeof hub.fetch !== 'function' || typeof hub.openStream !== 'function') throw new TypeError('hub must expose fetch/openStream')
  return Object.freeze({ fetch: hub.fetch.bind(hub), openStream: hub.openStream.bind(hub) })
}

/** Cordis entry point; Root supplies the authenticated server-side perHost map. */
export function apply(ctx, options = {}) {
  if (!ctx || !ctx.webServer || typeof ctx.webServer.register !== 'function') throw new TypeError('webServer.register is required')
  const runtimeInterface = options.runtimeInterface ?? ctx.runtimeInterface
  if (!runtimeInterface || typeof runtimeInterface.wrapHostCarrier !== 'function' || typeof runtimeInterface.encodeBrowser !== 'function' || !runtimeInterface.connection || typeof runtimeInterface.connection.requestRejection !== 'function' || typeof runtimeInterface.connection.ownerRequestRejection !== 'function') throw new TypeError('runtimeInterface with owner-authorized connection/wrapHostCarrier/encodeBrowser is required')
  const perHost = options.perHost === undefined ? ctx.perHost : options.perHost
  const webRuntime = { webServer: ctx.webServer, authorizeRequest: request => runtimeInterface.connection.requestRejection(request) }
  const hub = new BrowserHostHub({
    ...options,
    perHost,
    runtimeInterface,
    directoryCacheFile: options.directoryCacheFile ?? join(homedir(), '.dsh', 'cache', 'remote-hosts-directory-v1.json'),
    directoryCacheTtlMs: options.directoryCacheTtlMs ?? 30_000,
  })
  const standardGatewayUpload = createFileProxyHandler({
    requestRejection: req => runtimeInterface.connection.requestRejection({ method: req.method, url: req.url, headers: { ...req.headers, host: `127.0.0.1:${ctx.webServer.port}` }, socket: req.socket }),
    ownerRequestRejection: req => runtimeInterface.connection.ownerRequestRejection({ method: req.method, url: req.url, headers: { ...req.headers, host: `127.0.0.1:${ctx.webServer.port}` }, socket: req.socket }),
  }, perHost, resolveSessionHostIdentity, '')
  const localRuntime = runtimeInterface?.localRuntime
  const linuxSystemdRestart = process.platform === 'linux'
    ? () => {
        const env = { ...process.env }
        if (!env.XDG_RUNTIME_DIR && typeof process.getuid === 'function') {
          env.XDG_RUNTIME_DIR = `/run/user/${process.getuid()}`
        }
        const child = spawn('systemctl', ['--user', 'restart', '--no-block', 'dsh-web.service'], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
          env,
        })
        child.unref?.()
      }
    : null
  const hasNativeLocalRestart = () => typeof localRuntime?.restart === 'function'
    && (typeof localRuntime?.status !== 'function' || localRuntime.status()?.available === true)
  const officialWebServerTransport = (() => {
    const WebServerClass = ctx.webServer?.constructor
    const CordisContext = ctx?.constructor
    const supportsOfficialTlsWebServer = typeof WebServerClass === 'function'
      && typeof WebServerClass.prototype?.getOrigin === 'function'
      && typeof WebServerClass.prototype?.registerFallback === 'function'
      && typeof WebServerClass.prototype?.registerUpgrade === 'function'
      && typeof CordisContext === 'function'
    if (!supportsOfficialTlsWebServer) return null
    return async ({ host, port, tls, upgradePath, onRequest, onUpgrade }) => {
      const isolatedCtx = new CordisContext()
      let fiber
      try {
        fiber = isolatedCtx.plugin(WebServerClass, {
          host,
          port,
          ...(tls ? { tls } : {}),
          compression: 'gzip',
        })
        await fiber.await()
      } catch (err) {
        console.warn('[dsh-remote-hosts] officialWebServerTransport init failed:', err?.stack || err)
        try { await fiber?.dispose?.() } catch {}
        throw err
      }
      const ws = isolatedCtx.get?.('webServer')
      if (!ws || typeof ws.port !== 'number') {
        try { await fiber.dispose() } catch {}
        throw new Error('GATEWAY_LISTEN_FAILED')
      }
      ws.registerFallback({ auth: 'anonymous', handler: (req, res) => onRequest(req, res) })
      if (upgradePath) {
        ws.registerUpgrade({ path: upgradePath, auth: 'anonymous', handler: (req, socket, head) => onUpgrade(req, socket, head) })
      }
      return {
        address: () => ({ address: ws.host, port: ws.port, family: ws.host.includes(':') ? 'IPv6' : 'IPv4' }),
        close: () => fiber.dispose(),
      }
    }
  })()

  const standardGatewayControl = createStandardGatewayController(webRuntime, hub, {
    standardGateway: options.standardGateway,
    upstreamOrigin: options.upstreamOrigin,
    perHost,
    handleBffRequest,
    allowlist: ALLOWLIST,
    fileProxyHandler: standardGatewayUpload,
    isCompositeId,
    decodeCompositeId,
    officialWebServerTransport,
    getBootstrapToken: origin => {
      try {
        const authUrl = runtimeInterface.connection?.authenticatedUrl?.(`${origin}/`)
        if (typeof authUrl === 'string' && authUrl) {
          const parsed = new URL(authUrl)
          const token = parsed.searchParams.get('token')
          if (token) return token
        }
      } catch {}
      return ''
    },
    onRestartLocal: () => (hasNativeLocalRestart() ? localRuntime.restart() : linuxSystemdRestart?.()),
    isRestartAvailable: () => hasNativeLocalRestart() || Boolean(linuxSystemdRestart),
    bffOptions: options,
    streamOptions: {
      maxFrameBytes: options.maxFrameBytes ?? options.maxResponseBytes,
      maxStreamQueuedBytes: options.maxStreamQueuedBytes,
      maxSocketQueuedBytes: options.maxSocketQueuedBytes,
    },
  })
  hub.standardGateway = standardGatewayControl
  ctx.provide?.('standardGatewayControl', standardGatewayControl)
  const register = () => {
    const disposers = []
    try {
      if (options.registerBff !== false) disposers.push(registerBff(webRuntime, hub, { ...options, perHost }))
      disposers.push(ctx.on('remote-hosts/host-added', () => {
        hub.refreshHostSubscriptions()
        if (options.prewarmDirectory !== false) hub.prewarmDirectory()
      }))
      disposers.push(registerHostInventory(webRuntime, perHost))
      hub.filePreviewCache()
      disposers.push(() => hub.closeFilePreviews())
      disposers.push(() => hub.closeDirectoryCache())
      if (options.prewarmDirectory !== false) hub.prewarmDirectory()
      disposers.push(ctx.webServer.register({ kind: 'prefix', path: FILE_PREVIEW_PATH,
        handler: createFilePreviewHandler(runtimeInterface.connection, perHost, resolveSessionHostIdentity, () => hub.filePreviewCache()) }))
      // 存量例外：file-proxy.js 的 raw file carrier 调用受其专属安全边界保护；会话、历史和控制流不走该路径。
      disposers.push(ctx.webServer.register({ kind: 'prefix', path: FILE_PROXY_PREFIX, handler: createFileProxyHandler(runtimeInterface.connection, perHost, resolveSessionHostIdentity) }))
      // 原生 Worker 直接上传到 /api；只转发复合会话，本地及其它请求仍走官方处理器。
      const upload = createFileProxyHandler(runtimeInterface.connection, perHost, resolveSessionHostIdentity, '')
      disposers.push(ctx.on('connection/request', (request, response, next) => {
        const rawUrl = request?.url
        if (typeof rawUrl !== 'string' || !rawUrl.startsWith(NATIVE_FILE_UPLOAD_PATH)) return next()
        const url = new URL(rawUrl, DEFAULT_BASE_URL)
        return url.pathname === NATIVE_FILE_UPLOAD_PATH && isCompositeId(url.searchParams.get('sessionId'))
          ? upload(request, response) : next()
      }))
      disposers.push(() => { void standardGatewayControl.dispose() })
      disposers.push(attachDeviceHubBridge(ctx, standardGatewayControl))
      if (options.injectBootstrap !== false) disposers.push(registerBrowserBootstrap({ on: ctx.on?.bind(ctx) }, options))
      // This opt-in is only for a Node-side harness. In production the actual
      // browser gets the hook from the protected script-src route above; do
      // not mutate the server's global object by default.
      if (options.installNodeTransport === true) disposers.push(installTransportHook(hub, options.target ?? globalThis))
    } catch (error) {
      for (const dispose of disposers.reverse()) { try { dispose?.() } catch { /* preserve registration failure */ } }
      throw error
    }
    return () => disposers.reverse().forEach(dispose => { try { dispose?.() } catch { /* preserve teardown */ } })
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(register, 'browser-host-hub-rc1: authenticated browser BFF')
  } else register()
  return hub
}
