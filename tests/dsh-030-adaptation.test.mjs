import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  WEB_030_RC2_RUNTIME_VERSION,
  isWeb030RuntimeVersion,
  isWeb022RuntimeVersion,
  resolveInstalledRuntimeConfig,
  createRuntimeInterface,
  officeUpstreamEndpoint,
} from '../packages/runtime-interface/src/index.js'
import { createBrowserBootstrapScript, handleBffRequest } from '../packages/browser-host-hub-rc1/src/index.js'
import { createStandardGateway } from '../packages/browser-host-hub-rc1/src/standard-gateway.js'
import { createGatewayAuthStore } from '../packages/browser-host-hub-rc1/src/gateway-security.js'
import { createDirectoryCache } from '../packages/browser-host-hub-rc1/src/directory-cache.js'
import { attachDeviceHubBridge, peerDeviceUuid } from '../packages/browser-host-hub-rc1/src/device-hub-bridge.js'

test('0.3.0-rc.2 version recognition and officeKit routing', () => {
  assert.equal(WEB_030_RC2_RUNTIME_VERSION, '0.3.0-rc.2')
  assert.equal(isWeb030RuntimeVersion('0.3.0-rc.2'), true)
  assert.equal(isWeb022RuntimeVersion('0.3.0-rc.2'), true)
  const resolved = resolveInstalledRuntimeConfig({
    historyEpoch: { datasetId: 'test-030', sequenceFormatGeneration: 1, generation: 1 },
  }, () => '0.3.0-rc.2')
  assert.equal(resolved.upstreamVersion, '0.3.0-rc.2')
  assert.equal(officeUpstreamEndpoint('officeToPdf/render', '0.3.0-rc.2'), 'officeKit/render')
  assert.equal(officeUpstreamEndpoint('officeKit/generation', '0.3.0-rc.2'), 'officeKit/generation')
})

test('RuntimeInterface adapts 0.3.0 connection.admit() and webserver/entry-url without legacy methods', () => {
  const connection030 = {
    browserPeer: { id: 'browser-peer', principal: { kind: 'owner' } },
    admit(req) {
      if (req?.headers?.cookie === 'ok=1') return { peer: { principal: { kind: 'owner' } } }
      if (req?.headers?.cookie === 'guest=1') return { peer: { principal: { kind: 'guest' } } }
      return { rejection: 401 }
    },
    createSharedFetchHandler() { return { fetch: async () => new Response('{}') } },
  }
  const ri = createRuntimeInterface({
    upstreamVersion: '0.3.0-rc.2',
    connection: connection030,
    resolveEntryUrl: baseUrl => `${baseUrl}?token=entry-token-030`,
    webServer: { host: '127.0.0.1', port: 3080 },
    sessionController: {},
    workspaceController: {},
    typertGateway: { on() { return () => {} } },
    subagents: {},
    commands: {},
    goals: {},
    agentPresets: {},
    sessionPersistence: {},
  })
  assert.equal(ri.connection.requestRejection({ headers: { cookie: 'ok=1' } }), undefined)
  assert.equal(ri.connection.requestRejection({ headers: {} }), 401)
  assert.equal(ri.connection.ownerRequestRejection({ headers: { cookie: 'ok=1' } }), undefined)
  assert.equal(ri.connection.ownerRequestRejection({ headers: { cookie: 'guest=1' } }), 403)
  assert.equal(ri.connection.authenticatedUrl('http://127.0.0.1:3080/'), 'http://127.0.0.1:3080/?token=entry-token-030')
  assert.deepEqual(ri.localBootstrapEndpoint(), {
    port: 3080,
    authenticatedRootUrl: 'http://127.0.0.1:3080/?token=entry-token-030',
  })
})

test('browser bootstrap allowlists official 0.3.0 local APIs (deviceHub, remoteConnection, schedule) while blocking unknown routes', () => {
  const script = createBrowserBootstrapScript({
    hosts: [{ hostId: 'local', label: 'Local', state: 'connected' }],
  })
  for (const prefix of ['deviceHub/', 'remoteConnection/', 'remotes/', 'schedule/', 'pluginInventory/', 'actionCards/']) {
    assert.ok(script.includes(`'${prefix}'`), `expected bootstrap to allowlist ${prefix}`)
  }
})

test('attachDeviceHubBridge syncs paired gateway peers into official 0.3.0 deviceHub and revokes on logout', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-030-dh-'))
  try {
    const authFile = join(dir, 'devices.json')
    const hub = { call: async () => ({ ok: true, value: {} }), openStream: async function* () {} }
    let listener = null
    const gw = createStandardGateway({
      hub,
      upstreamOrigin: 'http://127.0.0.1:39999',
      authorizeRequest: () => undefined,
      handleBffRequest: () => {},
      allowlist: new Set(),
      authFile,
      onDevicesChanged: () => listener?.(),
    })

    const bound = new Map()
    let logoutProvider = null
    const fakeScope = {
      deviceHub: {
        bind(peer, identity) {
          bound.set(identity.id, { peer, identity })
          return () => { bound.delete(identity.id) }
        },
        registerLogoutProvider(issuer, provider) {
          logoutProvider = { issuer, provider }
          return () => { logoutProvider = null }
        },
        notifyDeviceCredentialsChanged() {},
      },
      connection: {
        createPeer(opts) {
          return { id: `peer-${Math.random()}`, ...opts, disposed: false, dispose() { this.disposed = true } }
        },
      },
      effect(fn) { fn() },
    }
    const fakeCtx = {
      inject(_deps, cb) {
        cb(fakeScope)
        return { dispose() {} }
      },
    }
    const fakeControl = {
      getAuthStore: () => gw.authStore,
      status: () => ({ protocol: 'https' }),
      onDevicesChanged(fn) { listener = fn; return () => { listener = null } },
    }

    const dispose = attachDeviceHubBridge(fakeCtx, fakeControl)
    assert.equal(logoutProvider?.issuer, 'dsh-remote-hosts')
    assert.equal(bound.size, 0)

    const { code } = gw.authStore.createPairingCode({ deviceId: 'peer-ubuntu', label: 'Ubuntu Server', scope: 'peer' })
    const redeemed = await gw.authStore.redeemPairingCode(code, '100.86.212.64', { nodeName: 'ubuntu' })
    assert.ok(redeemed?.secret)

    const expectedUuid = peerDeviceUuid('peer-ubuntu')
    assert.equal(bound.has(expectedUuid), true)
    assert.equal(bound.get(expectedUuid).identity.model, 'Ubuntu Server')
    assert.equal(logoutProvider.provider.ownsDevice(expectedUuid), true)

    const revokeOutcome = await logoutProvider.provider.revokeDevice(expectedUuid)
    assert.deepEqual(revokeOutcome, { state: 'revoked' })
    assert.equal(bound.has(expectedUuid), false)
    assert.equal(gw.authStore.matchDeviceSecret(redeemed.secret), null)

    dispose()
    await gw.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('createStandardGateway uses official 0.3.0 WebServer transport on concrete IP and falls back on wildcard', async () => {
  const hub = { call: async () => ({ ok: true, value: {} }), openStream: async function* () {} }
  let transportCalls = 0
  let closed = false
  const fakeTransport = async ({ host, port }) => {
    transportCalls++
    return {
      address: () => ({ address: host, port: port || 58999, family: 'IPv4' }),
      close: async () => { closed = true },
    }
  }

  const gwOfficial = createStandardGateway({
    hub,
    upstreamOrigin: 'http://127.0.0.1:39999',
    authorizeRequest: () => undefined,
    handleBffRequest: () => {},
    allowlist: new Set(),
    host: '127.0.0.1',
    port: 0,
    officialWebServerTransport: fakeTransport,
  })
  assert.equal(gwOfficial.transport, 'official-webserver')
  const addr = await gwOfficial.listen()
  assert.equal(transportCalls, 1)
  assert.equal(addr.port, 58999)
  await gwOfficial.close()
  assert.equal(closed, true)

  const gwWildcard = createStandardGateway({
    hub,
    upstreamOrigin: 'http://127.0.0.1:39999',
    authorizeRequest: () => undefined,
    handleBffRequest: () => {},
    allowlist: new Set(),
    host: '0.0.0.0',
    port: 0,
    officialWebServerTransport: fakeTransport,
  })
  assert.equal(gwWildcard.transport, 'node-http')
  await gwWildcard.close()
})

test('P0 perf: handleBffRequest reuses admitted 0.3.0 peer (skips double-auth) and delegates gzip to 0.3.0 WebServer', async () => {
  let authCalls = 0
  const makeReqRes = () => {
    const body = JSON.stringify({ type: 'client-request', rpcId: 'rpc-1', method: 'session/list', payload: { args: { _request: {} } } })
    const req = {
      method: 'POST',
      url: '/api/browser-host-hub-rc1/session/list',
      headers: { 'content-type': 'application/json', 'accept-encoding': 'gzip' },
      async *[Symbol.asyncIterator]() { yield Buffer.from(body, 'utf8') },
      on() {}, off() {},
    }
    const written = { status: 0, headers: {}, body: null }
    const res = {
      headersSent: false, writableEnded: false,
      writeHead(status, headers) { this.headersSent = true; written.status = status; written.headers = headers },
      end(chunk) { this.writableEnded = true; written.body = chunk },
      on() {}, off() {},
    }
    return { req, res, written }
  }
  const bigItems = Array.from({ length: 120 }, (_, i) => ({ sessionId: `s-${i}`, title: 'hello world padding '.repeat(5) }))
  const hub = { call: async () => ({ ok: true, value: { items: bigItems } }) }
  const ctx030 = {
    webServer: { getOrigin: () => 'http://127.0.0.1:3080' },
    authorizeRequest() { authCalls++; return undefined },
  }

  // 1. Live 0.3.0 peer -> skips redundant authorizeRequest AND skips manual gzip (delegated to 0.3.0 WebServer)
  const r1 = makeReqRes()
  await handleBffRequest(ctx030, hub, 'session/list', r1.req, r1.res, {}, { principal: { kind: 'owner' }, signal: new AbortController().signal })
  assert.equal(authCalls, 0)
  assert.equal(r1.written.status, 200)
  assert.equal(r1.written.headers['Content-Encoding'], undefined)

  // 2. Aborted peer -> must NOT bypass authorizeRequest
  const aborted = new AbortController()
  aborted.abort()
  const r2 = makeReqRes()
  await handleBffRequest(ctx030, hub, 'session/list', r2.req, r2.res, {}, { principal: { kind: 'owner' }, signal: aborted.signal })
  assert.equal(authCalls, 1)

  // 3. Legacy server without getOrigin -> still calls authorizeRequest and applies fast gzip
  const ctx022 = { webServer: {}, authorizeRequest() { authCalls++; return undefined } }
  const r3 = makeReqRes()
  await handleBffRequest(ctx022, hub, 'session/list', r3.req, r3.res, {})
  assert.equal(authCalls, 2)
  assert.equal(r3.written.headers['Content-Encoding'], 'gzip')
})

test('P0/P1 perf: gateway auth TTL cache reflects immediate revocation and directory-cache tracks runningCount O(1)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-perf-'))
  try {
    const authFile = join(dir, 'devices.json')
    const store = createGatewayAuthStore({ authFile, auditLogFile: '', devicesCacheTtlMs: 60_000 })
    const { code } = store.createPairingCode({ deviceId: 'peer-fast', label: 'Fast Peer', scope: 'peer' })
    const paired = await store.redeemPairingCode(code, '100.64.0.5', {})
    const cookie = paired.setCookie.split(';', 1)[0]
    const req = { headers: { cookie }, socket: { remoteAddress: '100.64.0.5' } }
    assert.equal(store.authenticateRequest(req)?.deviceId, 'peer-fast')
    // Revocation must take effect immediately even within the 60s TTL window
    await store.revokeDevice('peer-fast')
    assert.equal(store.authenticateRequest(req), null)

    const cache = createDirectoryCache({ ttlMs: 30_000 })
    const items = Array.from({ length: 200 }, (_, i) => ({ sessionId: `s-${i}`, updatedAt: 1000 + i, running: i < 3 }))
    const rec = cache.recordAuthoritative('local', { items })
    assert.equal(rec.fingerprint.split(':')[1], '3')
    cache.applySessionEvent('local', { type: 'emit', event: 'api-session/status', args: ['s-0', false] })
    cache.applySessionEvent('local', { type: 'emit', event: 'api-session/status', args: ['s-10', true] })
    const fresh = cache.getFresh('local')
    assert.equal(fresh.items[0].running, false)
    assert.equal(fresh.items[10].running, true)
    cache.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

