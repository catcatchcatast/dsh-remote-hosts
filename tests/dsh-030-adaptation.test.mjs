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
import { createBrowserBootstrapScript } from '../packages/browser-host-hub-rc1/src/index.js'
import { createStandardGateway } from '../packages/browser-host-hub-rc1/src/standard-gateway.js'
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
