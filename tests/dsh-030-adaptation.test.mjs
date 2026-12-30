import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import vm from 'node:vm'
import {
  WEB_030_RC2_RUNTIME_VERSION,
  WEB_040_ALPHA1_RUNTIME_VERSION,
  isWeb030RuntimeVersion,
  isWeb040RuntimeVersion,
  isWeb030PlusRuntimeVersion,
  isWeb022RuntimeVersion,
  resolveInstalledRuntimeConfig,
  createRuntimeInterface,
  officeUpstreamEndpoint,
  adaptWorkspaceFileArgs,
  workspaceIdentityReferences,
  wrapHostCarrier,
  inject as runtimeInterfaceInject,
  apply as applyRuntimeInterface,
} from '../packages/runtime-interface/src/index.js'
import { adminCatalogRequest, adminCatalogResult, extractDescriptorResultSchema } from '../packages/runtime-interface/src/admin-catalog-wire.js'
import { bindAgentPresetTargets } from '../packages/runtime-interface/src/client/agent-presets.js'
import { bindHostModelCatalogs } from '../packages/runtime-interface/src/client/model-catalog.js'
import { createBrowserBootstrapScript, createBrowserHostHub, handleBffRequest, HOST_RPC_ALLOWLIST } from '../packages/browser-host-hub-rc1/src/index.js'
import { createFilePreviewHandler, FILE_PREVIEW_PATH } from '../packages/browser-host-hub-rc1/src/file-preview.js'
import { FilePreviewCache } from '../packages/browser-host-hub-rc1/src/file-preview-cache.js'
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

test('0.3.0 seams #1 & #2 + input-recall offload: compiled lib/client.js registers directory.browser Factory (3 holes), ctx.contextMenus copy-path, and omits input-recall', () => {
  const patchText = readFileSync(new URL('../packages/remote-hosts/cordis.patch.yml', import.meta.url), 'utf8')
  assert.equal(patchText.includes('ui-directory-picker-browse'), false)

  const clientCode = readFileSync(new URL('../packages/remote-hosts/lib/client.js', import.meta.url), 'utf8')
  assert.equal(clientCode.includes('dsh-remote-hosts.input-recall'), false, 'input-recall must be offloaded to official 0.3.0')

  let loaded
  const sandbox = {
    window: { __ModuleLoader__: { load(entry) { loaded = entry } } },
    globalThis: {},
    Object, Array, Set, Map, WeakMap, Promise, Error, TypeError, URL, RegExp, Math, Date, JSON, Number, String, Boolean, Symbol, Reflect, btoa, atob, TextDecoder, TextEncoder, Uint8Array,
    console,
  }
  sandbox.globalThis = sandbox
  vm.runInNewContext(clientCode, sandbox)
  assert.equal(loaded?.id, 'dsh-remote-hosts')

  const copied = []
  const stub = new Proxy({}, {
    get(_t, prop) {
      if (prop === 'writeClipboard') return async text => { copied.push(text); return true }
      return () => null
    },
  })
  const mod = loaded.factory(() => stub)

  const factories = new Map()
  const registeredHoles = []
  const contextMenuContribs = new Map()
  const disposers = []
  const sessionsSnap = { byId: { 's-1__peer1': { id: 's-1__peer1', cwd: '/srv/project' } } }
  const workspacesSnap = { items: [{ workspaceId: 'w-1__peer1', path: '/srv/project' }] }
  const fakeLocale = { register() { return () => {} }, bind() { return k => k } }
  const fakeSlots = {
    registerFactory(opts, component) { factories.set(opts.name, { opts, component }); return () => factories.delete(opts.name) },
    inject(name, fn) { return fn() },
    register(opts) { registeredHoles.push(opts.name); return () => {} },
    entries() { return [] },
  }
  const fakeContextMenus = {
    register(contrib) { contextMenuContribs.set(contrib.id, contrib); return () => contextMenuContribs.delete(contrib.id) },
    notify() {},
  }
  const fakeCtx = {
    slots: fakeSlots,
    locale: fakeLocale,
    provide() {},
    effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); return () => {} },
    get(name) {
      if (name === 'sessions') return { list: { getSnapshot: () => sessionsSnap, subscribe: () => () => {} } }
      if (name === 'workspaces') return { list: { getSnapshot: () => workspacesSnap, subscribe: () => () => {} } }
      if (name === 'contextMenus') return fakeContextMenus
      if (name === 'uiWorkspace') return { listDirectory: async () => ({ entries: [] }), createDirectory: async () => '/new' }
      return stub
    },
    inject(deps, fn) {
      if (!Array.isArray(deps)) return
      const key = deps.join(',')
      if (key === 'slots,locale' || key === 'locale,sessions,workspaces' || key === 'contextMenus') fn(fakeCtx)
    },
  }
  mod.apply(fakeCtx)

  // Seam #1: directory.browser Factory + all 3 directoryFlow holes
  assert.equal(factories.has('directory.browser'), true)
  assert.deepEqual(registeredHoles, [
    'conversation.hero.workspace.directoryFlow',
    'sidebar.workspaces.directoryFlow',
    'workspace.picker.directoryFlow',
  ])

  // Seam #2: ctx.contextMenus copy-path on workspace & session (no duplicate open-folder)
  assert.equal(contextMenuContribs.has('remote-hosts.workspace-path'), true)
  assert.equal(contextMenuContribs.has('remote-hosts.session-path'), true)
  const wsItems = contextMenuContribs.get('remote-hosts.workspace-path').resolve({ workspaceId: 'w-1__peer1', path: '/srv/project' })
  assert.equal(wsItems.length, 1)
  assert.equal(wsItems[0].id, 'copy-path')
  const sessItems = contextMenuContribs.get('remote-hosts.session-path').resolve({ sessionId: 's-1__peer1' })
  assert.equal(sessItems.length, 1)
  assert.equal(sessItems[0].id, 'copy-path')

  for (const d of disposers) d()
  assert.equal(factories.has('directory.browser'), false)
})

test('0.3.0 seam #3: file-preview calls desktopFiles/open first and falls back to session/openWorkspacePath on 0.2.2', async () => {
  const calls = []
  let failDesktopFiles = false
  const localHost = {
    raw: async () => new Response('{}'),
    async call(endpoint, payload) {
      calls.push({ endpoint, payload })
      if (endpoint === 'desktopFiles/open' && failDesktopFiles) {
        return { ok: false, error: { code: 'gateway/not-found', message: 'not found' } }
      }
      return { ok: true, value: { opened: true } }
    },
  }
  const cache = {
    async prepare() { return { id: 'e1', path: 'report.pdf', file: '/tmp/report.pdf' } },
    async openCopy() { return '/tmp/open-copy/report.pdf' },
  }
  const perHost = new Map([['local', localHost], ['peer1', { raw: async () => new Response('{}') }]])
  const handler = createFilePreviewHandler({ ownerRequestRejection: () => undefined }, perHost, id => id === 's1__peer1' ? { hostId: 'peer1', rawId: 's1' } : { hostId: 'local', rawId: id }, () => cache)

  const invoke = async body => {
    const req = Readable.from([Buffer.from(JSON.stringify(body))])
    req.method = 'POST'
    req.url = FILE_PREVIEW_PATH
    req.headers = {}
    let status, out = ''
    const res = {
      headersSent: false,
      once() {},
      removeListener() {},
      writeHead(code) { status = code; this.headersSent = true },
      end(chunk = '') { out += chunk },
    }
    await handler(req, res)
    return { status, body: JSON.parse(out) }
  }

  const r1 = await invoke({ sessionId: 's1__peer1', path: 'report.pdf', action: 'reveal' })
  assert.equal(r1.status, 200)
  assert.equal(r1.body.opened, true)
  assert.equal(calls[0].endpoint, 'desktopFiles/open')
  assert.equal(calls[0].payload.args.request.action, 'reveal')

  calls.length = 0
  failDesktopFiles = true
  const r2 = await invoke({ sessionId: 's1__peer1', path: 'report.pdf', action: 'open' })
  assert.equal(r2.status, 200)
  assert.deepEqual(calls.map(c => c.endpoint), ['desktopFiles/open', 'session/openWorkspacePath'])
})

test('0.3.0 seam #4: Hub routes sessionStatus/mark to owning peer and aggregates sessionStatus/follow across 0.3.0 + 0.2.2 hosts', async () => {
  const peerCalls = []
  let pushPeerStatus
  const localCarrier = {
    upstreamVersion: '0.3.0-rc.2',
    async call(ep, payload) {
      if (ep === 'sessionStatus/mark') return { ok: true, value: undefined }
      return { ok: true, value: {} }
    },
    async *open(ep) {
      if (ep === 'sessionStatus/follow') {
        yield { type: 'baseline', items: [{ sessionId: 'local-1', completedTurn: 2, failed: false, readTurn: 1, manualUnread: false }] }
        await new Promise(() => {})
      }
    },
  }
  const peer030Carrier = {
    upstreamVersion: '0.3.0-rc.2',
    async call(ep, payload) {
      peerCalls.push({ ep, payload })
      if (ep === 'sessionStatus/mark') return { ok: true, value: undefined }
      return { ok: true, value: {} }
    },
    async *open(ep) {
      if (ep === 'sessionStatus/follow') {
        yield { type: 'baseline', items: [{ sessionId: 'rem-1', completedTurn: 3, failed: false, readTurn: 3, manualUnread: true }] }
        yield await new Promise(resolve => { pushPeerStatus = resolve })
        await new Promise(() => {})
      }
    },
  }
  const peer022Carrier = {
    upstreamVersion: '0.2.2-rc.5',
    async call() { return { ok: false, error: { code: 'gateway/not-found', message: 'not found' } } },
    async *open() {
      const err = Object.assign(new Error('not found'), { code: 'gateway/not-found' })
      throw err
    },
  }
  const hub = createBrowserHostHub({
    browserVersion: '0.3.0-rc.2',
    perHost: new Map([
      ['local', { carrier: localCarrier, label: 'Local' }],
      ['home', { carrier: peer030Carrier, label: 'Home' }],
      ['legacy', { carrier: peer022Carrier, label: 'Legacy' }],
    ]),
  })

  // 1. sessionStatus/mark decodes composite sessionId and routes to peer 'home' with rawId 'rem-1'
  const markRes = await hub.call('sessionStatus/mark', { args: { sessionId: 'rem-1__home', action: { type: 'unread' } } })
  assert.equal(markRes.ok, true)
  assert.equal(peerCalls.length, 1)
  assert.equal(peerCalls[0].ep, 'sessionStatus/mark')
  assert.equal(peerCalls[0].payload.args.sessionId, 'rem-1')

  // 2. sessionStatus/follow merges baselines from local + home and ignores unsupported 0.2.2 legacy peer
  const ac = new AbortController()
  const stream = hub.openStream('sessionStatus/follow', { args: {} }, ac.signal)
  const first = await stream.next()
  assert.equal(first.done, false)
  assert.equal(first.value.type, 'baseline')
  assert.deepEqual(first.value.items.map(i => i.sessionId).sort(), ['local-1', 'rem-1__home'])

  pushPeerStatus({ type: 'changed', state: { sessionId: 'rem-1', completedTurn: 4, failed: false, readTurn: 3, manualUnread: false } })
  const second = await stream.next()
  assert.equal(second.value.type, 'changed')
  assert.equal(second.value.state.sessionId, 'rem-1__home')
  assert.equal(second.value.state.completedTurn, 4)
  ac.abort()
})

test('0.3.0 seam #5: agent-presets shadows conversation.input.left and admin-catalog-wire permits cross-version 0.3.0 <-> 0.2.2', () => {
  const slotsMap = new Map()
  const subs = new Map()
  const slots = {
    entries(name) { return slotsMap.get(name) ?? [] },
    entriesOfSlot(name) { return slotsMap.get(name) ?? [] },
    register(options, component) {
      const entry = { options, locale: options.locale, inject: options.inject, component }
      const list = slotsMap.get(options.name) ?? []
      list.unshift(entry)
      slotsMap.set(options.name, list)
      for (const fn of subs.get(options.name) ?? []) fn()
      return () => {
        const arr = slotsMap.get(options.name) ?? []
        const i = arr.indexOf(entry)
        if (i >= 0) arr.splice(i, 1)
      }
    },
    subscribe(name, fn) {
      if (!subs.has(name)) subs.set(name, new Set())
      subs.get(name).add(fn)
      return () => subs.get(name)?.delete(fn)
    },
  }
  const store = { getSnapshot: () => ({ current: 'standard', options: [], busy: false }), subscribe: () => () => {}, set() {} }
  const composerNoticeDismissed = { getSnapshot: () => false, subscribe: () => () => {} }
  slots.register({ name: 'conversation.hero.agentPreset', priority: 0, locale: 'settings.agentPreset', inject: () => ({ hooks: { agentPresetSeat: store }, load: async () => {}, select: async () => {} }) }, () => null)
  slots.register({ name: 'conversation.input.left', id: 'agent-preset', priority: 0, locale: 'settings.agentPreset', inject: () => ({ hooks: { agentPresetSeat: store, composerNoticeDismissed }, load: async () => {}, select: async () => {}, dismissComposerNotice() {} }) }, () => null)

  const rpc = { call: async () => ({ ok: true, value: { presets: [] } }) }
  const dispose = bindAgentPresetTargets({
    slots,
    sessions: { binding: () => undefined, list: { getSnapshot: () => ({ byId: {} }) } },
    rpc,
    bridge: { getSelectedHost: () => 'local', onSelectedHost: () => () => {} },
  })
  assert.equal(slots.entries('conversation.hero.agentPreset').length, 2)
  assert.equal(slots.entries('conversation.input.left').length, 2)
  const shadowedComposerFace = slots.entries('conversation.input.left')[0].inject(undefined)
  assert.equal(shadowedComposerFace.hooks.composerNoticeDismissed, composerNoticeDismissed)
  assert.equal(typeof shadowedComposerFace.dismissComposerNotice, 'function')
  dispose()
  assert.equal(slots.entries('conversation.hero.agentPreset').length, 1)
  assert.equal(slots.entries('conversation.input.left').length, 1)

  // admin-catalog-wire allows validating a 0.2.2-rc.5 peer response when local package is 0.3.0-rc.2
  const catalogRes = adminCatalogResult('permissionPresets/catalog', {
    ok: true,
    value: { options: [{ value: 'default', name: 'Default' }], defaultOptions: [{ value: 'default', name: 'Default' }], defaultPreset: 'default' },
  }, '0.2.2-rc.5')
  assert.equal(catalogRes.ok, true)
  assert.equal(catalogRes.value.defaultPreset, 'default')
})

test('0.3.0 seam #6: models/catalog, permissionPresets/set, subagents/selectModelByUser, and cross-version model catalog translation', async () => {
  for (const ep of ['models/catalog', 'permissionPresets/set', 'subagents/selectModelByUser', 'subagents/interruptByUser', 'workspace/archiveAllSessions', 'agentPresets/composed', 'goals/get']) {
    assert.equal(HOST_RPC_ALLOWLIST.includes(ep), true, `${ep} must be in HOST_RPC_ALLOWLIST`)
  }
  const bootstrapJs = createBrowserBootstrapScript({ hosts: [{ hostId: 'local', label: 'Local' }] })
  assert.equal(bootstrapJs.includes("'models/'"), true, 'models/ must be in DIRECT_LOCAL_API_PREFIXES')

  // 1. wrapHostCarrier translates models/catalog <-> session/modelCatalog across 0.3.0 and 0.2.2 hosts
  const calls030 = []
  const carrier030 = wrapHostCarrier({
    hostId: 'home',
    upstreamVersion: '0.3.0-rc.2',
    carrier: {
      async call(ep, payload) { calls030.push({ ep, payload }); return { ok: true, value: { default: { provider: 'p', model: 'm' }, routableProviders: ['p'], groups: [], failures: [] } } },
      async *open() {},
    },
  })
  const calls022 = []
  const carrier022 = wrapHostCarrier({
    hostId: 'legacy',
    upstreamVersion: '0.2.2-rc.5',
    carrier: {
      async call(ep, payload) { calls022.push({ ep, payload }); return { ok: true, value: { default: { provider: 'p', model: 'm' }, routableProviders: ['p'], groups: [], failures: [] } } },
      async *open() {},
    },
  })
  await carrier030.call('session/modelCatalog', { args: {} })
  assert.equal(calls030[0].ep, 'models/catalog')
  await carrier022.call('models/catalog', { args: {} })
  assert.equal(calls022[0].ep, 'session/modelCatalog')

  // 2. RuntimeInterface.session.modelCatalog delegates to modelController.catalog on 0.3.0-rc.2
  const ri = createRuntimeInterface({
    upstreamVersion: '0.3.0-rc.2',
    sessionController: {},
    modelController: () => ({ async catalog() { return { default: { provider: 'deepseek-official', model: 'deepseek-chat' }, routableProviders: ['deepseek-official'], groups: [], failures: [] } } }),
    workspaceController: {},
    connection: { browserPeer: {}, admit: () => ({ rejection: 401 }), createSharedFetchHandler: () => ({ fetch: async () => new Response('{}') }) },
    typertGateway: { handle: () => {} },
    subagents: {},
    commands: {},
    goals: {},
    agentPresets: {},
    sessionPersistence: { readHeader: () => null },
  })
  const mobileCatalog = await ri.session.modelCatalog()
  assert.equal(mobileCatalog.default.model, 'deepseek-chat')

  // 3. BrowserHostHub routes models/catalog, permissionPresets/set, subagents/selectModelByUser, subagents/interruptByUser, workspace/archiveAllSessions
  const peerCalls = []
  const peerCarrier = {
    upstreamVersion: '0.3.0-rc.2',
    async call(ep, payload) {
      peerCalls.push({ ep, payload })
      if (ep === 'models/catalog') return { ok: true, value: { default: { provider: 'antigravity', model: 'gemini-4-neon' }, routableProviders: ['antigravity'], groups: [], failures: [] } }
      if (ep === 'workspace/archiveAllSessions') return { ok: true, value: { newlyArchivedSessionIds: ['s-1', 's-2'] } }
      return { ok: true, value: undefined }
    },
    async *open() {},
  }
  const hub = createBrowserHostHub({
    browserVersion: '0.3.0-rc.2',
    perHost: new Map([
      ['local', { carrier: { upstreamVersion: '0.3.0-rc.2', async call() { return { ok: true, value: {} } }, async *open() {} }, label: 'Local' }],
      ['home', { carrier: peerCarrier, label: 'Home' }],
    ]),
  })
  const mc = await hub.call('models/catalog', { args: {}, __hostId: 'home' })
  assert.equal(mc.ok, true)
  assert.equal(mc.value.default.provider, 'antigravity')

  const pp = await hub.call('permissionPresets/set', { args: { request: { sessionId: 's-1__home', preset: 'full' } } })
  assert.equal(pp.ok, true)
  assert.equal(peerCalls.at(-1).ep, 'permissionPresets/set')
  assert.equal(peerCalls.at(-1).payload.args.request.sessionId, 's-1')

  const sm = await hub.call('subagents/selectModelByUser', { args: { request: { childSessionId: 'c-1__home', provider: 'antigravity', model: 'gemini-4-neon' } } })
  assert.equal(sm.ok, true)
  assert.equal(peerCalls.at(-1).ep, 'subagents/selectModelByUser')
  assert.equal(peerCalls.at(-1).payload.args.request.childSessionId, 'c-1')

  const intr = await hub.call('subagents/interruptByUser', { args: { childSessionId: 'c-1__home' } })
  assert.equal(intr.ok, true)
  assert.equal(peerCalls.at(-1).ep, 'subagents/interruptByUser')
  assert.equal(peerCalls.at(-1).payload.args.childSessionId, 'c-1')

  const arch = await hub.call('workspace/archiveAllSessions', { args: { request: { workspaceId: 'w-1__home' } } })
  assert.equal(arch.ok, true)
  assert.deepEqual(arch.value.newlyArchivedSessionIds, ['s-1__home', 's-2__home'])
  assert.equal(peerCalls.at(-1).payload.args.request.workspaceId, 'w-1')

  // 4. bindHostModelCatalogs requests models/catalog (not legacy session/modelCatalog)
  const rpcCalls = []
  const makeStore = init => {
    let val = init
    const ls = new Set()
    return { getSnapshot: () => val, set(v) { val = v; for (const f of ls) f() }, subscribe(f) { ls.add(f); return () => ls.delete(f) } }
  }
  const nativeCatalog = { load: async () => ({}), store: makeStore({ value: null, status: 'idle', error: null }) }
  const dir = {
    sessionId: 's-1__home',
    catalog: nativeCatalog,
    projected: makeStore({ next: undefined }),
    store: makeStore({ current: null, status: 'idle', pending: null }),
    unsubscribeCatalog() {},
    syncInputs() {},
  }
  const resolver = {
    catalog: nativeCatalog,
    live: { directories: { values: [dir] } },
    ctx: { sessions: { scope: () => ({ effect: () => () => {} }) } },
    directoryFor: () => dir,
  }
  const disposeCatalogs = bindHostModelCatalogs(
    { on: () => () => {}, remote: { $on: () => () => {} } },
    resolver,
    {
      async call(channel, method, payload) {
        rpcCalls.push({ channel, method, payload })
        return { ok: true, value: { default: { provider: 'antigravity', model: 'gemini-4-neon' }, routableProviders: ['antigravity'], groups: [], failures: [] } }
      },
    },
  )
  await new Promise(r => setTimeout(r, 20))
  assert.equal(rpcCalls.some(c => c.method === 'models/catalog' && c.payload.__hostId === 'home'), true)
  assert.equal(rpcCalls.some(c => c.method === 'session/modelCatalog'), false)
  disposeCatalogs()
})

test('0.3.0-rc.3 / 0.3.x range recognition and remote userQuestions timeout RPC routing', async () => {
  for (const ver of ['0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.9', '0.3.0', '0.3.1']) {
    assert.equal(isWeb030RuntimeVersion(ver), true, `expected ${ver} to match 0.3.x`)
    assert.equal(isWeb022RuntimeVersion(ver), true, `expected ${ver} to be >=0.2.2`)
    const resolved = resolveInstalledRuntimeConfig({
      historyEpoch: { datasetId: 'test-030-rc3', sequenceFormatGeneration: 1, generation: 1 },
    }, () => ver)
    assert.equal(resolved.upstreamVersion, ver)
  }
  assert.equal(isWeb030RuntimeVersion('0.4.0'), false)
  assert.equal(HOST_RPC_ALLOWLIST.includes('userQuestions/holdTimeout'), true)
  assert.equal(HOST_RPC_ALLOWLIST.includes('userQuestions/watchTimeout'), true)

  const remoteCalls = []
  const remoteStreams = []
  const hub = createBrowserHostHub({
    browserVersion: '0.3.0-rc.3',
    perHost: new Map([
      ['local', { carrier: { upstreamVersion: '0.3.0-rc.3', call: async () => ({ ok: true, value: {} }), open: async function* () {} }, label: 'Local' }],
      ['home', {
        label: 'Home',
        carrier: {
          upstreamVersion: '0.3.0-rc.3',
          async call(endpoint, payload) {
            remoteCalls.push({ endpoint, payload })
            return { ok: true, value: { held: true } }
          },
          async *open(endpoint, payload) {
            remoteStreams.push({ endpoint, payload })
            yield { type: 'countdown', remainingMs: 15000 }
            yield { type: 'held' }
          },
        },
      }],
    ]),
  })
  const holdRes = await hub.call('userQuestions/holdTimeout', { args: { agentId: 'sess-9__home', id: 'q-1' } })
  assert.deepEqual(holdRes, { ok: true, value: { held: true } })
  assert.equal(remoteCalls.length, 1)
  assert.equal(remoteCalls[0].endpoint, 'userQuestions/holdTimeout')
  assert.equal(remoteCalls[0].payload.args.agentId, 'sess-9')

  const frames = []
  for await (const frame of hub.openStream('userQuestions/watchTimeout', { args: { agentId: 'sess-9__home', id: 'q-1' } })) {
    frames.push(frame)
  }
  assert.equal(remoteStreams.length, 1)
  assert.equal(remoteStreams[0].endpoint, 'userQuestions/watchTimeout')
  assert.equal(remoteStreams[0].payload.args.agentId, 'sess-9')
  assert.equal(frames.length, 2)
  assert.deepEqual(frames[0], { type: 'countdown', remainingMs: 15000 })
})

test('0.3.0-rc.4 pluginManager/listBundles options contract, ResultValue spec.create fallback, and direct-local routing', () => {
  // 1. pluginManager/listBundles and pluginManager/listPlugins bypass BFF allowlist and go direct-local
  assert.equal(HOST_RPC_ALLOWLIST.includes('pluginManager/listBundles'), false)
  assert.equal(HOST_RPC_ALLOWLIST.includes('pluginManager/listPlugins'), false)
  assert.equal(HOST_RPC_ALLOWLIST.includes('permissionPresets/catalog'), true)

  // 2. adminCatalogRequest accepts 0.3.0-rc.4 { args: { options: {} } } and { args: { options: { names } } }
  assert.deepEqual(adminCatalogRequest('pluginManager/listBundles', { args: {} }, '0.3.0-rc.4'), { args: {} })
  assert.deepEqual(adminCatalogRequest('pluginManager/listBundles', { args: { options: {} } }, '0.3.0-rc.4'), { args: {} })
  assert.deepEqual(adminCatalogRequest('pluginManager/listBundles', { args: { options: {} } }, '0.3.0-rc.3'), { args: {} })
  assert.deepEqual(
    adminCatalogRequest('pluginManager/listBundles', { args: { options: { names: ['dsh-remote-hosts'] } } }, '0.3.0-rc.4'),
    { args: { options: { names: ['dsh-remote-hosts'] } } },
  )
  assert.throws(
    () => adminCatalogRequest('pluginManager/listBundles', { args: { bogus: 1 } }, '0.3.0-rc.4'),
    err => err?.code === 'runtime-interface/protocol-error',
  )
  assert.throws(
    () => adminCatalogRequest('pluginManager/listBundles', { args: { options: { names: [123] } } }, '0.3.0-rc.4'),
    err => err?.code === 'runtime-interface/protocol-error',
  )

  // 3. extractDescriptorResultSchema supports both legacy result.create and 0.3.0-rc.4 ResultValue result.spec.create
  const legacySchema = { kind: 'legacy' }
  const rc4SpecSchema = { kind: 'rc4-spec' }
  assert.equal(extractDescriptorResultSchema({ result: { create: () => legacySchema } }), legacySchema)
  assert.equal(extractDescriptorResultSchema({ result: { spec: { create: () => rc4SpecSchema } } }), rc4SpecSchema)
  assert.equal(extractDescriptorResultSchema({ result: {} }), undefined)
})

test('HMR cascade prevention: runtime-interface top-level inject excludes hot-reloadable controllers and survives sessionController hot-swap', async () => {
  // 1. Only stable core transport services may be in top-level inject
  assert.deepEqual([...runtimeInterfaceInject].sort(), ['connection', 'typertGateway', 'webServer'])
  for (const forbidden of ['sessionController', 'workspaceController', 'subagents', 'commands', 'goals', 'agentPresets', 'sessionPersistence', 'agentDefaultModel', 'llm']) {
    assert.equal(runtimeInterfaceInject.includes(forbidden), false, `${forbidden} must not be top-level injected`)
  }

  // 2. Simulate Cordis HMR hot-swapping sessionController & agentPresets without disposing runtimeInterface
  const subscribers = new Map()
  let currentSessionCtrl = { async list() { return { ok: true, value: { items: [{ sessionId: 'v1' }] } } } }
  let currentPresets = { async remoteExportList() { return { ok: true, value: { presets: [{ id: 'p1' }], authorable: false, hasDocument: false } } } }
  let provided
  const services = {
    typertGateway: { on() { return () => {} } },
    webServer: { host: '127.0.0.1', port: 54321 },
    connection: {
      browserPeer: {},
      admit: () => ({ peer: { principal: { kind: 'owner' } } }),
      requestRejection: () => undefined,
      authenticatedUrl: base => `${base}?token=t`,
      rpc: { handle: () => () => {} },
    },
    get sessionController() { return currentSessionCtrl },
    get agentPresets() { return currentPresets },
    workspaceController: { async list() { return { ok: true, value: { workspaces: [] } } } },
    subagents: {},
    commands: {},
    goals: {},
    sessionPersistence: {},
  }
  const fakeCtx = {
    ...services,
    get: name => services[name],
    provide(name, value) { if (name === 'runtimeInterface') provided = value },
    inject(deps, cb) {
      if (Array.isArray(deps) && deps.length === 1) {
        const key = deps[0]
        if (key === 'configEditor') return { dispose() {} }
        const cleanup = cb({ [key]: services[key], effect: () => () => {} })
        subscribers.set(key, { cb, cleanup })
      }
      return { dispose() {} }
    },
  }
  await applyRuntimeInterface(fakeCtx, {
    upstreamVersion: '0.3.0-rc.4',
    historyEpoch: { datasetId: 'test-hmr', sequenceFormatGeneration: 4, generation: 1 },
  })
  assert.ok(provided, 'runtimeInterface must be provided')
  const r1 = await provided.session.list({ _request: {} })
  assert.equal(r1.value.items[0].sessionId, 'v1')
  const p1 = await provided.mobileHost.presets()
  assert.equal(p1.presets[0].id, 'p1')

  // Hot-swap sessionController & agentPresets (dispose old -> mount new) WITHOUT re-running applyRuntimeInterface
  subscribers.get('sessionController')?.cleanup?.()
  currentSessionCtrl = { async list() { return { ok: true, value: { items: [{ sessionId: 'v2-after-hmr' }] } } } }
  subscribers.get('sessionController')?.cb?.({ sessionController: currentSessionCtrl })

  subscribers.get('agentPresets')?.cleanup?.()
  currentPresets = { async remoteExportList() { return { ok: true, value: { presets: [{ id: 'p2-after-hmr' }], authorable: false, hasDocument: false } } } }
  subscribers.get('agentPresets')?.cb?.({ agentPresets: currentPresets })

  const r2 = await provided.session.list({ _request: {} })
  assert.equal(r2.value.items[0].sessionId, 'v2-after-hmr', 'existing runtimeInterface instance must seamlessly route to hot-swapped sessionController')
  const p2 = await provided.mobileHost.presets()
  assert.equal(p2.presets[0].id, 'p2-after-hmr', 'existing runtimeInterface instance must seamlessly route to hot-swapped agentPresets')

  // 3. Real Cordis 4.2 Context strict inject guard + live fiber reload test
  const { Context } = await import('@deepseek-ai/cordis')
  const cordisCtx = new Context()
  cordisCtx.provide('typertGateway', { on() { return () => {} } })
  cordisCtx.provide('webServer', { host: '127.0.0.1', port: 54322 })
  cordisCtx.provide('connection', {
    browserPeer: {},
    admit: () => ({ peer: { principal: { kind: 'owner' } } }),
    requestRejection: () => undefined,
    authenticatedUrl: base => `${base}?token=t`,
    rpc: { handle: () => () => {} },
  })
  const riFiber = cordisCtx.plugin({ name: 'runtime-interface', inject: runtimeInterfaceInject, apply: applyRuntimeInterface }, {
    upstreamVersion: '0.3.0-rc.4',
    historyEpoch: { datasetId: 'cordis-hmr', sequenceFormatGeneration: 4, generation: 1 },
  })
  await riFiber.await()
  const riInstance = cordisCtx.get('runtimeInterface')
  assert.ok(riInstance, 'real Cordis Context must boot runtimeInterface before sessionController mounts')

  // Mount sessionController v1, then dispose & remount v2 -> runtimeInterface fiber must NOT dispose!
  const sc1 = cordisCtx.plugin({
    name: 'mock-sc-1',
    apply(c) { c.provide('sessionController', { async list() { return { ok: true, value: { items: [{ sessionId: 'cordis-v1' }] } } } }) },
  })
  await sc1.await()
  assert.equal((await riInstance.session.list({ _request: {} })).value.items[0].sessionId, 'cordis-v1')

  await sc1.dispose()
  const sc2 = cordisCtx.plugin({
    name: 'mock-sc-2',
    apply(c) { c.provide('sessionController', { async list() { return { ok: true, value: { items: [{ sessionId: 'cordis-v2' }] } } } }) },
  })
  await sc2.await()
  assert.equal(cordisCtx.get('runtimeInterface'), riInstance, 'runtimeInterface instance identity must remain unchanged across sessionController reload')
  assert.equal((await riInstance.session.list({ _request: {} })).value.items[0].sessionId, 'cordis-v2')
  await sc2.dispose()
  await riFiber.dispose()
})

test('0.4.0 forward compatibility: version recognition, session/page<->events fallback, new RPC routing, and workspace environments', async () => {
  // 1. Version recognition preserves 0.3.x and accepts 0.4.x alpha/rc/stable
  assert.equal(WEB_040_ALPHA1_RUNTIME_VERSION, '0.4.0-alpha.1')
  assert.equal(isWeb040RuntimeVersion('0.4.0-alpha.1'), true)
  assert.equal(isWeb040RuntimeVersion('0.4.0'), true)
  assert.equal(isWeb040RuntimeVersion('0.3.0-rc.5'), false)
  assert.equal(isWeb030PlusRuntimeVersion('0.3.0-rc.5'), true)
  assert.equal(isWeb030PlusRuntimeVersion('0.4.0-alpha.1'), true)
  assert.equal(isWeb022RuntimeVersion('0.4.0-alpha.1'), true)
  assert.equal(officeUpstreamEndpoint('officeToPdf/render', '0.4.0-alpha.1'), 'officeKit/render')

  const resolved040 = resolveInstalledRuntimeConfig({
    historyEpoch: { datasetId: 'test-040', sequenceFormatGeneration: 4, generation: 1 },
  }, () => '0.4.0-alpha.1')
  assert.equal(resolved040.upstreamVersion, '0.4.0-alpha.1')

  // 2. Carrier endpoint remapping: session/page -> session/events on 0.4.x; unchanged on 0.3.x and 0.2.x (which support both)
  const seenCalls = []
  const mkCarrier = upstreamVersion => wrapHostCarrier({
    hostId: 'h1',
    upstreamVersion,
    carrier: {
      async call(endpoint, payload) {
        seenCalls.push({ upstreamVersion, endpoint, payload })
        return { ok: true, value: { records: [], hasMore: false } }
      },
      async *open() {},
    },
  })
  await mkCarrier('0.4.0-alpha.1').call('session/page', { args: { request: { address: { kind: 'session', sessionId: 's1' } } } })
  await mkCarrier('0.3.0-rc.5').call('session/page', { args: { request: { address: { kind: 'session', sessionId: 's1' } } } })
  await mkCarrier('0.2.2-rc.5').call('session/events', { args: { request: { address: { kind: 'session', sessionId: 's1' } } } })
  assert.equal(seenCalls[0].endpoint, 'session/events')
  assert.equal(seenCalls[1].endpoint, 'session/page')
  assert.equal(seenCalls[2].endpoint, 'session/events')

  // 3. RuntimeInterface local session.page() transparently delegates to sessionController.events() on 0.4.0 where .page() was removed
  const eventsCalls = []
  const ri040 = createRuntimeInterface({
    upstreamVersion: '0.4.0-alpha.1',
    historyEpoch: { datasetId: 'ds-040', sequenceFormatGeneration: 4, generation: 1 },
    sessionController: {
      async events(req) {
        eventsCalls.push(req)
        return { ok: true, value: { records: [], hasMore: false } }
      },
      async resumeQueue(req) {
        return { ok: true, value: { resumed: true, sessionId: req.sessionId } }
      },
    },
    workspaceController: {
      async checkResources(req) { return { ok: true, value: { unavailable: [] } } },
      async updateEnvironment(req) { return { ok: true, value: { environment: { environmentId: req.environmentId, resources: req.resources, createdAt: 't', updatedAt: 't' } } } },
    },
    connection: { browserPeer: {}, admit: () => ({ peer: { principal: { kind: 'owner' } } }), requestRejection: () => undefined, authenticatedUrl: u => u },
    typertGateway: { on() { return () => {} } },
    webServer: { host: '127.0.0.1', port: 54323 },
  })
  const pageRes = await ri040.session.page({ address: { kind: 'session', sessionId: 's-mobile' } })
  assert.equal(pageRes.ok, true)
  assert.equal(eventsCalls.length, 1)
  assert.equal(eventsCalls[0].address.sessionId, 's-mobile')
  const resumeRes = await ri040.session.resumeQueue({ sessionId: 's-mobile' })
  assert.equal(resumeRes.ok, true)

  // 4. BrowserHostHub: allowlist + identity routing for session/resumeQueue, agentPresets/label, workspace/updateEnvironment, workspace/checkResources, plus workspace/follow 0.4 environments/replace/environment/environmentRemoved
  for (const ep of ['session/resumeQueue', 'agentPresets/label', 'workspace/updateEnvironment', 'workspace/checkResources']) {
    assert.equal(HOST_RPC_ALLOWLIST.includes(ep), true, `${ep} must be in HOST_RPC_ALLOWLIST`)
  }
  const bootScript = createBrowserBootstrapScript({ hosts: [{ hostId: 'local', label: 'Local' }] })
  assert.match(bootScript, /'worktreeUi\/'/)
  assert.match(bootScript, /'speech\/'/)

  const remoteCalls = []
  const hub = createBrowserHostHub({
    browserVersion: '0.4.0-alpha.1',
    selectedHost: 'local',
    perHost: {
      local: {
        upstreamVersion: '0.4.0-alpha.1',
        async call(endpoint, payload) {
          return { ok: true, value: { host: 'local', endpoint, payload } }
        },
        async *open(endpoint) {
          if (endpoint === 'workspace/follow') {
            yield {
              type: 'baseline',
              value: {
                items: [{ workspaceId: 'w-loc', defaultEnvironmentId: 'env-loc', path: '/loc', title: 'Local', sessionIds: [], createdAt: 't1', updatedAt: 't1' }],
                environments: [{ environmentId: 'env-loc', resources: [{ kind: 'dir', path: '/loc' }], createdAt: 't1', updatedAt: 't1' }],
                archivedSessionIds: [],
                pinnedSessionIds: [],
              },
            }
          }
        },
      },
      home: {
        upstreamVersion: '0.4.0-alpha.1',
        async call(endpoint, payload) {
          remoteCalls.push({ endpoint, payload })
          if (endpoint === 'workspace/updateEnvironment') {
            return { ok: true, value: { environment: { environmentId: payload.args.request.environmentId, resources: payload.args.request.resources, createdAt: 't1', updatedAt: 't2' } } }
          }
          if (endpoint === 'workspace/checkResources') {
            return { ok: true, value: { unavailable: [] } }
          }
          return { ok: true, value: { echoed: payload.args } }
        },
        async *open(endpoint) {
          if (endpoint === 'workspace/follow') {
            yield {
              type: 'baseline',
              value: {
                items: [{ workspaceId: 'w-home', defaultEnvironmentId: 'env-home', path: '/home', title: 'Home', sessionIds: [], createdAt: 't1', updatedAt: 't1' }],
                environments: [{ environmentId: 'env-home', resources: [{ kind: 'dir', path: '/home' }], createdAt: 't1', updatedAt: 't1' }],
                archivedSessionIds: [],
                pinnedSessionIds: [],
              },
            }
            yield {
              type: 'environment',
              environment: { environmentId: 'env-home', resources: [{ kind: 'dir', path: '/home' }, { kind: 'dir', path: '/extra' }], createdAt: 't1', updatedAt: 't2' },
            }
            yield {
              type: 'replace',
              value: {
                items: [{ workspaceId: 'w-home', defaultEnvironmentId: 'env-home-2', path: '/home2', title: 'Home2', sessionIds: [], createdAt: 't1', updatedAt: 't3' }],
                environments: [{ environmentId: 'env-home-2', resources: [{ kind: 'dir', path: '/home2' }], createdAt: 't3', updatedAt: 't3' }],
                archivedSessionIds: [],
                pinnedSessionIds: [],
              },
            }
          }
        },
      },
    },
  })

  // Route composite IDs to remote host 'home' and unwrap raw IDs
  const rqRes = await hub.call('session/resumeQueue', { args: { request: { sessionId: 'sess-1__home' } } })
  assert.equal(rqRes.ok, true)
  assert.equal(remoteCalls.at(-1).payload.args.request.sessionId, 'sess-1')

  const labelRes = await hub.call('agentPresets/label', { args: { agentId: 'sess-1__home' } })
  assert.equal(labelRes.ok, true)
  assert.equal(remoteCalls.at(-1).payload.args.agentId, 'sess-1')

  const updEnvRes = await hub.call('workspace/updateEnvironment', {
    args: { request: { environmentId: 'env-home__home', resources: [{ kind: 'dir', path: '/home' }] } },
  })
  assert.equal(updEnvRes.ok, true)
  assert.equal(remoteCalls.at(-1).payload.args.request.environmentId, 'env-home')
  assert.equal(updEnvRes.value.environment.environmentId, 'env-home__home')

  const checkRes = await hub.call('workspace/checkResources', {
    __hostId: 'home',
    args: { request: { resources: [{ kind: 'dir', path: '/home' }] } },
  })
  assert.equal(checkRes.ok, true)
  assert.deepEqual(checkRes.value.unavailable, [])

  // Aggregate workspace/follow preserves scoped environments + handles environment & replace frames
  const ac = new AbortController()
  const wsFrames = []
  for await (const frame of hub.open('workspace/follow', { args: {} }, ac.signal)) {
    wsFrames.push(frame)
    if (wsFrames.some(f => f.type === 'environmentRemoved') && wsFrames.some(f => f.type === 'environment' && f.environment?.environmentId === 'env-home-2__home')) {
      ac.abort()
      break
    }
  }
  const baseline = wsFrames.find(f => f.type === 'baseline')
  assert.ok(baseline, 'workspace/follow must emit merged baseline')
  assert.deepEqual(baseline.value.items.map(i => i.defaultEnvironmentId).sort(), ['env-home__home', 'env-loc'])
  assert.deepEqual(baseline.value.environments.map(e => e.environmentId).sort(), ['env-home__home', 'env-loc'])
  assert.ok(wsFrames.some(f => f.type === 'environment' && f.environment.environmentId === 'env-home__home' && f.environment.resources.length === 2))
  assert.ok(wsFrames.some(f => f.type === 'environmentRemoved' && f.environmentId === 'env-home__home'))
  assert.ok(wsFrames.some(f => f.type === 'environment' && f.environment.environmentId === 'env-home-2__home'))
})

test('remote HTML open-browser proxy serves HTML + sibling .assets/ over isolated loopback and blocks path traversal', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-browser-preview-'))
  const cache = new FilePreviewCache(tmpDir)
  const files = new Map([
    ['/home/u/3506研究/compare.html', Buffer.from('<html><script src="compare.assets/app.js"></script></html>')],
    ['/home/u/3506研究/compare.assets/app.js', Buffer.from('console.log("ok")')],
    ['/home/u/3506研究/note.txt', Buffer.from('plain text')],
  ])
  const remoteHost = {
    async call(endpoint, payload) {
      if (endpoint === 'workspaceFiles/stat') {
        const p = payload.args.path
        const buf = files.get(p)
        if (!buf) return { ok: false, error: { code: 'not-found', message: 'missing' } }
        return { ok: true, value: { absolutePath: p, bytes: buf.length, version: 'v1-' + buf.length, type: 'file' } }
      }
      return { ok: false, error: { code: 'not-found', message: 'unexpected' } }
    },
    async raw(urlPath, init) {
      const body = JSON.parse(init.body)
      if (urlPath === '/api/workspaceFiles/readBytes') {
        const p = body.payload.args.path
        const buf = files.get(p)
        if (!buf) return new Response(JSON.stringify({ type: 'server-response', rpcId: body.rpcId, result: { ok: false, error: { code: 'not-found', message: 'missing' } } }), { status: 200, headers: { 'content-type': 'application/json' } })
        const form = new FormData()
        form.set('metadata', JSON.stringify({
          type: 'server-response',
          rpcId: body.rpcId,
          result: { ok: true, value: { absolutePath: p, version: 'v1-' + buf.length, bytes: buf.length, offset: 0, data: null, eof: true } },
          attachments: [{ path: ['data'], part: 'data', codec: 'bytes' }],
        }))
        form.set('data', new Blob([buf]))
        return new Response(form, { status: 200 })
      }
      return new Response('unexpected', { status: 404 })
    },
  }
  const handler = createFilePreviewHandler(
    { ownerRequestRejection: () => undefined },
    new Map([['ubuntu', remoteHost]]),
    id => ({ hostId: 'ubuntu', rawId: id.replace(/__ubuntu$/, '') }),
    () => cache,
  )
  const postJson = async body => {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
      url: FILE_PREVIEW_PATH,
      method: 'POST',
      headers: {},
    })
    let status = 0, payload = ''
    const res = {
      headersSent: false,
      once() {}, removeListener() {},
      writeHead(code) { status = code; this.headersSent = true },
      end(chunk = '') { payload += String(chunk) },
    }
    await handler(req, res)
    return { status, body: payload }
  }
  try {
    // Non-HTML rejected with 400
    const badRes = await postJson({ sessionId: 's1__ubuntu', path: '/home/u/3506研究/note.txt', action: 'open-browser' })
    assert.equal(badRes.status, 400)

    // HTML returns isolated loopback browserUrl
    const okRes = await postJson({ sessionId: 's1__ubuntu', path: '/home/u/3506研究/compare.html', action: 'open-browser' })
    assert.equal(okRes.status, 200)
    const parsed = JSON.parse(okRes.body)
    assert.equal(parsed.opened, true)
    assert.match(parsed.browserUrl, /^http:\/\/127\.0\.0\.1:\d+\/media\/[^/]+\/browser\/[a-f0-9]+\/compare\.html$/)

    // Live GET main HTML
    const htmlFetch = await fetch(parsed.browserUrl)
    assert.equal(htmlFetch.status, 200)
    assert.match(htmlFetch.headers.get('content-type') || '', /text\/html/)
    assert.equal(htmlFetch.headers.get('content-security-policy'), null)
    assert.match(await htmlFetch.text(), /compare\.assets\/app\.js/)

    // Live GET sibling .assets/ JS file from remote host
    const assetUrl = new URL('compare.assets/app.js', parsed.browserUrl).href
    const assetFetch = await fetch(assetUrl)
    assert.equal(assetFetch.status, 200)
    assert.match(assetFetch.headers.get('content-type') || '', /text\/javascript/)
    assert.equal(await assetFetch.text(), 'console.log("ok")')

    // Directory traversal (%2e%2e / ..%2f) is blocked with 403 or 404
    const travUrl = parsed.browserUrl.replace('compare.html', '..%2fsecret.txt')
    const travFetch = await fetch(travUrl)
    assert.equal(travFetch.status, 403)
    const travUrl2 = parsed.browserUrl.replace('compare.html', '%2e%2e/secret.txt')
    const travFetch2 = await fetch(travUrl2)
    assert.ok(travFetch2.status === 403 || travFetch2.status === 404)
  } finally {
    try { await cache.mediaServer?.close?.() } catch {}
    try { await cache.dispose?.() } catch {}
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('remote host session/control reconnect never resets browser $events when idle sessions drop or keys clear', async () => {
  const mkStream = signal => {
    const queue = []
    let wake
    let ended = false
    const onAbort = () => { ended = true; wake?.(); wake = undefined }
    signal?.addEventListener('abort', onAbort, { once: true })
    return {
      push(v) { queue.push(v); wake?.(); wake = undefined },
      end() { ended = true; wake?.(); wake = undefined },
      async *[Symbol.asyncIterator]() {
        try {
          while (true) {
            while (queue.length) yield queue.shift()
            if (ended || signal?.aborted) return
            await new Promise(r => { wake = r })
          }
        } finally {
          signal?.removeEventListener('abort', onAbort)
        }
      },
    }
  }
  const controls = []
  const hub = createBrowserHostHub({
    browserVersion: '0.3.0-rc.5',
    selectedHost: 'local',
    retryDelayMs: 5,
    perHost: {
      peer: {
        upstreamVersion: '0.3.0-rc.5',
        async call() { return { ok: true, value: {} } },
        async *open(endpoint, _payload, signal) {
          if (endpoint === '$events') {
            yield { type: 'ready', clientId: 'peer-client', host: { home: '/peer' } }
            if (!signal?.aborted) await new Promise(r => signal?.addEventListener('abort', r, { once: true }))
            return
          }
          if (endpoint === 'session/control') {
            const s = mkStream(signal)
            controls.push(s)
            yield* s
          }
        },
      },
    },
  })
  const ac = new AbortController()
  try {
    const events = hub.open('$events', { __pageId: 'p1', args: {} }, ac.signal)
    const ctrl = hub.open('session/control', { __pageId: 'p1', args: {} }, ac.signal)
    assert.equal((await events.next()).value.type, 'ready')

    // Initial baseline has idle session s-idle and active session s-live (with userQuestions)
    const firstCtrl = ctrl.next()
    while (controls.length < 1) await new Promise(r => setTimeout(r, 5))
    controls[0].push({
      type: 'baseline',
      value: {
        projections: {
          's-idle': { asOfSeq: 50, values: { title: 'Old Idle' } },
          's-live': { asOfSeq: 10, values: { title: 'Live', userQuestions: { active: [{ id: 'q1' }] } } },
        },
      },
    })
    assert.equal((await firstCtrl).value.type, 'baseline')

    // Case 1: peer drops & reconnects with s-idle evicted and s-live updated (seq 10 -> 12).
    // Neither session/control nor $events should close!
    const deltaP = ctrl.next()
    controls[0].end()
    while (controls.length < 2) await new Promise(r => setTimeout(r, 5))
    controls[1].push({
      type: 'baseline',
      value: {
        projections: {
          's-live': { asOfSeq: 12, values: { title: 'Live Updated', userQuestions: { active: [{ id: 'q1' }] } } },
        },
      },
    })
    const delta = await deltaP
    assert.equal(delta.done, false, 'evicted idle sessions must not close session/control')
    assert.equal(delta.value.type, 'projection')
    assert.equal(delta.value.sessionId, 's-live__peer')

    // Case 2: peer drops & reconnects with s-live clearing userQuestions at higher seq (12 -> 15).
    // Only session/control ends cleanly to let RemoteSnapshotStream reopen; $events MUST remain open!
    let eventsClosed = false
    const evWatch = events.next().then(r => { if (r.done) eventsClosed = true })
    const closeP = ctrl.next()
    controls[1].end()
    while (controls.length < 3) await new Promise(r => setTimeout(r, 5))
    controls[2].push({
      type: 'baseline',
      value: {
        projections: {
          's-live': { asOfSeq: 15, values: { title: 'Live Updated' } },
        },
      },
    })
    assert.equal((await closeP).done, true, 'cleared projection key silently closes only session/control')
    await new Promise(r => setTimeout(r, 30))
    assert.equal(eventsClosed, false, '$events must NOT be reset when a remote projection key clears at higher seq')

    // Case 3: peer drops & reconnects with a dynamic projection changing at the SAME asOfSeq (15 -> 15).
    // Only session/control reopens silently; $events MUST remain open (no UI "未命名" / "Reconnecting..." flash)!
    const ctrl2 = hub.open('session/control', { __pageId: 'p1', args: {} }, ac.signal)
    const firstCtrl2 = ctrl2.next()
    while (controls.length < 4) await new Promise(r => setTimeout(r, 5))
    controls[3].push({
      type: 'baseline',
      value: {
        projections: {
          's-live': { asOfSeq: 15, values: { title: 'Live Updated', sessionStats: { elapsedMs: 1000 } } },
        },
      },
    })
    assert.equal((await firstCtrl2).value.type, 'baseline')
    const sameSeqCloseP = ctrl2.next()
    controls[3].end()
    while (controls.length < 5) await new Promise(r => setTimeout(r, 5))
    controls[4].push({
      type: 'baseline',
      value: {
        projections: {
          's-live': { asOfSeq: 15, values: { title: 'Live Updated', sessionStats: { elapsedMs: 2500 } } },
        },
      },
    })
    assert.equal((await sameSeqCloseP).done, true, 'same-asOfSeq dynamic projection diff silently closes only session/control')
    await new Promise(r => setTimeout(r, 30))
    assert.equal(eventsClosed, false, '$events must NOT be reset when a remote projection value mutates at the same asOfSeq')
    void evWatch
  } finally {
    ac.abort()
  }
})

test('0.4.0-rc.1 searchStream multi-host aggregation + workspaceFiles/search and location<->path cross-version adaptation', async () => {
  // 1. workspaceIdentityReferences accepts both 0.3.x path and 0.4.0-rc.1 location, including workspaceFiles/search
  assert.deepEqual(
    workspaceIdentityReferences('workspaceFiles/search', { workspaceFileScopeId: 's1__home', location: { path: '/repo' }, request: { query: 'foo' } }),
    [{ value: 's1__home', path: 'args.workspaceFileScopeId' }],
  )
  assert.deepEqual(
    workspaceIdentityReferences('workspaceFiles/list', { workspaceFileScopeId: 's1', location: { path: '/repo' } }),
    [{ value: 's1', path: 'args.workspaceFileScopeId' }],
  )
  assert.deepEqual(
    workspaceIdentityReferences('workspaceFiles/list', { workspaceFileScopeId: 's1', path: '/repo' }),
    [{ value: 's1', path: 'args.workspaceFileScopeId' }],
  )

  // 2. adaptWorkspaceFileArgs translates path <-> location according to upstreamVersion
  assert.deepEqual(
    adaptWorkspaceFileArgs('workspaceFiles/stat', { workspaceFileScopeId: 's1', path: '/a/b.txt' }, '0.4.0-rc.1'),
    { workspaceFileScopeId: 's1', location: { path: '/a/b.txt' } },
  )
  assert.deepEqual(
    adaptWorkspaceFileArgs('workspaceFiles/list', { workspaceFileScopeId: 's1', location: { path: '/a' } }, '0.3.0-rc.5'),
    { workspaceFileScopeId: 's1', path: '/a' },
  )
  assert.deepEqual(
    adaptWorkspaceFileArgs('workspaceFiles/search', { workspaceFileScopeId: 's1', location: { path: '/a' }, request: { query: 'hi' } }, '0.4.0-rc.1'),
    { workspaceFileScopeId: 's1', location: { path: '/a' }, request: { query: 'hi' } },
  )

  // 3. BrowserHostHub: session/searchStream aggregates 0.4.0-rc.1 stream host + 0.3.0-rc.5 legacy search host + scopes seen[]
  assert.equal(HOST_RPC_ALLOWLIST.includes('session/searchStream'), true)
  assert.equal(HOST_RPC_ALLOWLIST.includes('workspaceFiles/search'), true)

  const received = { local: [], home: [] }
  const hub = createBrowserHostHub({
    browserVersion: '0.4.0-rc.1',
    selectedHost: 'local',
    perHost: {
      local: {
        upstreamVersion: '0.4.0-rc.1',
        async call(endpoint, payload) {
          received.local.push({ endpoint, payload })
          if (endpoint === 'workspaceFiles/search') {
            return { ok: true, value: { matches: [{ path: 'src/app.js', type: 'file' }], truncated: false } }
          }
          return { ok: true, value: {} }
        },
        async *open(endpoint, payload) {
          received.local.push({ endpoint, payload })
          if (endpoint === 'session/searchStream') {
            yield {
              type: 'matches',
              items: [{ sessionId: 's-loc-2', title: 'Local Hit', field: 'prompt', snippet: 'hello local', highlights: [{ start: 0, end: 5 }] }],
            }
            yield { type: 'done', hasMore: true, available: true, complete: true }
          }
        },
      },
      home: {
        upstreamVersion: '0.3.0-rc.5',
        async call(endpoint, payload) {
          received.home.push({ endpoint, payload })
          if (endpoint === 'session/search') {
            return { ok: true, value: { items: [{ sessionId: 's-home-1', title: 'Home Hit', snippet: 'hello home' }], hasMore: false } }
          }
          if (endpoint === 'workspaceFiles/list') {
            return { ok: true, value: { path: '', entries: [{ name: 'README.md', type: 'file' }] } }
          }
          return { ok: true, value: {} }
        },
        async *open() {},
      },
    },
  })

  // 0.4.0-rc.1 browser calling workspaceFiles/list with `location` against 0.3.0-rc.5 `home` auto-converts to `path`
  const listHome = await hub.call('workspaceFiles/list', {
    args: { workspaceFileScopeId: 's-home-1__home', location: { path: '/repo' } },
  })
  assert.equal(listHome.ok, true)
  assert.equal(received.home[0].payload.args.path, '/repo')
  assert.equal(received.home[0].payload.args.location, undefined)

  // 0.4.0-rc.1 browser calling workspaceFiles/search against 0.4.0-rc.1 `local` keeps `location`
  const searchFiles = await hub.call('workspaceFiles/search', {
    args: { workspaceFileScopeId: 's-loc-2', location: { path: '/local-repo' }, request: { query: 'app' } },
  })
  assert.equal(searchFiles.ok, true)
  assert.equal(searchFiles.value.matches[0].path, 'src/app.js')

  // Multi-host session/searchStream across 0.4.0-rc.1 + 0.3.0-rc.5 with seen[] filtering
  const frames = []
  for await (const frame of hub.open('session/searchStream', {
    args: { request: { query: 'hello', seen: ['s-loc-1', 's-home-seen__home'] } },
  }, new AbortController().signal)) {
    frames.push(frame)
  }
  const allIds = frames.filter(f => f.type === 'matches').flatMap(f => f.items.map(i => i.sessionId)).sort()
  assert.deepEqual(allIds, ['s-home-1__home', 's-loc-2'])
  assert.deepEqual(received.local.find(r => r.endpoint === 'session/searchStream').payload.args.request.seen, ['s-loc-1'])
  const doneFrame = frames.at(-1)
  assert.equal(doneFrame.type, 'done')
  assert.equal(doneFrame.hasMore, true)
  assert.equal(doneFrame.available, true)
  assert.equal(doneFrame.complete, true)
})

test('session-memory-guard-rc1: evicts strictly idle agents & cold cache while protecting active/followed sessions', async () => {
  const { createSessionMemoryGuard, sharedFollowedSessions, sharedFollowListeners } = await import('../packages/session-memory-guard-rc1/src/index.js')
  const { BrowserHostHub } = await import('../packages/browser-host-hub-rc1/src/index.js')

  let clock = 1_000_000
  const liveAgents = new Map()
  const disposed = []
  const listeners = new Map()
  const pendingActivities = new Map()

  const agents = {
    async create(id, { status = 'idle', seq = 10 } = {}) {
      const agent = { id, status, session: { id, seq } }
      liveAgents.set(id, agent)
      return {
        agent,
        async dispose() {
          disposed.push(id)
          liveAgents.delete(id)
        },
      }
    },
    async resume(id, opts) { return this.create(id, opts) },
    async createFromData(id, opts) { return this.create(id, opts) },
    list() { return [...liveAgents.values()] },
  }

  const obsCache = new Map([
    ['s-cold-idle', { refs: 0, revision: '1' }],
    ['s-cold-pinned', { refs: 1, revision: '2' }],
    ['s-cold-followed', { refs: 0, revision: '3' }],
  ])
  const sessionQuery = {
    _observations: {
      cacheCapacity: 5,
      cache: obsCache,
      evictPastCapacity() {},
      async read(sessionId) { return { sessionId } },
    },
  }

  const followedSessions = new Map()
  const followListeners = new Set()
  const ctx = {
    agents,
    sessionQuery,
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set())
      listeners.get(event).add(fn)
      return () => listeners.get(event).delete(fn)
    },
    async serial(event, payload) {
      if (event === 'workspace/session-activity') return pendingActivities.get(payload.sessionId) ?? []
      return []
    },
  }

  const guard = createSessionMemoryGuard(ctx, {
    now: () => clock,
    disableTimer: true,
    followedLocalSessions: followedSessions,
    followLocalSessionListeners: followListeners,
    idleEvictMs: 15 * 60_000,
    heavyIdleEvictMs: 5 * 60_000,
    heavyEventThreshold: 500,
    maxIdleLiveAgents: 2,
    minPressureIdleMs: 60_000,
    coldCacheCapacity: 1,
    coldIdleEvictMs: 3 * 60_000,
  })
  const stop = guard.start()

  try {
    // Cold cache capacity is dynamically capped to 1
    assert.equal(sessionQuery._observations.cacheCapacity, 1)

    // Register 5 agents via wrapped ctx.agents
    const rRunning = await agents.resume('s-running', { status: 'running', seq: 2000 })
    const rPending = await agents.resume('s-pending', { status: 'idle', seq: 2000 })
    pendingActivities.set('s-pending', [{ kind: 'approval' }])
    const rFollowed = await agents.resume('s-followed', { status: 'idle', seq: 2000 })
    const rHeavy = await agents.resume('s-heavy', { status: 'idle', seq: 1500 })
    const rLight = await agents.resume('s-light', { status: 'idle', seq: 50 })
    assert.ok(rRunning && rPending && rFollowed && rHeavy && rLight)

    // Wire BrowserHostHub with shared followedLocalSessions and open a live local session/follow
    followedSessions.set('s-cold-followed', 1)
    let releaseFollow
    const followClosed = new Promise(resolve => { releaseFollow = resolve })
    const hub = createBrowserHostHub({
      browserVersion: '0.4.0-rc.1',
      selectedHost: 'local',
      followedLocalSessions: followedSessions,
      followLocalSessionListeners: followListeners,
      perHost: {
        local: {
          upstreamVersion: '0.4.0-rc.1',
          async call() { return { ok: true, value: {} } },
          async *open(endpoint, payload, signal) {
            if (endpoint === 'session/follow') {
              yield { type: 'snapshot', header: { id: 's-followed' }, projections: {}, cursor: 1, records: [], hasMore: false }
              await new Promise(resolve => {
                signal.addEventListener('abort', resolve, { once: true })
                followClosed.then(resolve)
              })
            }
          },
        },
      },
    })

    const followAbort = new AbortController()
    const followIter = hub.open('session/follow', {
      args: { request: { address: { kind: 'session', sessionId: 's-followed' } } },
    }, followAbort.signal)[Symbol.asyncIterator]()
    const snap = await followIter.next()
    assert.equal(snap.value.type, 'snapshot')
    assert.equal(followedSessions.get('s-followed'), 1)

    // Seed cold timestamp at clock = 1_000_000, then advance 6 minutes (> heavyIdleEvictMs=5m & coldIdleEvictMs=3m, < idleEvictMs=15m)
    await guard.sweep()
    clock += 6 * 60_000
    const res1 = await guard.sweep()

    // Only s-heavy (seq=1500 >= 500, idle 6m >= 5m) and s-cold-idle (refs=0, unfollowed, idle 6m >= 3m) are evicted!
    assert.deepEqual(res1.liveEvicted, ['s-heavy'])
    assert.deepEqual(res1.coldEvicted, ['s-cold-idle'])
    assert.equal(liveAgents.has('s-running'), true)
    assert.equal(liveAgents.has('s-pending'), true)
    assert.equal(liveAgents.has('s-followed'), true)
    assert.equal(liveAgents.has('s-light'), true)
    assert.equal(obsCache.has('s-cold-pinned'), true)
    assert.equal(obsCache.has('s-cold-followed'), true)

    // Unfollow s-followed: refcount drops to 0 AND lastActivityAt resets so it is NOT evicted immediately
    followAbort.abort()
    releaseFollow()
    await followIter.return?.()
    assert.equal(followedSessions.has('s-followed'), false)

    const resAfterUnfollow = await guard.sweep()
    assert.deepEqual(resAfterUnfollow.liveEvicted, [])
    assert.equal(liveAgents.has('s-followed'), true)

    // Advance 6 more minutes (> heavyIdleEvictMs=5m for s-followed; total 12m < 15m for s-light)
    clock += 6 * 60_000
    const res2 = await guard.sweep()
    assert.deepEqual(res2.liveEvicted, ['s-followed'])
    assert.equal(liveAgents.has('s-light'), true)

    // Advance 4 more minutes (total 16m >= 15m for s-light)
    clock += 4 * 60_000
    const res3 = await guard.sweep()
    assert.deepEqual(res3.liveEvicted, ['s-light'])
    assert.deepEqual(disposed, ['s-heavy', 's-followed', 's-light'])
    assert.equal(guard.stats().totalLiveEvicted, 3)
    assert.equal(guard.stats().totalColdEvicted, 1)
  } finally {
    stop()
  }
  // Teardown cleanly restores original cacheCapacity and ctx.agents methods
  assert.equal(sessionQuery._observations.cacheCapacity, 5)
})





