// Public change history: docs/PUBLIC-CHANGES.md
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, posix as posixPath, win32 as win32Path } from 'node:path'
import { Readable } from 'node:stream'
import { WebSocket, WebSocketServer } from 'ws'
import { WORKSPACE_FILE_ENDPOINTS, adaptWorkspaceFileArgs, isWeb040RuntimeVersion } from 'dsh-runtime-interface'
import { readInventory } from './host-selector.js'
import { serveStreamSocket } from './stream-mux.js'
import { fileProxyRouteKind } from './file-proxy.js'
import {
  createGatewayAuthStore,
  createTailscaleWhoIsGate,
  createUpstreamCookieBridge,
  defaultGatewayAuditFile,
  defaultGatewayAuthFile,
  isLoopbackIp,
  loadTlsCredentials,
  normalizeRemoteIp,
  watchTlsContext,
} from './gateway-security.js'

export const OFFICIAL_REMOTE_MUX_PATH = '/api/remote.mux'
export const DEFAULT_STANDARD_GATEWAY_HOST = '127.0.0.1'
export const DEFAULT_STANDARD_GATEWAY_PORT = 28942
export const GATEWAY_SCOPE_HEADER = 'x-dsh-gateway-scope'

const DEFAULT_GATEWAY_HOST = DEFAULT_STANDARD_GATEWAY_HOST
const DEFAULT_MAX_FRAME_BYTES = 16 * 1024 * 1024
const LOCAL_HOST_ID = 'local'
const MAX_JSON_PEEK_BYTES = 64 * 1024 * 1024
export const MAX_LOCAL_ADAPT_JSON_BYTES = 1 * 1024 * 1024
const MAX_SESSION_CWD_CACHE = 200
const MAX_SESSION_CWD_MISS_CACHE = 500
const DEFAULT_SESSION_CWD_SNAPSHOT_TTL_MS = 5_000
const WORKSPACE_FILE_HTTP_ENDPOINTS = new Set(WORKSPACE_FILE_ENDPOINTS.filter(ep => ep !== 'workspaceFiles/changes'))

export function isNonRelativeWorkspacePath(value) {
  if (typeof value !== 'string') return true
  if (value.includes('\0')) return true
  const trimmed = value.trim()
  if (!trimmed) return false
  // Treat POSIX root (/), Windows root-relative (\ or \\ UNC), and any
  // drive-prefixed path (C:\..., C:/..., or drive-relative C:foo.txt) as
  // non-relative so the gateway never resolves them against process cwd.
  return trimmed.startsWith('/') || trimmed.startsWith('\\') || /^[A-Za-z]:/.test(trimmed)
}

export function resolveRelativeWorkspacePath(cwd, relPath) {
  if (typeof cwd !== 'string' || !cwd.trim()) return relPath
  if (typeof relPath !== 'string' || isNonRelativeWorkspacePath(relPath)) return relPath
  const trimmed = relPath.trim()
  const target = trimmed === '' || trimmed === '.' ? '.' : trimmed
  const isWinCwd = /^[A-Za-z]:[/\\]/.test(cwd) || cwd.startsWith('\\\\')
  const pathLib = isWinCwd ? win32Path : posixPath
  const normalizedCwd = pathLib.resolve(cwd)
  const resolved = pathLib.resolve(normalizedCwd, target)
  const rel = pathLib.relative(normalizedCwd, resolved)
  if (rel === '..' || rel.startsWith('..\\') || rel.startsWith('../') || pathLib.isAbsolute(rel)) {
    return relPath
  }
  return resolved
}
const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function parsePort(value) {
  if (value === undefined || value === null || value === '') return undefined
  const num = Number(value)
  if (!Number.isInteger(num) || num < 0 || num > 65535) return undefined
  return num
}

export function validateStandardGatewayHost(value) {
  const host = typeof value === 'string' ? value.trim() : ''
  if (!host || host.length > 255 || /[\s/\\?#]/.test(host)) throw new Error('GATEWAY_HOST_INVALID')
  return host
}

export function validateStandardGatewayPort(value, { allowZero = false } = {}) {
  const num = Number(value)
  const min = allowZero ? 0 : 1024
  if (!Number.isInteger(num) || num < min || num > 65535) throw new Error('GATEWAY_PORT_INVALID')
  return num
}

function normalizeOptionalPath(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : ''
}

function normalizeAllowedNodes(value) {
  if (!Array.isArray(value)) return []
  return value.map(v => typeof v === 'string' ? v.trim() : '').filter(Boolean)
}

export function resolveStandardGatewayConfig(options, env = process.env) {
  const raw = isRecord(options) ? options : {}
  const envPort = parsePort(env?.DSH_STANDARD_GATEWAY_PORT)
  const optPort = parsePort(raw.port)
  const explicitEnabled = raw.enabled === true || envPort !== undefined
  const enabled = raw.enabled === false ? false : (explicitEnabled || optPort !== undefined)
  if (!enabled) return undefined
  const port = optPort ?? envPort ?? DEFAULT_STANDARD_GATEWAY_PORT
  const host = (typeof raw.host === 'string' && raw.host.trim())
    || (typeof env?.DSH_STANDARD_GATEWAY_HOST === 'string' && env.DSH_STANDARD_GATEWAY_HOST.trim())
    || DEFAULT_GATEWAY_HOST
  const tlsCertFile = normalizeOptionalPath(raw.tlsCertFile ?? env?.DSH_STANDARD_GATEWAY_TLS_CERT)
  const tlsKeyFile = normalizeOptionalPath(raw.tlsKeyFile ?? env?.DSH_STANDARD_GATEWAY_TLS_KEY)
  const requireTailscale = raw.requireTailscale === true || env?.DSH_STANDARD_GATEWAY_REQUIRE_TAILSCALE === '1'
  const allowedNodes = normalizeAllowedNodes(
    raw.allowedNodes ?? (typeof env?.DSH_STANDARD_GATEWAY_ALLOWED_NODES === 'string'
      ? env.DSH_STANDARD_GATEWAY_ALLOWED_NODES.split(',')
      : []),
  )
  const authFile = normalizeOptionalPath(raw.authFile ?? env?.DSH_STANDARD_GATEWAY_AUTH_FILE)
  return {
    enabled: true,
    host,
    port,
    tagRemoteWorkspaces: raw.tagRemoteWorkspaces !== false,
    ...(tlsCertFile ? { tlsCertFile } : {}),
    ...(tlsKeyFile ? { tlsKeyFile } : {}),
    ...(requireTailscale ? { requireTailscale: true } : {}),
    ...(allowedNodes.length > 0 ? { allowedNodes } : {}),
    ...(authFile ? { authFile } : {}),
  }
}

function sameOriginIfPresent(request) {
  const origin = request?.headers?.origin
  if (origin === undefined || origin === '') return true
  const host = request?.headers?.host
  if (typeof origin !== 'string' || typeof host !== 'string' || host.length === 0) return false
  try {
    const expectedProtocol = request?.socket?.encrypted === true ? 'https:' : 'http:'
    const parsed = new URL(origin)
    const expected = new URL(`${expectedProtocol}//${host}`)
    return parsed.origin === expected.origin && parsed.pathname === '/' && !parsed.search && !parsed.hash
  } catch { return false }
}

function rejectUpgrade(socket, status, message) {
  if (socket?.destroyed) return
  const reason = status === 401 ? 'Unauthorized' : status === 403 ? 'Forbidden' : status === 429 ? 'Too Many Requests' : status === 502 ? 'Bad Gateway' : 'Service Unavailable'
  const bytes = Buffer.byteLength(message)
  socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${bytes}\r\n\r\n${message}`)
}

function hostLabelMap(perHost) {
  const labels = new Map()
  if (perHost === undefined) return labels
  try {
    for (const row of readInventory(perHost)) labels.set(row.hostId, row.label)
  } catch { /* best-effort */ }
  return labels
}

function tagWorkspaceView(view, labels, decodeCompositeId) {
  if (!isRecord(view) || typeof view.workspaceId !== 'string' || typeof view.title !== 'string') return view
  let decoded
  try { decoded = decodeCompositeId(view.workspaceId) } catch { return view }
  if (!decoded || decoded.hostId === LOCAL_HOST_ID) return view
  const label = labels.get(decoded.hostId) || decoded.hostId
  const prefix = `[${label}] `
  if (view.title.startsWith(prefix)) return view
  return { ...view, title: `${prefix}${view.title}` }
}

export function tagWorkspaceFrame(frame, perHost, decodeCompositeId) {
  if (!isRecord(frame) || typeof decodeCompositeId !== 'function') return frame
  const labels = hostLabelMap(perHost)
  if (frame.type === 'baseline' && isRecord(frame.value) && Array.isArray(frame.value.items)) {
    return {
      ...frame,
      value: {
        ...frame.value,
        items: frame.value.items.map(item => tagWorkspaceView(item, labels, decodeCompositeId)),
      },
    }
  }
  if (frame.type === 'upsert' && isRecord(frame.workspace)) {
    return { ...frame, workspace: tagWorkspaceView(frame.workspace, labels, decodeCompositeId) }
  }
  return frame
}

function tagWorkspaceRpcResult(endpoint, result, perHost, decodeCompositeId) {
  if (!endpoint.startsWith('workspace/') || !isRecord(result) || result.ok !== true || !isRecord(result.value)) return result
  const labels = hostLabelMap(perHost)
  if (isRecord(result.value.workspace)) {
    return { ...result, value: { ...result.value, workspace: tagWorkspaceView(result.value.workspace, labels, decodeCompositeId) } }
  }
  if (Array.isArray(result.value.items)) {
    return { ...result, value: { ...result.value, items: result.value.items.map(item => tagWorkspaceView(item, labels, decodeCompositeId)) } }
  }
  return result
}

function createGatewayHubAdapter(hub, { perHost, decodeCompositeId, tagRemoteWorkspaces }) {
  if (!tagRemoteWorkspaces || typeof decodeCompositeId !== 'function') return hub
  return {
    async call(endpoint, payload, signal) {
      const result = await hub.call(endpoint, payload, signal)
      return tagWorkspaceRpcResult(endpoint, result, perHost, decodeCompositeId)
    },
    relayWorkspaceFileBytes(message, response, signal) {
      return hub.relayWorkspaceFileBytes(message, response, signal)
    },
    openStream(endpoint, payload, signal) {
      const source = hub.openStream(endpoint, payload, signal)
      if (endpoint !== 'workspace/follow') return source
      const iterator = source[Symbol.asyncIterator]()
      const wrapped = {
        async next() {
          const item = await iterator.next()
          if (item.done) return item
          return { done: false, value: tagWorkspaceFrame(item.value, perHost, decodeCompositeId) }
        },
        return(value) { return iterator.return ? iterator.return(value) : Promise.resolve({ done: true, value }) },
        throw(error) { return iterator.throw ? iterator.throw(error) : Promise.reject(error) },
        [Symbol.asyncIterator]() { return wrapped },
      }
      return wrapped
    },
  }
}

function readLocalBootstrapToken(upstreamOrigin) {
  try {
    const port = Number(new URL(upstreamOrigin).port)
    const dir = join(homedir(), '.dsh-mobile')
    const candidates = [
      join(dir, `bootstrap-${port}.json`),
      join(dir, 'bootstrap-desktop.json'),
    ]
    for (const file of candidates) {
      if (!existsSync(file)) continue
      const data = JSON.parse(readFileSync(file, 'utf8'))
      if (data && data.port === port && typeof data.authenticatedRootUrl === 'string') {
        const tok = new URL(data.authenticatedRootUrl).searchParams.get('token')
        if (tok) return tok
      }
    }
  } catch { /* fallback to empty */ }
  return ''
}

function createUpstreamMuxPassthrough(upstreamOrigin, clientRequest, maxPayload, overrideCookie = '') {
  const wsUrl = new URL(OFFICIAL_REMOTE_MUX_PATH, upstreamOrigin)
  wsUrl.protocol = wsUrl.protocol === 'https:' ? 'wss:' : 'ws:'
  const headers = {}
  const cookie = overrideCookie || (typeof clientRequest?.headers?.cookie === 'string' ? clientRequest.headers.cookie : '')
  if (cookie) headers.Cookie = cookie
  let upstream = null
  let closed = false
  let pending = []
  const callbacksByStream = new Map()

  const failAll = error => {
    const entries = [...callbacksByStream.entries()]
    callbacksByStream.clear()
    for (const [, cb] of entries) {
      try { cb.onError(error) } catch {}
    }
  }

  const sendFrame = frame => {
    const text = JSON.stringify(frame)
    if (upstream && upstream.readyState === WebSocket.OPEN) {
      try { upstream.send(text) } catch {}
    } else if (!closed) {
      pending.push(text)
    }
  }

  const ensureUpstream = () => {
    if (upstream || closed) return
    const ws = new WebSocket(wsUrl.href, { headers, maxPayload })
    upstream = ws
    ws.on('open', () => {
      if (closed) { try { ws.close() } catch {} return }
      const queued = pending
      pending = []
      for (const text of queued) {
        if (ws.readyState !== WebSocket.OPEN) break
        try { ws.send(text) } catch {}
      }
    })
    ws.on('message', raw => {
      let frame
      try { frame = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8')) } catch { return }
      if (!isRecord(frame) || typeof frame.streamId !== 'string') return
      const cb = callbacksByStream.get(frame.streamId)
      if (!cb) return
      if (frame.type === 'item') cb.onItem(frame.value)
      else if (frame.type === 'end') { callbacksByStream.delete(frame.streamId); cb.onEnd() }
      else if (frame.type === 'error') { callbacksByStream.delete(frame.streamId); cb.onError(frame.error ?? new Error('Upstream stream error')) }
    })
    ws.on('error', err => {
      if (upstream === ws) upstream = null
      pending = []
      failAll(err)
    })
    ws.on('close', () => {
      if (upstream === ws) upstream = null
      pending = []
      failAll(Object.assign(new Error('Upstream mux closed'), { code: 'browser-host-hub-rc1/stream-disconnected' }))
    })
  }

  return {
    open(streamId, endpoint, payload, callbacks) {
      if (closed) throw new Error('Passthrough closed')
      callbacksByStream.set(streamId, callbacks)
      ensureUpstream()
      sendFrame({ type: 'open', streamId, endpoint, payload })
    },
    send(streamId, frame) {
      if (closed || !callbacksByStream.has(streamId)) return
      sendFrame(frame)
    },
    cancel(streamId) {
      if (!callbacksByStream.delete(streamId)) return
      if (upstream && upstream.readyState === WebSocket.OPEN) {
        try { upstream.send(JSON.stringify({ type: 'cancel', streamId })) } catch {}
      }
    },
    close() {
      closed = true
      pending = []
      callbacksByStream.clear()
      if (upstream) {
        try { upstream.terminate() } catch {}
        upstream = null
      }
    },
  }
}

function buildUpstreamAuthRequest(request, upstreamUrl) {
  const headers = { ...(request.headers ?? {}), host: upstreamUrl.host }
  if (typeof headers.origin === 'string' && headers.origin) {
    headers.origin = upstreamUrl.origin
  }
  return {
    method: request.method,
    url: request.url,
    headers,
    socket: request.socket,
    rawHeaders: request.rawHeaders,
  }
}

function proxyHttpRequest(upstreamUrl, request, response, { overrideCookie = '', bufferedBody = null, overridePath = null, onUnauthorized = null } = {}) {
  const headers = {}
  const connectionTokens = new Set(
    String(request.headers.connection ?? '')
      .split(',')
      .map(s => s.trim().toLowerCase())
      .filter(Boolean),
  )
  for (const [key, value] of Object.entries(request.headers ?? {})) {
    const lower = key.toLowerCase()
    if (HOP_BY_HOP_HEADERS.has(lower) || connectionTokens.has(lower) || lower === 'authorization' || lower === GATEWAY_SCOPE_HEADER) continue
    if (value !== undefined) headers[key] = value
  }
  headers.host = upstreamUrl.host
  if (typeof headers.origin === 'string' && headers.origin) headers.origin = upstreamUrl.origin
  if (overrideCookie) headers.cookie = overrideCookie
  if (bufferedBody !== null) {
    headers['content-length'] = String(bufferedBody.byteLength)
    delete headers['transfer-encoding']
  }

  const upstreamReq = http.request({
    protocol: upstreamUrl.protocol,
    hostname: upstreamUrl.hostname,
    port: upstreamUrl.port,
    method: request.method,
    path: overridePath ?? request.url,
    headers,
  }, upstreamRes => {
    if (upstreamRes.statusCode === 401 && typeof onUnauthorized === 'function') {
      upstreamRes.resume()
      void onUnauthorized()
      return
    }
    const resHeaders = {}
    for (const [key, value] of Object.entries(upstreamRes.headers)) {
      if (HOP_BY_HOP_HEADERS.has(key.toLowerCase())) continue
      if (value !== undefined) resHeaders[key] = value
    }
    if (!response.headersSent) response.writeHead(upstreamRes.statusCode ?? 502, resHeaders)
    upstreamRes.pipe(response)
  })
  upstreamReq.on('error', () => {
    if (!response.headersSent) {
      response.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' })
      response.end('bad gateway')
    } else if (!response.writableEnded) {
      response.destroy()
    }
  })
  request.on('aborted', () => upstreamReq.destroy())
  response.on('close', () => { if (!response.writableEnded) upstreamReq.destroy() })
  if (bufferedBody !== null) {
    upstreamReq.end(bufferedBody)
  } else {
    request.pipe(upstreamReq)
  }
}

function proxyRawUpgrade(upstreamUrl, request, clientSocket, head, { overrideCookie = '' } = {}) {
  const port = Number(upstreamUrl.port) || (upstreamUrl.protocol === 'https:' ? 443 : 80)
  const upstreamSocket = net.connect(port, upstreamUrl.hostname, () => {
    const lines = [`${request.method ?? 'GET'} ${request.url ?? '/'} HTTP/1.1`]
    let sawCookie = false
    for (const [key, value] of Object.entries(request.headers ?? {})) {
      if (value === undefined) continue
      const lower = key.toLowerCase()
      if (lower === 'authorization' || lower === GATEWAY_SCOPE_HEADER) continue
      if (lower === 'cookie' && overrideCookie) {
        sawCookie = true
        lines.push(`Cookie: ${overrideCookie}`)
        continue
      }
      const headerVal = lower === 'host'
        ? upstreamUrl.host
        : lower === 'origin' && typeof value === 'string'
          ? upstreamUrl.origin
          : value
      if (Array.isArray(headerVal)) {
        for (const item of headerVal) lines.push(`${key}: ${item}`)
      } else {
        lines.push(`${key}: ${headerVal}`)
      }
    }
    if (overrideCookie && !sawCookie) lines.push(`Cookie: ${overrideCookie}`)
    lines.push('', '')
    upstreamSocket.write(lines.join('\r\n'))
    if (head && head.length > 0) upstreamSocket.write(head)
    upstreamSocket.pipe(clientSocket)
    clientSocket.pipe(upstreamSocket)
  })
  upstreamSocket.on('error', () => rejectUpgrade(clientSocket, 502, 'bad gateway'))
  clientSocket.on('error', () => upstreamSocket.destroy())
  clientSocket.on('close', () => upstreamSocket.destroy())
  upstreamSocket.on('close', () => clientSocket.destroy())
}

async function readBodyBuffer(request, limitBytes) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > limitBytes) throw new RangeError('BODY_TOO_LARGE')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

function createReplayedRequest(request, bodyBuf) {
  const replay = Readable.from(bodyBuf.length ? [bodyBuf] : [])
  replay.method = request.method
  replay.url = request.url
  replay.headers = { ...request.headers, 'content-length': String(bodyBuf.byteLength) }
  delete replay.headers['transfer-encoding']
  replay.socket = request.socket
  replay.rawHeaders = request.rawHeaders
  replay.__dshGatewayAuthorized = request.__dshGatewayAuthorized
  replay.__dshGatewayDevice = request.__dshGatewayDevice
  return replay
}

function sendJson(response, status, body, extraHeaders = {}) {
  const payload = Buffer.from(JSON.stringify(body), 'utf8')
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(payload.byteLength),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  })
  response.end(payload)
}

/**
 * Create a standalone HTTP/HTTPS + WS/WSS server presenting 100% standard official DSH routes
 * (`/`, `/api/<endpoint>`, `/api/remote.mux`, file proxy routes) backed directly by the
 * in-process multi-host BrowserHostHub, with:
 * - Optional HTTPS/WSS (`tlsCertFile` + `tlsKeyFile`, auto-reloading Let's Encrypt / Tailscale certs)
 * - Optional Tailscale `WhoIs` device identity gate (`requireTailscale` + `allowedNodes`)
 * - Per-device persistent secret auth + session cookies + one-time pairing + brute-force rate limit
 * - Anti-loop peer scope (`X-DSH-Gateway-Scope: local`) for direct host-to-host interconnection
 * - Full streaming file transfer routing across all hosts
 */
export function createStandardGateway(options = {}) {
  const {
    hub,
    perHost,
    upstreamOrigin,
    authorizeRequest,
    handleBffRequest,
    allowlist,
    fileProxyHandler,
    isCompositeId,
    decodeCompositeId,
    host = DEFAULT_GATEWAY_HOST,
    port = 0,
    tagRemoteWorkspaces = true,
    tlsCertFile = '',
    tlsKeyFile = '',
    requireTailscale = false,
    allowedNodes = [],
    authFile = '',
    auditLogFile = defaultGatewayAuditFile(),
    whoIsOptions = {},
    getBootstrapToken = null,
    getLocalRuntimeVersion = null,
    onRestartLocal = null,
    isRestartAvailable = null,
    bffOptions = {},
    streamOptions = {},
    sessionCwdSnapshotTtlMs = DEFAULT_SESSION_CWD_SNAPSHOT_TTL_MS,
    officialWebServerTransport = null,
    onDevicesChanged = null,
  } = options
  const resolveLocalVersion = typeof getLocalRuntimeVersion === 'function'
    ? getLocalRuntimeVersion
    : () => perHost?.get?.('local')?.upstreamVersion ?? ''
  const resolveRestartAvailable = () => {
    if (typeof isRestartAvailable === 'function') return Boolean(isRestartAvailable())
    return typeof onRestartLocal === 'function'
  }
  if (!hub || typeof hub.call !== 'function' || typeof hub.openStream !== 'function') throw new TypeError('hub is required')
  if (typeof authorizeRequest !== 'function') throw new TypeError('authorizeRequest is required')
  if (typeof handleBffRequest !== 'function') throw new TypeError('handleBffRequest is required')
  if (!(allowlist instanceof Set)) throw new TypeError('allowlist Set is required')

  const upstreamUrl = new URL(upstreamOrigin)
  const tlsEnabled = Boolean(tlsCertFile && tlsKeyFile)
  const tlsCreds = tlsEnabled ? loadTlsCredentials({ certFile: tlsCertFile, keyFile: tlsKeyFile }) : null

  const whoIsGate = createTailscaleWhoIsGate({
    enabled: requireTailscale,
    allowedNodes,
    ...whoIsOptions,
  })
  const resolvedAuthFile = authFile || (requireTailscale || tlsEnabled ? defaultGatewayAuthFile() : '')
  const authStore = createGatewayAuthStore({
    authFile: resolvedAuthFile,
    auditLogFile: resolvedAuthFile ? auditLogFile : '',
    secureCookie: tlsEnabled,
    onDevicesChanged,
  })
  const upstreamCookieBridge = createUpstreamCookieBridge({
    upstreamOrigin: () => upstreamUrl.origin,
    getBootstrapToken: async origin => {
      if (typeof getBootstrapToken === 'function') {
        const token = await getBootstrapToken(origin)
        if (token) return token
      }
      return readLocalBootstrapToken(origin)
    },
  })

  const gatewayHub = createGatewayHubAdapter(hub, { perHost, decodeCompositeId, tagRemoteWorkspaces })
  const cwdSnapshotTtlMs = Number.isFinite(sessionCwdSnapshotTtlMs) && sessionCwdSnapshotTtlMs >= 0
    ? Math.floor(sessionCwdSnapshotTtlMs)
    : DEFAULT_SESSION_CWD_SNAPSHOT_TTL_MS
  const sessionCwdCache = new Map()
  const sessionCwdMissCache = new Map()
  let inFlightSessionList = null
  let lastSessionListSnapshot = null

  function rememberSessionCwd(sessionId, cwd) {
    sessionCwdMissCache.delete(sessionId)
    sessionCwdCache.delete(sessionId)
    sessionCwdCache.set(sessionId, cwd)
    while (sessionCwdCache.size > MAX_SESSION_CWD_CACHE) {
      const oldest = sessionCwdCache.keys().next().value
      sessionCwdCache.delete(oldest)
    }
  }

  function rememberSessionCwdMiss(sessionId, now) {
    if (cwdSnapshotTtlMs <= 0) return
    sessionCwdMissCache.delete(sessionId)
    sessionCwdMissCache.set(sessionId, now + cwdSnapshotTtlMs)
    while (sessionCwdMissCache.size > MAX_SESSION_CWD_MISS_CACHE) {
      const oldest = sessionCwdMissCache.keys().next().value
      sessionCwdMissCache.delete(oldest)
    }
  }

  async function fetchLocalSessionList(localCarrier) {
    if (inFlightSessionList) return inFlightSessionList
    const pending = Promise.resolve()
      .then(() => localCarrier.call('session/list', { args: { _request: {} } }))
      .then(res => {
        if (res?.ok === true && Array.isArray(res?.value?.items)) {
          const map = new Map()
          for (const item of res.value.items) {
            if (typeof item?.sessionId === 'string' && item.sessionId && typeof item?.cwd === 'string' && item.cwd.trim()) {
              map.set(item.sessionId, item.cwd)
            }
          }
          if (cwdSnapshotTtlMs > 0) {
            lastSessionListSnapshot = { map, expiresAt: Date.now() + cwdSnapshotTtlMs }
          }
          return { ok: true, map }
        }
        return { ok: false, map: null }
      })
      .catch(() => ({ ok: false, map: null }))
      .finally(() => {
        if (inFlightSessionList === pending) inFlightSessionList = null
      })
    inFlightSessionList = pending
    return pending
  }

  async function resolveLocalSessionCwd(sessionId) {
    if (typeof sessionId !== 'string' || !sessionId) return ''
    const cached = sessionCwdCache.get(sessionId)
    if (cached) {
      sessionCwdCache.delete(sessionId)
      sessionCwdCache.set(sessionId, cached)
      return cached
    }
    const now = Date.now()
    const missUntil = sessionCwdMissCache.get(sessionId)
    if (missUntil !== undefined) {
      if (now < missUntil) return ''
      sessionCwdMissCache.delete(sessionId)
    }
    if (lastSessionListSnapshot) {
      if (now < lastSessionListSnapshot.expiresAt) {
        const snapMatch = lastSessionListSnapshot.map.get(sessionId)
        if (snapMatch) {
          rememberSessionCwd(sessionId, snapMatch)
          return snapMatch
        }
        rememberSessionCwdMiss(sessionId, now)
        return ''
      }
      lastSessionListSnapshot = null
    }
    const localCarrier = perHost?.get?.(LOCAL_HOST_ID)
    if (typeof localCarrier?.call !== 'function') return ''
    const result = await fetchLocalSessionList(localCarrier)
    if (!result.ok || !result.map) return ''
    const matched = result.map.get(sessionId)
    if (matched) {
      rememberSessionCwd(sessionId, matched)
      return matched
    }
    rememberSessionCwdMiss(sessionId, Date.now())
    return ''
  }

  async function adaptLocalWorkspaceFileRequestBody(endpoint, bodyBuf) {
    let parsed
    try { parsed = JSON.parse(bodyBuf.toString('utf8')) } catch { return bodyBuf }
    if (parsed?.type !== 'client-request' || !isRecord(parsed?.payload?.args)) return bodyBuf
    const localVersion = typeof resolveLocalVersion === 'function' ? resolveLocalVersion() : ''
    let args = parsed.payload.args
    if (isWeb040RuntimeVersion(localVersion) && args.location === undefined && typeof args.path === 'string') {
      const hasBaseFile = endpoint === 'workspaceFiles/readBytes'
        && typeof args.options?.baseFile === 'string'
        && args.options.baseFile.length > 0
      if (!hasBaseFile && !isNonRelativeWorkspacePath(args.path)) {
        const cwd = await resolveLocalSessionCwd(args.workspaceFileScopeId)
        if (cwd) {
          const nextPath = resolveRelativeWorkspacePath(cwd, args.path)
          if (nextPath !== args.path) args = { ...args, path: nextPath }
        }
      }
    }
    const adaptedArgs = adaptWorkspaceFileArgs(endpoint, args, localVersion)
    if (adaptedArgs === parsed.payload.args) return bodyBuf
    return Buffer.from(JSON.stringify({ ...parsed, payload: { ...parsed.payload, args: adaptedArgs } }), 'utf8')
  }
  const maxFrameBytes = Number.isFinite(streamOptions.maxFrameBytes) ? Math.max(1, Math.floor(streamOptions.maxFrameBytes)) : DEFAULT_MAX_FRAME_BYTES
  const webSocketServer = new WebSocketServer({
    noServer: true,
    perMessageDeflate: {
      threshold: 1024,
      zlibDeflateOptions: { level: 6, memLevel: 7 },
      zlibInflateOptions: { chunkSize: 16 * 1024 },
      clientNoContextTakeover: true,
      serverNoContextTakeover: true,
      concurrencyLimit: 10,
    },
    maxPayload: maxFrameBytes,
  })

  async function resolveAuth(request) {
    // 1. Device-key / gateway-session authentication (when gateway-auth.json has devices)
    if (authStore.hasConfiguredDevices()) {
      const dev = authStore.authenticateRequest(request)
      if (dev) {
        request.__dshGatewayAuthorized = true
        request.__dshGatewayDevice = dev
        return { ok: true, mode: 'device', device: dev }
      }
      // On loopback (or non-requireTailscale), also allow existing official DSH session cookie
      const ip = normalizeRemoteIp(request?.socket?.remoteAddress || '')
      if (isLoopbackIp(ip) || !requireTailscale) {
        const officialRej = await authorizeRequest(buildUpstreamAuthRequest(request, upstreamUrl))
        if (officialRej === undefined) {
          request.__dshGatewayAuthorized = true
          return { ok: true, mode: 'official', device: { deviceId: 'local-official', scope: 'peer' } }
        }
      }
      return { ok: false, status: 401 }
    }
    // 2. Legacy official DSH auth when no device keys configured
    const rejection = await authorizeRequest(buildUpstreamAuthRequest(request, upstreamUrl))
    if (rejection === undefined) {
      request.__dshGatewayAuthorized = true
      return { ok: true, mode: 'official', device: { deviceId: 'local-official', scope: 'peer' } }
    }
    return { ok: false, status: rejection }
  }

  const authContext = {
    async authorizeRequest(request) {
      if (request.__dshGatewayAuthorized === true) return undefined
      const res = await resolveAuth(request)
      return res.ok ? undefined : res.status
    },
  }

  async function proxyToUpstreamWithBridge(request, response, bufferedBody = null, { overridePath = null } = {}) {
    const useBridge = request.__dshGatewayDevice?.via === 'bearer' || request.__dshGatewayDevice?.via === 'cookie'
    const cookie = useBridge ? await upstreamCookieBridge.getCookie() : ''
    let retried = false
    const attempt = nextCookie => {
      proxyHttpRequest(upstreamUrl, request, response, {
        overrideCookie: nextCookie,
        bufferedBody,
        overridePath,
        onUnauthorized: (useBridge && !retried && (bufferedBody !== null || ['GET', 'HEAD'].includes(request.method)))
          ? async () => {
            retried = true
            const fresh = await upstreamCookieBridge.refresh()
            if (fresh) attempt(fresh)
            else if (!response.headersSent) { response.writeHead(401); response.end('unauthorized') }
          }
          : null,
      })
    }
    attempt(cookie)
  }

  async function handleHttp(request, response) {
    let url
    try { url = new URL(request.url ?? '/', tlsEnabled ? 'https://127.0.0.1' : 'http://127.0.0.1') } catch {
      response.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
      response.end('bad request')
      return
    }

    // Layer 1: Tailscale WhoIs + IP gate
    const ip = normalizeRemoteIp(request?.socket?.remoteAddress || '')
    const gate = await whoIsGate.check(request)
    if (!gate.allowed) {
      authStore.audit({ event: 'gate_denied', remoteIp: ip, tsNode: gate.identity?.nodeName || '', reason: gate.reason, path: url.pathname })
      response.writeHead(gate.status ?? 403, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' })
      response.end('forbidden')
      return
    }

    // Layer 2: Gateway authentication endpoints (rate-limited)
    if (url.pathname === '/_gateway/session' && request.method === 'POST') {
      const rl = authStore.checkRateLimit(ip)
      if (rl.limited) { sendJson(response, 429, { ok: false, error: 'RATE_LIMITED', retryAfterSec: rl.retryAfterSec }); return }
      const dev = authStore.authenticateRequest(request)
      if (!dev) {
        authStore.recordAuthFailure(ip, gate.identity, 'BEARER_INVALID')
        sendJson(response, 401, { ok: false, error: 'UNAUTHORIZED' })
        return
      }
      const setCookie = authStore.mintSessionCookie(dev, ip)
      authStore.audit({ event: 'session_created', remoteIp: ip, tsNode: gate.identity?.nodeName || '', deviceId: dev.deviceId, scope: dev.scope })
      response.writeHead(303, { Location: '/', 'Set-Cookie': setCookie, 'Cache-Control': 'no-store' })
      response.end()
      return
    }

    if (url.pathname === '/_gateway/pair' && request.method === 'POST') {
      const rl = authStore.checkRateLimit(ip)
      if (rl.limited) { sendJson(response, 429, { ok: false, error: 'RATE_LIMITED', retryAfterSec: rl.retryAfterSec }); return }
      try {
        const raw = await readBodyBuffer(request, 8192)
        const body = JSON.parse(raw.toString('utf8'))
        const redeemed = await authStore.redeemPairingCode(String(body?.code || ''), ip, gate.identity)
        if (!redeemed) { sendJson(response, 401, { ok: false, error: 'PAIRING_CODE_INVALID' }); return }
        sendJson(response, 200, { ok: true, deviceId: redeemed.device.deviceId, scope: redeemed.device.scope, secret: redeemed.secret }, { 'Set-Cookie': redeemed.setCookie })
      } catch {
        sendJson(response, 400, { ok: false, error: 'BAD_REQUEST' })
      }
      return
    }

    // Compatible login flow for Sorsama & browsers: GET /?token=<deviceSecret>
    if (url.pathname === '/' && request.method === 'GET' && url.searchParams.has('token') && authStore.hasConfiguredDevices()) {
      const rl = authStore.checkRateLimit(ip)
      if (rl.limited) {
        response.writeHead(429, { 'Content-Type': 'text/plain; charset=utf-8', 'Retry-After': String(rl.retryAfterSec) })
        response.end('too many requests')
        return
      }
      const tok = url.searchParams.get('token') || ''
      const matched = authStore.matchDeviceSecret(tok)
      if (matched) {
        const setCookie = authStore.mintSessionCookie(matched, ip)
        authStore.audit({ event: 'token_login', remoteIp: ip, tsNode: gate.identity?.nodeName || '', deviceId: matched.deviceId, scope: matched.scope })
        response.writeHead(303, { Location: '/', 'Set-Cookie': setCookie, 'Cache-Control': 'no-store' })
        response.end()
        return
      }
      if (requireTailscale) {
        authStore.recordAuthFailure(ip, gate.identity, 'TOKEN_INVALID')
        response.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' })
        response.end('unauthorized')
        return
      }
    }

    // Layer 3: Authenticate all requests when device keys or Tailscale gate is active
    const wantsLocalScope = String(request.headers[GATEWAY_SCOPE_HEADER] || '').toLowerCase() === 'local'
    const hasBearer = authStore.hasConfiguredDevices() && authStore.hasBearerHeader(request)
    if (hasBearer) {
      const rl = authStore.checkRateLimit(ip)
      if (rl.limited) {
        sendJson(response, 429, { ok: false, error: 'RATE_LIMITED', retryAfterSec: rl.retryAfterSec })
        return
      }
    }
    const authRes = await resolveAuth(request)
    if (!authRes.ok) {
      // Allow unauthenticated static root /?token= passthrough only when no device keys are configured
      if (!authStore.hasConfiguredDevices() && !wantsLocalScope && !url.pathname.startsWith('/api/')) {
        proxyHttpRequest(upstreamUrl, request, response)
        return
      }
      if (url.pathname.startsWith('/api/') || wantsLocalScope || authStore.hasConfiguredDevices()) {
        if (authStore.hasConfiguredDevices()) {
          // Stale/missing session cookies after a peer restart must not lock out valid
          // Bearer re-authentication; only count explicit invalid Bearer attempts.
          authStore.recordAuthFailure(
            ip,
            gate.identity,
            hasBearer ? 'BEARER_INVALID' : 'AUTH_REQUIRED',
            { countRateLimit: hasBearer },
          )
        }
        response.writeHead(authRes.status ?? 401, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' })
        response.end(authRes.status === 403 ? 'forbidden' : 'unauthorized')
        return
      }
    }

    // Layer 3b: Authenticated gateway control routes (/_gateway/info, /_gateway/restart)
    if (url.pathname === '/_gateway/info' && request.method === 'GET') {
      if (authRes.mode === 'device' && authRes.device?.scope !== 'peer') {
        sendJson(response, 403, { ok: false, error: 'FORBIDDEN' })
        return
      }
      sendJson(response, 200, {
        ok: true,
        restartAvailable: resolveRestartAvailable(),
        version: typeof resolveLocalVersion === 'function' ? resolveLocalVersion() : '',
      })
      return
    }
    if (url.pathname === '/_gateway/restart' && request.method === 'POST') {
      if (authRes.mode === 'device' && authRes.device?.scope !== 'peer') {
        sendJson(response, 403, { ok: false, error: 'FORBIDDEN' })
        return
      }
      if (typeof onRestartLocal !== 'function' || !resolveRestartAvailable()) {
        sendJson(response, 501, { ok: false, error: 'RESTART_UNSUPPORTED' })
        return
      }
      authStore.audit({
        event: 'gateway_restart_requested',
        remoteIp: ip,
        tsNode: gate.identity?.nodeName || '',
        deviceId: authRes.device?.deviceId || 'loopback',
      })
      sendJson(response, 200, { ok: true, state: 'restarting' })
      setTimeout(() => {
        Promise.resolve().then(() => onRestartLocal()).catch(() => {})
      }, 80).unref?.()
      return
    }

    // Layer 4: Anti-loop peer scope (`X-DSH-Gateway-Scope: local`) — direct to local official DSH only
    if (wantsLocalScope) {
      if (authRes.device?.scope !== 'peer') {
        response.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' })
        response.end('forbidden')
        return
      }
      if (request.method === 'POST' && url.pathname === '/api/host.describe') {
        const localVersion = typeof resolveLocalVersion === 'function' ? resolveLocalVersion() : ''
        if (typeof localVersion === 'string' && localVersion.trim()) {
          let bodyBuf
          try {
            bodyBuf = await readBodyBuffer(request, MAX_LOCAL_ADAPT_JSON_BYTES)
          } catch (err) {
            response.writeHead(err instanceof RangeError ? 413 : 400, { 'Cache-Control': 'no-store' })
            response.end()
            return
          }
          try {
            const parsed = JSON.parse(bodyBuf.toString('utf8'))
            if (parsed?.type === 'client-request' && typeof parsed?.rpcId === 'string') {
              sendJson(response, 200, {
                type: 'server-response',
                rpcId: parsed.rpcId,
                result: { ok: true, value: { version: localVersion.trim() } },
              })
              return
            }
          } catch { /* forward already-buffered body to upstream */ }
          await proxyToUpstreamWithBridge(request, response, bodyBuf)
          return
        }
      }
      if (request.method === 'POST' && url.pathname === '/api/session/page' && isWeb040RuntimeVersion(typeof resolveLocalVersion === 'function' ? resolveLocalVersion() : '')) {
        try {
          const bodyBuf = await readBodyBuffer(request, MAX_LOCAL_ADAPT_JSON_BYTES)
          let outboundBuf = bodyBuf
          try {
            const parsed = JSON.parse(bodyBuf.toString('utf8'))
            if (parsed?.type === 'client-request' && parsed.method === 'session/page') {
              outboundBuf = Buffer.from(JSON.stringify({ ...parsed, method: 'session/events' }), 'utf8')
            }
          } catch { /* forward raw body */ }
          await proxyToUpstreamWithBridge(request, response, outboundBuf, { overridePath: '/api/session/events' + url.search })
          return
        } catch (err) {
          response.writeHead(err instanceof RangeError ? 413 : 400, { 'Cache-Control': 'no-store' })
          response.end()
          return
        }
      }
      if (request.method === 'POST' && url.pathname === '/api/session/search' && isWeb040RuntimeVersion(typeof resolveLocalVersion === 'function' ? resolveLocalVersion() : '')) {
        let bodyBuf
        try {
          bodyBuf = await readBodyBuffer(request, MAX_LOCAL_ADAPT_JSON_BYTES)
        } catch (err) {
          response.writeHead(err instanceof RangeError ? 413 : 400, { 'Cache-Control': 'no-store' })
          response.end()
          return
        }
        let parsed
        try { parsed = JSON.parse(bodyBuf.toString('utf8')) } catch { parsed = null }
        const localCarrier = perHost?.get?.(LOCAL_HOST_ID)
        if (parsed?.type === 'client-request' && typeof parsed?.rpcId === 'string' && typeof localCarrier?.open === 'function') {
          const rawReq = isRecord(parsed?.payload?.args?.request)
            ? parsed.payload.args.request
            : (isRecord(parsed?.payload?.args) ? parsed.payload.args : {})
          const query = typeof rawReq?.query === 'string' ? rawReq.query.trim() : ''
          if (!query) {
            sendJson(response, 200, {
              type: 'server-response',
              rpcId: parsed.rpcId,
              result: { ok: true, value: { items: [], hasMore: false } },
            })
            return
          }
          const limit = Number.isInteger(rawReq.limit) && rawReq.limit > 0 ? rawReq.limit : undefined
          const ac = new AbortController()
          const onClose = () => ac.abort(new Error('client closed'))
          request.on('aborted', onClose)
          response.on('close', onClose)
          const timer = setTimeout(() => ac.abort(new Error('session/search timeout')), 15_000)
          timer.unref?.()
          try {
            const streamReq = { ...rawReq, query }
            const source = await localCarrier.open(
              'session/searchStream',
              { args: { request: streamReq } },
              ac.signal,
              { diagnosticOwner: 'consumer' },
            )
            const items = []
            const seenIds = new Set()
            let hasMore = false
            for await (const raw of source) {
              if (ac.signal.aborted) break
              if (raw?.type === 'matches' && Array.isArray(raw.items)) {
                for (const item of raw.items) {
                  if (!isRecord(item) || typeof item.sessionId !== 'string' || seenIds.has(item.sessionId)) continue
                  seenIds.add(item.sessionId)
                  items.push({
                    sessionId: item.sessionId,
                    ...(typeof item.title === 'string' ? { title: item.title } : {}),
                    ...(typeof item.field === 'string' ? { field: item.field } : {}),
                    snippet: typeof item.snippet === 'string' ? item.snippet : (typeof item.title === 'string' ? item.title : ''),
                    ...(Array.isArray(item.highlights) ? { highlights: item.highlights } : {}),
                  })
                }
              } else if (raw?.type === 'done' && raw.hasMore === true) {
                hasMore = true
              }
            }
            if (limit !== undefined && items.length > limit) {
              items.length = limit
              hasMore = true
            }
            if (!response.headersSent) {
              sendJson(response, 200, {
                type: 'server-response',
                rpcId: parsed.rpcId,
                result: { ok: true, value: { items, hasMore } },
              })
            }
          } catch (err) {
            if (!response.headersSent) {
              sendJson(response, 200, {
                type: 'server-response',
                rpcId: parsed.rpcId,
                result: { ok: false, error: { code: 'gateway/internal', message: String(err?.message ?? err) } },
              })
            }
          } finally {
            clearTimeout(timer)
            request.off('aborted', onClose)
            response.off('close', onClose)
          }
          return
        }
        await proxyToUpstreamWithBridge(request, response, bodyBuf)
        return
      }
      if (request.method === 'POST' && url.pathname.startsWith('/api/')) {
        let endpoint = ''
        try { endpoint = decodeURIComponent(url.pathname.slice('/api/'.length)) } catch { endpoint = '' }
        if (WORKSPACE_FILE_HTTP_ENDPOINTS.has(endpoint) && url.pathname === `/api/${endpoint}`) {
          try {
            const bodyBuf = await readBodyBuffer(request, MAX_LOCAL_ADAPT_JSON_BYTES)
            const outboundBuf = await adaptLocalWorkspaceFileRequestBody(endpoint, bodyBuf)
            await proxyToUpstreamWithBridge(request, response, outboundBuf)
            return
          } catch (err) {
            response.writeHead(err instanceof RangeError ? 413 : 400, { 'Cache-Control': 'no-store' })
            response.end()
            return
          }
        }
      }
      await proxyToUpstreamWithBridge(request, response)
      return
    }

    // Layer 5: Complete streaming file transfer routing across all hosts
    const fileKind = fileProxyHandler && isCompositeId ? fileProxyRouteKind(url.pathname) : undefined
    if (fileKind !== undefined) {
      if ((fileKind === 'query-upload' || fileKind === 'query-file') && isCompositeId(url.searchParams.get('sessionId'))) {
        void Promise.resolve(fileProxyHandler(request, response)).catch(() => {
          if (!response.headersSent) { response.writeHead(502); response.end() }
        })
        return
      }
      if (fileKind === 'header' && isCompositeId(request.headers['x-session-id'])) {
        void Promise.resolve(fileProxyHandler(request, response)).catch(() => {
          if (!response.headersSent) { response.writeHead(502); response.end() }
        })
        return
      }
      if (fileKind === 'json' && request.method === 'POST') {
        try {
          const bodyBuf = await readBodyBuffer(request, MAX_JSON_PEEK_BYTES)
          let bodySession = ''
          try {
            const parsed = JSON.parse(bodyBuf.toString('utf8'))
            bodySession = typeof parsed?.sessionId === 'string'
              ? parsed.sessionId
              : typeof parsed?.payload?.sessionId === 'string'
                ? parsed.payload.sessionId
                : ''
          } catch { /* let upstream handle invalid JSON */ }
          if (bodySession && isCompositeId(bodySession)) {
            const replay = createReplayedRequest(request, bodyBuf)
            void Promise.resolve(fileProxyHandler(replay, response)).catch(() => {
              if (!response.headersSent) { response.writeHead(502); response.end() }
            })
            return
          }
          await proxyToUpstreamWithBridge(request, response, bodyBuf)
          return
        } catch (err) {
          response.writeHead(err instanceof RangeError ? 413 : 400)
          response.end()
          return
        }
      }
    }

    // Layer 6: Aggregated multi-host Hub BFF endpoints (with HTTP gzip + readable IDs)
    if (url.pathname.startsWith('/api/') && !url.pathname.endsWith('/')) {
      let endpoint
      try { endpoint = decodeURIComponent(url.pathname.slice('/api/'.length)) } catch { endpoint = '' }
      if (allowlist.has(endpoint) && url.pathname === `/api/${endpoint}`) {
        void handleBffRequest(authContext, gatewayHub, endpoint, request, response, bffOptions)
        return
      }
    }

    // Layer 7: Transparent passthrough to local official DSH (with upstream cookie bridge)
    await proxyToUpstreamWithBridge(request, response)
  }

  const requestListener = (request, response) => {
    void handleHttp(request, response).catch(() => {
      if (!response.headersSent) {
        response.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' })
        response.end('internal error')
      }
    })
  }

  const handleUpgradeRequest = async (request, socket, head) => {
    let pathname = '/'
    try { pathname = new URL(request.url ?? '/', tlsEnabled ? 'https://127.0.0.1' : 'http://127.0.0.1').pathname } catch {
      rejectUpgrade(socket, 400, 'bad request')
      return
    }
    const ip = normalizeRemoteIp(request?.socket?.remoteAddress || '')
    const gate = await whoIsGate.check(request)
    if (!gate.allowed) {
      authStore.audit({ event: 'ws_gate_denied', remoteIp: ip, tsNode: gate.identity?.nodeName || '', reason: gate.reason, path: pathname })
      rejectUpgrade(socket, gate.status ?? 403, 'forbidden')
      return
    }
    const hasBearer = authStore.hasConfiguredDevices() && authStore.hasBearerHeader(request)
    if (hasBearer) {
      const rl = authStore.checkRateLimit(ip)
      if (rl.limited) {
        rejectUpgrade(socket, 429, 'too many requests')
        return
      }
    }
    const authRes = await resolveAuth(request)
    if (!authRes.ok) {
      if (authStore.hasConfiguredDevices()) {
        authStore.recordAuthFailure(
          ip,
          gate.identity,
          hasBearer ? 'WS_BEARER_INVALID' : 'WS_AUTH_REQUIRED',
          { countRateLimit: hasBearer },
        )
      }
      rejectUpgrade(socket, authRes.status === 403 ? 403 : 401, authRes.status === 403 ? 'forbidden' : 'unauthorized')
      return
    }
    if (!sameOriginIfPresent(request)) {
      rejectUpgrade(socket, 403, 'forbidden')
      return
    }
    const useBridge = authRes.mode === 'device'
    const upstreamCookie = useBridge ? await upstreamCookieBridge.getCookie() : ''
    const wantsLocalScope = String(request.headers[GATEWAY_SCOPE_HEADER] || '').toLowerCase() === 'local'
    if (wantsLocalScope) {
      if (authRes.device?.scope !== 'peer') {
        rejectUpgrade(socket, 403, 'forbidden')
        return
      }
      proxyRawUpgrade(upstreamUrl, request, socket, head, { overrideCookie: upstreamCookie })
      return
    }
    if (pathname !== OFFICIAL_REMOTE_MUX_PATH) {
      proxyRawUpgrade(upstreamUrl, request, socket, head, { overrideCookie: upstreamCookie })
      return
    }
    const passthrough = createUpstreamMuxPassthrough(upstreamUrl.origin, request, maxFrameBytes, upstreamCookie)
    webSocketServer.handleUpgrade(request, socket, head, accepted => {
      serveStreamSocket(accepted, gatewayHub, {
        ...streamOptions,
        allowArbitraryStreamIds: true,
        passthrough,
      })
    })
  }

  const canUseOfficialTransport = typeof officialWebServerTransport === 'function'
    && net.isIP(host) !== 0
    && host !== '0.0.0.0'
    && host !== '::'
    && host !== '::0'
    && host !== '::ffff:0.0.0.0'

  if (canUseOfficialTransport) {
    let officialInstance = null
    let closed = false
    return {
      server: null,
      protocol: tlsEnabled ? 'https' : 'http',
      transport: 'official-webserver',
      authStore,
      address() { return officialInstance?.address?.() ?? null },
      async listen() {
        officialInstance = await officialWebServerTransport({
          host,
          port,
          tls: tlsEnabled ? { certFile: tlsCertFile, keyFile: tlsKeyFile } : undefined,
          upgradePath: OFFICIAL_REMOTE_MUX_PATH,
          onRequest: requestListener,
          onUpgrade: handleUpgradeRequest,
        })
        return officialInstance.address()
      },
      async close() {
        if (closed) return
        closed = true
        for (const client of webSocketServer.clients) {
          try { client.terminate() } catch {}
        }
        try { webSocketServer.close() } catch {}
        const inst = officialInstance
        officialInstance = null
        if (inst) {
          try { await inst.close() } catch {}
        }
      },
    }
  }

  const server = tlsEnabled
    ? https.createServer({ cert: tlsCreds.cert, key: tlsCreds.key, minVersion: 'TLSv1.2' }, requestListener)
    : http.createServer(requestListener)

  const openSockets = new Set()
  server.on('connection', sock => {
    openSockets.add(sock)
    sock.once('close', () => openSockets.delete(sock))
  })
  server.on('secureConnection', sock => {
    openSockets.add(sock)
    sock.once('close', () => openSockets.delete(sock))
  })

  const stopTlsWatch = tlsEnabled ? watchTlsContext(server, { certFile: tlsCertFile, keyFile: tlsKeyFile }) : null

  server.on('upgrade', (request, socket, head) => {
    void handleUpgradeRequest(request, socket, head)
  })

  let closed = false
  return {
    server,
    protocol: tlsEnabled ? 'https' : 'http',
    transport: 'node-http',
    authStore,
    address() { return server.address() },
    listen() {
      return new Promise((resolve, reject) => {
        const onError = err => { server.off('listening', onListening); reject(err) }
        const onListening = () => { server.off('error', onError); resolve(server.address()) }
        server.once('error', onError)
        server.once('listening', onListening)
        server.listen(port, host)
      })
    },
    close() {
      if (closed) return Promise.resolve()
      closed = true
      try { stopTlsWatch?.() } catch {}
      for (const client of webSocketServer.clients) {
        try { client.terminate() } catch {}
      }
      try { webSocketServer.close() } catch {}
      return new Promise(resolve => {
        let done = false
        const finish = () => {
          if (done) return
          done = true
          clearTimeout(timer)
          resolve()
        }
        const timer = setTimeout(finish, 1500)
        timer.unref?.()
        if (!server.listening) {
          for (const sock of openSockets) { try { sock.destroy() } catch {} }
          openSockets.clear()
          finish()
          return
        }
        server.close(() => finish())
        try { server.closeIdleConnections?.() } catch {}
        try { server.closeAllConnections?.() } catch {}
        for (const sock of openSockets) { try { sock.destroy() } catch {} }
        openSockets.clear()
      })
    },
  }
}

export function classifyGatewayListenError(error, { port, platform = process.platform } = {}) {
  const code = typeof error?.code === 'string'
    ? error.code
    : (typeof error?.cause?.code === 'string' ? error.cause.code : '')
  const msg = typeof error?.message === 'string' ? error.message : ''
  if (code === 'EADDRINUSE' || /\bEADDRINUSE\b/.test(msg)) return 'GATEWAY_PORT_OCCUPIED'
  if (code === 'EACCES' || /\bEACCES\b/.test(msg)) {
    const numericPort = Number(port ?? error?.port ?? error?.cause?.port)
    if (platform === 'win32' && Number.isInteger(numericPort) && numericPort >= 1024) {
      return 'GATEWAY_PORT_RESERVED'
    }
    return 'GATEWAY_PORT_PERMISSION_DENIED'
  }
  if (code === 'EADDRNOTAVAIL' || code === 'EINVAL' || code === 'ENOTFOUND') return 'GATEWAY_HOST_INVALID'
  if (msg.startsWith('GATEWAY_TLS_')) return msg
  return 'GATEWAY_LISTEN_FAILED'
}

/**
 * Live-reconfigurable controller for the optional standard official-protocol
 * multi-host gateway. Allows toggling or changing bind host/port/TLS/Tailscale
 * settings without restarting DSH.
 */
export function createStandardGatewayController(ctx, hub, options = {}) {
  const upstreamOrigin = options.upstreamOrigin
    ?? (ctx?.webServer?.port ? `http://127.0.0.1:${ctx.webServer.port}` : undefined)
  const envOverride = resolveStandardGatewayConfig(undefined)
  const seed = resolveStandardGatewayConfig(options.standardGateway)

  let desired = {
    enabled: seed?.enabled === true,
    host: seed?.host ?? DEFAULT_STANDARD_GATEWAY_HOST,
    port: seed?.port ?? DEFAULT_STANDARD_GATEWAY_PORT,
    tagRemoteWorkspaces: seed?.tagRemoteWorkspaces !== false,
    tlsCertFile: seed?.tlsCertFile ?? '',
    tlsKeyFile: seed?.tlsKeyFile ?? '',
    requireTailscale: seed?.requireTailscale === true,
    allowedNodes: seed?.allowedNodes ?? [],
    authFile: seed?.authFile ?? '',
  }
  let state = 'stopped'
  let boundHost = null
  let boundPort = null
  let lastError = null
  let active = null
  let disposed = false
  let pendingOp = Promise.resolve()
  const deviceListeners = new Set()
  const emitDevicesChanged = () => {
    for (const listener of [...deviceListeners]) {
      try { listener() } catch {}
    }
  }

  const snapshot = () => ({
    enabled: desired.enabled,
    host: desired.host,
    port: desired.port,
    protocol: (desired.tlsCertFile && desired.tlsKeyFile) ? 'https' : 'http',
    transport: active?.transport ?? (typeof options.officialWebServerTransport === 'function' ? 'official-webserver' : 'node-http'),
    tagRemoteWorkspaces: desired.tagRemoteWorkspaces,
    tlsCertFile: desired.tlsCertFile || undefined,
    tlsKeyFile: desired.tlsKeyFile || undefined,
    requireTailscale: desired.requireTailscale,
    allowedNodes: desired.allowedNodes,
    authFile: desired.authFile || undefined,
    defaultPort: DEFAULT_STANDARD_GATEWAY_PORT,
    state,
    boundHost,
    boundPort,
    lastError,
    envManaged: envOverride !== undefined,
  })

  async function stopActive() {
    const prev = active
    active = null
    boundHost = null
    boundPort = null
    if (prev) {
      try { await prev.close() } catch {}
    }
    state = 'stopped'
  }

  async function applyInternal(next, { allowZeroPort = false, forceRebind = false, preserveDesiredOnFailure = false } = {}) {
    if (disposed) throw new Error('GATEWAY_UNAVAILABLE')
    const enabled = next?.enabled === true
    const host = validateStandardGatewayHost(next?.host ?? desired.host ?? DEFAULT_STANDARD_GATEWAY_HOST)
    const port = validateStandardGatewayPort(next?.port ?? desired.port ?? DEFAULT_STANDARD_GATEWAY_PORT, { allowZero: allowZeroPort })
    const tagRemoteWorkspaces = next?.tagRemoteWorkspaces !== false
    const tlsCertFile = next?.tlsCertFile !== undefined ? normalizeOptionalPath(next.tlsCertFile) : desired.tlsCertFile
    const tlsKeyFile = next?.tlsKeyFile !== undefined ? normalizeOptionalPath(next.tlsKeyFile) : desired.tlsKeyFile
    const requireTailscale = next?.requireTailscale !== undefined ? next.requireTailscale === true : desired.requireTailscale
    const allowedNodes = next?.allowedNodes !== undefined ? normalizeAllowedNodes(next.allowedNodes) : desired.allowedNodes
    const authFile = next?.authFile !== undefined ? normalizeOptionalPath(next.authFile) : desired.authFile

    try { active?.authStore?.clearPairingCodes?.() } catch {}

    if (!enabled) {
      await stopActive()
      desired = { enabled: false, host, port, tagRemoteWorkspaces, tlsCertFile, tlsKeyFile, requireTailscale, allowedNodes, authFile }
      lastError = null
      return snapshot()
    }
    if (!upstreamOrigin) throw new Error('GATEWAY_UNAVAILABLE')

    const sameRunning = !forceRebind && active && state === 'listening'
      && desired.enabled === true
      && desired.host === host
      && desired.port === port
      && desired.tagRemoteWorkspaces === tagRemoteWorkspaces
      && desired.tlsCertFile === tlsCertFile
      && desired.tlsKeyFile === tlsKeyFile
      && desired.requireTailscale === requireTailscale
      && JSON.stringify(desired.allowedNodes) === JSON.stringify(allowedNodes)
      && desired.authFile === authFile
    if (sameRunning) return snapshot()

    const previous = active
    const previousState = { ...desired, state, boundHost, boundPort }
    const samePortRebind = previous && previousState.boundPort === port && previousState.boundHost === host
    if (samePortRebind) {
      await stopActive()
    }

    state = 'starting'
    lastError = null
    let candidate
    try {
      candidate = createStandardGateway({
        hub,
        perHost: options.perHost,
        upstreamOrigin,
        authorizeRequest: ctx.authorizeRequest,
        handleBffRequest: options.handleBffRequest,
        allowlist: options.allowlist,
        fileProxyHandler: options.fileProxyHandler,
        isCompositeId: options.isCompositeId,
        decodeCompositeId: options.decodeCompositeId,
        host,
        port,
        tagRemoteWorkspaces,
        tlsCertFile,
        tlsKeyFile,
        requireTailscale,
        allowedNodes,
        authFile,
        whoIsOptions: options.whoIsOptions,
        getBootstrapToken: options.getBootstrapToken,
        getLocalRuntimeVersion: options.getLocalRuntimeVersion
          ?? (() => options.perHost?.get?.('local')?.upstreamVersion ?? ctx?.runtimeInterface?.upstreamVersion ?? ''),
        onRestartLocal: options.onRestartLocal,
        isRestartAvailable: options.isRestartAvailable,
        bffOptions: options.bffOptions,
        streamOptions: options.streamOptions,
        officialWebServerTransport: options.officialWebServerTransport,
        onDevicesChanged: emitDevicesChanged,
      })
      const addr = await candidate.listen()
      if (disposed) {
        await candidate.close()
        return snapshot()
      }
      if (!samePortRebind && previous) {
        try { await previous.close() } catch {}
      }
      active = candidate
      desired = { enabled: true, host, port, tagRemoteWorkspaces, tlsCertFile, tlsKeyFile, requireTailscale, allowedNodes, authFile }
      boundHost = typeof addr === 'object' && addr ? addr.address : host
      boundPort = typeof addr === 'object' && addr ? addr.port : port
      state = 'listening'
      lastError = null
      emitDevicesChanged()
      return snapshot()
    } catch (error) {
      try { await candidate?.close() } catch {}
      const code = classifyGatewayListenError(error, { port })
      if (!samePortRebind && previous) {
        active = previous
        state = previousState.state
        boundHost = previousState.boundHost
        boundPort = previousState.boundPort
      } else {
        active = null
        state = 'error'
        boundHost = null
        boundPort = null
        if (preserveDesiredOnFailure) {
          desired = { enabled: true, host, port, tagRemoteWorkspaces, tlsCertFile, tlsKeyFile, requireTailscale, allowedNodes, authFile }
        }
      }
      lastError = code
      throw new Error(code)
    }
  }

  function enqueue(fn) {
    const run = pendingOp.then(fn, fn)
    pendingOp = run.catch(() => {})
    return run
  }

  let initialReady = Promise.resolve(snapshot())
  if (desired.enabled) {
    initialReady = enqueue(() => applyInternal(desired, { allowZeroPort: desired.port === 0, preserveDesiredOnFailure: true })).catch(error => {
      console.warn(`[dsh-remote-hosts] standard-gateway listen failed on ${desired.host}:${desired.port}: ${error?.message ?? error}`)
      return snapshot()
    })
  }

  return {
    snapshot,
    ready: initialReady,
    getActiveGateway() { return active },
    getAuthStore() { return active?.authStore ?? null },
    status() { return snapshot() },
    onDevicesChanged(listener) {
      if (typeof listener !== 'function') return () => {}
      deviceListeners.add(listener)
      return () => { deviceListeners.delete(listener) }
    },
    createPairingCode(opts) {
      if (!active?.authStore) throw new Error('GATEWAY_UNAVAILABLE')
      return active.authStore.createPairingCode(opts)
    },
    clearPairingCodes() {
      return active?.authStore?.clearPairingCodes?.() ?? 0
    },
    applyConfig(next, opts) {
      return enqueue(() => applyInternal(next, opts))
    },
    dispose() {
      disposed = true
      return enqueue(() => stopActive())
    },
  }
}

export function registerStandardGateway(ctx, hub, options = {}) {
  const config = resolveStandardGatewayConfig(options.standardGateway)
  if (!config) return undefined
  const controller = createStandardGatewayController(ctx, hub, { ...options, standardGateway: config })
  return {
    controller,
    ready: controller.ready,
    dispose() { void controller.dispose() },
  }
}
