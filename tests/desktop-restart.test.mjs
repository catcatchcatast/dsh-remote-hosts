import test from 'node:test'
import assert from 'node:assert/strict'
import { isWindowsDesktopHost } from '../packages/runtime-interface/src/desktop-restart.mjs'
import { publicHost } from '../packages/remote-hosts-settings-rc1/src/public.js'
import { createRemoteHostControl } from '../packages/rc1-host-carriers/src/index.js'

test('show gateway restart for any connected remote host and check Windows desktop identity', () => {
  const target = { kind: 'remote', transport: 'gateway', gatewayUrl: 'https://home.ts.net:58942', state: 'connected', enabled: true }
  assert.equal(publicHost(target).restartAvailable, true)
  assert.equal(publicHost({ ...target, state: 'offline' }).restartAvailable, false)
  assert.equal(publicHost({ ...target, enabled: false }).restartAvailable, false)
  const host = { platform: 'win32', send() {}, execPath: 'C:/DSH/DeepSeek Harness.exe', argv: ['app', 'C:/DSH/node_modules/@deepseek-ai/dsh-desktop-host/lib/index.js'] }
  assert(isWindowsDesktopHost(host))
  assert(!isWindowsDesktopHost({ ...host, argv: ['app', 'web.js'] }))
})

test('forward one local-only restart over the gateway transport', async () => {
  const target = { id: 'desktop', label: 'Desktop', transport: 'gateway', gatewayUrl: 'https://desktop.ts.net:58942', tokenFile: '/tmp/peer.token', runtime: 'desktop' }
  const perHost = new Map()
  const lifetime = new AbortController()
  const control = createRemoteHostControl({ seedTargets: [target], perHost, runtimeInterface: {}, lifetime: lifetime.signal })
  let calls = 0
  perHost.set(target.id, { async raw(path, init) {
    calls++
    assert.equal(path, '/remote-hosts/restart')
    assert.equal(init.method, 'POST')
    assert.deepEqual(JSON.parse(init.body).payload, { hostId: 'local' })
    if (calls > 1) throw new Error('connection lost')
    return Response.json({ result: { ok: true, value: { hosts: [{ id: 'local', restartState: 'requested' }] } } })
  } })
  await control.restart(target.id)
  await assert.rejects(control.restart(target.id), /connection lost/)
  assert.equal(calls, 2)
  lifetime.abort()
})

test('Linux web falls back to localRestartFallback when localRuntime reports unavailable', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { createDispatcher } = await import('../packages/remote-hosts/lib/modules/remote-hosts-settings-rc1/dispatch.js')
  const dir = mkdtempSync(join(tmpdir(), 'dsh-linux-restart-'))
  try {
    let fallbackCalls = 0
    let nativeCalls = 0
    const dispatch = createDispatcher({
      seedTargets: [],
      webPort: 3080,
      storeFile: join(dir, 'hosts.json'),
      helperReadable: () => false,
      control: { snapshot: () => ({ local: { state: 'connected' }, remotes: {} }) },
      localRuntime: {
        status: () => ({ available: false, state: 'unavailable' }),
        restart: async () => { nativeCalls++; throw new Error('LOCAL_RESTART_UNAVAILABLE') },
      },
      localRestartFallback: () => { fallbackCalls++ },
    })
    const st = await dispatch('status', {})
    assert.equal(st.ok, true)
    const local = st.value.hosts.find(h => h.id === 'local')
    assert.equal(local.restartAvailable, true)
    assert.equal(local.restartState, 'ready')

    const res = await dispatch('restart', { hostId: 'local' })
    assert.equal(res.ok, true)
    assert.equal(fallbackCalls, 1)
    assert.equal(nativeCalls, 0)
    assert.equal(res.value.hosts.find(h => h.id === 'local').restartState, 'requested')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
