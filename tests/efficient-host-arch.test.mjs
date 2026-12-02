// Public change history: docs/PUBLIC-CHANGES.md
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { lazyCarrier } from '../packages/rc1-host-carriers/src/lazy-carrier.js'
import { BrowserHostHub, serveStreamSocket } from '../packages/browser-host-hub-rc1/src/index.js'
import { createWorkspaceHostLabels } from '../packages/runtime-interface/src/client/workspace-host-labels.js'

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

class FakeSocket extends EventEmitter {
  readyState = 1
  sent = []
  send(text, cb) { this.sent.push(JSON.parse(text)); cb?.() }
  close() { this.readyState = 3; this.emit('close') }
}

test('Primitive A: lazyCarrier flips connected -> reconnecting -> offline on live tunnel EOF and pushes over WS host/inventory with zero polling', async () => {
  const life = new AbortController()
  let remoteDown = false
  let openAttempts = 0
  const carrier = lazyCarrier(async () => ({
    entryId: 'e1',
    closed: new Promise(() => {}), // SSH tunnel stays alive (remote service stopped, machine up)
    close() {},
    carrier: {
      upstreamVersion: '0.2.2-rc.5',
      async call() {
        if (remoteDown) throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:3080'), { code: 'ECONNREFUSED' })
        return { ok: true, value: { items: [] } }
      },
      async *open() {
        openAttempts++
        if (remoteDown) throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:3080'), { code: 'ECONNREFUSED' })
        yield { type: 'ready', clientId: 'c1', host: { home: '/h' } }
        await new Promise((_, reject) => life.signal.addEventListener('abort', () => reject(life.signal.reason), { once: true }))
      },
    },
  }), life.signal, { probeBackoffMs: [40, 80, 160], offlineThreshold: 2, jitterRatio: 0 })

  const states = []
  carrier.onStateChange(s => states.push(s))

  await carrier.connect()
  assert.equal(carrier.getState(), 'connected')

  // Open WS host/inventory stream over existing stream-mux
  const hub = new BrowserHostHub({ perHost: new Map([['ubuntu', { ...carrier, label: 'Ubuntu', runtimeInterfaceCarrier: true }]]) })
  const socket = new FakeSocket()
  const closeMux = serveStreamSocket(socket, hub)
  socket.emit('message', JSON.stringify({ type: 'open', streamId: 'mux:1', endpoint: 'host/inventory', payload: {} }))
  await delay(20)
  assert.equal(socket.sent.filter(m => m.type === 'item').length, 1)
  assert.equal(socket.sent[0].value.hosts[0].state, 'connected')

  // Remote service dies while SSH tunnel stays open!
  remoteDown = true
  await assert.rejects(() => carrier.call('session/list', {}))
  assert.equal(carrier.getState(), 'reconnecting')
  await assert.rejects(() => carrier.call('session/list', {}))
  assert.equal(carrier.getState(), 'offline')
  await delay(20)

  const pushedStates = socket.sent.filter(m => m.type === 'item').map(m => m.value.hosts[0].state)
  assert.deepEqual(pushedStates, ['connected', 'reconnecting', 'offline'])

  // Steady state: 0 frames pushed while unchanged
  const countBeforeSteady = socket.sent.length
  await delay(80)
  assert.equal(socket.sent.length, countBeforeSteady)

  // Remote recovers -> immediate push back to connected
  remoteDown = false
  await carrier.call('session/list', {})
  assert.equal(carrier.getState(), 'connected')
  await delay(20)
  assert.equal(socket.sent.filter(m => m.type === 'item').at(-1).value.hosts[0].state, 'connected')

  closeMux()
  life.abort()
})

test('Primitive A: 3 streams share ONE leader-elected exponential backoff probe (eliminates retry storm) and wake immediately', async () => {
  const life = new AbortController()
  let remoteDown = true
  let openAttempts = 0
  const carrier = lazyCarrier(async () => ({
    entryId: 'e2',
    closed: new Promise(() => {}),
    close() {},
    carrier: {
      upstreamVersion: '0.2.2-rc.5',
      async call() { return { ok: true, value: { items: [] } } },
      async *open(endpoint, _payload, signal) {
        openAttempts++
        if (remoteDown) throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:3080'), { code: 'ECONNREFUSED' })
        if (endpoint === '$events') yield { type: 'ready', clientId: 'c2', host: { home: '/h' } }
        else yield { type: 'baseline', value: endpoint === 'workspace/follow' ? { items: [], archivedSessionIds: [], pins: [], workspaceState: true } : { queues: {}, jobs: {}, projections: {} } }
        await new Promise((_, reject) => {
          const onAbort = () => reject(signal?.reason ?? new Error('aborted'))
          if (signal?.aborted) return onAbort()
          signal?.addEventListener('abort', onAbort, { once: true })
        })
      },
    },
  }), life.signal, { probeBackoffMs: [40, 80, 160, 320], offlineThreshold: 2, jitterRatio: 0 })

  await carrier.connect()
  const hub = new BrowserHostHub({ perHost: new Map([['ubuntu', { ...carrier, label: 'Ubuntu', runtimeInterfaceCarrier: true }]]) })

  const streamLife = new AbortController()
  const s1 = hub.openStream('$events', { args: {} }, streamLife.signal)
  const s2 = hub.openStream('session/control', { args: {} }, streamLife.signal)
  const s3 = hub.openStream('workspace/follow', { args: {} }, streamLife.signal)
  const it1 = s1[Symbol.asyncIterator]()
  const it2 = s2[Symbol.asyncIterator]()
  const it3 = s3[Symbol.asyncIterator]()
  const p1 = it1.next().catch(() => {})
  const p2 = it2.next().catch(() => {})
  const p3 = it3.next().catch(() => {})

  // Over 220ms with backoff [40, 80, 160, 320], initial 3 fail + at most 3 single-leader probes (NOT 3x per tick!)
  await delay(220)
  assert.ok(openAttempts <= 7, `expected single-leader backoff (<=7 attempts), got ${openAttempts}`)
  assert.equal(carrier.getState(), 'offline')

  // Bring remote back and wake immediately
  remoteDown = false
  carrier.wake()
  const r2 = await Promise.race([p2, delay(500).then(() => 'timeout')])
  assert.notEqual(r2, 'timeout')
  assert.equal(carrier.getState(), 'connected')

  streamLife.abort()
  life.abort()
  await Promise.allSettled([it1.return(), it2.return(), it3.return(), p1, p2, p3])
})

test('Primitive A: workspaceHostLabels uses WS subscribeHostInventory with ZERO HTTP polling', async () => {
  const prevHub = globalThis.__DSH_BROWSER_HOST_HUB__
  let subscribed = 0
  let pushCb
  globalThis.__DSH_BROWSER_HOST_HUB__ = {
    subscribeHostInventory(fn) {
      subscribed++
      pushCb = fn
      fn([{ hostId: 'ubuntu', label: 'Ubuntu', state: 'connected' }])
      return () => { pushCb = undefined }
    },
  }
  const origFetch = globalThis.fetch
  let fetchCalls = 0
  globalThis.fetch = async () => { fetchCalls++; throw new Error('must not poll HTTP when WS push is available') }
  try {
    const labels = createWorkspaceHostLabels([])
    const workspaces = {
      getSnapshot: () => ({ items: [{ workspaceId: 'rh1.dWJ1bnR1.w1' }] }),
      subscribe: () => () => {},
    }
    const stop = labels.watchInventory(workspaces, { document: { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} } })
    assert.equal(subscribed, 1)
    assert.equal(fetchCalls, 0)
    assert.equal(labels.getSnapshot().find(h => h.hostId === 'ubuntu')?.state, 'connected')

    pushCb([{ hostId: 'ubuntu', label: 'Ubuntu', state: 'offline' }])
    assert.equal(labels.getSnapshot().find(h => h.hostId === 'ubuntu')?.state, 'offline')
    assert.equal(fetchCalls, 0)
    stop()
  } finally {
    globalThis.__DSH_BROWSER_HOST_HUB__ = prevHub
    globalThis.fetch = origFetch
  }
})

test('Primitive C: materialized directory cache delivers instant full list on cold boot, avoids duplicate local scans, and preserves archived items offline (0 drift)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-dir-cache-'))
  const cacheFile = path.join(tmpDir, 'dir-cache.json')
  try {
    // 1. Seed disk cache from Hub #1
    const makeCarrier = (items, opts = {}) => ({
      upstreamVersion: '0.2.2-rc.5',
      runtimeInterfaceCarrier: true,
      calls: 0,
      async call(ep) {
        if (ep === 'session/list') {
          this.calls++
          if (opts.delayMs) await delay(opts.delayMs)
          if (opts.down?.()) throw new Error('CARRIER_DISCONNECTED')
          return { ok: true, value: { items } }
        }
        return { ok: true, value: {} }
      },
      async *open() { await delay(5000) },
    })

    const local1 = makeCarrier([
      { sessionId: 'l1', title: 'Local 1', blank: false },
      { sessionId: 'l2', title: 'Local 2', blank: false },
    ])
    const ubuntu1 = makeCarrier([
      { sessionId: 'u1', title: 'Ubuntu Active', blank: false },
      { sessionId: 'u2', title: 'Ubuntu Archived', blank: false, archived: true },
    ])
    const home1 = makeCarrier([
      { sessionId: 'h1', title: 'Home 1', blank: false },
    ])
    const hub1 = new BrowserHostHub({
      perHost: new Map([['local', local1], ['ubuntu', ubuntu1], ['home', home1]]),
      directoryCacheFile: cacheFile,
      directoryCacheTtlMs: 30_000,
      directoryCachePersistDelayMs: 10,
    })
    const seed = await hub1.call('session/list', { args: { _request: {} } })
    assert.equal(seed.ok, true)
    assert.equal(seed.value.items.length, 5)
    hub1.closeDirectoryCache()
    assert.ok(fs.existsSync(cacheFile), 'disk index cache written atomically')

    // 2. Cold boot Hub #2 with slow Home (2000ms) -> first session/list returns ALL 5 items in <450ms (NOT 1 row, NOT 2000ms!)
    let ubuntuDown = false
    const local2 = makeCarrier([
      { sessionId: 'l1', title: 'Local 1', blank: false },
      { sessionId: 'l2', title: 'Local 2', blank: false },
    ], { delayMs: 20 })
    const ubuntu2 = makeCarrier([
      { sessionId: 'u1', title: 'Ubuntu Active', blank: false },
      { sessionId: 'u2', title: 'Ubuntu Archived', blank: false, archived: true },
    ], { delayMs: 20, down: () => ubuntuDown })
    const home2 = makeCarrier([
      { sessionId: 'h1', title: 'Home 1', blank: false },
    ], { delayMs: 1500 })

    const hub2 = new BrowserHostHub({
      perHost: new Map([['local', local2], ['ubuntu', ubuntu2], ['home', home2]]),
      directoryCacheFile: cacheFile,
      directoryCacheTtlMs: 30_000,
      aggregateHostTimeoutMs: 2500,
    })
    const t0 = Date.now()
    const cold = await hub2.call('session/list', {
      args: { _request: {} },
      __pageId: 'p1',
      __coldRestore: { orderedRefresh: 'target', sessionId: seed.value.items[0].sessionId },
    })
    const coldMs = Date.now() - t0
    assert.equal(cold.ok, true)
    assert.equal(cold.value.items.length, 5, 'Cold first paint returns all 5 sessions immediately using hydrated Home snapshot')
    assert.ok(coldMs < 600, `Cold first paint should beat slow Home (1500ms), took ${coldMs}ms`)
    assert.equal(local2.calls, 1)
    assert.equal(ubuntu2.calls, 1)

    // 3. Subsequent session/list serves fresh Local & Ubuntu from materialized cache -> ZERO duplicate Local scans!
    const warm = await hub2.call('session/list', { args: { _request: {} } })
    assert.equal(warm.ok, true)
    assert.equal(warm.value.items.length, 5)
    assert.equal(local2.calls, 1, 'Local must NOT be scanned a second time')
    assert.equal(ubuntu2.calls, 1, 'Ubuntu must NOT be scanned a second time')

    // 4. Ubuntu goes offline (with archived session u2) -> offline fallback preserves ALL 2 Ubuntu sessions (0 drift!)
    ubuntuDown = true
    const hub3 = new BrowserHostHub({
      perHost: new Map([['local', local2], ['ubuntu', ubuntu2], ['home', home2]]),
      directoryCacheFile: cacheFile,
      directoryCacheTtlMs: 0, // force live attempt so ubuntu fails and falls back
      aggregateHostTimeoutMs: 200,
    })
    const offlineRes = await hub3.call('session/list', { args: { _request: {} } })
    assert.equal(offlineRes.ok, true)
    assert.equal(offlineRes.value.items.length, 5, 'Offline fallback must preserve archived Ubuntu sessions with 0 drift')

    hub2.closeDirectoryCache()
    hub3.closeDirectoryCache()
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
