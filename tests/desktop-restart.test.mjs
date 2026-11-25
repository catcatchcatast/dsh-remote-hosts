import test from 'node:test'
import assert from 'node:assert/strict'
import { isWindowsDesktopHost } from '../packages/runtime-interface/src/desktop-restart.mjs'
import { publicHost } from '../packages/remote-hosts-settings-rc1/src/public.js'
import { createRemoteHostControl } from '../packages/rc1-host-carriers/src/index.js'

test('show Desktop restart for a connected Desktop and keep Web launch semantics', () => {
  const target = { kind: 'remote', runtime: 'desktop', state: 'connected', launch: 'none' }
  assert.equal(publicHost(target).restartAvailable, true)
  assert.equal(publicHost({ ...target, state: 'offline' }).restartAvailable, false)
  assert.equal(publicHost({ ...target, runtime: undefined }).restartAvailable, false)
  assert.equal(publicHost({ ...target, runtime: undefined, launch: 'systemd-user' }).restartAvailable, true)
  const host = { platform: 'win32', send() {}, execPath: 'C:/DSH/DeepSeek Harness.exe', argv: ['app', 'C:/DSH/node_modules/@deepseek-ai/dsh-desktop-host/lib/index.js'] }
  assert(isWindowsDesktopHost(host))
  assert(!isWindowsDesktopHost({ ...host, argv: ['app', 'web.js'] }))
})

test('forward one local-only restart on the selected Desktop transport', async () => {
  const target = { id: 'desktop', alias: 'desktop', configFile: 'ssh-config', localPort: 3100, remotePort: 3200, runtime: 'desktop' }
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
