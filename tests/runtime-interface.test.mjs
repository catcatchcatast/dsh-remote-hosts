// Public change history: docs/PUBLIC-CHANGES.md
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  CURRENT_RUNTIME_VERSION,
  HISTORY_EPOCH_CAPABILITY,
  HISTORY_EPOCH_HEADER,
  LEGACY_HISTORY_EPOCH,
  LEGACY_RUNTIME_VERSION,
  assertHistoryEpoch,
  canonicalToBrowserWire,
  createManagementRpcIngress,
  createHistoryEpoch,
  createRuntimeInterface,
  normalizeRuntimeInterfaceConfig,
  readExpectedHistoryEpoch,
  upstreamToCanonicalWire,
  wrapHostCarrier,
} from '../packages/runtime-interface/src/index.js'

function services() {
  return {
    sessionController: { list: () => ({ items: [] }), follow() {}, page() {} },
    workspaceController: { follow() {} },
    connection: { requestRejection: () => undefined, authenticatedUrl: value => value },
    subagents: { remoteExportList: () => ({ entries: [], parentAvailable: true }) },
  }
}

test('runtime interface binds official controllers behind narrow frozen ports', () => {
  const runtime = createRuntimeInterface(services())
  assert.equal(runtime.session.list().items.length, 0)
  assert.equal(runtime.session.sessionController, undefined)
  assert.equal(runtime.upstreamVersion, LEGACY_RUNTIME_VERSION)
  assert.deepEqual(runtime.describe().historyEpoch, LEGACY_HISTORY_EPOCH)
})

test('local bootstrap endpoint keeps both official contracts on the authenticated loopback origin', () => {
  for (const upstreamVersion of [LEGACY_RUNTIME_VERSION, CURRENT_RUNTIME_VERSION]) {
    const calls = []
    const runtime = createRuntimeInterface({
      ...services(),
      connection: {
        requestRejection: () => undefined,
        authenticatedUrl: value => { calls.push(value); return `${value}?token=opaque` },
      },
      webServer: { host: '127.0.0.1', port: 3182 },
      upstreamVersion,
      ...(upstreamVersion === CURRENT_RUNTIME_VERSION ? { historyEpoch: 'dataset-generation-3' } : {}),
    })
    const endpoint = runtime.localBootstrapEndpoint()
    assert.deepEqual(endpoint, { port: 3182, authenticatedRootUrl: 'http://127.0.0.1:3182/?token=opaque' })
    assert.equal(Object.isFrozen(endpoint), true)
    assert.deepEqual(calls, ['http://127.0.0.1:3182/'])
    assert.throws(() => runtime.localBootstrapEndpoint({ port: 1 }), error => error.code === 'runtime-interface/bootstrap-params-invalid')
  }
})

test('local bootstrap endpoint rejects non-loopback, invalid port, and off-origin authentication', () => {
  for (const host of ['0.0.0.0', '::1', undefined]) {
    const runtime = createRuntimeInterface({ ...services(), webServer: { host, port: 3182 } })
    assert.throws(() => runtime.localBootstrapEndpoint(), error => error.code === 'runtime-interface/bootstrap-loopback-required')
  }
  for (const port of [0, -1, 65536, Number.NaN, '3182']) {
    const runtime = createRuntimeInterface({ ...services(), webServer: { host: '127.0.0.1', port } })
    assert.throws(() => runtime.localBootstrapEndpoint(), error => error.code === 'runtime-interface/bootstrap-port-invalid')
  }
  const runtime = createRuntimeInterface({
    ...services(),
    connection: { requestRejection: () => undefined, authenticatedUrl: () => 'http://untrusted.invalid:3182/?token=opaque' },
    webServer: { host: '127.0.0.1', port: 3182 },
  })
  assert.throws(() => runtime.localBootstrapEndpoint(), error => error.code === 'runtime-interface/bootstrap-url-invalid')
})

test('epoch continuations require one matching header or body value', () => {
  assert.equal(readExpectedHistoryEpoch({ operation: 'snapshot', payload: {} }), undefined)
  assert.throws(() => readExpectedHistoryEpoch({ operation: 'delta', payload: { afterSeq: 3 } }), error => error.code === 'history-epoch-required')
  assert.equal(readExpectedHistoryEpoch({ operation: 'delta', headers: { [HISTORY_EPOCH_HEADER]: 'dataset-1' }, payload: { afterSeq: 3 } }), 'dataset-1')
  assert.throws(() => readExpectedHistoryEpoch({ operation: 'delta', headers: { [HISTORY_EPOCH_HEADER]: 'dataset-1' }, payload: { afterSeq: 3, historyEpoch: 'dataset-2' } }), error => error.code === 'history-epoch-invalid')
  assert.deepEqual(assertHistoryEpoch('dataset-1', 'dataset-1', { required: true }), { historyEpoch: 'dataset-1', historyEpochMode: 'epoch' })
  assert.throws(() => assertHistoryEpoch('old', 'new', { required: true }), error => error.code === 'history-epoch-mismatch' && error.details.baselineRequired === true)
  assert.equal(createHistoryEpoch({ datasetId: 'host-history', sequenceFormatGeneration: 3, generation: 7 }), createHistoryEpoch({ datasetId: 'host-history', sequenceFormatGeneration: 3, generation: 7 }))
  assert.throws(() => readExpectedHistoryEpoch({ operation: 'stream-resume', payload: { sinceSeq: 3 } }), error => error.code === 'history-epoch-required')
})

test('new official contract advertises epoch capability and rejects a missing epoch', () => {
  const runtime = createRuntimeInterface({ ...services(), upstreamVersion: CURRENT_RUNTIME_VERSION, historyEpoch: 'dataset-generation-3' })
  assert.ok(runtime.describe().capabilities.includes(HISTORY_EPOCH_CAPABILITY))
  assert.equal(runtime.describe().historyEpoch, 'dataset-generation-3')
  assert.throws(() => createRuntimeInterface({ ...services(), upstreamVersion: CURRENT_RUNTIME_VERSION }).describe(), error => error.code === 'history-epoch-unavailable')
})

test('carrier maps replacement boundaries through canonical source sequence', async () => {
  const requests = []
  const wrapped = wrapHostCarrier({
    hostId: 'ubuntu', upstreamVersion: LEGACY_RUNTIME_VERSION,
    carrier: {
      async call(endpoint, payload) { requests.push({ endpoint, payload }); return { type: 'event', seq: 8, time: 80, data: {}, surfaceOp: { op: 'replace', start: 2, end: 7 } } },
      async *open() { yield { type: 'event', seq: 9, time: 90, data: {}, surfaceOp: { op: 'replace', start: 3, end: 8 } } },
    },
  })
  const result = await wrapped.call('session/follow', { args: {} })
  assert.deepEqual(requests[0].payload, { args: {} })
  assert.equal(result.sourceSeq, 8)
  assert.deepEqual(result.surfaceOp, { op: 'replace', startSeq: 2, endSeq: 7 })
  const frames = []
  for await (const frame of wrapped.open('session/follow', { args: {} })) frames.push(frame)
  assert.equal(frames[0].sourceSeq, 9)
  assert.equal(canonicalToBrowserWire(result, CURRENT_RUNTIME_VERSION).sourceSeq, undefined)
  assert.deepEqual(canonicalToBrowserWire(result, LEGACY_RUNTIME_VERSION).surfaceOp, { op: 'replace', start: 2, end: 7 })
  assert.deepEqual(canonicalToBrowserWire(upstreamToCanonicalWire({ type: 'event', seq: 4, time: 40, data: {}, surfaceOp: { op: 'replace', start: 1, end: 2 } }), LEGACY_RUNTIME_VERSION).surfaceOp, { op: 'replace', start: 1, end: 2 })
})

test('business session port returns canonical records and bundle config binds a persistent epoch', async () => {
  const runtime = createRuntimeInterface({
    ...services(),
    sessionController: {
      follow: async function * () {
        yield {
          type: 'snapshot',
          header: { version: 1, id: 's', createdAt: 1, seedLength: 2 },
          cursor: 2,
          records: [{ type: 'chunks', event: { type: 'chunkrow/text-chunks', seq: 1, time: 10, data: { turn: 1, step: 1, index: 0, dt: [], texts: ['x'] } } }],
          hasMore: false,
          projections: { asOfSeq: 2, values: {} },
        }
      },
    },
  })
  const source = runtime.session.follow({ address: { kind: 'session', sessionId: 's' } })
  const snapshot = (await source.next()).value
  assert.equal(snapshot.header.seedLength, undefined)
  assert.deepEqual(snapshot.header.seed, { isSeeded: true, inheritedEventCount: 2 })
  assert.equal(snapshot.records[0].event.type, 'legacy/assistant-chunk')
  assert.equal(snapshot.records[0].event.sourceSeq, 1)
  assert.equal(canonicalToBrowserWire(snapshot, LEGACY_RUNTIME_VERSION).header.isSeeded, undefined)
  assert.equal(canonicalToBrowserWire(snapshot, LEGACY_RUNTIME_VERSION).header.seedLength, 2)
  assert.deepEqual(normalizeRuntimeInterfaceConfig({
    upstreamVersion: CURRENT_RUNTIME_VERSION,
    historyEpoch: { datasetId: 'dataset', sequenceFormatGeneration: 4, generation: 2 },
  }).historyEpoch, { datasetId: 'dataset', sequenceFormatGeneration: 4, generation: 2 })
  assert.throws(() => normalizeRuntimeInterfaceConfig({ upstreamVersion: CURRENT_RUNTIME_VERSION }), error => error.code === 'history-epoch-unavailable')
})

test('legacy packed rows become current-valid ignorable events and embed an exact assistant stream', () => {
  const wire = upstreamToCanonicalWire({
    records: [
      { type: 'chunks', event: { type: 'chunkrow/text-chunks', seq: 2, time: 100, data: { turn: 1, step: 1, index: 0, dt: [4], texts: ['hel', 'lo'] } } },
      { type: 'event', event: { type: 'assistant/message', seq: 4, time: 110, data: { turn: 1, step: 1, message: { id: 'm', role: 'assistant', content: [] } }, sourceEventSeqs: [2, 3], surfaceOp: 'append' } },
    ],
  }, { hostId: 'ubuntu', upstreamVersion: LEGACY_RUNTIME_VERSION, endpoint: 'session/page' })
  assert.equal(wire.records.length, 3)
  assert.equal(wire.records[0].event.sourceSeq, 2)
  assert.equal(wire.records[0].event.type, 'legacy/assistant-chunk')
  assert.deepEqual(wire.records[2].event.data.stream.map(item => [item.time, item.chunk.text]), [[100, 'hel'], [104, 'lo']])
  const browser = canonicalToBrowserWire(wire)
  assert.equal(browser.records[0].event.sourceSeq, undefined)
  assert.equal(browser.records[2].event.sourceEventSeqs, undefined)
  assert.deepEqual(browser.records[2].event.surfaceOp, 'append')
  const oldBrowser = canonicalToBrowserWire(wire, LEGACY_RUNTIME_VERSION)
  assert.deepEqual(oldBrowser.records[2].event.sourceEventSeqs, [2, 3])
  assert.equal(oldBrowser.records[2].event.streamSourceSeqs, undefined)
  assert.equal(oldBrowser.records[2].event.streamDerived, undefined)
  assert.equal(oldBrowser.records[2].event.data.stream, undefined)
  assert.equal(browser.records[2].event.streamSourceSeqs, undefined)
})

test('management ingress validates its envelope then invokes supplied business dispatch', async () => {
  const calls = []
  const ingress = createManagementRpcIngress({ dispatch: request => { calls.push(request); return { accepted: true } } })
  assert.deepEqual(await ingress({ method: 'hosts.retry', params: { hostId: 'ubuntu' } }), { accepted: true })
  assert.deepEqual(calls[0].params, { hostId: 'ubuntu' })
  await assert.rejects(ingress({ method: 'bad method', params: {} }), error => error.code === 'runtime-interface/invalid-method')
})

test('createRemoteHostsClient forwards standardGateway snapshot, updateStandardGateway, and createPairingQr', async () => {
  const { createRemoteHostsClient } = await import('../packages/runtime-interface/src/client/index.js')
  const calls = []
  const client = createRemoteHostsClient({
    async call(channel, method, payload) {
      calls.push({ channel, method, payload })
      if (method === 'status' || method === 'updateStandardGateway') {
        return {
          ok: true,
          value: {
            hosts: [{ id: 'local', kind: 'local', label: 'Local', state: 'connected', localPort: 59382 }],
            suggestedLocalPort: 33080,
            standardGateway: {
              enabled: true,
              host: '100.64.0.10',
              port: 58942,
              protocol: 'https',
              tagRemoteWorkspaces: true,
              defaultPort: 58942,
              state: 'listening',
              boundHost: '100.64.0.10',
              boundPort: 58942,
              lastError: null,
              envManaged: false,
              available: true,
              tlsKeyFile: '/secret/should-not-leak.key',
            },
          },
        }
      }
      if (method === 'createPairingQr') {
        return {
          ok: true,
          value: {
            uri: 'dsh-peer://pair?id=laptop&label=Laptop&url=https%3A%2F%2Flaptop.ts.net%3A58942&code=abc',
            hostId: 'laptop',
            label: 'Laptop',
            baseUrl: 'https://laptop.ts.net:58942',
            deviceId: 'mobile-1234',
            expiresAt: 1796319999000,
            ttlSec: 120,
            internalSecret: 'strip-me',
          },
        }
      }
      throw new Error('unexpected method')
    },
  })

  const status = await client.call('status')
  assert.equal(status.standardGateway.state, 'listening')
  assert.equal(status.standardGateway.boundPort, 58942)
  assert.equal(status.standardGateway.available, true)
  assert.equal(status.standardGateway.tlsKeyFile, undefined)

  const updated = await client.call('updateStandardGateway', {
    enabled: true,
    host: '100.64.0.10',
    port: 58942,
    tagRemoteWorkspaces: true,
  })
  assert.equal(updated.standardGateway.enabled, true)

  const qr = await client.call('createPairingQr', {})
  assert.equal(qr.hostId, 'laptop')
  assert.equal(qr.baseUrl, 'https://laptop.ts.net:58942')
  assert.equal(qr.ttlSec, 120)
  assert.equal(qr.internalSecret, undefined)

  await assert.rejects(client.call('updateStandardGateway', { port: 80 }), error => error.code === 'HOST_PORT_INVALID')
  assert.equal(calls.length, 3)
})

test('createRemoteHostsClient forwards pairingUri, gatewayUrl, and connectIp for gateway-only pairing', async () => {
  const { createRemoteHostsClient } = await import('../packages/runtime-interface/src/client/index.js')
  const calls = []
  const client = createRemoteHostsClient({
    async call(channel, method, payload) {
      calls.push({ channel, method, payload })
      return {
        ok: true,
        value: {
          hosts: [
            { id: 'local', kind: 'local', label: 'Local', state: 'connected', localPort: 59382 },
            { id: 'home', kind: 'remote', label: 'Home', transport: 'gateway', gatewayUrl: 'https://home.ts.net:58942', connectIp: '100.64.0.95', state: 'connected', enabled: true, restartAvailable: true, tokenFile: '/secret/strip-me.token' },
          ],
          suggestedLocalPort: 0,
        },
      }
    },
  })
  const added = await client.call('add', { pairingUri: 'dsh-peer://pair?id=home&url=https%3A%2F%2Fhome.ts.net%3A58942&code=abcdefgh1234', label: 'Home' })
  assert.equal(added.hosts[1].transport, 'gateway')
  assert.equal(added.hosts[1].gatewayUrl, 'https://home.ts.net:58942')
  assert.equal(added.hosts[1].connectIp, '100.64.0.95')
  assert.equal(added.hosts[1].tokenFile, undefined)
  const updated = await client.call('update', { hostId: 'home', label: 'Home PC', gatewayUrl: 'https://home.ts.net:58942', connectIp: '100.64.0.95', enabled: true })
  assert.equal(updated.hosts[1].id, 'home')
  assert.equal(calls.length, 2)
})

test('LOAD157p: sessionRewindMethods route through file-proxy and preserve panoramaMethods', async () => {
  const { sessionRewindMethods, panoramaMethods } = await import('../packages/runtime-interface/src/http-carrier.js')
  const { fileProxyRouteKind, fileProxyBootstrap, createFileProxyHandler } = await import('../packages/browser-host-hub-rc1/src/file-proxy.js')
  const { decodeCompositeId } = await import('../packages/browser-host-hub-rc1/src/index.js')

  for (const route of [
    '/api/session-rewind.plan',
    '/api/session-rewind.restore',
    '/api/session-rewind.candidates',
    '/api/session-rewind.inplace',
    '/api/session-rewind.cuts',
    '/api/session-rewind.diagnose',
    '/api/session-rewind.tail',
    '/api/session-rewind.surface',
    '/api/session-rewind.selfcheck',
  ]) {
    assert.equal(sessionRewindMethods[route], 'POST')
    assert.equal(fileProxyRouteKind(route), 'json')
  }
  assert.equal(panoramaMethods['/api-panorama/workspaces'], 'GET')
  assert.equal(panoramaMethods['/api-panorama/overview'], 'POST')

  const bootstrap = fileProxyBootstrap()
  assert.ok(bootstrap.includes('/api/session-rewind.candidates'))
  assert.ok(bootstrap.includes('/api/session-rewind.inplace'))

  const forwarded = []
  const handler = createFileProxyHandler(
    { ownerRequestRejection: () => undefined, requestRejection: () => undefined },
    new Map([['ubuntu-dell', {
      async raw(path, init) {
        forwarded.push({ path, method: init.method, body: JSON.parse(Buffer.from(init.body).toString('utf8')) })
        return new Response(JSON.stringify({ ok: true, turns: [{ seq: 3 }] }), { status: 200, headers: { 'content-type': 'application/json' } })
      },
    }]]),
    decodeCompositeId,
  )

  const body = Buffer.from(JSON.stringify({ sessionId: 'sess-99__ubuntu-dell', seq: 3, edit: true }))
  const req = Object.assign(
    (async function* () { yield body })(),
    {
      url: '/__dsh/remote-files/api/session-rewind.inplace',
      method: 'POST',
      headers: { host: '127.0.0.1:53579', 'content-type': 'application/json', 'content-length': String(body.byteLength) },
      socket: { remoteAddress: '127.0.0.1' },
      once() {},
      removeListener() {},
      resume() {},
    },
  )
  let status = 0
  let respHeaders = {}
  const chunks = []
  const res = {
    headersSent: false,
    once() {},
    removeListener() {},
    writeHead(s, h) { status = s; respHeaders = h; this.headersSent = true },
    write(c) { chunks.push(Buffer.from(c)); return true },
    end(c) { if (c) chunks.push(Buffer.from(c)); this.writableEnded = true },
    on() { return this },
    emit() { return false },
  }
  // Use Node PassThrough so stream pipeline completes cleanly
  const { PassThrough } = await import('node:stream')
  const out = new PassThrough()
  out.writeHead = (s, h) => { status = s; respHeaders = h; out.headersSent = true }
  const collected = []
  out.on('data', chunk => collected.push(chunk))
  await handler(req, out)
  assert.equal(status, 200)
  assert.equal(respHeaders['content-type'], 'application/json')
  assert.equal(forwarded.length, 1)
  assert.equal(forwarded[0].path, '/api/session-rewind.inplace')
  assert.deepEqual(forwarded[0].body, { sessionId: 'sess-99', seq: 3, edit: true })
  assert.deepEqual(JSON.parse(Buffer.concat(collected).toString('utf8')), { ok: true, turns: [{ seq: 3 }] })
})

test('LOAD157p: BrowserHostHub routes sidechat.<raw>.<gen>__<hostId> session/create natively to remote host', async () => {
  const { BrowserHostHub, decodeCompositeId } = await import('../packages/browser-host-hub-rc1/src/index.js')
  assert.deepEqual(decodeCompositeId('sidechat.abc-123.0__ubuntu-dell'), {
    hostId: 'ubuntu-dell',
    rawId: 'sidechat.abc-123.0',
  })
  const calls = []
  const hub = new BrowserHostHub({
    perHost: new Map([
      ['local', { async call(ep, payload) { calls.push({ host: 'local', ep, payload }); return { ok: true, value: { sessionId: payload.args.request.sessionId } } }, async *open() {} }],
      ['ubuntu-dell', { async call(ep, payload) { calls.push({ host: 'ubuntu-dell', ep, payload }); return { ok: true, value: { sessionId: payload.args.request.sessionId } } }, async *open() {} }],
    ]),
    selectedHost: 'local',
  })
  try {
    const res = await hub.call('session/create', {
      args: { request: { sessionId: 'sidechat.abc-123.0__ubuntu-dell', agentPreset: 'side-chat', cwd: '/home/user/proj' } },
    })
    assert.equal(res.ok, true)
    assert.equal(res.value.sessionId, 'sidechat.abc-123.0__ubuntu-dell')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].host, 'ubuntu-dell')
    assert.equal(calls[0].ep, 'session/create')
    assert.equal(calls[0].payload.args.request.sessionId, 'sidechat.abc-123.0')
    assert.equal(calls[0].payload.args.request.agentPreset, 'side-chat')
    assert.equal(calls[0].payload.args.request.cwd, '/home/user/proj')
  } finally {
    await hub.close?.()
  }
})

test('LOAD157s: browser bootstrap passes schedule/* and other official local APIs directly while preserving BFF allowlist & rejecting unknown endpoints', async () => {
  const vm = await import('node:vm')
  const { createBrowserBootstrapScript } = await import('../packages/browser-host-hub-rc1/src/index.js')
  const script = createBrowserBootstrapScript({ hosts: [{ hostId: 'local', label: 'Local' }] })
  const fetchCalls = []
  const localStreamCalls = []
  const sandbox = {
    location: { href: 'http://127.0.0.1:53579/', origin: 'http://127.0.0.1:53579' },
    URL,
    Headers,
    Response,
    ReadableStream,
    TextEncoder,
    AbortController,
    AbortSignal,
    crypto: globalThis.crypto,
    console,
    setTimeout,
    clearTimeout,
    fetch: async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      fetchCalls.push({ url, init })
      return new Response(JSON.stringify({ type: 'server-response', rpcId: 'r1', result: { ok: true, value: { items: [] } } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    },
  }
  sandbox.globalThis = sandbox
  vm.runInNewContext(script, sandbox)
  const transport = sandbox.__DSH_TRANSPORT__
  sandbox.__DSH_BROWSER_HOST_HUB__.openLocalAccountStream = async function* (ep, payload) {
    localStreamCalls.push({ ep, payload })
    yield { ok: true }
  }

  // 1. schedule/list and schedule/catalog pass directly to /api/schedule/*
  for (const ep of ['schedule/list', 'schedule/catalog', 'schedule/create', 'schedule/deliveryLimits', 'mcpManager/probe']) {
    const body = JSON.stringify({ type: 'client-request', rpcId: 'r1', method: ep, payload: { args: {} } })
    const resp = await transport.fetch(`http://127.0.0.1:53579/api/${ep}`, { method: 'POST', body })
    assert.equal(resp.status, 200)
    assert.equal(fetchCalls.at(-1).url, `http://127.0.0.1:53579/api/${ep}`)
  }

  // 2. Local profile pluginManager/listBundles & listPlugins pass directly to /api/pluginManager/*
  for (const [ep, payload] of [
    ['pluginManager/listBundles', { args: { options: {} } }],
    ['pluginManager/listPlugins', { args: {} }],
  ]) {
    const body = JSON.stringify({ type: 'client-request', rpcId: 'r1', method: ep, payload })
    const resp = await transport.fetch(`http://127.0.0.1:53579/api/${ep}`, { method: 'POST', body })
    assert.equal(resp.status, 200)
    assert.equal(fetchCalls.at(-1).url, `http://127.0.0.1:53579/api/${ep}`)
  }

  // 2b. Host-scoped allowlisted endpoints in direct-local namespaces (e.g. models/catalog) STILL route through BFF prefix
  const bffBody = JSON.stringify({ type: 'client-request', rpcId: 'r1', method: 'models/catalog', payload: { args: {} } })
  await transport.fetch('http://127.0.0.1:53579/api/models/catalog', { method: 'POST', body: bffBody })
  assert.equal(fetchCalls.at(-1).url, 'http://127.0.0.1:53579/api/browser-host-hub-rc1/models/catalog')

  // 3. Local official streaming endpoints (remoteAccess/follow, mcpManager/watch) route via openLocalAccountStream
  const items = []
  for await (const item of transport.openStream('remoteAccess/follow', { args: {} })) items.push(item)
  assert.equal(items.length, 1)
  assert.equal(localStreamCalls[0].ep, 'remoteAccess/follow')

  // 4. Unknown / removed endpoints remain strictly rejected
  assert.throws(
    () => transport.fetch('http://127.0.0.1:53579/api/antigravityAcp/quota', {
      method: 'POST',
      body: JSON.stringify({ type: 'client-request', rpcId: 'r1', method: 'antigravityAcp/quota', payload: { args: {} } }),
    }),
    /not allowlisted/,
  )
})
