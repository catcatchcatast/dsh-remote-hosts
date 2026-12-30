// Public change history: docs/PUBLIC-CHANGES.md
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { WebSocket, WebSocketServer } from 'ws'
import {
  BrowserHostHub,
  HOST_RPC_ALLOWLIST,
  handleBffRequest,
  createStandardGateway,
  createStandardGatewayController,
  resolveStandardGatewayConfig,
  classifyGatewayListenError,
  isNonRelativeWorkspacePath,
  resolveRelativeWorkspacePath,
  MAX_LOCAL_ADAPT_JSON_BYTES,
  DEFAULT_STANDARD_GATEWAY_HOST,
  DEFAULT_STANDARD_GATEWAY_PORT,
  encodeCompositeId,
  decodeCompositeId,
  isCompositeId,
  encodeSyntheticEventId,
  decodeSyntheticEventId,
  resolveSessionHostIdentity,
} from '../packages/browser-host-hub-rc1/src/index.js'
import { createDispatcher } from '../packages/remote-hosts/lib/modules/remote-hosts-settings-rc1/dispatch.js'
import { publicErrorCode } from '../packages/remote-hosts/lib/modules/remote-hosts-settings-rc1/public.js'
import { loadUiState } from '../packages/remote-hosts/lib/modules/remote-hosts-settings-rc1/store.js'
import { writeFileSync } from 'node:fs'
import { sessionModelHost } from '../packages/runtime-interface/src/client/model-catalog.js'
import { hasRemoteIdentity, workspaceHostSelector, sessionHostSelector } from '../packages/runtime-interface/src/client/workspace-host-labels.js'

const VALID_COOKIE = 'dsh_session=gateway-test-cookie'
const VALID_TOKEN = 'launch-token-123'

function startMockUpstream() {
  const receivedCalls = []
  const receivedDuplex = []
  const wss = new WebSocketServer({ noServer: true })
  wss.on('connection', ws => {
    ws.on('message', raw => {
      const msg = JSON.parse(raw.toString())
      receivedDuplex.push(msg)
      if (msg.type === 'open' && msg.endpoint === 'terminal/attach') {
        ws.send(JSON.stringify({ type: 'item', streamId: msg.streamId, value: { type: 'snapshot', screen: 'ready$ ' } }))
      } else if (msg.type === 'item') {
        ws.send(JSON.stringify({ type: 'item', streamId: msg.streamId, value: { type: 'output', data: `echo:${msg.value.input}` } }))
      } else if (msg.type === 'end' || msg.type === 'cancel') {
        ws.send(JSON.stringify({ type: 'end', streamId: msg.streamId }))
      }
    })
  })
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    if (req.method === 'GET' && url.pathname === '/' && url.searchParams.get('token') === VALID_TOKEN) {
      res.writeHead(303, { Location: '/', 'Set-Cookie': `${VALID_COOKIE}; HttpOnly; Path=/` })
      res.end()
      return
    }
    if (req.headers.cookie !== VALID_COOKIE) {
      res.writeHead(401)
      res.end('unauthorized')
      return
    }
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const bodyText = Buffer.concat(chunks).toString('utf8')
    receivedCalls.push({ method: req.method, path: url.pathname, query: url.search, body: bodyText })
    if (url.pathname === '/api/subscriptions-auth.status') {
      const envelope = JSON.parse(bodyText)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ type: 'server-response', rpcId: envelope.rpcId, result: { ok: true, value: { providers: ['codex', 'antigravity'] } } }))
      return
    }
    if (url.pathname === '/api/upstream/ping') {
      const envelope = JSON.parse(bodyText)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ type: 'server-response', rpcId: envelope.rpcId, result: { ok: true, value: { upstreamOnly: true } } }))
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: true, proxied: url.pathname }))
  })
  server.on('upgrade', (req, socket, head) => {
    if (req.headers.cookie !== VALID_COOKIE) {
      socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n')
      return
    }
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req))
  })
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolve({
        port: addr.port,
        origin: `http://127.0.0.1:${addr.port}`,
        receivedCalls,
        receivedDuplex,
        async close() {
          for (const c of wss.clients) { try { c.terminate() } catch {} }
          wss.close()
          await new Promise(r => server.close(() => r()))
        },
      })
    })
  })
}

function makeCarrier(hostId, label, sessions, workspaces, promptLog) {
  return {
    label,
    getState: () => ({ phase: 'connected' }),
    upstreamVersion: '0.2.2-rc.5',
    async call(endpoint, payload) {
      if (endpoint === 'session/list') return { ok: true, value: { items: sessions } }
      if (endpoint === 'session/prompt') {
        promptLog.push({ hostId, payload })
        return { ok: true, value: { accepted: true, hostId } }
      }
      if (endpoint === 'host/describe') return { ok: true, value: { home: `/${hostId}` } }
      return { ok: true, value: {} }
    },
    async *open(endpoint, _payload, signal) {
      if (endpoint === 'workspace/follow') {
        yield { type: 'baseline', value: { items: workspaces, archivedSessionIds: [], pinnedSessionIds: [] } }
        await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
        return
      }
      if (endpoint === 'session/control') {
        yield { type: 'baseline', value: { queues: {}, jobs: {}, projections: {} } }
        await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
        return
      }
      if (endpoint === '$events') {
        yield { type: 'ready', clientId: `client-${hostId}`, host: { home: `/${hostId}` } }
        await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
      }
    },
  }
}

test('standard-gateway: config parsing defaults to disabled unless enabled/port is provided', () => {
  assert.equal(resolveStandardGatewayConfig(undefined, {}), undefined)
  assert.equal(resolveStandardGatewayConfig({ enabled: false, port: 3081 }, { DSH_STANDARD_GATEWAY_PORT: '3081' }), undefined)
  assert.deepEqual(resolveStandardGatewayConfig(undefined, { DSH_STANDARD_GATEWAY_PORT: '3081', DSH_STANDARD_GATEWAY_HOST: '0.0.0.0' }), {
    enabled: true,
    host: '0.0.0.0',
    port: 3081,
    tagRemoteWorkspaces: true,
  })
})

test('standard-gateway: official token auth, multi-host RPC routing, non-hub passthrough, and UUID /api/remote.mux + duplex terminal', async () => {
  const upstream = await startMockUpstream()
  const promptLog = []
  const remoteUploadLog = []
  const perHost = new Map([
    ['local', makeCarrier('local', 'Ubuntu', [
      { sessionId: 's-local-1', updatedAt: 1000, running: false, blank: false, cwd: '/home/u/app' },
    ], [
      { workspaceId: 'w-local-1', path: '/home/u/app', title: 'app', sessionIds: ['s-local-1'], createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z' },
    ], promptLog)],
    ['laptop', makeCarrier('laptop', 'Laptop', [
      { sessionId: 's-lap-1', updatedAt: 2000, running: false, blank: false, cwd: 'D:\\personal\\dsh' },
    ], [
      { workspaceId: 'w-lap-1', path: 'D:\\personal\\dsh', title: 'dsh', sessionIds: ['s-lap-1'], createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z' },
    ], promptLog)],
  ])
  const hub = new BrowserHostHub({ perHost, upstreamVersion: '0.2.2-rc.5' })
  const gateway = createStandardGateway({
    hub,
    perHost,
    upstreamOrigin: upstream.origin,
    authorizeRequest: req => (req.headers.cookie === VALID_COOKIE ? undefined : 401),
    handleBffRequest,
    allowlist: new Set(HOST_RPC_ALLOWLIST),
    fileProxyHandler: async (req, res) => {
      remoteUploadLog.push(req.url)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, routedRemote: true }))
    },
    isCompositeId,
    decodeCompositeId,
    host: '127.0.0.1',
    port: 0,
    tagRemoteWorkspaces: true,
  })
  const addr = await gateway.listen()
  const baseUrl = `http://127.0.0.1:${addr.port}`

  try {
    // 1. Official launch-token exchange -> 303 + Set-Cookie
    const authRes = await fetch(`${baseUrl}/?token=${VALID_TOKEN}`, { redirect: 'manual' })
    assert.equal(authRes.status, 303)
    const setCookie = authRes.headers.get('set-cookie') ?? ''
    assert.ok(setCookie.includes(VALID_COOKIE))
    const cookie = setCookie.split(';', 1)[0]

    // 2. Unauthenticated RPC is rejected with 401
    const unauth = await fetch(`${baseUrl}/api/session/list`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: 'r0', method: 'session/list', payload: { args: { _request: {} } } }),
    })
    assert.equal(unauth.status, 401)

    // 3. Authenticated official POST /api/session/list aggregates local + laptop
    const listRes = await fetch(`${baseUrl}/api/session/list`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ type: 'client-request', rpcId: 'r1', method: 'session/list', payload: { args: { _request: {} } } }),
    })
    assert.equal(listRes.status, 200)
    const listBody = await listRes.json()
    assert.equal(listBody.type, 'server-response')
    assert.equal(listBody.rpcId, 'r1')
    assert.equal(listBody.result.ok, true)
    const sessionIds = listBody.result.value.items.map(s => s.sessionId)
    const expectedLaptopId = encodeCompositeId('laptop', 's-lap-1')
    assert.ok(sessionIds.includes(expectedLaptopId), `missing laptop composite sessionId in ${JSON.stringify(sessionIds)}`)
    assert.equal(sessionIds.length, 2)

    // 4. Composite sessionId routes session/prompt straight to laptop carrier
    const promptRes = await fetch(`${baseUrl}/api/session/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        type: 'client-request',
        rpcId: 'r2',
        method: 'session/prompt',
        payload: { args: { request: { sessionId: expectedLaptopId, parts: [{ type: 'text', text: 'hello' }] } } },
      }),
    })
    const promptBody = await promptRes.json()
    assert.equal(promptBody.result.ok, true)
    assert.equal(promptLog.length, 1)
    assert.equal(promptLog[0].hostId, 'laptop')

    // 5. Non-allowlisted official RPC transparently proxies to upstream
    const subRes = await fetch(`${baseUrl}/api/subscriptions-auth.status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ type: 'client-request', rpcId: 'r3', method: 'subscriptions-auth.status', payload: { args: {} } }),
    })
    const subBody = await subRes.json()
    assert.deepEqual(subBody.result.value.providers, ['codex', 'antigravity'])

    // 6. Binary upload routes composite sessionId to fileProxyHandler, local sessionId to upstream
    const remoteUp = await fetch(`${baseUrl}/api/session/uploadFileBinary?sessionId=${encodeURIComponent(expectedLaptopId)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', Cookie: cookie },
      body: 'bytes',
    })
    assert.equal((await remoteUp.json()).routedRemote, true)
    assert.equal(remoteUploadLog.length, 1)

    const localUp = await fetch(`${baseUrl}/api/session/uploadFileBinary?sessionId=s-local-1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', Cookie: cookie },
      body: 'bytes',
    })
    assert.equal((await localUp.json()).proxied, '/api/session/uploadFileBinary')

    // 7. Native Android WS /api/remote.mux (no Origin header, UUID streamIds):
    //    simultaneously opens Hub workspace/follow (with [Laptop] title tag) + duplex terminal/attach passthrough!
    const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/api/remote.mux`, { headers: { Cookie: cookie } })
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })

    const wsFrames = []
    ws.on('message', raw => wsFrames.push(JSON.parse(raw.toString())))

    const wsStreamId = randomUUID()
    const termStreamId = randomUUID()
    ws.send(JSON.stringify({ type: 'open', streamId: wsStreamId, endpoint: 'workspace/follow', payload: { args: {} } }))
    ws.send(JSON.stringify({ type: 'open', streamId: termStreamId, endpoint: 'terminal/attach', payload: { args: { id: 't1' } } }))

    const waitFor = (pred, timeoutMs = 3000) => new Promise((resolve, reject) => {
      const start = Date.now()
      const tick = () => {
        const found = wsFrames.find(pred)
        if (found) { resolve(found); return }
        if (Date.now() - start > timeoutMs) { reject(new Error(`Timed out waiting for frame. Got: ${JSON.stringify(wsFrames)}`)); return }
        setTimeout(tick, 20)
      }
      tick()
    })

    const wsBaseline = await waitFor(f => f.streamId === wsStreamId && f.type === 'item' && f.value?.type === 'baseline')
    const titles = wsBaseline.value.value.items.map(w => w.title)
    assert.ok(titles.includes('app'), `local workspace title should stay untagged: ${JSON.stringify(titles)}`)
    assert.ok(titles.includes('[Laptop] dsh'), `remote workspace title should be tagged with [Laptop]: ${JSON.stringify(titles)}`)

    await waitFor(f => f.streamId === termStreamId && f.type === 'item' && f.value?.type === 'snapshot')
    // Send duplex uplink item + half-close end
    ws.send(JSON.stringify({ type: 'item', streamId: termStreamId, value: { input: 'ls\n' } }))
    const termEcho = await waitFor(f => f.streamId === termStreamId && f.type === 'item' && f.value?.type === 'output')
    assert.equal(termEcho.value.data, 'echo:ls\n')
    ws.send(JSON.stringify({ type: 'end', streamId: termStreamId }))
    await waitFor(f => f.streamId === termStreamId && f.type === 'end')

    ws.close()
  } finally {
    await gateway.close()
    await upstream.close()
  }
})

test('readable session IDs: local stays pure official ID, remote uses <id>__<host> (SESSION_ID_RE safe), @ and legacy rh1 still supported', async () => {
  const officialId = '01a10d4e-5960-79b2-979f-be99ddc8ad21'
  const PLUGIN_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
  // 1. Encoding format
  assert.equal(encodeCompositeId('local', officialId), officialId)
  assert.equal(encodeCompositeId('ubuntu', officialId), `${officialId}__ubuntu`)
  assert.equal(PLUGIN_SESSION_ID_RE.test(encodeCompositeId('ubuntu', officialId)), true)
  assert.equal(PLUGIN_SESSION_ID_RE.test(encodeCompositeId('ubuntu-dell', `session-${officialId}`)), true)
  assert.equal(isCompositeId(officialId), false)
  assert.equal(isCompositeId(`${officialId}__ubuntu`), true)
  assert.equal(isCompositeId(`${officialId}@ubuntu`), true)
  assert.equal(isCompositeId(`${officialId}@local`), true)
  assert.deepEqual(decodeCompositeId(`${officialId}__ubuntu`), { hostId: 'ubuntu', rawId: officialId })
  assert.deepEqual(decodeCompositeId(`${officialId}@ubuntu`), { hostId: 'ubuntu', rawId: officialId })
  assert.deepEqual(decodeCompositeId(`${officialId}@local`), { hostId: 'local', rawId: officialId })
  assert.deepEqual(resolveSessionHostIdentity(officialId), { hostId: 'local', rawId: officialId })
  assert.deepEqual(resolveSessionHostIdentity(`${officialId}__ubuntu`), { hostId: 'ubuntu', rawId: officialId })
  assert.deepEqual(resolveSessionHostIdentity(`${officialId}@ubuntu`), { hostId: 'ubuntu', rawId: officialId })

  // 2. Legacy rh1 backward compatibility
  const legacyLocal = `rh1.${Buffer.from('local').toString('base64url')}.${Buffer.from(officialId).toString('base64url')}`
  const legacyRemote = `rh1.${Buffer.from('ubuntu').toString('base64url')}.${Buffer.from(officialId).toString('base64url')}`
  assert.equal(isCompositeId(legacyLocal), true)
  assert.equal(isCompositeId(legacyRemote), true)
  assert.deepEqual(decodeCompositeId(legacyLocal), { hostId: 'local', rawId: officialId })
  assert.deepEqual(decodeCompositeId(legacyRemote), { hostId: 'ubuntu', rawId: officialId })

  // 3. Synthetic event IDs round-trip for both local & remote
  const localEv = encodeSyntheticEventId('local', 'client-1', 'ev-1')
  const remoteEv = encodeSyntheticEventId('ubuntu', 'client-2', 'ev-2')
  assert.deepEqual(decodeSyntheticEventId(localEv), { hostId: 'local', clientId: 'client-1', eventId: 'ev-1' })
  assert.deepEqual(decodeSyntheticEventId(remoteEv), { hostId: 'ubuntu', clientId: 'client-2', eventId: 'ev-2' })

  // 4. Client helpers (model-catalog + workspace-host-labels)
  assert.equal(sessionModelHost(officialId), 'local')
  assert.equal(sessionModelHost(`${officialId}__ubuntu`), 'ubuntu')
  assert.equal(sessionModelHost(`${officialId}@ubuntu`), 'ubuntu')
  assert.equal(sessionModelHost(legacyRemote), 'ubuntu')
  assert.equal(hasRemoteIdentity(officialId), false)
  assert.equal(hasRemoteIdentity(`${officialId}__local`), false)
  assert.equal(hasRemoteIdentity(`${officialId}@local`), false)
  assert.equal(hasRemoteIdentity(`${officialId}__ubuntu`), true)
  assert.equal(hasRemoteIdentity(`${officialId}@ubuntu`), true)
  assert.equal(hasRemoteIdentity(legacyRemote), true)
  assert.ok(workspaceHostSelector('ubuntu').includes('__ubuntu'))
  assert.ok(sessionHostSelector('ubuntu').includes('__ubuntu'))

  // 5. Hub routes official bare ID, @local, @ubuntu, and legacy rh1.* seamlessly
  const calls = []
  const mkCarrier = host => ({
    async call(method, payload) {
      calls.push({ host, method, sessionId: payload?.args?.request?.sessionId })
      return { ok: true, value: { ok: true } }
    },
    async *open() {},
  })
  const hub = new BrowserHostHub({ perHost: new Map([['local', mkCarrier('local')], ['ubuntu', mkCarrier('ubuntu')]]) })
  await hub.call('session/prompt', { args: { request: { sessionId: officialId } } })
  await hub.call('session/prompt', { args: { request: { sessionId: `${officialId}@local` } } })
  await hub.call('session/prompt', { args: { request: { sessionId: legacyLocal } } })
  await hub.call('session/prompt', { args: { request: { sessionId: `${officialId}@ubuntu` } } })
  await hub.call('session/prompt', { args: { request: { sessionId: legacyRemote } } })
  assert.deepEqual(calls, [
    { host: 'local', method: 'session/prompt', sessionId: officialId },
    { host: 'local', method: 'session/prompt', sessionId: officialId },
    { host: 'local', method: 'session/prompt', sessionId: officialId },
    { host: 'ubuntu', method: 'session/prompt', sessionId: officialId },
    { host: 'ubuntu', method: 'session/prompt', sessionId: officialId },
  ])
})

async function reserveFreePort() {
  const srv = net.createServer()
  await new Promise((resolve, reject) => { srv.once('error', reject); srv.listen(0, '127.0.0.1', resolve) })
  const { port } = srv.address()
  await new Promise(resolve => srv.close(resolve))
  return port
}

test('standard gateway default port 28942, hot rebind, port-occupied rollback, and settings UI persistence', async () => {
  assert.equal(DEFAULT_STANDARD_GATEWAY_HOST, '127.0.0.1')
  assert.equal(DEFAULT_STANDARD_GATEWAY_PORT, 28942)
  assert.equal(resolveStandardGatewayConfig({}, {}), undefined)
  assert.deepEqual(resolveStandardGatewayConfig({ enabled: true }, {}), { enabled: true, host: '127.0.0.1', port: 28942, tagRemoteWorkspaces: true })

  const upstream = await startMockUpstream()
  const perHost = new Map([
    ['local', { label: 'Local', async call() { return { ok: true, value: { items: [{ sessionId: 'local-1' }] } } }, async *open() {} }],
    ['ubuntu', { label: 'Ubuntu', async call() { return { ok: true, value: { items: [{ sessionId: 'remote-1' }] } } }, async *open() {} }],
  ])
  const hub = new BrowserHostHub({ perHost, selectedHost: 'local', browserVersion: '0.2.2-rc.5' })
  const webRuntime = {
    webServer: { port: upstream.port },
    authorizeRequest: req => (req?.headers?.cookie?.includes(VALID_COOKIE) ? undefined : 401),
  }
  const ctrl = createStandardGatewayController(webRuntime, hub, {
    upstreamOrigin: upstream.origin,
    perHost,
    handleBffRequest,
    allowlist: new Set(HOST_RPC_ALLOWLIST),
    isCompositeId,
    decodeCompositeId,
  })
  const dir = mkdtempSync(join(tmpdir(), 'dsh-gw-settings-'))
  const storeFile = join(dir, 'targets.json')
  const blocker = net.createServer()
  try {
    const portA = await reserveFreePort()
    const portB = await reserveFreePort()
    await new Promise((resolve, reject) => { blocker.once('error', reject); blocker.listen(0, '127.0.0.1', resolve) })
    const occupiedPort = blocker.address().port

    const controlStub = {
      snapshot: () => ({ local: { state: 'connected', lastError: null }, remotes: {} }),
      hydrate: async () => {},
    }
    const makeDispatch = () => createDispatcher({
      seedTargets: [],
      configFile: join(dir, 'ssh_config'),
      webPort: upstream.port,
      storeFile,
      readSshConfig: async () => '',
      verifyAlias: async () => {},
      helperReadable: () => false,
      control: controlStub,
      standardGatewayControl: () => ctrl,
    })

    const dispatch = makeDispatch()
    await dispatch.boot()
    const initial = await dispatch('status', {})
    assert.equal(initial.ok, true)
    assert.equal(initial.value.standardGateway.available, true)
    assert.equal(initial.value.standardGateway.enabled, false)
    assert.equal(initial.value.standardGateway.port, 28942)
    assert.equal(initial.value.standardGateway.state, 'stopped')

    // Invalid port & webPort conflict rejected cleanly
    assert.equal((await dispatch('updateStandardGateway', { enabled: true, port: 80 })).error.code, 'GATEWAY_PORT_INVALID')
    assert.equal((await dispatch('updateStandardGateway', { enabled: true, host: 'bad host!' })).error.code, 'GATEWAY_HOST_INVALID')
    assert.equal((await dispatch('updateStandardGateway', { enabled: true, port: upstream.port })).error.code, 'DUPLICATE_HOST_TARGET')

    // Enable live on portA and verify pure local ID + <id>@ubuntu over real HTTP!
    const enabledA = await dispatch('updateStandardGateway', { enabled: true, host: '127.0.0.1', port: portA, tagRemoteWorkspaces: true })
    assert.equal(enabledA.ok, true)
    assert.equal(enabledA.value.standardGateway.state, 'listening')
    assert.equal(enabledA.value.standardGateway.port, portA)
    const listRes = await fetch(`http://127.0.0.1:${portA}/api/session/list`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: VALID_COOKIE },
      body: JSON.stringify({ type: 'client-request', rpcId: 'g1', method: 'session/list', payload: { args: { _request: {} } } }),
    })
    const listBody = await listRes.json()
    assert.deepEqual(listBody.result.value.items.map(s => s.sessionId).sort(), ['local-1', 'remote-1__ubuntu'])

    // Attempting to rebind to an occupied port fails with GATEWAY_PORT_OCCUPIED AND preserves portA listener!
    const occupiedRes = await dispatch('updateStandardGateway', { enabled: true, host: '127.0.0.1', port: occupiedPort })
    assert.equal(occupiedRes.ok, false)
    assert.equal(occupiedRes.error.code, 'GATEWAY_PORT_OCCUPIED')
    assert.equal(ctrl.snapshot().state, 'listening')
    assert.equal(ctrl.snapshot().port, portA)

    // Hot rebind to portB: portB responds immediately and targets.json persists portB
    const enabledB = await dispatch('updateStandardGateway', { enabled: true, host: '127.0.0.1', port: portB, tagRemoteWorkspaces: false })
    assert.equal(enabledB.ok, true)
    assert.equal(enabledB.value.standardGateway.port, portB)
    assert.equal(enabledB.value.standardGateway.tagRemoteWorkspaces, false)
    const persisted = JSON.parse(readFileSync(storeFile, 'utf8'))
    assert.deepEqual(persisted.standardGateway, { enabled: true, host: '127.0.0.1', port: portB, tagRemoteWorkspaces: false })
    const probeB = await fetch(`http://127.0.0.1:${portB}/api/session/list`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: VALID_COOKIE },
      body: JSON.stringify({ type: 'client-request', rpcId: 'g2', method: 'session/list', payload: { args: { _request: {} } } }),
    })
    assert.equal(probeB.status, 200)

    // Stop listener and verify fresh dispatcher boot() auto-hydrates from persisted targets.json
    await ctrl.applyConfig({ enabled: false, host: '127.0.0.1', port: portB, tagRemoteWorkspaces: false })
    assert.equal(ctrl.snapshot().state, 'stopped')
    const rebooted = makeDispatch()
    await rebooted.boot()
    assert.equal(ctrl.snapshot().state, 'listening')
    assert.equal(ctrl.snapshot().port, portB)

    // Disable cleanly via Settings RPC
    const disabled = await rebooted('updateStandardGateway', { enabled: false })
    assert.equal(disabled.ok, true)
    assert.equal(disabled.value.standardGateway.state, 'stopped')
  } finally {
    await new Promise(resolve => blocker.close(resolve))
    await ctrl.dispose()
    await upstream.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('standard-gateway: HTTP gzip compression shrinks large session/list payloads over the wire', async () => {
  const { gunzipSync } = await import('node:zlib')
  const upstream = await startMockUpstream()
  const bigItems = Array.from({ length: 400 }, (_, i) => ({
    sessionId: `01a10d4e-5960-79b2-979f-${String(i).padStart(12, '0')}`,
    title: `Multi-host benchmark session #${i}`,
    cwd: '/workspace/projects/deepseek-harness',
    running: false,
    blank: false,
    updatedAt: 1700000000000 + i * 1000,
  }))
  const perHost = new Map([
    ['local', { label: 'Local', async call() { return { ok: true, value: { items: bigItems } } }, async *open() {} }],
    ['ubuntu', { label: 'Ubuntu', async call() { return { ok: true, value: { items: bigItems } } }, async *open() {} }],
  ])
  const hub = new BrowserHostHub({ perHost, selectedHost: 'local', browserVersion: '0.2.2-rc.5' })
  const gateway = createStandardGateway({
    hub,
    perHost,
    upstreamOrigin: upstream.origin,
    authorizeRequest: req => (req?.headers?.cookie?.includes(VALID_COOKIE) ? undefined : 401),
    handleBffRequest,
    allowlist: new Set(HOST_RPC_ALLOWLIST),
    isCompositeId,
    decodeCompositeId,
    host: '127.0.0.1',
    port: 0,
  })
  try {
    const addr = await gateway.listen()
    const body = JSON.stringify({ type: 'client-request', rpcId: 'gz-1', method: 'session/list', payload: { args: { _request: {} } } })
    const rawReq = (acceptEncoding) => new Promise((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port: addr.port,
        path: '/api/session/list',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: VALID_COOKIE,
          'Accept-Encoding': acceptEncoding,
        },
      }, res => {
        const chunks = []
        res.on('data', c => chunks.push(c))
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, buf: Buffer.concat(chunks) }))
      })
      req.on('error', reject)
      req.end(body)
    })

    const plain = await rawReq('identity')
    assert.equal(plain.status, 200)
    assert.equal(plain.headers['content-encoding'], undefined)

    const gzipped = await rawReq('gzip, deflate')
    assert.equal(gzipped.status, 200)
    assert.equal(gzipped.headers['content-encoding'], 'gzip')
    assert.ok(gzipped.buf.byteLength < plain.buf.byteLength * 0.25, `expected gzip < 25% of ${plain.buf.byteLength}, got ${gzipped.buf.byteLength}`)
    const decoded = JSON.parse(gunzipSync(gzipped.buf).toString('utf8'))
    assert.equal(decoded.result.ok, true)
    assert.equal(decoded.result.value.items.length, 800)
  } finally {
    await gateway.close()
    await upstream.close()
  }
})

test('standard-gateway: per-device auth, WhoIs gate, anti-loop local peer scope, full file proxy routes, and direct gateway carrier', async () => {
  const { writeFileSync } = await import('node:fs')
  const { createTailscaleWhoIsGate, hashSecret } = await import('../packages/browser-host-hub-rc1/src/gateway-security.js')
  const { createFileProxyHandler } = await import('../packages/browser-host-hub-rc1/src/file-proxy.js')
  const { connectGatewayCarrier } = await import('../packages/rc1-host-carriers/src/index.js')
  const { createCarrier } = await import('../packages/runtime-interface/src/http-carrier.js')

  // 1. Verify Tailscale WhoIs gate unit behavior
  const gate = createTailscaleWhoIsGate({
    enabled: true,
    allowedNodes: ['laptop-demo', 'home', 'dsh-mobile*'],
    lookupSelfUserId: async () => '1000001',
    lookupWhoIs: async ip => {
      if (ip === '100.64.0.95') return { Node: { User: 1000001, Name: 'home.example-tailnet.ts.net.' }, UserProfile: { LoginName: 'owner@test' } }
      if (ip === '100.88.1.2') return { Node: { User: 9999999, Name: 'home.example-tailnet.ts.net.' }, UserProfile: { LoginName: 'stranger@test' } }
      return { Node: { User: 1000001, Name: 'rogue.example-tailnet.ts.net.' }, UserProfile: { LoginName: 'owner@test' } }
    },
  })
  assert.equal((await gate.check({ socket: { remoteAddress: '127.0.0.1' } })).allowed, true)
  assert.equal((await gate.check({ socket: { remoteAddress: '192.168.1.50' } })).reason, 'NON_TAILNET_SOURCE')
  assert.equal((await gate.check({ socket: { remoteAddress: '100.88.1.2' } })).reason, 'TAILNET_USER_MISMATCH')
  assert.equal((await gate.check({ socket: { remoteAddress: '100.77.1.3' } })).reason, 'TAILNET_NODE_NOT_ALLOWED')
  assert.equal((await gate.check({ socket: { remoteAddress: '100.64.0.95' } })).allowed, true)

  // 2. Real HTTP gateway with per-device secrets, anti-loop local scope, full file proxy routes, and connectGatewayCarrier
  const upstream = await startMockUpstream()
  const dir = mkdtempSync(join(tmpdir(), 'dsh-gw-sec-'))
  const authFile = join(dir, 'gateway-auth.json')
  const peerSecret = 'peer-secret-0123456789abcdef0123456789abcdef'
  const clientSecret = 'client-secret-0123456789abcdef0123456789abcd'
  const peerTokenFile = join(dir, 'peer.token')
  writeFileSync(peerTokenFile, peerSecret + '\n', 'utf8')
  writeFileSync(authFile, JSON.stringify({
    version: 1,
    devices: {
      laptop: { label: 'Laptop', secretHash: hashSecret(peerSecret), scope: 'peer', createdAt: Date.now(), revokedAt: null },
      honor: { label: 'Honor', secretHash: hashSecret(clientSecret), scope: 'client', createdAt: Date.now(), revokedAt: null },
    },
  }, null, 2))

  const fileProxyHits = []
  const perHost = new Map([
    ['local', { label: 'Local', async call() { return { ok: true, value: { items: [{ sessionId: 'local-only-1' }] } } }, async *open() {} }],
    ['alpha', {
      label: 'Alpha',
      async call() { return { ok: true, value: { items: [{ sessionId: 'alpha-1' }] } } },
      async *open() {},
      async raw(path, init) {
        const bodyText = init.body ? (Buffer.isBuffer(init.body) ? init.body.toString('utf8') : await new Response(init.body).text()) : ''
        fileProxyHits.push({ path, method: init.method, bodyText })
        return new Response('FILE_OK:' + path, { status: 200, headers: { 'content-type': 'text/plain', 'accept-ranges': 'bytes' } })
      },
    }],
  ])
  const hub = new BrowserHostHub({ perHost, selectedHost: 'local', browserVersion: '0.2.2-rc.5' })
  const fileProxy = createFileProxyHandler({
    requestRejection: () => 401,
    ownerRequestRejection: () => 401,
  }, perHost, id => {
    const at = id.indexOf('@')
    return at > 0 ? { hostId: id.slice(at + 1), rawId: id.slice(0, at) } : { hostId: 'local', rawId: id }
  }, '')

  const gateway = createStandardGateway({
    hub,
    perHost,
    upstreamOrigin: upstream.origin,
    authorizeRequest: req => (req?.headers?.cookie?.includes(VALID_COOKIE) ? undefined : 401),
    handleBffRequest,
    allowlist: new Set(HOST_RPC_ALLOWLIST),
    fileProxyHandler: fileProxy,
    isCompositeId,
    decodeCompositeId,
    host: '127.0.0.1',
    port: 0,
    authFile,
    getBootstrapToken: async () => VALID_TOKEN,
  })
  try {
    const addr = await gateway.listen()
    const base = `http://127.0.0.1:${addr.port}`

    // Client login via /?token=<clientSecret> (Sorsama compatible!)
    const loginRes = await fetch(`${base}/?token=${clientSecret}`, { redirect: 'manual' })
    assert.equal(loginRes.status, 303)
    const clientCookie = loginRes.headers.getSetCookie()[0].split(';', 1)[0]
    assert.ok(clientCookie.startsWith('dsh-auth-gateway='))

    // Client gets aggregated multi-host sessions (local + @alpha)
    const aggRes = await fetch(`${base}/api/session/list`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: clientCookie },
      body: JSON.stringify({ type: 'client-request', rpcId: 'c1', method: 'session/list', payload: { args: { _request: {} } } }),
    })
    assert.equal(aggRes.status, 200)
    const aggJson = await aggRes.json()
    assert.deepEqual(aggJson.result.value.items.map(s => s.sessionId).sort(), ['alpha-1__alpha', 'local-only-1'])

    // Client MUST be blocked (403) from using peer-only X-DSH-Gateway-Scope: local!
    const forbidPeer = await fetch(`${base}/api/session/list`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: clientCookie, 'X-DSH-Gateway-Scope': 'local' },
      body: JSON.stringify({ type: 'client-request', rpcId: 'c2', method: 'session/list', payload: { args: { _request: {} } } }),
    })
    assert.equal(forbidPeer.status, 403)

    // Full streaming file transfer routes on gateway: /sidebar/file + /sidebar/api/fs.read + /api/session/uploadFileBinary
    const dl = await fetch(`${base}/sidebar/file?sessionId=alpha-1@alpha&path=test.txt`, { headers: { Cookie: clientCookie } })
    assert.equal(dl.status, 200)
    assert.equal(dl.headers.get('accept-ranges'), 'bytes')
    assert.ok((await dl.text()).startsWith('FILE_OK:/sidebar/file'))

    const fsRead = await fetch(`${base}/sidebar/api/fs.read`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: clientCookie },
      body: JSON.stringify({ sessionId: 'alpha-1@alpha', path: 'README.md' }),
    })
    assert.equal(fsRead.status, 200)

    const up = await fetch(`${base}/api/session/uploadFileBinary?sessionId=alpha-1@alpha`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', Cookie: clientCookie },
      body: Buffer.from('hello-binary'),
    })
    assert.equal(up.status, 200)
    assert.equal(fileProxyHits.length, 3)
    assert.equal(fileProxyHits[2].bodyText, 'hello-binary')

    // One-time pairing code flow + device revocation
    const { code } = gateway.authStore.createPairingCode({ deviceId: 'tablet', label: 'Tablet', scope: 'client' })
    const pairRes = await fetch(`${base}/_gateway/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
    })
    assert.equal(pairRes.status, 200)
    const pairJson = await pairRes.json()
    assert.equal(pairJson.ok, true)
    assert.ok(pairJson.secret.length >= 32)
    // Re-using same code must fail (one-time!)
    const reuseRes = await fetch(`${base}/_gateway/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
    })
    assert.equal(reuseRes.status, 401)
    // Revoking device immediately invalidates its Bearer secret
    await gateway.authStore.revokeDevice('tablet')
    const afterRevoke = await fetch(`${base}/api/session/list`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pairJson.secret}` },
      body: JSON.stringify({ type: 'client-request', rpcId: 'rev-1', method: 'session/list', payload: { args: { _request: {} } } }),
    })
    assert.equal(afterRevoke.status, 401)

    // Direct connectGatewayCarrier (ZERO SSH!) authenticates via Bearer POST /_gateway/session & talks to local peer scope
    perHost.get('local').upstreamVersion = '0.2.2-rc.5'
    const life = new AbortController()
    const entry = await connectGatewayCarrier({
      id: 'home',
      label: 'Home',
      transport: 'gateway',
      gatewayUrl: base,
      tokenFile: peerTokenFile,
    }, life.signal, createCarrier, WebSocket)
    try {
      const descRpc = await entry.carrier.call('host.describe', {})
      assert.equal(descRpc.ok, true)
      assert.equal(descRpc.value.version, '0.2.2-rc.5')
      const peerRpc = await entry.carrier.call('upstream/ping', { args: {} })
      assert.equal(peerRpc.ok, true)
      assert.equal(peerRpc.value.upstreamOnly, true)
    } finally {
      entry.close()
      life.abort()
    }
  } finally {
    await gateway.close()
    await upstream.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('standard-gateway: QR pairing code dispatch, SVG QR matrix, and peer-scoped /_gateway/info + /_gateway/restart', async () => {
  const { writeFileSync } = await import('node:fs')
  const { hashSecret } = await import('../packages/browser-host-hub-rc1/src/gateway-security.js')
  const { qrSvgPath } = await import('../packages/remote-hosts-settings-rc1/src/client/qr-svg.js')

  const upstream = await startMockUpstream()
  const dir = mkdtempSync(join(tmpdir(), 'dsh-gw-pair-'))
  const authFile = join(dir, 'gateway-auth.json')
  const clientSecret = 'client-only-secret-0123456789abcdef0123456'
  writeFileSync(authFile, JSON.stringify({
    version: 1,
    devices: {
      viewer: { label: 'Viewer', secretHash: hashSecret(clientSecret), scope: 'client', createdAt: Date.now(), revokedAt: null },
    },
  }), 'utf8')

  let restartCalled = 0
  const localCarrier = makeCarrier('local', 'Local', [], [], [])
  const perHost = new Map([['local', localCarrier]])
  const hub = new BrowserHostHub({ perHost })
  const ctrl = createStandardGatewayController(
    { webServer: { port: upstream.port }, authorizeRequest: () => ({ status: 401, message: 'unauthorized' }) },
    hub,
    {
      perHost,
      upstreamOrigin: upstream.origin,
      handleBffRequest,
      allowlist: new Set(HOST_RPC_ALLOWLIST),
      isCompositeId,
      decodeCompositeId,
      onRestartLocal: () => { restartCalled += 1 },
      isRestartAvailable: () => true,
      getBootstrapToken: async () => VALID_TOKEN,
      getLocalRuntimeVersion: () => '0.2.2-rc.5',
    },
  )
  try {
    await ctrl.applyConfig({ enabled: true, host: '127.0.0.1', port: 0, authFile }, { allowZeroPort: true })
    const snap = ctrl.snapshot()
    const base = `http://127.0.0.1:${snap.boundPort}`

    const dispatcher = createDispatcher({
      seedTargets: [],
      configFile: join(dir, 'ssh_config'),
      webPort: upstream.port,
      storeFile: join(dir, 'ui-state.json'),
      readSshConfig: async () => '',
      verifyAlias: async () => {},
      helperReadable: () => true,
      control: { snapshot: () => ({ local: { state: 'connected' }, remotes: {} }), hydrate: async () => {} },
      standardGatewayControl: () => ctrl,
      localLabel: 'Laptop',
    })

    const qrRes = await dispatcher('createPairingQr', { hostId: 'laptop', label: 'Laptop', publicHost: '127.0.0.1' })
    assert.equal(qrRes.ok, true)
    assert.ok(qrRes.value.uri.startsWith('dsh-peer://pair?'))
    const parsedUri = new URL(qrRes.value.uri)
    assert.equal(parsedUri.searchParams.get('id'), 'laptop')
    assert.equal(parsedUri.searchParams.get('label'), 'Laptop')
    assert.equal(parsedUri.searchParams.get('url'), base)
    const pairCode = parsedUri.searchParams.get('code')
    assert.ok(pairCode && pairCode.length >= 16)

    // Verify pure-JS SVG QR encoder produces valid square finder-bordered matrix
    const svg = qrSvgPath(qrRes.value.uri)
    assert.ok(svg.modules >= 21 && svg.size === svg.modules + 8)
    assert.ok(svg.path.includes('M4,4h1v1h-1z'))

    // Redeem pairing code -> mints peer-scoped secret
    const redeemRes = await fetch(`${base}/_gateway/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: pairCode }),
    })
    assert.equal(redeemRes.status, 200)
    const redeemed = await redeemRes.json()
    assert.equal(redeemed.ok, true)
    assert.equal(redeemed.scope, 'peer')
    assert.ok(redeemed.secret && redeemed.secret.length >= 32)

    // /_gateway/info and /_gateway/restart reject client-scoped tokens with 403
    const infoForbidden = await fetch(`${base}/_gateway/info`, {
      headers: { Authorization: `Bearer ${clientSecret}` },
    })
    assert.equal(infoForbidden.status, 403)
    const restartForbidden = await fetch(`${base}/_gateway/restart`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${clientSecret}` },
    })
    assert.equal(restartForbidden.status, 403)
    assert.equal(restartCalled, 0)

    // Peer-scoped secret succeeds on /_gateway/info and /_gateway/restart
    const infoOk = await fetch(`${base}/_gateway/info`, {
      headers: { Authorization: `Bearer ${redeemed.secret}` },
    })
    assert.equal(infoOk.status, 200)
    const infoJson = await infoOk.json()
    assert.equal(infoJson.restartAvailable, true)
    assert.equal(infoJson.version, '0.2.2-rc.5')

    const restartOk = await fetch(`${base}/_gateway/restart`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${redeemed.secret}` },
    })
    assert.equal(restartOk.status, 200)
    const restartJson = await restartOk.json()
    assert.equal(restartJson.state, 'restarting')
    await new Promise(r => setTimeout(r, 140))
    assert.equal(restartCalled, 1)
  } finally {
    await ctrl.dispose()
    await upstream.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('createPairingQr delegates configured remote hostId to control.createPairingQr', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-remote-qr-'))
  try {
    const delegated = []
    const dispatcher = createDispatcher({
      seedTargets: [{
        id: 'ubuntu-dell',
        label: 'Ubuntu Dell',
        transport: 'gateway',
        gatewayUrl: 'https://ubuntu-dell.example.ts.net:58942',
        tokenFile: join(dir, 'peer.token'),
        enabled: true,
      }],
      webPort: 3080,
      storeFile: join(dir, 'remote-hosts.json'),
      helperReadable: () => true,
      control: {
        snapshot: () => ({ local: { state: 'connected' }, remotes: { 'ubuntu-dell': { state: 'connected' } } }),
        hydrate: async () => {},
        async createPairingQr(hostId) {
          delegated.push(hostId)
          return {
            uri: 'dsh-peer://pair?id=ubuntu-dell&label=Ubuntu+Dell&url=https%3A%2F%2Fubuntu-dell.example.ts.net%3A58942&code=testcode1234567890',
            hostId: 'ubuntu-dell',
            label: 'Ubuntu Dell',
            baseUrl: 'https://ubuntu-dell.example.ts.net:58942',
            deviceId: 'mobile-abcd1234',
            expiresAt: Date.now() + 120_000,
            ttlSec: 120,
          }
        },
      },
      standardGatewayControl: () => null,
      localLabel: 'Laptop',
    })

    const res = await dispatcher('createPairingQr', { hostId: 'ubuntu-dell' })
    assert.equal(res.ok, true)
    assert.deepEqual(delegated, ['ubuntu-dell'])
    assert.equal(res.value.hostId, 'ubuntu-dell')
    assert.equal(res.value.baseUrl, 'https://ubuntu-dell.example.ts.net:58942')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('LOAD157n: stale-cookie AUTH_REQUIRED/WS_AUTH_REQUIRED bursts do not lock out valid Bearer re-auth, while invalid Bearer still rate-limits', async () => {
  const { writeFileSync } = await import('node:fs')
  const { createGatewayAuthStore, hashSecret } = await import('../packages/browser-host-hub-rc1/src/gateway-security.js')

  const dir = mkdtempSync(join(tmpdir(), 'dsh-gw-rl-'))
  const authFile = join(dir, 'gateway-auth.json')
  const auditLogFile = join(dir, 'gateway-audit.jsonl')
  const peerSecret = 'peer-secret-load157n-0123456789abcdef0123456'
  writeFileSync(authFile, JSON.stringify({
    version: 1,
    devices: {
      home: { label: 'Home', secretHash: hashSecret(peerSecret), scope: 'peer', createdAt: Date.now(), revokedAt: null },
    },
  }), 'utf8')

  try {
    // 1. Unit check on non-loopback tailnet peer IP (100.64.0.95):
    //    10 stale-cookie audit-only failures must NOT trigger 60s lockout,
    //    whereas 5 credential-guessing failures MUST trigger 429 lockout.
    const store = createGatewayAuthStore({ authFile, auditLogFile, rateLimitMax: 5, rateLimitWindowMs: 60_000, rateLimitLockMs: 60_000 })
    const peerIp = '100.64.0.95'
    for (let i = 0; i < 10; i++) {
      store.recordAuthFailure(peerIp, { nodeName: 'home' }, i % 2 === 0 ? 'AUTH_REQUIRED' : 'WS_AUTH_REQUIRED', { countRateLimit: false })
    }
    assert.equal(store.checkRateLimit(peerIp).limited, false)

    for (let i = 0; i < 4; i++) {
      store.recordAuthFailure(peerIp, { nodeName: 'home' }, 'BEARER_INVALID')
    }
    assert.equal(store.checkRateLimit(peerIp).limited, false)
    store.recordAuthFailure(peerIp, { nodeName: 'home' }, 'BEARER_INVALID')
    const locked = store.checkRateLimit(peerIp)
    assert.equal(locked.limited, true)
    assert.ok(locked.retryAfterSec >= 1)

    // 2. End-to-end standard-gateway: burst of 8 stale-cookie HTTP + WS requests
    //    followed by valid Bearer POST /_gateway/session succeeds cleanly, and invalid
    //    Bearer on /api/* is logged as BEARER_INVALID (not AUTH_REQUIRED).
    const upstream = await startMockUpstream()
    const perHost = new Map([['local', makeCarrier('local', 'Local', [], [], [])]])
    const hub = new BrowserHostHub({ perHost, browserVersion: '0.2.2-rc.5' })
    const gwAudit = join(dir, 'gw-http-audit.jsonl')
    const gateway = createStandardGateway({
      hub,
      perHost,
      upstreamOrigin: upstream.origin,
      authorizeRequest: () => 401,
      handleBffRequest,
      allowlist: new Set(HOST_RPC_ALLOWLIST),
      isCompositeId,
      decodeCompositeId,
      host: '127.0.0.1',
      port: 0,
      authFile,
      auditLogFile: gwAudit,
      getBootstrapToken: async () => VALID_TOKEN,
    })
    try {
      const addr = await gateway.listen()
      const base = `http://127.0.0.1:${addr.port}`
      // Burst 8 stale-cookie HTTP calls + 2 stale-cookie WS upgrades
      await Promise.all([
        ...Array.from({ length: 8 }, (_, idx) => fetch(`${base}/api/session/list`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: 'dsh-auth-gateway=expired-session-after-restart' },
          body: JSON.stringify({ type: 'client-request', rpcId: `stale-${idx}`, method: 'session/list', payload: { args: { _request: {} } } }),
        }).then(r => assert.equal(r.status, 401))),
        ...Array.from({ length: 2 }, () => new Promise(resolve => {
          const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/api/remote.mux`, { headers: { Cookie: 'dsh-auth-gateway=expired-session-after-restart' } })
          ws.once('unexpected-response', (_req, res) => { assert.equal(res.statusCode, 401); resolve() })
          ws.once('error', () => resolve())
        })),
      ])
      // Invalid Bearer directly on /api/session/list must still return 401 and audit BEARER_INVALID
      const badBearer = await fetch(`${base}/api/session/list`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer wrong-secret-0123456789abcdef' },
        body: JSON.stringify({ type: 'client-request', rpcId: 'bad-b', method: 'session/list', payload: { args: { _request: {} } } }),
      })
      assert.equal(badBearer.status, 401)
      // Valid Bearer re-authentication immediately succeeds (303 + Set-Cookie)
      const reauth = await fetch(`${base}/_gateway/session`, {
        method: 'POST',
        redirect: 'manual',
        headers: { Authorization: `Bearer ${peerSecret}` },
      })
      assert.equal(reauth.status, 303)
      assert.ok((reauth.headers.getSetCookie()[0] || '').startsWith('dsh-auth-gateway='))
      await new Promise(r => setTimeout(r, 80))
      const auditLines = readFileSync(gwAudit, 'utf8').trim().split('\n').map(l => JSON.parse(l))
      assert.ok(auditLines.some(e => e.event === 'auth_failed' && e.reason === 'AUTH_REQUIRED'))
      assert.ok(auditLines.some(e => e.event === 'auth_failed' && e.reason === 'WS_AUTH_REQUIRED'))
      assert.ok(auditLines.some(e => e.event === 'auth_failed' && e.reason === 'BEARER_INVALID'))
      assert.ok(auditLines.some(e => e.event === 'session_created' && e.deviceId === 'home'))
    } finally {
      await gateway.close()
      await upstream.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('LOAD157n: workspace/follow self-heals when a remote host transitions from offline unauthorized to connected without busy-looping', async () => {
  const { classifyStreamFailure, markStreamFailure } = await import('dsh-runtime-interface')
  const hostLife = new AbortController()
  let phase = 'offline'
  let openAttempts = 0
  const listeners = new Set()
  const setPhase = next => {
    phase = next
    for (const fn of [...listeners]) fn(next)
  }

  const remoteCarrier = {
    label: 'Laptop',
    runtimeInterfaceCarrier: true,
    signal: hostLife.signal,
    getState: () => phase,
    onStateChange: fn => { listeners.add(fn); return () => listeners.delete(fn) },
    waitReady: async () => {},
    async call(endpoint) {
      if (endpoint === 'session/list') return { ok: true, value: { items: [] } }
      return { ok: true, value: {} }
    },
    async *open(endpoint, _payload, signal) {
      if (endpoint === 'workspace/follow') {
        openAttempts += 1
        if (phase !== 'connected') {
          throw markStreamFailure(
            new Error('HOST_CONNECTION_FAILED_AUTHENTICATION'),
            classifyStreamFailure(new Error('CARRIER_AUTH_FAILED')),
          )
        }
        yield {
          type: 'baseline',
          value: {
            items: [{ workspaceId: 'w-lap-1', path: 'D:\\personal\\jetson', title: 'jetson 底板', sessionIds: ['s-lap-1'], createdAt: '2026-12-06T00:00:00Z', updatedAt: '2026-12-06T00:00:00Z' }],
            archivedSessionIds: [],
            pinnedSessionIds: [],
          },
        }
        await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
      }
    },
  }

  const localCarrier = makeCarrier('local', 'Home', [], [
    { workspaceId: 'w-home-1', path: 'C:\\work\\home', title: 'home-proj', sessionIds: ['s-home-1'], createdAt: '2026-12-06T00:00:00Z', updatedAt: '2026-12-06T00:00:00Z' },
  ], [])
  const perHost = new Map([['local', localCarrier], ['laptop', remoteCarrier]])
  const hub = new BrowserHostHub({ perHost, retryDelayMs: 5, maxRetryDelayMs: 10, initialBaselineTimeoutMs: 30, browserVersion: '0.2.2-rc.5' })

  const streamLife = new AbortController()
  const frames = []
  let readerError = null
  const reader = (async () => {
    try {
      for await (const frame of hub.open('workspace/follow', { args: {} }, streamLife.signal)) {
        frames.push(frame)
      }
    } catch (err) {
      if (!streamLife.signal.aborted) readerError = err
    }
  })()

  try {
    // Wait for initial local-only baseline while laptop failed with unauthorized
    await new Promise(r => setTimeout(r, 80))
    assert.equal(readerError, null)
    assert.equal(openAttempts, 1, 'terminal unauthorized must park without polling while offline')
    assert.ok(frames.length >= 1)
    assert.deepEqual(frames.at(-1).value.items.map(w => w.title), ['home-proj'])

    // Simulate laptop recovering to connected (e.g. after transient 429/restart clears)
    // WITHOUT aborting hostLife.signal!
    setPhase('connected')
    const hasRecoveredWorkspace = () => frames.some(f =>
      (f.type === 'upsert' && f.workspace?.title === 'jetson 底板')
      || (f.type === 'baseline' && f.value?.items?.some(w => w.title === 'jetson 底板')),
    )
    const deadline = Date.now() + 2000
    while (Date.now() < deadline && !hasRecoveredWorkspace()) {
      await new Promise(r => setTimeout(r, 20))
    }
    assert.equal(readerError, null)
    assert.equal(openAttempts, 2, 'workspace/follow should wake once upon connected transition')
    assert.equal(hasRecoveredWorkspace(), true, `expected recovered laptop workspace in frames: ${JSON.stringify(frames)}`)
  } finally {
    streamLife.abort()
    hostLife.abort()
    await reader
  }
})

test('LOAD157n: terminal protocol error on an already-connected host does not busy-loop', async () => {
  const hostLife = new AbortController()
  let openAttempts = 0
  const listeners = new Set()
  const brokenConnectedCarrier = {
    label: 'Broken',
    runtimeInterfaceCarrier: true,
    signal: hostLife.signal,
    getState: () => 'connected',
    onStateChange: fn => { listeners.add(fn); return () => listeners.delete(fn) },
    waitReady: async () => {},
    async call() { return { ok: true, value: {} } },
    async *open(endpoint) {
      if (endpoint === 'workspace/follow') {
        openAttempts += 1
        // Yield invalid first frame (not baseline) -> terminal invalid-snapshot
        yield { type: 'not-a-baseline', value: {} }
      }
    },
  }
  const localCarrier = makeCarrier('local', 'Home', [], [], [])
  const hub = new BrowserHostHub({ perHost: new Map([['local', localCarrier], ['broken', brokenConnectedCarrier]]), retryDelayMs: 5, maxRetryDelayMs: 10, browserVersion: '0.2.2-rc.5' })
  const streamLife = new AbortController()
  const reader = (async () => {
    try { for await (const _f of hub.open('workspace/follow', { args: {} }, streamLife.signal)) {} } catch {}
  })()
  try {
    await new Promise(r => setTimeout(r, 100))
    assert.equal(openAttempts, 1, 'terminal error on already-connected host must stay parked without busy-loop')
  } finally {
    streamLife.abort()
    hostLife.abort()
    await reader
  }
})

test('LOAD157o: SSH targets are retired while PC-to-PC pairing via QR URI and .dsh-pair.json file redeems, persists, and updates cleanly', async () => {
  const { existsSync } = await import('node:fs')
  const { validateTarget, createRemoteHostControl } = await import('../packages/rc1-host-carriers/src/index.js')

  // 1. SSH transport is explicitly rejected; legacy SSH seedTargets are safely skipped without crashing
  assert.throws(() => validateTarget({
    id: 'legacy-ssh',
    transport: 'ssh',
    alias: 'old-box',
    configFile: '/tmp/ssh_config',
    localPort: 33080,
    remotePort: 3080,
  }), /HOST_TRANSPORT_INVALID/)

  const skipLife = new AbortController()
  const skipCtrl = createRemoteHostControl({
    seedTargets: [{ id: 'old-ssh', alias: 'old-box', configFile: '/tmp/ssh_config', localPort: 33080, remotePort: 3080 }],
    perHost: new Map(),
    localCarrier: { getState: () => 'connected' },
    lifetime: skipLife.signal,
    runtimeInterface: {},
  })
  assert.deepEqual(skipCtrl.getConfiguredTargets(), [])
  skipLife.abort()

  // 2. Real Host B standard-gateway issues pairing QR URI -> Host A redeems via add({ pairingUri }) and via JSON pairing file
  const upstream = await startMockUpstream()
  const dir = mkdtempSync(join(tmpdir(), 'dsh-load157o-'))
  const authFile = join(dir, 'gateway-auth.json')
  const peerKeysDir = join(dir, 'peer-keys')
  const storeFile = join(dir, 'targets.json')
  const localCarrier = makeCarrier('local', 'Host B', [], [], [])
  const perHost = new Map([['local', localCarrier]])
  const hub = new BrowserHostHub({ perHost })
  const ctrl = createStandardGatewayController(
    { webServer: { port: upstream.port }, authorizeRequest: () => 401 },
    hub,
    {
      perHost,
      upstreamOrigin: upstream.origin,
      handleBffRequest,
      allowlist: new Set(HOST_RPC_ALLOWLIST),
      isCompositeId,
      decodeCompositeId,
      getBootstrapToken: async () => VALID_TOKEN,
    },
  )

  try {
    await ctrl.applyConfig({ enabled: true, host: '127.0.0.1', port: 0, authFile }, { allowZeroPort: true })
    const hostBDispatch = createDispatcher({
      seedTargets: [],
      webPort: upstream.port,
      storeFile: join(dir, 'host-b-targets.json'),
      control: { snapshot: () => ({ local: { state: 'connected' }, remotes: {} }), hydrate: async () => {} },
      standardGatewayControl: () => ctrl,
      localLabel: 'Host B',
    })

    const qr1 = await hostBDispatch('createPairingQr', { hostId: 'host-b', label: 'Host B', publicHost: '127.0.0.1' })
    assert.equal(qr1.ok, true)
    assert.ok(qr1.value.uri.startsWith('dsh-peer://pair?'))

    let hydrated = []
    const hostADispatch = createDispatcher({
      seedTargets: [],
      webPort: upstream.port + 1,
      storeFile,
      peerKeysDir,
      control: {
        snapshot: () => ({
          local: { state: 'connected' },
          remotes: Object.fromEntries(hydrated.map(t => [t.id, { state: 'connected', lastError: null }])),
        }),
        hydrate: async list => { hydrated = list },
      },
      standardGatewayControl: () => null,
      localLabel: 'Host A',
    })

    // Add via pairing URI
    const added = await hostADispatch('add', { pairingUri: qr1.value.uri, label: 'Workstation B' })
    assert.equal(added.ok, true)
    const remoteRow = added.value.hosts.find(h => h.id === 'host-b')
    assert.equal(remoteRow.label, 'Workstation B')
    assert.equal(remoteRow.transport, 'gateway')
    assert.equal(remoteRow.gatewayUrl, qr1.value.baseUrl)
    assert.equal(remoteRow.restartAvailable, true)
    assert.equal(hydrated.length, 1)
    assert.equal(existsSync(join(peerKeysDir, 'host-b.token')), true)

    // Reusing same pairing URI for another ID fails with PAIRING_CODE_INVALID (one-time) or DUPLICATE_HOST_TARGET
    const dup = await hostADispatch('add', { pairingUri: qr1.value.uri })
    assert.equal(dup.ok, false)
    assert.equal(dup.error.code, 'DUPLICATE_HOST_TARGET')

    // Update display name & connectIp cleanly without SSH fields
    const updated = await hostADispatch('update', { hostId: 'host-b', label: 'Studio B', connectIp: '100.64.0.95', enabled: true })
    assert.equal(updated.ok, true)
    assert.equal(updated.value.hosts.find(h => h.id === 'host-b').label, 'Studio B')
    assert.equal(updated.value.hosts.find(h => h.id === 'host-b').connectIp, '100.64.0.95')

    // Remove and re-add using a .dsh-pair.json file payload
    const removed = await hostADispatch('remove', { hostId: 'host-b' })
    assert.equal(removed.ok, true)
    assert.equal(hydrated.length, 0)

    // Reusing spent qr1 code after removal must fail with PAIRING_CODE_INVALID
    const spent = await hostADispatch('add', { pairingUri: qr1.value.uri })
    assert.equal(spent.ok, false)
    assert.equal(spent.error.code, 'PAIRING_CODE_INVALID')

    // Fresh pairing file JSON succeeds cleanly
    const qr2 = await hostBDispatch('createPairingQr', { hostId: 'host-b', label: 'Host B', publicHost: '127.0.0.1' })
    assert.equal(qr2.ok, true)
    const pairFileJson = JSON.stringify({
      version: 1,
      uri: qr2.value.uri,
      hostId: qr2.value.hostId,
      label: qr2.value.label,
      baseUrl: qr2.value.baseUrl,
      expiresAt: qr2.value.expiresAt,
    })
    const fromFile = await hostADispatch('add', { pairingUri: pairFileJson })
    assert.equal(fromFile.ok, true)
    assert.equal(fromFile.value.hosts.find(h => h.id === 'host-b').gatewayUrl, qr2.value.baseUrl)
  } finally {
    await ctrl.dispose()
    await upstream.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('LOAD157q: computeWindowsFirewallPlan & resolveSmartBindHost detect stale residue and skip UAC when clean', async () => {
  const { computeWindowsFirewallPlan, resolveSmartBindHost } = await import('../packages/remote-hosts-settings-rc1/src/gateway-provision.js')

  // 1. Clean matching rule -> zero UAC needed
  const cleanPlan = computeWindowsFirewallPlan({
    profiles: [{ Name: 'Private', Enabled: true, DefaultInboundAction: 'Block' }],
    managed: [{ Name: 'DSH-Standard-Gateway-58942-Tailscale', Enabled: true, Action: 'Allow', LocalPort: '58942' }],
    blockers: [],
  }, { enabled: true, host: '100.64.0.10', port: 58942, execPath: 'D:\\dsh\\dsh.exe' })
  assert.equal(cleanPlan.needsElevation, false)
  assert.deepEqual(cleanPlan.staleManagedNames, [])

  // 2. Port changed 58942 -> 59000 + active DeepSeek Harness Block rule -> cleans old rule, disables blocker, opens 59000
  const switchPlan = computeWindowsFirewallPlan({
    profiles: [{ Name: 'Public', Enabled: true, DefaultInboundAction: 'Block' }],
    managed: [{ Name: 'DSH-Standard-Gateway-58942-Tailscale', Enabled: true, Action: 'Allow', LocalPort: '58942' }],
    blockers: [{ Name: 'BlockDshInbound', DisplayName: 'DeepSeek Harness' }],
  }, { enabled: true, host: '100.64.0.10', port: 59000, execPath: 'D:\\dsh\\dsh.exe' })
  assert.equal(switchPlan.needsElevation, true)
  assert.deepEqual(switchPlan.staleManagedNames, ['DSH-Standard-Gateway-58942-Tailscale'])
  assert.deepEqual(switchPlan.blockerNames, ['BlockDshInbound'])
  assert.equal(switchPlan.needCreateRule, true)
  assert.equal(switchPlan.targetRuleName, 'DSH-Standard-Gateway-59000-Tailscale')

  // 3. Disabling gateway cleans up stale managed rule
  const disablePlan = computeWindowsFirewallPlan({
    profiles: [{ Name: 'Public', Enabled: true, DefaultInboundAction: 'Block' }],
    managed: [{ Name: 'DSH-Standard-Gateway-58942-Tailscale', Enabled: true, Action: 'Allow', LocalPort: '58942' }],
    blockers: [],
  }, { enabled: false, host: '100.64.0.10', port: 58942, execPath: 'D:\\dsh\\dsh.exe' })
  assert.equal(disablePlan.needsElevation, true)
  assert.deepEqual(disablePlan.staleManagedNames, ['DSH-Standard-Gateway-58942-Tailscale'])
  assert.equal(disablePlan.needCreateRule, false)

  // 4. All firewall profiles disabled (like Home) and no stale rules -> zero UAC needed
  const homePlan = computeWindowsFirewallPlan({
    profiles: [{ Name: 'Private', Enabled: false, DefaultInboundAction: 'Block' }],
    managed: [],
    blockers: [],
  }, { enabled: true, host: '100.64.0.20', port: 58942, execPath: 'D:\\dsh\\dsh.exe' })
  assert.equal(homePlan.needsElevation, false)

  // 5. Smart bind host healing
  const localIps = new Set(['127.0.0.1', '100.64.0.10'])
  assert.equal(resolveSmartBindHost('', '100.64.0.10', localIps), '100.64.0.10')
  assert.equal(resolveSmartBindHost('auto', '100.64.0.10', localIps), '100.64.0.10')
  assert.equal(resolveSmartBindHost('100.64.99.99', '100.64.0.10', localIps), '100.64.0.10')
  assert.equal(resolveSmartBindHost('127.0.0.1', '100.64.0.10', localIps), '127.0.0.1')
  assert.equal(resolveSmartBindHost('0.0.0.0', '100.64.0.10', localIps), '0.0.0.0')
})

test('LOAD157q: updateStandardGateway auto-provisions cert/firewall, cleans residue, self-tests, and emits ready QR', async () => {
  const { mkdirSync, readFileSync, writeFileSync } = await import('node:fs')
  const dir = mkdtempSync(join(tmpdir(), 'dsh-gw-load157q-'))
  const storeFile = join(dir, 'targets.json')
  const tlsDir = join(dir, 'gateway-tls')
  mkdirSync(tlsDir, { recursive: true })
  // Seed targets.json with stale SSH fields and stale allowedNodes
  writeFileSync(storeFile, JSON.stringify({
    version: 1,
    targets: [{
      id: 'home',
      label: 'Home',
      alias: 'OLD-SSH-ALIAS',
      configFile: '/old/.ssh/config',
      localPort: 34080,
      launch: 'none',
      transport: 'gateway',
      gatewayUrl: 'https://home.example.ts.net:58942',
      connectIp: '100.64.0.20',
      tokenFile: '/tmp/home.token',
      enabled: true,
    }],
    removed: [],
    standardGateway: {
      enabled: true,
      host: '100.64.99.99',
      port: 58942,
      allowedNodes: ['old-device-only'],
      requireTailscale: true,
    },
  }, null, 2))

  let currentSnap = {
    enabled: true,
    host: '100.64.99.99',
    port: 58942,
    protocol: 'https',
    tagRemoteWorkspaces: true,
    requireTailscale: true,
    allowedNodes: ['old-device-only'],
    state: 'listening',
    boundHost: '100.64.99.99',
    boundPort: 58942,
    tlsCertFile: join(tlsDir, 'old-host.example.ts.net.crt'),
    tlsKeyFile: join(tlsDir, 'old-host.example.ts.net.key'),
    defaultPort: 58942,
    lastError: null,
    envManaged: false,
  }
  const appliedCalls = []
  const fwCalls = []
  const selfTestCalls = []
  let issuedCodes = []
  const mockCtrl = {
    snapshot: () => ({ ...currentSnap }),
    async applyConfig(next, opts) {
      appliedCalls.push({ next, opts })
      issuedCodes = []
      currentSnap = {
        ...currentSnap,
        ...next,
        protocol: (next.tlsCertFile && next.tlsKeyFile) ? 'https' : 'http',
        state: next.enabled ? 'listening' : 'stopped',
        boundHost: next.enabled ? next.host : null,
        boundPort: next.enabled ? next.port : null,
      }
      return { ...currentSnap }
    },
    createPairingCode(opts) {
      const code = `fresh-code-${issuedCodes.length + 1}`
      issuedCodes.push(code)
      return { code, expiresAt: Date.now() + (opts?.ttlMs ?? 120_000) }
    },
  }

  let tsState = {
    running: true,
    tailscaleIp: '100.64.0.10',
    dnsName: 'laptop-new.example.ts.net',
    certDomains: ['laptop-new.example.ts.net'],
    hostName: 'LAPTOP-NEW',
  }
  let selfTestOk = true

  const dispatcher = createDispatcher({
    seedTargets: [],
    webPort: 53579,
    storeFile,
    tlsDir,
    control: { snapshot: () => ({ local: { state: 'connected' }, remotes: {} }), async hydrate() {} },
    standardGatewayControl: mockCtrl,
    detectTailscale: async () => ({ ...tsState }),
    getLocalAddresses: () => new Set(['127.0.0.1', '100.64.0.10']),
    ensureTlsCert: async ({ dnsName }) => ({
      certFile: join(tlsDir, `${dnsName}.crt`),
      keyFile: join(tlsDir, `${dnsName}.key`),
      dnsName,
      renewed: true,
      cleanedFiles: ['old-host.example.ts.net.crt', 'old-host.example.ts.net.key'],
      validTo: '2027-01-01T00:00:00Z',
    }),
    reconcileFirewall: async opts => {
      fwCalls.push(opts)
      return { status: 'ok', changed: true, cleanedRules: ['DSH-Standard-Gateway-58942-Tailscale'] }
    },
    selfTestGateway: async opts => {
      selfTestCalls.push(opts)
      return { ok: selfTestOk, status: selfTestOk ? 401 : 0, errorCode: selfTestOk ? '' : 'ECONNREFUSED' }
    },
  })

  try {
    // 1. Save with stale IP + new port 59000 -> auto-heals IP, issues cert, cleans 2 old cert files + 1 old fw rule + stale allowedNodes
    const res = await dispatcher('updateStandardGateway', { enabled: true, host: '100.64.99.99', port: 59000, tagRemoteWorkspaces: true })
    assert.equal(res.ok, true)
    assert.equal(res.value.standardGateway.boundHost, '100.64.0.10')
    assert.equal(res.value.standardGateway.boundPort, 59000)
    assert.equal(res.value.standardGateway.protocol, 'https')
    assert.equal(res.value.standardGateway.tlsReady, true)
    assert.equal(res.value.standardGateway.firewallStatus, 'ok')
    assert.equal(res.value.standardGateway.selfTestOk, true)
    assert.equal(res.value.standardGateway.cleanedCount, 4) // 1 stale allowedNodes + 2 stale certs + 1 stale fw rule
    assert.equal(appliedCalls[0].opts.forceRebind, true)
    assert.deepEqual(appliedCalls[0].next.allowedNodes, [])
    assert.equal(appliedCalls[0].next.requireTailscale, true)
    assert.equal(selfTestCalls[0].dnsName, 'laptop-new.example.ts.net')
    assert.equal(selfTestCalls[0].connectIp, '100.64.0.10')
    assert.equal(selfTestCalls[0].port, 59000)

    // Verify targets.json had legacy SSH residue stripped cleanly
    const saved = JSON.parse(readFileSync(storeFile, 'utf8'))
    assert.equal(saved.targets[0].alias, undefined)
    assert.equal(saved.targets[0].configFile, undefined)
    assert.equal(saved.targets[0].localPort, undefined)
    assert.equal(saved.standardGateway.host, '100.64.0.10')
    assert.equal(saved.standardGateway.allowedNodes, undefined)

    // 2. Immediate QR generation produces ready-to-use https://<dns>:59000 with &ip=100.64.0.10
    const qr = await dispatcher('createPairingQr', {})
    assert.equal(qr.ok, true)
    assert.equal(qr.value.baseUrl, 'https://laptop-new.example.ts.net:59000')
    assert.equal(qr.value.connectIp, '100.64.0.10')
    assert.ok(qr.value.uri.includes('ip=100.64.0.10'))

    // 3. Binding 0.0.0.0 still attaches Tailscale connectIp to QR
    const resZero = await dispatcher('updateStandardGateway', { enabled: true, host: '0.0.0.0', port: 59000 })
    assert.equal(resZero.ok, true)
    const qrZero = await dispatcher('createPairingQr', {})
    assert.equal(qrZero.ok, true)
    assert.equal(qrZero.value.connectIp, '100.64.0.10')

    // 4. Error gating when Tailscale HTTPS disabled or self-test fails
    selfTestOk = false
    const badProbe = await dispatcher('updateStandardGateway', { enabled: true, host: '100.64.0.10', port: 59001 })
    assert.equal(badProbe.ok, false)
    assert.equal(badProbe.error.code, 'GATEWAY_SELF_TEST_FAILED')
    selfTestOk = true

    tsState = { ...tsState, certDomains: [] }
    const noHttps = await dispatcher('updateStandardGateway', { enabled: true, host: '100.64.0.10', port: 59001 })
    assert.equal(noHttps.ok, false)
    assert.equal(noHttps.error.code, 'GATEWAY_TAILSCALE_HTTPS_DISABLED')

    tsState = { ...tsState, running: false, tailscaleIp: '' }
    const noTs = await dispatcher('updateStandardGateway', { enabled: true, host: '100.64.0.10', port: 59001 })
    assert.equal(noTs.ok, false)
    assert.equal(noTs.error.code, 'GATEWAY_TAILSCALE_UNAVAILABLE')

    // 5. Disabling cleans managed firewall rule
    const off = await dispatcher('updateStandardGateway', { enabled: false })
    assert.equal(off.ok, true)
    assert.equal(fwCalls.at(-1).enabled, false)

    // 6. Fresh machine default host prefers detected Tailscale IP and falls back to 127.0.0.1 when Tailscale unavailable
    const freshStore = join(dir, 'fresh-targets.json')
    const makeFresh = detectTailscale => createDispatcher({
      seedTargets: [],
      webPort: 53579,
      storeFile: freshStore,
      control: { snapshot: () => ({ local: { state: 'connected' }, remotes: {} }), async hydrate() {} },
      standardGatewayControl: { snapshot: () => ({ enabled: false, host: '127.0.0.1', port: 58942, protocol: 'http', tagRemoteWorkspaces: true, state: 'stopped', boundHost: null, boundPort: null, lastError: null, envManaged: false, defaultPort: 58942 }) },
      detectTailscale,
    })
    const withTs = await makeFresh(async () => ({ running: true, tailscaleIp: '100.64.0.10', dnsName: 'box.tail.ts.net', certDomains: ['box.tail.ts.net'], hostName: 'box' }))('status')
    assert.equal(withTs.ok, true)
    assert.equal(withTs.value.standardGateway.host, '100.64.0.10')
    const withoutTs = await makeFresh(async () => ({ running: false, tailscaleIp: '', dnsName: '', certDomains: [], hostName: '' }))('status')
    assert.equal(withoutTs.ok, true)
    assert.equal(withoutTs.value.standardGateway.host, '127.0.0.1')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('classifyGatewayListenError distinguishes Windows EACCES reserved ports and startup hydration preserves desired intent', async () => {
  // 1. EACCES classification on Windows (>=1024) vs non-Windows / privileged (<1024), including wrapped error.cause
  const eaccesWin = Object.assign(new Error('listen EACCES: permission denied 100.108.189.28:58942'), { code: 'EACCES', port: 58942 })
  assert.equal(classifyGatewayListenError(eaccesWin, { port: 58942, platform: 'win32' }), 'GATEWAY_PORT_RESERVED')
  assert.equal(classifyGatewayListenError(new Error('wrapped', { cause: eaccesWin }), { port: 58942, platform: 'win32' }), 'GATEWAY_PORT_RESERVED')
  assert.equal(classifyGatewayListenError(eaccesWin, { port: 58942, platform: 'linux' }), 'GATEWAY_PORT_PERMISSION_DENIED')
  assert.equal(classifyGatewayListenError(Object.assign(new Error('listen EACCES'), { code: 'EACCES' }), { port: 443, platform: 'win32' }), 'GATEWAY_PORT_PERMISSION_DENIED')
  assert.equal(publicErrorCode(new Error('GATEWAY_PORT_RESERVED')), 'GATEWAY_PORT_RESERVED')
  assert.equal(publicErrorCode(new Error('GATEWAY_PORT_PERMISSION_DENIED')), 'GATEWAY_PORT_PERMISSION_DENIED')

  // 2. Legacy targets.json with explicit port 58942 is preserved; startup hydration failure keeps desired.enabled=true & port=58942
  const dir = mkdtempSync(join(tmpdir(), 'dsh-gw-eacces-'))
  const storeFile = join(dir, 'targets.json')
  try {
    writeFileSync(storeFile, JSON.stringify({
      version: 1,
      targets: [],
      removed: [],
      standardGateway: { enabled: true, host: '100.108.189.28', port: 58942, tagRemoteWorkspaces: true },
    }))
    const loaded = await loadUiState(storeFile)
    assert.equal(loaded.standardGateway.port, 58942)
    assert.equal(loaded.standardGateway.enabled, true)

    const perHost = new Map([['local', { label: 'Local', async call() { return { ok: true, value: {} } }, async *open() {} }]])
    const hub = new BrowserHostHub({ perHost, selectedHost: 'local', browserVersion: '0.4.0-rc.2' })
    const ctrl = createStandardGatewayController({ authorizeRequest: () => undefined }, hub, {
      upstreamOrigin: 'http://127.0.0.1:53579',
      perHost,
      handleBffRequest,
      allowlist: new Set(HOST_RPC_ALLOWLIST),
      isCompositeId,
      decodeCompositeId,
      officialWebServerTransport: async () => {
        const err = Object.assign(new Error('listen EACCES: permission denied 100.108.189.28:58942'), { code: 'EACCES' })
        throw err
      },
    })
    const dispatcher = createDispatcher({
      seedTargets: [],
      webPort: 53579,
      storeFile,
      control: { snapshot: () => ({ local: { state: 'connected', lastError: null }, remotes: {} }), async hydrate() {} },
      standardGatewayControl: () => ctrl,
      detectTailscale: async () => ({ running: true, tailscaleIp: '100.108.189.28', dnsName: 'win.tail.ts.net', certDomains: ['win.tail.ts.net'], hostName: 'win' }),
    })
    await dispatcher.boot()
    const st = await dispatcher('status', { skipTailscale: true })
    assert.equal(st.ok, true)
    assert.equal(st.value.standardGateway.enabled, true)
    assert.equal(st.value.standardGateway.host, '100.108.189.28')
    assert.equal(st.value.standardGateway.port, 58942)
    assert.equal(st.value.standardGateway.defaultPort, 28942)
    assert.equal(st.value.standardGateway.state, 'error')
    assert.equal(st.value.standardGateway.boundPort, null)
    assert.equal(
      st.value.standardGateway.lastError,
      process.platform === 'win32' ? 'GATEWAY_PORT_RESERVED' : 'GATEWAY_PORT_PERMISSION_DENIED',
    )
    await ctrl.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('startup hydration auto-retries GATEWAY_HOST_INVALID once Tailscale NIC IP becomes available, and cancels cleanly on dispose', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-gw-boot-retry-'))
  const storeFile = join(dir, 'targets.json')
  try {
    writeFileSync(storeFile, JSON.stringify({
      version: 1,
      targets: [],
      removed: [],
      standardGateway: { enabled: true, host: '100.64.39.114', port: 28942, tagRemoteWorkspaces: true },
    }))
    let nicReady = false
    let listenAttempts = 0
    const perHost = new Map([['local', { label: 'Local', async call() { return { ok: true, value: {} } }, async *open() {} }]])
    const hub = new BrowserHostHub({ perHost, selectedHost: 'local', browserVersion: '0.4.0-rc.2' })
    const ctrl = createStandardGatewayController({ authorizeRequest: () => undefined }, hub, {
      upstreamOrigin: 'http://127.0.0.1:53579',
      perHost,
      handleBffRequest,
      allowlist: new Set(HOST_RPC_ALLOWLIST),
      isCompositeId,
      decodeCompositeId,
      officialWebServerTransport: async ({ host, port }) => {
        listenAttempts += 1
        if (!nicReady) {
          throw Object.assign(new Error(`listen EADDRNOTAVAIL: address not available ${host}:${port}`), { code: 'EADDRNOTAVAIL' })
        }
        return {
          address: () => ({ address: host, port, family: 'IPv4' }),
          close: async () => {},
        }
      },
    })
    const dispatcher = createDispatcher({
      seedTargets: [],
      webPort: 53579,
      storeFile,
      control: { snapshot: () => ({ local: { state: 'connected', lastError: null }, remotes: {} }), async hydrate() {} },
      standardGatewayControl: () => ctrl,
      getLocalAddresses: () => new Set(nicReady ? ['127.0.0.1', '100.64.39.114'] : ['127.0.0.1']),
      gatewayBootRetryDelaysMs: [15, 15, 15, 15, 15, 15],
    })
    await dispatcher.boot()
    assert.equal(listenAttempts, 1)
    assert.equal(ctrl.snapshot().state, 'error')
    assert.equal(ctrl.snapshot().enabled, true)
    assert.equal(ctrl.snapshot().lastError, 'GATEWAY_HOST_INVALID')

    // While NIC IP is absent, retry ticks do not spam listen()
    await new Promise(r => setTimeout(r, 35))
    assert.equal(listenAttempts, 1)

    // Once Tailscale NIC brings up 100.64.39.114, next tick automatically binds & clears lastError
    nicReady = true
    const deadline = Date.now() + 500
    while (ctrl.snapshot().state !== 'listening' && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 15))
    }
    assert.equal(listenAttempts, 2)
    assert.equal(ctrl.snapshot().state, 'listening')
    assert.equal(ctrl.snapshot().boundHost, '100.64.39.114')
    assert.equal(ctrl.snapshot().boundPort, 28942)
    assert.equal(ctrl.snapshot().lastError, null)

    // Verify dispose() cancels pending retry timer cleanly without extra listen calls
    let cancelAttempts = 0
    const ctrl2 = createStandardGatewayController({ authorizeRequest: () => undefined }, hub, {
      upstreamOrigin: 'http://127.0.0.1:53579',
      perHost,
      handleBffRequest,
      allowlist: new Set(HOST_RPC_ALLOWLIST),
      isCompositeId,
      decodeCompositeId,
      officialWebServerTransport: async ({ host, port }) => {
        cancelAttempts += 1
        throw Object.assign(new Error(`listen EADDRNOTAVAIL ${host}:${port}`), { code: 'EADDRNOTAVAIL' })
      },
    })
    const dispatcher2 = createDispatcher({
      seedTargets: [],
      webPort: 53579,
      storeFile,
      control: { snapshot: () => ({ local: { state: 'connected', lastError: null }, remotes: {} }), async hydrate() {} },
      standardGatewayControl: () => ctrl2,
      getLocalAddresses: () => new Set(['127.0.0.1', '100.64.39.114']),
      gatewayBootRetryDelaysMs: [25, 25],
    })
    await dispatcher2.boot()
    assert.equal(cancelAttempts, 1)
    dispatcher2.dispose()
    await new Promise(r => setTimeout(r, 60))
    assert.equal(cancelAttempts, 1)

    dispatcher.dispose()
    await ctrl.dispose()
    await ctrl2.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('standard-gateway security: workspace path validation rejects drive-relative, root-relative, NUL, leading-space, and parent traversal', () => {
  // Non-relative paths must be flagged so gateway never resolves them against process cwd
  for (const p of ['C:foo.txt', 'c:sub\\file.txt', '\\Windows\\win.ini', '\\\\server\\share\\a', '/etc/passwd', 'a\0b', '  C:\\Windows\\win.ini', '  C:foo.txt', '  /abs/path', '  \\root']) {
    assert.equal(isNonRelativeWorkspacePath(p), true, `expected non-relative: ${JSON.stringify(p)}`)
    assert.equal(resolveRelativeWorkspacePath('D:\\project\\demo', p), p)
    assert.equal(resolveRelativeWorkspacePath('/home/user/demo', p), p)
  }

  // Relative paths that stay inside cwd resolve properly on both Win32 and POSIX
  assert.equal(isNonRelativeWorkspacePath(''), false)
  assert.equal(isNonRelativeWorkspacePath('.'), false)
  assert.equal(isNonRelativeWorkspacePath('src/app.js'), false)
  assert.equal(isNonRelativeWorkspacePath('..foo'), false)
  assert.equal(resolveRelativeWorkspacePath('D:\\project\\demo', '.'), 'D:\\project\\demo')
  assert.equal(resolveRelativeWorkspacePath('D:\\project\\demo', 'src/app.js'), 'D:\\project\\demo\\src\\app.js')
  assert.equal(resolveRelativeWorkspacePath('D:\\project\\demo', 'src/../README.md'), 'D:\\project\\demo\\README.md')
  assert.equal(resolveRelativeWorkspacePath('D:\\project\\demo', '..foo'), 'D:\\project\\demo\\..foo')
  assert.equal(resolveRelativeWorkspacePath('/home/user/demo', 'src/app.js'), '/home/user/demo/src/app.js')

  // Defense-in-depth: parent traversal outside cwd returns original relPath unchanged
  assert.equal(resolveRelativeWorkspacePath('D:\\project\\demo', '../../Windows/win.ini'), '../../Windows/win.ini')
  assert.equal(resolveRelativeWorkspacePath('D:\\project\\demo', '..\\..\\escape.txt'), '..\\..\\escape.txt')
  assert.equal(resolveRelativeWorkspacePath('/home/user/demo', '../../etc/passwd'), '../../etc/passwd')
})

test('standard-gateway security: Layer 4 single-flight + negative cache, host.describe drained-stream fix, 0.4.0 rewrites, and 1 MiB JSON cap', async () => {
  const upstream = await startMockUpstream()
  let sessionListCalls = 0
  const localCarrier = {
    label: 'Laptop',
    upstreamVersion: '0.4.0-rc.2',
    getState: () => ({ phase: 'connected' }),
    async call(endpoint) {
      if (endpoint === 'session/list') {
        sessionListCalls += 1
        await new Promise(r => setTimeout(r, 30))
        return {
          ok: true,
          value: {
            items: [
              { sessionId: 's-known', cwd: 'D:\\project\\demo' },
            ],
          },
        }
      }
      return { ok: true, value: {} }
    },
    async *open() {},
  }
  const perHost = new Map([['local', localCarrier]])
  const hub = new BrowserHostHub({ perHost, upstreamVersion: '0.4.0-rc.2' })
  const gateway = createStandardGateway({
    hub,
    perHost,
    upstreamOrigin: upstream.origin,
    authorizeRequest: req => (req.headers.cookie === VALID_COOKIE ? undefined : 401),
    handleBffRequest,
    allowlist: new Set(HOST_RPC_ALLOWLIST),
    isCompositeId,
    decodeCompositeId,
    host: '127.0.0.1',
    port: 0,
    getLocalRuntimeVersion: () => '0.4.0-rc.2',
    sessionCwdSnapshotTtlMs: 5_000,
  })
  const addr = await gateway.listen()
  const baseUrl = `http://127.0.0.1:${addr.port}`
  const localScopeHeaders = {
    'Content-Type': 'application/json',
    Cookie: VALID_COOKIE,
    'X-DSH-Gateway-Scope': 'local',
  }

  try {
    // 1. Non-relative/malformed workspace paths must NOT trigger session/list and must NOT be rewritten
    for (const badPath of ['C:foo.txt', '\\Windows\\win.ini', 'a\0b', '  C:\\Windows\\win.ini']) {
      const beforeCount = upstream.receivedCalls.length
      const res = await fetch(`${baseUrl}/api/workspaceFiles/stat`, {
        method: 'POST',
        headers: localScopeHeaders,
        body: JSON.stringify({
          type: 'client-request',
          rpcId: 'bad-path',
          method: 'workspaceFiles/stat',
          payload: { args: { workspaceFileScopeId: 's-known', path: badPath } },
        }),
      })
      assert.equal(res.status, 200)
      const forwarded = JSON.parse(upstream.receivedCalls[beforeCount].body)
      assert.equal(forwarded.payload.args.location.path, badPath, `path must not be rewritten for ${JSON.stringify(badPath)}`)
    }
    assert.equal(sessionListCalls, 0, 'non-relative paths must not query session/list')

    // 2. Concurrent misses trigger session/list only ONCE (single-flight), and subsequent unknown/random misses hit snapshot/negative cache
    const burst = await Promise.all([
      fetch(`${baseUrl}/api/workspaceFiles/stat`, {
        method: 'POST',
        headers: localScopeHeaders,
        body: JSON.stringify({ type: 'client-request', rpcId: 'c-known', method: 'workspaceFiles/stat', payload: { args: { workspaceFileScopeId: 's-known', path: 'src/index.js' } } }),
      }),
      ...Array.from({ length: 4 }, (_, i) => fetch(`${baseUrl}/api/workspaceFiles/stat`, {
        method: 'POST',
        headers: localScopeHeaders,
        body: JSON.stringify({ type: 'client-request', rpcId: `c-miss-${i}`, method: 'workspaceFiles/stat', payload: { args: { workspaceFileScopeId: `missing-${i}`, path: 'README.md' } } }),
      })),
    ])
    for (const r of burst) assert.equal(r.status, 200)
    assert.equal(sessionListCalls, 1, 'concurrent misses must share a single in-flight session/list call')
    const knownForwarded = upstream.receivedCalls.map(c => JSON.parse(c.body)).find(b => b.rpcId === 'c-known')
    assert.equal(knownForwarded.payload.args.location.path, 'D:\\project\\demo\\src\\index.js')

    // Repeated misses for same and brand-new unknown sessionIds within 5s TTL must not trigger extra session/list scans
    for (const sid of ['missing-0', 'missing-new-99', 'missing-new-100']) {
      const res = await fetch(`${baseUrl}/api/workspaceFiles/stat`, {
        method: 'POST',
        headers: localScopeHeaders,
        body: JSON.stringify({ type: 'client-request', rpcId: `neg-${sid}`, method: 'workspaceFiles/stat', payload: { args: { workspaceFileScopeId: sid, path: 'README.md' } } }),
      })
      assert.equal(res.status, 200)
    }
    assert.equal(sessionListCalls, 1, 'negative cache & short snapshot must prevent repeat full session/list scans')

    // Traversal relative path stays unrewritten even when session cwd is cached
    const travStart = upstream.receivedCalls.length
    const travRes = await fetch(`${baseUrl}/api/workspaceFiles/stat`, {
      method: 'POST',
      headers: localScopeHeaders,
      body: JSON.stringify({ type: 'client-request', rpcId: 'trav-1', method: 'workspaceFiles/stat', payload: { args: { workspaceFileScopeId: 's-known', path: '../../etc/passwd' } } }),
    })
    assert.equal(travRes.status, 200)
    assert.equal(JSON.parse(upstream.receivedCalls[travStart].body).payload.args.location.path, '../../etc/passwd')

    // 3. /api/host.describe with invalid JSON or non-client-request must forward buffered body cleanly (no drained-stream hang)
    const badJsonStart = upstream.receivedCalls.length
    const badJsonRes = await fetch(`${baseUrl}/api/host.describe`, {
      method: 'POST',
      headers: localScopeHeaders,
      body: '{not-valid-json',
      signal: AbortSignal.timeout(2000),
    })
    assert.equal(badJsonRes.status, 200)
    assert.equal(upstream.receivedCalls[badJsonStart].path, '/api/host.describe')
    assert.equal(upstream.receivedCalls[badJsonStart].body, '{not-valid-json')

    const nonRpcStart = upstream.receivedCalls.length
    const nonRpcRes = await fetch(`${baseUrl}/api/host.describe`, {
      method: 'POST',
      headers: localScopeHeaders,
      body: JSON.stringify({ hello: 'world' }),
      signal: AbortSignal.timeout(2000),
    })
    assert.equal(nonRpcRes.status, 200)
    assert.equal(upstream.receivedCalls[nonRpcStart].body, JSON.stringify({ hello: 'world' }))

    // Valid /api/host.describe still short-circuits with localVersion
    const okDesc = await fetch(`${baseUrl}/api/host.describe`, {
      method: 'POST',
      headers: localScopeHeaders,
      body: JSON.stringify({ type: 'client-request', rpcId: 'desc-1', method: 'host.describe', payload: {} }),
    })
    assert.equal(okDesc.status, 200)
    assert.equal((await okDesc.json()).result.value.version, '0.4.0-rc.2')

    // 4. /api/session/page rewrites to /api/session/events on 0.4.0, and all 3 Layer 4 JSON endpoints enforce 1 MiB cap (413)
    const pageStart = upstream.receivedCalls.length
    const pageRes = await fetch(`${baseUrl}/api/session/page?foo=1`, {
      method: 'POST',
      headers: localScopeHeaders,
      body: JSON.stringify({ type: 'client-request', rpcId: 'p1', method: 'session/page', payload: { args: { sessionId: 's-known' } } }),
    })
    assert.equal(pageRes.status, 200)
    assert.equal(upstream.receivedCalls[pageStart].path, '/api/session/events')
    assert.equal(upstream.receivedCalls[pageStart].query, '?foo=1')
    assert.equal(JSON.parse(upstream.receivedCalls[pageStart].body).method, 'session/events')

    const oversized = JSON.stringify({ type: 'client-request', rpcId: 'big', pad: 'x'.repeat(MAX_LOCAL_ADAPT_JSON_BYTES + 1024) })
    for (const path of ['/api/host.describe', '/api/session/page', '/api/session/search', '/api/workspaceFiles/stat']) {
      const bigRes = await fetch(`${baseUrl}${path}`, {
        method: 'POST',
        headers: localScopeHeaders,
        body: oversized,
      })
      assert.equal(bigRes.status, 413, `expected 413 Payload Too Large for oversized ${path}`)
    }
  } finally {
    await gateway.close()
    await upstream.close()
  }
})

test('session/search reverse compatibility: Hub aggregates 0.4.0 searchStream + 0.3.0 search + 404 fallback, and Layer 4 adapts local-scope POST /api/session/search', async () => {
  const upstream = await startMockUpstream()
  let localStreamCalls = 0
  let fallbackSearchCalls = 0
  let fallbackStreamCalls = 0

  const perHost = new Map([
    ['local', {
      label: 'Laptop',
      upstreamVersion: '0.4.0-rc.2',
      getState: () => ({ phase: 'connected' }),
      async call() { return { ok: false, error: { code: 'CARRIER_RESULT_HTTP_404', message: '404 not found' } } },
      async *open(endpoint, payload) {
        if (endpoint === 'session/searchStream') {
          localStreamCalls += 1
          assert.equal(payload.args.request.query, 'ecg')
          yield {
            type: 'matches',
            items: [
              { sessionId: 's-loc-1', title: 'ECG Board', field: 'prompt', snippet: 'ecg schematic', highlights: [{ start: 0, end: 3 }] },
              { sessionId: 's-loc-1', title: 'ECG Board', field: 'prompt', snippet: 'duplicate ignored', highlights: [] },
            ],
          }
          yield { type: 'done', hasMore: true, available: true, complete: true }
        }
      },
    }],
    ['legacy', {
      label: 'OldBox',
      upstreamVersion: '0.3.0-rc.5',
      getState: () => ({ phase: 'connected' }),
      async call(endpoint) {
        if (endpoint === 'session/search') {
          return {
            ok: true,
            value: {
              items: [{ sessionId: 's-old-1', title: 'Legacy ECG', snippet: 'old ecg hit' }],
              hasMore: false,
            },
          }
        }
        return { ok: true, value: {} }
      },
      async *open() {},
    }],
    ['unversioned040', {
      label: 'Unversioned040',
      getState: () => ({ phase: 'connected' }),
      async call(endpoint) {
        if (endpoint === 'session/search') {
          fallbackSearchCalls += 1
          return { ok: false, error: { code: 'CARRIER_RESULT_HTTP_404', message: 'CARRIER_RESULT_HTTP_404' } }
        }
        return { ok: true, value: {} }
      },
      async *open(endpoint) {
        if (endpoint === 'session/searchStream') {
          fallbackStreamCalls += 1
          yield {
            type: 'matches',
            items: [{ sessionId: 's-fb-1', title: 'Fallback Hit', field: 'title' }],
          }
          yield { type: 'done', hasMore: false, available: true, complete: true }
        }
      },
    }],
  ])

  const hub = new BrowserHostHub({ perHost, upstreamVersion: '0.4.0-rc.2' })
  const gateway = createStandardGateway({
    hub,
    perHost,
    upstreamOrigin: upstream.origin,
    authorizeRequest: req => (req.headers.cookie === VALID_COOKIE ? undefined : 401),
    handleBffRequest,
    allowlist: new Set(HOST_RPC_ALLOWLIST),
    isCompositeId,
    decodeCompositeId,
    host: '127.0.0.1',
    port: 0,
    getLocalRuntimeVersion: () => '0.4.0-rc.2',
  })
  const addr = await gateway.listen()
  const baseUrl = `http://127.0.0.1:${addr.port}`

  try {
    // 1. Multi-host Standard Gateway Layer 6 POST /api/session/search (used by mobile/legacy clients)
    const aggRes = await fetch(`${baseUrl}/api/session/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: VALID_COOKIE },
      body: JSON.stringify({
        type: 'client-request',
        rpcId: 'srch-agg-1',
        method: 'session/search',
        payload: { args: { request: { query: ' ecg ' } } },
      }),
    })
    assert.equal(aggRes.status, 200)
    const aggJson = await aggRes.json()
    assert.equal(aggJson.result.ok, true)
    assert.equal(aggJson.result.value.hasMore, true)
    assert.deepEqual(
      aggJson.result.value.items.map(i => i.sessionId).sort(),
      ['s-fb-1__unversioned040', 's-loc-1', 's-old-1__legacy'],
    )
    const fbHit = aggJson.result.value.items.find(i => i.sessionId === 's-fb-1__unversioned040')
    assert.equal(fbHit.snippet, 'Fallback Hit')
    assert.equal(fallbackSearchCalls, 1)
    assert.equal(fallbackStreamCalls, 1)

    // Limit slicing sets hasMore=true cleanly
    const limRes = await fetch(`${baseUrl}/api/session/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: VALID_COOKIE },
      body: JSON.stringify({
        type: 'client-request',
        rpcId: 'srch-lim-1',
        method: 'session/search',
        payload: { args: { query: 'ecg', limit: 2 } },
      }),
    })
    const limJson = await limRes.json()
    assert.equal(limJson.result.ok, true)
    assert.equal(limJson.result.value.items.length, 2)
    assert.equal(limJson.result.value.hasMore, true)

    // 2. Local peer-scope Layer 4 POST /api/session/search adapts to localCarrier.open('session/searchStream')
    const beforeLocalCalls = localStreamCalls
    const localRes = await fetch(`${baseUrl}/api/session/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: VALID_COOKIE, 'X-DSH-Gateway-Scope': 'local' },
      body: JSON.stringify({
        type: 'client-request',
        rpcId: 'srch-loc-1',
        method: 'session/search',
        payload: { args: { request: { query: 'ecg' } } },
      }),
    })
    assert.equal(localRes.status, 200)
    const localJson = await localRes.json()
    assert.equal(localJson.rpcId, 'srch-loc-1')
    assert.equal(localJson.result.ok, true)
    assert.equal(localJson.result.value.hasMore, true)
    assert.deepEqual(localJson.result.value.items.map(i => i.sessionId), ['s-loc-1'])
    assert.equal(localStreamCalls, beforeLocalCalls + 1)

    // Blank query short-circuits without opening a stream
    const blankRes = await fetch(`${baseUrl}/api/session/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: VALID_COOKIE, 'X-DSH-Gateway-Scope': 'local' },
      body: JSON.stringify({
        type: 'client-request',
        rpcId: 'srch-blank',
        method: 'session/search',
        payload: { args: { request: { query: '   ' } } },
      }),
    })
    const blankJson = await blankRes.json()
    assert.deepEqual(blankJson.result, { ok: true, value: { items: [], hasMore: false } })
    assert.equal(localStreamCalls, beforeLocalCalls + 1)

    // Malformed JSON on Layer 4 /api/session/search forwards buffered body cleanly (no hang)
    const badStart = upstream.receivedCalls.length
    const badRes = await fetch(`${baseUrl}/api/session/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: VALID_COOKIE, 'X-DSH-Gateway-Scope': 'local' },
      body: '{bad-search-json',
      signal: AbortSignal.timeout(2000),
    })
    assert.equal(badRes.status, 200)
    assert.equal(upstream.receivedCalls[badStart].body, '{bad-search-json')
  } finally {
    await gateway.close()
    await upstream.close()
  }
})
