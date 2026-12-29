// Public change history: docs/PUBLIC-CHANGES.md
import { randomUUID } from 'node:crypto'
import https from 'node:https'
import { Readable } from 'node:stream'
// Public change history: docs/PUBLIC-CHANGES.md
import { classifyStreamFailure, markStreamFailure, sanitizeTransportDiagnostic } from './stream-failure.js'
// Public change history: docs/PUBLIC-CHANGES.md
const sidebarFileRoutes = new Set(['session.cwd', 'fs.tree', 'fs.search', 'fs.read', 'fs.write'].map(method => '/sidebar/api/' + method))
export const sessionAccountPath = '/api/subscriptions-auth.sessionAccount'
export const editTurnMethods = Object.freeze({
  '/dsh-edit-turn/state': 'GET',
  '/dsh-edit-turn/reply': 'GET',
  '/dsh-edit-turn/apply': 'POST',
})
export const sessionRewindMethods = Object.freeze({
  '/api/session-rewind.plan': 'POST',
  '/api/session-rewind.restore': 'POST',
  '/api/session-rewind.candidates': 'POST',
  '/api/session-rewind.inplace': 'POST',
  '/api/session-rewind.cuts': 'POST',
  '/api/session-rewind.diagnose': 'POST',
  '/api/session-rewind.tail': 'POST',
  '/api/session-rewind.surface': 'POST',
  '/api/session-rewind.selfcheck': 'POST',
})
export const panoramaMethods = Object.freeze({
  '/api-panorama/workspaces': 'GET',
  '/api-panorama/overview': 'POST',
  '/api-panorama/refresh': 'POST',
  '/api-panorama/settings': 'POST',
  '/api-panorama/accept': 'POST',
  '/api-panorama/task/upsert': 'POST',
  '/api-panorama/task/delete': 'POST',
  '/api-panorama/diagnosis/findings': 'POST',
  '/api-panorama/diagnosis/task-pack': 'POST',
  '/api-panorama/memory/search': 'POST',
  '/api-panorama/memory/raw': 'POST',
})

const MUX_MAX_PAYLOAD = 32 * 1024 * 1024
const FINITE_STREAM_ENDPOINTS = new Set([
  'job/follow',
  'userQuestions/attachWait',
  'userQuestions/watchTimeout',
  'session/searchStream',
])

function directHttpsFetch(inputUrl, init, connectIp, servername) {
  const url = inputUrl instanceof URL ? inputUrl : new URL(inputUrl)
  const method = init?.method ?? 'GET'
  const rawHeaders = new Headers(init?.headers ?? {})
  const headers = {}
  for (const [k, v] of rawHeaders) headers[k] = v
  headers.host = url.host
  const signal = init?.signal
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason ?? new Error('Aborted')); return }
    const req = https.request({
      host: connectIp,
      port: Number(url.port) || 443,
      servername,
      method,
      path: url.pathname + url.search,
      headers,
    }, res => {
      cleanup()
      const h = new Headers()
      for (const [k, v] of Object.entries(res.headers)) {
        if (v === undefined) continue
        if (Array.isArray(v)) { for (const item of v) h.append(k, item) }
        else h.set(k, v)
      }
      const noBody = res.statusCode === 204 || res.statusCode === 304 || method === 'HEAD'
      const body = noBody ? null : Readable.toWeb(res)
      if (noBody) res.resume()
      resolve(new Response(body, { status: res.statusCode ?? 502, statusText: res.statusMessage ?? '', headers: h }))
    })
    const onAbort = () => {
      cleanup()
      req.destroy(signal.reason ?? new Error('Aborted'))
      reject(signal.reason ?? new Error('Aborted'))
    }
    const cleanup = () => { signal?.removeEventListener('abort', onAbort) }
    signal?.addEventListener('abort', onAbort, { once: true })
    req.on('error', err => { cleanup(); reject(err) })
    const body = init?.body
    if (body == null) {
      req.end()
    } else if (typeof body === 'string' || Buffer.isBuffer(body) || body instanceof Uint8Array) {
      req.end(body)
    } else if (typeof body.pipe === 'function') {
      body.pipe(req)
    } else if (typeof body.getReader === 'function') {
      Readable.fromWeb(body).pipe(req)
    } else {
      req.end(String(body))
    }
  })
}

/** Official, in-memory authenticated carrier (loopback HTTP or optional HTTPS peer gateway); no token logging or RPC replay. */
export async function createCarrier(origin, authenticatedUrl, WebSocket, signal, { diagnostics, hostId, entryId = randomUUID(), allowHttps = false, bearerToken = '', extraHeaders = {}, connectIp = '' } = {}) {
  const base = new URL(origin)
  const validLoopbackHttp = base.protocol === 'http:' && base.hostname === '127.0.0.1' && Boolean(base.port)
  const validHttps = allowHttps && base.protocol === 'https:' && Boolean(base.hostname)
  if (!validLoopbackHttp && !validHttps) throw new Error('CARRIER_ORIGIN_INVALID')
  const useDirectIp = validHttps && typeof connectIp === 'string' && connectIp.trim().length > 0
  const directIp = useDirectIp ? connectIp.trim() : ''
  const doFetch = (targetUrl, init) => useDirectIp ? directHttpsFetch(targetUrl, init, directIp, base.hostname) : fetch(targetUrl, init)
  const staticHeaders = {}
  if (extraHeaders && typeof extraHeaders === 'object') {
    for (const [k, v] of Object.entries(extraHeaders)) {
      if (typeof v === 'string' && v.length > 0) staticHeaders[k] = v
    }
  }
  let exchange
  if (typeof bearerToken === 'string' && bearerToken.length > 0) {
    exchange = await doFetch(new URL('/_gateway/session', base), {
      method: 'POST',
      redirect: 'manual',
      headers: { ...staticHeaders, Authorization: `Bearer ${bearerToken}` },
      signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
    })
  } else {
    const entry = new URL(authenticatedUrl)
    if (entry.origin !== base.origin || entry.pathname !== '/' || !entry.searchParams.get('token')) throw new Error('CARRIER_AUTH_INVALID')
    exchange = await doFetch(entry, { redirect: 'manual', headers: staticHeaders, signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]) })
  }
  const cookie = exchange.headers.getSetCookie().map(value => value.split(';', 1)[0]).join('; ')
  await exchange.body?.cancel()
  if (exchange.status !== 303 || !['/', './'].includes(exchange.headers.get('location')) || !cookie) throw new Error('CARRIER_AUTH_FAILED')
  const recorded = new Set()
  let firstErrorRead
  const trace = (operation, endpoint, readId, metadata = {}) => {
    const unexpectedEof = operation === 'ws-close' && metadata.closeSource === 'socket-eof' && metadata.cancelSource === 'none'
    const key = unexpectedEof ? 'ws-first-eof' : operation === 'ws-close' && readId === firstErrorRead ? 'ws-error-close' : operation
    if (recorded.has(key)) return
    recorded.add(key)
    if (key === 'ws-error-close' || key === 'ws-first-eof') recorded.add('ws-close')
    if (operation === 'ws-error') firstErrorRead = readId
    try { diagnostics?.record({ phase: operation === 'ws-error' ? 'carrier_error' : 'carrier_close',
      endpoint, hostId, entryId, readId, operation, ...metadata }) } catch { /* existing journal is best effort */ }
  }

  // Share ONE multiplexed /api/remote.mux WebSocket per carrier lifetime so opening
  // additional streams (session/follow, workspace/follow, session/control, $events)
  // takes 0 RTT instead of dialing a brand new TCP + SSH channel + WS Upgrade each time.
  const muxUrl = new URL('/api/remote.mux', base).href.replace(/^http(s?):/, 'ws$1:')
  let sharedMux

  function closeSharedMux(reason = 'carrier-abort') {
    const active = sharedMux
    sharedMux = undefined
    if (!active) return
    active.stopTransportProgress()
    active.closed = true
    for (const stream of active.streams.values()) {
      stream.ended = true
      stream.endSource ??= reason
      stream.notify()
    }
    active.streams.clear()
    try { active.socket.terminate() } catch { /* ignore */ }
  }

  const onCarrierAbort = () => closeSharedMux('entry-abort')
  signal.addEventListener('abort', onCarrierAbort, { once: true })

  function ensureSharedMux() {
    if (sharedMux && !sharedMux.closed && (sharedMux.socket.readyState === WebSocket.OPEN || sharedMux.socket.readyState === WebSocket.CONNECTING)) {
      return sharedMux
    }
    const wsOptions = {
      headers: { ...staticHeaders, Cookie: cookie },
      maxPayload: MUX_MAX_PAYLOAD,
      ...(useDirectIp ? {
        servername: base.hostname,
        lookup: (_host, opts, cb) => {
          const family = directIp.includes(':') ? 6 : 4
          if (typeof opts === 'function') { opts(null, directIp, family); return }
          if (opts?.all) cb(null, [{ address: directIp, family }])
          else cb(null, directIp, family)
        },
      } : {}),
    }
    const socket = new WebSocket(muxUrl, wsOptions)
    const streams = new Map()
    const pendingOpens = []
    let transport
    let lastProgressPong = -Infinity
    const stopTransportProgress = () => {
      transport?.removeListener('data', onTransportProgress)
      transport = undefined
    }
    const onTransportProgress = bytes => {
      if (!bytes.length || mux.closed || signal.aborted || socket.readyState !== WebSocket.OPEN) return
      const now = performance.now()
      if (now - lastProgressPong < 1000) return
      lastProgressPong = now
      socket.pong()
    }
    const watchTransportProgress = response => {
      if (mux.closed || signal.aborted) return
      transport = response.socket
      transport.on('data', onTransportProgress)
    }
    const mux = {
      socket,
      streams,
      pendingOpens,
      closed: false,
      stopTransportProgress,
      sendFrame(frame) {
        if (mux.closed) return
        const payload = JSON.stringify(frame)
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(payload)
        } else if (socket.readyState === WebSocket.CONNECTING) {
          pendingOpens.push(payload)
        }
      },
    }
    sharedMux = mux
    socket.once('upgrade', watchTransportProgress)
    socket.on('open', () => {
      if (mux.closed) return
      while (pendingOpens.length > 0 && socket.readyState === WebSocket.OPEN) {
        socket.send(pendingOpens.shift())
      }
    })
    socket.on('message', raw => {
      let frame
      try {
        frame = JSON.parse(raw.toString())
      } catch {
        for (const stream of [...streams.values()]) {
          stream.failure = new Error('CARRIER_STREAM_INVALID')
          stream.ended = true
          stream.notify()
        }
        closeSharedMux('invalid-frame')
        return
      }
      const stream = streams.get(frame.streamId)
      if (!stream) return
      try {
        if (frame.type === 'item') {
          stream.receivedItem = true
          stream.queuedBytes += raw.length
          if (stream.queuedBytes > stream.maxReadBytes) throw new Error('overflow')
          stream.queue.push({ value: frame.value, bytes: raw.length })
        } else if (frame.type === 'end') {
          stream.ended = true
          stream.normalEnd = true
          stream.endSource = 'protocol-end'
          streams.delete(stream.streamId)
          trace('ws-end', stream.endpoint, stream.streamId, { closeSource: stream.endSource, cancelSource: stream.cancellation() })
        } else if (frame.type === 'error') {
          stream.ended = true
          stream.endSource = 'protocol-error'
          stream.failure = Object.assign(new Error(frame.error?.message ?? 'CARRIER_STREAM_ERROR'), { code: frame.error?.code, details: frame.error?.details })
          streams.delete(stream.streamId)
        } else {
          throw new Error('CARRIER_STREAM_INVALID')
        }
      } catch {
        stream.failure = new Error('CARRIER_STREAM_INVALID')
        stream.ended = true
        streams.delete(stream.streamId)
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'cancel', streamId: stream.streamId }))
      }
      stream.notify()
    })
    socket.on('error', error => {
      const status = Number(/^Unexpected server response: (\d{3})$/.exec(error?.message ?? '')?.[1]) || undefined
      const anyReceived = [...streams.values()].some(s => s.receivedItem)
      const stage = anyReceived ? 'live' : 'bootstrap'
      const transportFailure = classifyStreamFailure(error, { source: 'carrier', stage })
      const reason = status === 401 || status === 403 ? 'unauthorized' : transportFailure.reason === 'unknown' ? 'transport-disconnected' : transportFailure.reason
      const classification = classifyStreamFailure({ source: 'carrier', reason }, { stage })
      const code = { unauthorized: 'runtime-interface/unauthorized', 'resource-limit': 'runtime-interface/buffer-limit', 'invalid-frame': 'runtime-interface/invalid-frame' }[reason] ?? 'transport/disconnected'
      const failure = markStreamFailure(Object.assign(new Error(reason === 'unauthorized' ? 'CARRIER_STREAM_UNAUTHORIZED' : 'CARRIER_STREAM_DISCONNECTED'), { code, ...(status === undefined ? {} : { httpStatus: status }) }), classification)
      mux.closed = true
      if (sharedMux === mux) sharedMux = undefined
      stopTransportProgress()
      for (const stream of [...streams.values()]) {
        stream.failure = failure
        stream.ended = true
        stream.endSource = 'socket-error'
        trace('ws-error', stream.endpoint, stream.streamId, { ...sanitizeTransportDiagnostic({ errorCode: error?.code, httpStatus: status }),
          source: 'carrier', reason, stage: stream.receivedItem ? 'live' : 'bootstrap', cancelSource: stream.cancellation() })
        stream.notify()
      }
      streams.clear()
    })
    socket.on('close', closeCode => {
      mux.closed = true
      if (sharedMux === mux) sharedMux = undefined
      stopTransportProgress()
      for (const stream of [...streams.values()]) {
        stream.ended = true
        trace('ws-close', stream.endpoint, stream.streamId, { closeCode, cancelSource: stream.cancellation(), closeSource: stream.endSource ?? (stream.requestSignal.aborted ? 'caller-abort' : signal.aborted ? 'entry-abort' : 'socket-eof') })
        stream.notify()
      }
      streams.clear()
    })
    return mux
  }

  const carrier = {
    async raw(path, init = {}) {
      const url = new URL(path, base)
      const sidebarJson = sidebarFileRoutes.has(url.pathname)
      const sidebarUpload = url.pathname === '/sidebar/upload'
      const sidebarFile = url.pathname === '/sidebar/file'
// Public change history: docs/PUBLIC-CHANGES.md
      const officialFileUpload = url.pathname === '/api/session/uploadFileBinary'
      const workspaceFileBytes = url.pathname === '/api/workspaceFiles/readBytes' || url.pathname === '/api/officeToPdf/render' || url.pathname === '/api/officeKit/render'
      const editMethod = url.pathname === sessionAccountPath || url.pathname === '/remote-hosts/restart' || url.pathname === '/remote-hosts/createPairingQr' ? 'POST' : (editTurnMethods[url.pathname] ?? sessionRewindMethods[url.pathname] ?? panoramaMethods[url.pathname])
      if (url.origin !== base.origin || (!sidebarJson && !sidebarUpload && !sidebarFile && !officialFileUpload && !workspaceFileBytes && !editMethod && url.pathname !== '/api/upload' && !['/api/upload/v2/', '/api/file-browser/v1/'].some(prefix => url.pathname.startsWith(prefix)))) throw new Error('CARRIER_ROUTE_INVALID')
      const method = init.method ?? 'GET'
      if (editMethod && method !== editMethod) throw new Error('CARRIER_METHOD_INVALID')
      if (!['GET', 'HEAD', 'POST', 'PATCH', 'DELETE'].includes(method)) throw new Error('CARRIER_METHOD_INVALID')
      if ((officialFileUpload || workspaceFileBytes) && method !== 'POST') throw new Error('CARRIER_METHOD_INVALID')
      if (workspaceFileBytes && new Headers(init.headers).get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') throw new Error('CARRIER_CONTENT_TYPE_INVALID')
      if (officialFileUpload) {
        const contentType = new Headers(init.headers).get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
        if (contentType !== 'application/octet-stream') throw new Error('CARRIER_CONTENT_TYPE_INVALID')
      }
      if (((sidebarJson || sidebarUpload) && method !== 'POST') || (sidebarFile && method !== 'GET')) throw new Error('CARRIER_METHOD_INVALID')
      const headers = new Headers()
      for (const [key, value] of new Headers(init.headers)) {
        if (['content-type', 'content-length', 'x-session-id', 'x-file-name', 'x-file-relpath', 'x-file-path', 'range', 'if-range', 'accept', 'upload-offset', 'x-upload-offset', 'upload-length', 'x-upload-length', 'chunk-length', 'x-chunk-length', 'upload-checksum', 'x-chunk-sha256', 'chunk-sha256', 'x-file-sha256', 'file-sha256'].includes(key)) headers.set(key, value)
      }
      for (const [k, v] of Object.entries(staticHeaders)) headers.set(k, v)
      headers.set('Cookie', cookie)
      return doFetch(url, {
        method, headers, body: init.body, redirect: 'error',
        ...(init.body == null ? {} : { duplex: 'half' }),
        signal: AbortSignal.any([signal, init.signal ?? signal]),
      })
    },
    async call(endpoint, payload, requestSignal = signal) {
      if (endpoint !== 'host.describe' && !/^[a-zA-Z$][a-zA-Z0-9$/]*$/.test(endpoint)) throw new Error('CARRIER_ROUTE_INVALID')
      const rpcId = randomUUID()
      const response = await doFetch(new URL(`/api/${endpoint}`, base), {
        method: 'POST', redirect: 'error', headers: { ...staticHeaders, 'Content-Type': 'application/json', Cookie: cookie },
// Public change history: docs/PUBLIC-CHANGES.md
        signal: AbortSignal.any([signal, requestSignal, AbortSignal.timeout(endpoint === 'session/list' ? 60000 : 15000)]),
        body: JSON.stringify({ type: 'client-request', rpcId, method: endpoint, payload }),
      })
      if (!response.ok) { await response.body?.cancel(); throw new Error(`CARRIER_RESULT_HTTP_${response.status}`) }
      const reply = await response.json()
      if (reply.type !== 'server-response' || reply.rpcId !== rpcId || typeof reply.result?.ok !== 'boolean') throw new Error('CARRIER_RESULT_INVALID')
      return reply.result
    },
    async result(payload) {
      if ((await carrier.call('$events/result', { args: payload })).ok !== true) throw new Error('CARRIER_RESULT_REJECTED')
    },
    async *open(endpoint, payload, requestSignal = signal) {
      if (!/^[a-zA-Z$][a-zA-Z0-9$/]*$/.test(endpoint)) throw new Error('CARRIER_ROUTE_INVALID')
      const streamSignal = AbortSignal.any([signal, requestSignal])
      const throwIfStopped = () => {
        requestSignal.throwIfAborted()
        if (signal.aborted) throw new Error('CARRIER_DISCONNECTED')
      }
      throwIfStopped()
      const streamId = randomUUID()
      const maxReadBytes = endpoint === 'session/follow' ? 32 * 1024 * 1024 : 16 * 1024 * 1024
      const cancellation = () => requestSignal.aborted ? 'caller' : signal.aborted ? 'entry' : 'none'
      const mux = ensureSharedMux()
      let wake
      let head = 0
      const stream = {
        streamId,
        endpoint,
        requestSignal,
        maxReadBytes,
        cancellation,
        queue: [],
        queuedBytes: 0,
        ended: false,
        normalEnd: false,
        failure: undefined,
        endSource: undefined,
        receivedItem: false,
        notify() { wake?.(); wake = undefined },
      }
      mux.streams.set(streamId, stream)
      const abort = () => {
        stream.ended = true
        mux.streams.delete(streamId)
        trace('ws-cancel', endpoint, streamId, { cancelSource: cancellation(), closeSource: requestSignal.aborted ? 'caller-abort' : 'entry-abort' })
        if (!mux.closed && mux.socket.readyState === WebSocket.OPEN) {
          mux.socket.send(JSON.stringify({ type: 'cancel', streamId }))
        }
        stream.notify()
      }
      streamSignal.addEventListener('abort', abort, { once: true })
      mux.sendFrame({ type: 'open', streamId, endpoint, payload })
      try {
        while (true) {
          throwIfStopped()
          if (stream.failure) throw stream.failure
          if (head < stream.queue.length) {
            const item = stream.queue[head++]
            stream.queuedBytes -= item.bytes
            if (head >= 64 && head * 2 >= stream.queue.length) {
              stream.queue.splice(0, head)
              head = 0
            } else if (head === stream.queue.length) {
              stream.queue.length = 0
              head = 0
            }
            yield item.value
            continue
          }
          if (stream.ended) {
            if (stream.normalEnd && FINITE_STREAM_ENDPOINTS.has(endpoint)) return
            throw new Error('CARRIER_STREAM_ENDED')
          }
          await new Promise(resolve => { wake = resolve })
        }
      } finally {
        streamSignal.removeEventListener('abort', abort)
        mux.streams.delete(streamId)
        if (!stream.ended) {
          stream.endSource = 'reader-return'
          trace('ws-cancel', endpoint, streamId, { closeSource: stream.endSource, cancelSource: cancellation() })
        }
        if (!mux.closed && mux.socket.readyState === WebSocket.OPEN) {
          mux.socket.send(JSON.stringify({ type: 'cancel', streamId }))
        }
      }
    },
  }
  carrier.events = () => carrier.open('$events', { args: {} })
  return carrier
}
