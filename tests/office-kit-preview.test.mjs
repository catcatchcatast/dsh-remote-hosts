// Public change history: docs/PUBLIC-CHANGES.md
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { EventEmitter } from 'node:events'
import { Writable } from 'node:stream'
import vm from 'node:vm'
import {
  BrowserHostHub,
  HOST_RPC_ALLOWLIST,
  createBrowserBootstrapScript,
  decodeCompositeId,
  encodeCompositeId,
  handleBffRequest,
} from '../packages/browser-host-hub-rc1/src/index.js'
import {
  OFFICE_GENERATION_ENDPOINTS,
  OFFICE_RENDER_ENDPOINTS,
  OFFICE_TO_PDF_ENDPOINTS,
  WORKSPACE_BINARY_ENDPOINTS,
  officeUpstreamEndpoint,
  workspaceFileBytesRequest,
  workspaceIdentityReferences,
  wrapHostCarrier,
} from '../packages/runtime-interface/src/index.js'
import { assertWorkspaceCapability } from '../packages/runtime-interface/src/workspace-wire.js'
import { createCarrier } from '../packages/runtime-interface/src/http-carrier.js'

function mockResponse() {
  const chunks = []
  const response = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      callback()
    },
  })
  response.statusCode = 0
  response.headers = {}
  response.headersSent = false
  response.writeHead = (status, headers = {}) => {
    response.statusCode = status
    response.headers = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]))
    response.headersSent = true
    return response
  }
  response.bodyBuffer = () => Buffer.concat(chunks)
  response.bodyText = () => Buffer.concat(chunks).toString('utf8')
  return response
}

function mockRequest(body, headers = {}) {
  const req = new EventEmitter()
  req.method = 'POST'
  req.headers = { 'content-type': 'application/json', ...headers }
  req[Symbol.asyncIterator] = async function* () {
    yield Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
  }
  return req
}

test('officeKit and officeToPdf endpoints are allowlisted and accepted by browser bootstrap', async () => {
  for (const endpoint of ['officeKit/generation', 'officeKit/render', 'officeToPdf/generation', 'officeToPdf/render']) {
    assert.ok(HOST_RPC_ALLOWLIST.includes(endpoint), `${endpoint} must be in HOST_RPC_ALLOWLIST`)
    assert.ok(OFFICE_TO_PDF_ENDPOINTS.includes(endpoint), `${endpoint} must be in OFFICE_TO_PDF_ENDPOINTS`)
  }
  assert.deepEqual(OFFICE_GENERATION_ENDPOINTS, ['officeToPdf/generation', 'officeKit/generation'])
  assert.deepEqual(OFFICE_RENDER_ENDPOINTS, ['officeToPdf/render', 'officeKit/render'])
  assert.ok(WORKSPACE_BINARY_ENDPOINTS.includes('officeKit/render'))
  assert.ok(WORKSPACE_BINARY_ENDPOINTS.includes('officeToPdf/render'))

  const calls = []
  const sandbox = {
    location: { href: 'https://browser.test/', origin: 'https://browser.test' },
    console, URL, TextEncoder, TextDecoder, Uint8Array,
    WebSocket: class {},
    fetch: async (input, init) => { calls.push({ input, init }); return { ok: true } },
  }
  sandbox.globalThis = sandbox
  vm.runInNewContext(createBrowserBootstrapScript(), sandbox)

  for (const [method, payload] of [
    ['officeKit/generation', { args: {} }],
    ['officeKit/render', { args: { workspaceFileScopeId: 'sess-1', path: 'deck.pptx', priority: 'foreground' } }],
    ['officeToPdf/generation', { args: {} }],
    ['officeToPdf/render', { args: { workspaceFileScopeId: 'sess-1', path: 'deck.pptx', priority: 'foreground' } }],
  ]) {
    const res = await sandbox.__DSH_TRANSPORT__.fetch('/api/' + method, {
      method: 'POST',
      body: JSON.stringify({ type: 'client-request', rpcId: 'rpc-' + method, method, payload }),
    })
    assert.equal(res.ok, true)
  }
  assert.deepEqual(
    calls.map(c => new URL(c.input).pathname),
    [
      '/api/browser-host-hub-rc1/officeKit/generation',
      '/api/browser-host-hub-rc1/officeKit/render',
      '/api/browser-host-hub-rc1/officeToPdf/generation',
      '/api/browser-host-hub-rc1/officeToPdf/render',
    ],
  )
  assert.throws(
    () => sandbox.__DSH_TRANSPORT__.fetch('/api/officeKit/unknown', {
      method: 'POST',
      body: JSON.stringify({ type: 'client-request', rpcId: 'bad', method: 'officeKit/unknown', payload: { args: {} } }),
    }),
    /not allowlisted/,
  )
})

test('officeKit wire validation, capability gating, and cross-version upstream mapping', () => {
  assert.deepEqual(workspaceIdentityReferences('officeKit/generation', {}), [])
  assert.throws(() => workspaceIdentityReferences('officeKit/generation', { extra: 1 }), /Invalid Office generation request/)
  assert.deepEqual(
    workspaceIdentityReferences('officeKit/render', { workspaceFileScopeId: 'sess-1', path: 'a.pptx', priority: 'foreground' }),
    [{ value: 'sess-1', path: 'args.workspaceFileScopeId' }],
  )
  assert.throws(
    () => workspaceIdentityReferences('officeKit/render', { workspaceFileScopeId: 'sess-1', path: 'a.pptx', priority: 'invalid' }),
    /Invalid Office render priority/,
  )
  assert.throws(() => assertWorkspaceCapability('officeKit/render', '0.2.0-rc.2'), /unavailable/)
  assert.throws(() => assertWorkspaceCapability('officeKit/generation', '0.1.5-rc.2'), /unavailable/)
  assert.doesNotThrow(() => assertWorkspaceCapability('officeKit/render', '0.2.2-rc.5'))
  assert.doesNotThrow(() => assertWorkspaceCapability('officeKit/render', '0.2.2-rc.3'))
  assert.doesNotThrow(() => assertWorkspaceCapability('officeKit/render', '0.2.1-rc.2'))

  assert.equal(officeUpstreamEndpoint('officeKit/render', '0.2.2-rc.5'), 'officeKit/render')
  assert.equal(officeUpstreamEndpoint('officeToPdf/render', '0.2.2-rc.5'), 'officeKit/render')
  assert.equal(officeUpstreamEndpoint('officeKit/render', '0.2.2-rc.3'), 'officeToPdf/render')
  assert.equal(officeUpstreamEndpoint('officeKit/generation', '0.2.2-rc.5'), 'officeKit/generation')
  assert.equal(officeUpstreamEndpoint('officeKit/generation', '0.2.2-rc.3'), 'officeToPdf/generation')

  const codec = { decodeCompositeId }
  const composite = encodeCompositeId('ubuntu-dell', 'sess-9')
  const rc5Req = workspaceFileBytesRequest({
    type: 'client-request',
    rpcId: 'r1',
    method: 'officeKit/render',
    payload: { args: { workspaceFileScopeId: composite, path: 'report.pptx', priority: 'foreground' } },
  }, 'ubuntu-dell', codec, '0.2.2-rc.5')
  assert.equal(rc5Req.method, 'officeKit/render')
  assert.equal(rc5Req.payload.args.workspaceFileScopeId, 'sess-9')

  const rc3Req = workspaceFileBytesRequest({
    type: 'client-request',
    rpcId: 'r2',
    method: 'officeKit/render',
    payload: { args: { workspaceFileScopeId: composite, path: 'report.pptx', priority: 'background' } },
  }, 'ubuntu-dell', codec, '0.2.2-rc.3')
  assert.equal(rc3Req.method, 'officeToPdf/render')
  assert.equal(rc3Req.payload.args.workspaceFileScopeId, 'sess-9')
})

test('BrowserHostHub + handleBffRequest + real HTTP loopback carrier relay officeKit/generation and officeKit/render for 0.2.2-rc.5 and legacy 0.2.2-rc.3 hosts', async () => {
  const seen = []
  const pdfPayload = Buffer.from('%PDF-1.4\n%office-kit-mock\n%%EOF\n')
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    if (url.pathname === '/' && url.searchParams.get('token') === 'tok') {
      res.writeHead(303, { location: '/', 'set-cookie': 'dsh_sid=ok; Path=/; HttpOnly' })
      res.end()
      return
    }
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    seen.push({ path: url.pathname, method: body.method, args: body.payload?.args, cookie: req.headers.cookie })
    if (url.pathname === '/api/officeKit/render' || url.pathname === '/api/officeToPdf/render') {
      res.writeHead(200, { 'content-type': 'multipart/mixed; boundary=b1' })
      res.end(pdfPayload)
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const origin = `http://127.0.0.1:${port}`
  const controller = new AbortController()
  try {
    const rawRc5 = await createCarrier(origin, `${origin}/?token=tok`, class {}, controller.signal, { hostId: 'local' })
    const rawRc3 = await createCarrier(origin, `${origin}/?token=tok`, class {}, controller.signal, { hostId: 'legacy' })
    const perHost = {
      local: wrapHostCarrier({ hostId: 'local', upstreamVersion: '0.2.2-rc.5', carrier: rawRc5 }),
      legacy: wrapHostCarrier({ hostId: 'legacy', upstreamVersion: '0.2.2-rc.3', carrier: rawRc3 }),
    }
    const hub = new BrowserHostHub({ perHost, selectedHost: 'local', browserVersion: '0.2.2-rc.5' })
    const ctx = { authorizeRequest: async () => undefined }

    // 1. officeKit/generation via BFF returns Hub generation
    const genRes = mockResponse()
    await handleBffRequest(ctx, hub, 'officeKit/generation', mockRequest({
      type: 'client-request', rpcId: 'g1', method: 'officeKit/generation', payload: { args: {} },
    }), genRes)
    assert.equal(genRes.statusCode, 200)
    const genBody = JSON.parse(genRes.bodyText())
    assert.equal(genBody.result.ok, true)
    assert.match(genBody.result.value, /^dsh-hub-office-generation/)

    // 2. officeKit/render on 0.2.2-rc.5 local host relays directly to /api/officeKit/render
    const renderLocalRes = mockResponse()
    await handleBffRequest(ctx, hub, 'officeKit/render', mockRequest({
      type: 'client-request', rpcId: 'r1', method: 'officeKit/render',
      payload: { args: { workspaceFileScopeId: 'local-sess', path: 'C:\\deck.pptx', priority: 'foreground' } },
    }), renderLocalRes)
    assert.equal(renderLocalRes.statusCode, 200)
    assert.equal(renderLocalRes.headers['content-type'], 'multipart/mixed; boundary=b1')
    assert.deepEqual(renderLocalRes.bodyBuffer(), pdfPayload)

    // 3. officeKit/render targeting older 0.2.2-rc.3 remote host translates to /api/officeToPdf/render
    const renderLegacyRes = mockResponse()
    await handleBffRequest(ctx, hub, 'officeKit/render', mockRequest({
      type: 'client-request', rpcId: 'r2', method: 'officeKit/render',
      payload: { args: { workspaceFileScopeId: encodeCompositeId('legacy', 'old-sess'), path: '/srv/deck.pptx', priority: 'foreground' } },
    }), renderLegacyRes)
    assert.equal(renderLegacyRes.statusCode, 200)
    assert.deepEqual(renderLegacyRes.bodyBuffer(), pdfPayload)

    assert.deepEqual(seen, [
      { path: '/api/officeKit/render', method: 'officeKit/render', args: { workspaceFileScopeId: 'local-sess', path: 'C:\\deck.pptx', priority: 'foreground' }, cookie: 'dsh_sid=ok' },
      { path: '/api/officeToPdf/render', method: 'officeToPdf/render', args: { workspaceFileScopeId: 'old-sess', path: '/srv/deck.pptx', priority: 'foreground' }, cookie: 'dsh_sid=ok' },
    ])
  } finally {
    controller.abort()
    await new Promise(resolve => server.close(resolve))
  }
})

test('oversized officeKit/render fallback queries officeKit/generation (not officeToPdf/generation)', async () => {
  const calledEndpoints = []
  const fakeHost = {
    upstreamVersion: '0.2.2-rc.5',
    async raw(path, init) {
      const body = JSON.parse(init.body)
      calledEndpoints.push({ kind: 'raw', path, method: body.method })
      return new Response(JSON.stringify({
        type: 'server-response',
        rpcId: body.rpcId,
        result: { ok: false, error: { code: 'document-render/failed', message: 'too large', details: { reason: 'input-too-large' } } },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    },
    async call(endpoint) {
      calledEndpoints.push({ kind: 'call', endpoint })
      return { ok: true, value: 'upstream-gen-1' }
    },
    async *open() { throw new Error('unexpected') },
  }
  const cache = {
    conversionGeneration: 'local-conv-gen-1',
    async prepare() { return { id: 'e1', path: 'big.pptx', bytes: 100 } },
    async derive(entry, key) {
      calledEndpoints.push({ kind: 'derive', key })
      return { ...entry, id: 'e2', output: { missingFonts: ['MockFont'] } }
    },
    async get() {
      return {
        entry: { path: 'big.pptx', version: 'v1', output: { size: 4, path: 'unused' } },
        filePath: null,
        release() {},
      }
    },
  }
  const { relayWorkspaceFileBytes } = await import('../packages/browser-host-hub-rc1/src/file-proxy.js')
  const res = mockResponse()
  // Expect derive to run with officeKit/generation before cachedWorkspaceResponse tries to open filePath
  await assert.rejects(
    () => relayWorkspaceFileBytes(
      new Map([['local', fakeHost]]),
      'local',
      { type: 'client-request', rpcId: 'big-1', method: 'officeKit/render', payload: { args: { workspaceFileScopeId: 's1', path: 'big.pptx', priority: 'foreground' } } },
      res,
      new AbortController().signal,
      () => cache,
    ),
  )
  assert.deepEqual(calledEndpoints, [
    { kind: 'raw', path: '/api/officeKit/render', method: 'officeKit/render' },
    { kind: 'call', endpoint: 'officeKit/generation' },
    { kind: 'derive', key: 'pdf:local-conv-gen-1:upstream-gen-1' },
  ])
})
