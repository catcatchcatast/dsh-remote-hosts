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


import { createDirectoryCache } from '../packages/browser-host-hub-rc1/src/directory-cache.js'
import { encodeCompositeId, mapSessionListValue } from '../packages/browser-host-hub-rc1/src/index.js'
import { apply as applyInteractions } from '../packages/mobile-interactions-compat-rc1/src/index.js'
import { createCarrier } from '../packages/runtime-interface/src/http-carrier.js'
import { createDiagnosticJournal } from '../packages/runtime-interface/src/diagnostics.js'

test('LOAD155 Option A: mobile-interactions defaults to desktop-only HostInteractionState (zero /api/respond, zero loopback WS)', async () => {
  const registeredRoutes = []
  let peerRegistered = 0
  let hostOpenCalls = 0
  let disposed = false
  const ctx = {
    webServer: {
      host: '127.0.0.1',
      port: 3080,
      register(route) { registeredRoutes.push(route.path); return () => {} },
    },
    runtimeInterface: {
      connection: { requestRejection: () => undefined, authenticatedUrl: u => u },
      hostInteractions: {
        runtimeEpoch: 'epoch-1',
        async *open(signal) {
          hostOpenCalls++
          await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
        },
      },
      registerHostInteractions() { peerRegistered++; return () => { disposed = true } },
    },
    provide() { throw new Error('mobileInteractions must NOT be provided in default desktop-only mode') },
    effect(fn) {
      const cleanup = fn()
      return cleanup
    },
  }
  const cleanup = applyInteractions(ctx)
  await delay(20)
  assert.equal(peerRegistered, 1)
  assert.equal(hostOpenCalls, 1)
  assert.deepEqual(registeredRoutes, [], 'must not register /api/respond in default desktop mode')
  cleanup()
  assert.equal(disposed, true)
})

test('LOAD155: directory-cache O(1) composite-ID event maintenance & liveEventsHealthy bypasses 30s TTL', async () => {
  const cid1 = encodeCompositeId('ubuntu', 'sess-1')
  const cid2 = encodeCompositeId('ubuntu', 'sess-2')
  const cache = createDirectoryCache({ ttlMs: 10 })
  cache.recordAuthoritative('ubuntu', { items: [{ sessionId: cid1, title: 'S1', running: false, updatedAt: 100 }] })
  cache.setLiveEventsHealthy('ubuntu', true)

  // Real official $events signature: api-session/status(sessionId, running: boolean)
  cache.applySessionEvent('ubuntu', { type: 'emit', event: 'api-session/status', args: ['sess-1', true] })
  assert.equal(cache.getFresh('ubuntu', Date.now() + 999_999)?.items?.[0]?.running, true, 'liveEventsHealthy serves fresh past 10ms TTL and updates composite item on boolean status=true')
  cache.applySessionEvent('ubuntu', { type: 'emit', event: 'api-session/status', args: ['sess-1', false] })
  assert.equal(cache.getFresh('ubuntu', Date.now() + 999_999)?.items?.[0]?.running, false, 'boolean status=false clears running in cache')
  // Legacy object payload compatibility
  cache.applySessionEvent('ubuntu', { type: 'emit', event: 'api-session/status', args: ['sess-1', { running: true }] })
  assert.equal(cache.getFresh('ubuntu', Date.now() + 999_999)?.items?.[0]?.running, true, 'object status payload remains backward-compatible')

  // Local plain sessionId (no host suffix) also updates running via boolean status
  cache.setLiveEventsHealthy('local', true) // pre-connected before first authoritative pull
  cache.recordAuthoritative('local', { items: [{ sessionId: 'local-1', title: 'L1', running: false, updatedAt: 100 }] })
  cache.applySessionEvent('local', { type: 'emit', event: 'api-session/status', args: ['local-1', true] })
  assert.equal(cache.getFresh('local', Date.now() + 999_999)?.items?.[0]?.running, true, 'local plain sessionId preserves healthy state and updates running=true')
  cache.applySessionEvent('local', { type: 'emit', event: 'api-session/status', args: ['local-1', false] })
  assert.equal(cache.getFresh('local', Date.now() + 999_999)?.items?.[0]?.running, false, 'local plain sessionId updates running=false')

  // api-session/added inserts new item without dirtying
  cache.applySessionEvent('ubuntu', { type: 'emit', event: 'api-session/added', args: [{ sessionId: 'sess-2' }] }, { sessionId: cid2, title: 'S2', running: false })
  assert.equal(cache.getFresh('ubuntu', Date.now() + 999_999)?.items?.length, 2)

  // api-session/removed removes by raw ID
  cache.applySessionEvent('ubuntu', { type: 'emit', event: 'api-session/removed', args: ['sess-1'] })
  assert.deepEqual(cache.getFresh('ubuntu', Date.now() + 999_999)?.items?.map(i => i.sessionId), [cid2])

  // Disconnect invalidates healthy flag
  cache.setLiveEventsHealthy('ubuntu', false)
  assert.equal(cache.getFresh('ubuntu', Date.now() + 999_999), undefined)

  // Prewarm gap: snapshot older than TTL becomes dirty when $events connects later
  cache.recordAuthoritative('home', { items: [{ sessionId: encodeCompositeId('home', 'h1'), title: 'H1', running: false, updatedAt: 100 }] })
  cache.setLiveEventsHealthy('home', true, Date.now() + 60_000)
  assert.equal(cache.getFresh('home', Date.now() + 60_001), undefined, 'stale prewarm snapshot before $events connect must refresh once')
  cache.close()
})

test('LOAD157l: BrowserHostHub $events api-session/status boolean updates cached session/list running state without stale overwrite', async () => {
  const makeLiveCarrier = initialItems => {
    const listeners = []
    let listCalls = 0
    return {
      get listCalls() { return listCalls },
      emit(frame) {
        const push = listeners.shift()
        if (push) push(frame)
        else throw new Error('no active $events listener')
      },
      async waitListener() {
        while (listeners.length === 0) await delay(5)
      },
      carrier: {
        upstreamVersion: '0.2.2-rc.5',
        runtimeInterfaceCarrier: true,
        async call(ep) {
          if (ep === 'session/list') {
            listCalls++
            return { ok: true, value: { items: initialItems.map(x => ({ ...x })) } }
          }
          if (ep === 'workspace/list') return { ok: true, value: { items: [] } }
          return { ok: true, value: {} }
        },
        async *open(ep, _payload, signal) {
          if (ep === '$events') {
            yield { type: 'ready', clientId: 'c-host', host: { home: '/tmp' } }
            while (!signal.aborted) {
              const ev = await new Promise(resolve => {
                const onAbort = () => resolve(null)
                signal.addEventListener('abort', onAbort, { once: true })
                listeners.push(frame => {
                  signal.removeEventListener('abort', onAbort)
                  resolve(frame)
                })
              })
              if (!ev) return
              yield ev
            }
          }
        },
      },
    }
  }
  const local = makeLiveCarrier([
    { sessionId: 'sess-a', title: 'A', running: false, blank: false, updatedAt: 1000 },
    { sessionId: 'sess-b', title: 'B', running: true, blank: false, updatedAt: 900 },
  ])
  const ubuntu = makeLiveCarrier([
    { sessionId: 'u-1', title: 'U1', running: false, blank: false, updatedAt: 800 },
  ])
  const hub = new BrowserHostHub({
    perHost: new Map([['local', local.carrier], ['ubuntu', ubuntu.carrier]]),
    directoryCacheTtlMs: 30_000,
    activityCoalesceMs: 0,
  })
  const ac = new AbortController()
  const stream = hub.openStream('$events', { args: {} }, ac.signal)
  const first = await stream.next()
  assert.equal(first.value?.type, 'ready')
  await local.waitListener()
  await ubuntu.waitListener()

  const snap1 = await hub.call('session/list', { args: { _request: {} } })
  assert.equal(snap1.ok, true)
  assert.equal(local.listCalls, 1)
  assert.equal(ubuntu.listCalls, 1)
  const u1Id = encodeCompositeId('ubuntu', 'u-1')
  assert.equal(snap1.value.items.find(s => s.sessionId === 'sess-a')?.running, false)
  assert.equal(snap1.value.items.find(s => s.sessionId === 'sess-b')?.running, true)
  assert.equal(snap1.value.items.find(s => s.sessionId === u1Id)?.running, false)

  // Emit real official boolean api-session/status transitions across local and remote hosts
  const emitAndWait = async (host, frame) => {
    const waitPump = stream.next()
    await host.waitListener()
    host.emit(frame)
    return waitPump
  }
  const ev1 = await emitAndWait(local, { type: 'emit', event: 'api-session/status', args: ['sess-a', true] })
  assert.deepEqual(ev1.value, { type: 'emit', event: 'api-session/status', args: ['sess-a', true] })
  const ev2 = await emitAndWait(local, { type: 'emit', event: 'api-session/status', args: ['sess-b', false] })
  assert.deepEqual(ev2.value, { type: 'emit', event: 'api-session/status', args: ['sess-b', false] })
  const ev3 = await emitAndWait(ubuntu, { type: 'emit', event: 'api-session/status', args: ['u-1', true] })
  assert.deepEqual(ev3.value, { type: 'emit', event: 'api-session/status', args: [u1Id, true] })

  // Cached session/list refresh (as triggered by refreshList()) must return updated running flags without re-scanning backend
  const snap2 = await hub.call('session/list', { args: { _request: {} } })
  assert.equal(snap2.ok, true)
  assert.equal(local.listCalls, 1, 'local cached session/list served from directoryCache')
  assert.equal(ubuntu.listCalls, 1, 'ubuntu cached session/list served from directoryCache')
  assert.equal(snap2.value.items.find(s => s.sessionId === 'sess-a')?.running, true, 'local sess-a running=true reflected in cached session/list')
  assert.equal(snap2.value.items.find(s => s.sessionId === 'sess-b')?.running, false, 'local sess-b running=false reflected in cached session/list')
  assert.equal(snap2.value.items.find(s => s.sessionId === u1Id)?.running, true, 'remote ubuntu u-1 running=true reflected in cached session/list')

  ac.abort()
  hub.closeDirectoryCache()
})

test('LOAD155: lazyCarrier deduplicates concurrent failures on a single dead entry (no backoff avalanche)', async () => {
  const life = new AbortController()
  let resolveClosed
  const carrier = lazyCarrier(async () => ({
    entryId: 'dead-1',
    closed: new Promise(resolve => { resolveClosed = resolve }),
    close() {},
    carrier: {
      upstreamVersion: '0.2.2-rc.5',
      async call() { throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) },
      async *open() { throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) },
    },
  }), life.signal, { probeBackoffMs: [30, 5000, 10000, 30000], offlineThreshold: 2, jitterRatio: 0 })

  await carrier.connect()
  assert.equal(carrier.getState(), 'connected')
  // Tunnel drops -> sets current=undefined & consecutiveFailures=1
  resolveClosed()
  await delay(10)
  // Now 4 concurrent streams fail on that same dead entry; must stay at backoff step 0 (30ms), NOT jump to 5000-30000ms!
  const t0 = Date.now()
  await carrier.waitReady(life.signal)
  const waited = Date.now() - t0
  assert.ok(waited < 400, `expected first-tier ~30ms backoff after single drop, waited ${waited}ms`)
  life.abort()
})

test('LOAD155: http-carrier multiplexes multiple streams over ONE shared /api/remote.mux WebSocket', async () => {
  const origFetch = globalThis.fetch
  let socketsCreated = 0
  const openedFrames = []
  const cancelledFrames = []

  class MockMuxSocket extends EventEmitter {
    static OPEN = 1
    static CONNECTING = 0
    readyState = 1
    constructor() {
      super()
      socketsCreated++
      queueMicrotask(() => this.emit('open'))
    }
    send(text) {
      const msg = JSON.parse(text)
      if (msg.type === 'open') {
        openedFrames.push(msg)
        queueMicrotask(() => {
          this.emit('message', Buffer.from(JSON.stringify({ type: 'item', streamId: msg.streamId, value: { ok: msg.endpoint } })))
        })
      } else if (msg.type === 'cancel') {
        cancelledFrames.push(msg)
      }
    }
    terminate() { this.readyState = 3; this.emit('close', 1006) }
    pong() {}
  }

  globalThis.fetch = async () => ({
    status: 303,
    headers: {
      getSetCookie: () => ['dsh_sid=test-cookie; HttpOnly'],
      get: k => k.toLowerCase() === 'location' ? '/' : null,
    },
    body: { cancel: async () => {} },
  })
  const life = new AbortController()
  try {
    const carrier = await createCarrier('http://127.0.0.1:43210', 'http://127.0.0.1:43210/?token=abc', MockMuxSocket, life.signal)
    const it1 = carrier.open('workspace/follow', { args: {} })[Symbol.asyncIterator]()
    const it2 = carrier.open('session/control', { args: {} })[Symbol.asyncIterator]()
    const [r1, r2] = await Promise.all([it1.next(), it2.next()])
    assert.deepEqual(r1.value, { ok: 'workspace/follow' })
    assert.deepEqual(r2.value, { ok: 'session/control' })
    assert.equal(socketsCreated, 1, 'both concurrent streams must reuse ONE /api/remote.mux WebSocket')
    await it1.return()
    assert.equal(cancelledFrames.length, 1)
    // Shared WS stays alive for a 3rd stream with 0 extra WS handshakes!
    const it3 = carrier.open('$events', { args: {} })[Symbol.asyncIterator]()
    const r3 = await it3.next()
    assert.deepEqual(r3.value, { ok: '$events' })
    assert.equal(socketsCreated, 1, '3rd stream must still reuse the SAME shared WebSocket')
    await it2.return()
    await it3.return()
  } finally {
    life.abort()
    globalThis.fetch = origFetch
  }
})

test('LOAD155: diagnostics journal persists asynchronously without blocking record()', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-diag-'))
  const file = path.join(tmpDir, 'diag.jsonl')
  try {
    const journal = createDiagnosticJournal({ file })
    journal.record({ phase: 'request_start', endpoint: 'session/list', hostId: 'ubuntu' })
    journal.record({ phase: 'request_success', endpoint: 'session/list', hostId: 'ubuntu', durationMs: 12 })
    assert.equal(journal.snapshot().events.length, 2)
    await journal.flush()
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n')
    assert.equal(lines.length, 2)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})


test('LOAD155: BrowserHostHub does not spin-loop when a host carrier is disposed during HMR', async () => {
  const hostLife = new AbortController()
  let openCalls = 0
  const carrier = {
    upstreamVersion: '0.2.2-rc.5',
    runtimeInterfaceCarrier: true,
    signal: hostLife.signal,
    async call() { return { ok: true, value: {} } },
    async waitReady() {
      if (hostLife.signal.aborted) throw new Error('HOST_CARRIER_CLOSED')
    },
    async *open() {
      openCalls++
      hostLife.signal.throwIfAborted()
      yield { type: 'baseline', value: { queues: {}, jobs: {}, projections: {} } }
      await new Promise((_, reject) => hostLife.signal.addEventListener('abort', () => reject(hostLife.signal.reason), { once: true }))
    },
  }
  const hub = new BrowserHostHub({ perHost: new Map([['ubuntu', carrier]]) })
  const streamLife = new AbortController()
  const it = hub.openStream('session/control', { args: {} }, streamLife.signal)[Symbol.asyncIterator]()
  const first = await it.next()
  assert.equal(first.value.type, 'baseline')
  // Dispose the carrier (simulating HMR teardown while browser stream stays open)
  hostLife.abort(new Error('HMR_TEARDOWN'))
  const nextP = it.next().catch(() => {})
  await delay(250)
  // Must NOT spin at 250/sec! At most 3 bounded retries in 250ms.
  assert.ok(openCalls <= 4, `expected bounded backoff on disposed carrier (<=4 calls), got ${openCalls}`)
  streamLife.abort()
  await Promise.allSettled([it.return(), nextP])
})

test('LOAD155: publishBootstrap preserves non-ASCII UTF-8 bytes in immutable auth adapter across repeats', async () => {
  const { createHash } = await import('node:crypto')
  const storeMod = await import('../packages/mobile-bootstrap-rc1/src/bootstrap-store.cjs')
  const store = storeMod.default ?? storeMod
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-boot-utf8-'))
  const adapterSource = '// 变更追溯：UTF-8 中文校验与幂等发布测试\nmodule.exports = { ok: true }\n'
  const expectedSha = createHash('sha256').update(Buffer.from(adapterSource, 'utf8')).digest('hex')
  try {
    const d1 = store.publishBootstrap(59421, 'http://127.0.0.1:59421/?token=tok1', tmpHome, adapterSource, 'desktop')
    const adapterFile = path.join(tmpHome, '.dsh-mobile', `read-bootstrap-auth-${expectedSha}.cjs`)
    assert.equal(fs.readFileSync(adapterFile, 'utf8'), adapterSource)
    // Second publish with identical non-ASCII adapter must pass skipIfSameSha without throwing BOOTSTRAP_INVALID_ADAPTER
    const d2 = store.publishBootstrap(59422, 'http://127.0.0.1:59422/?token=tok2', tmpHome, adapterSource, 'desktop')
    assert.equal(fs.readFileSync(adapterFile, 'utf8'), adapterSource)
    d1()
    d2()
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true })
  }
})

test('LOAD156: session/control coalesces high-frequency telemetry projections into one batched frame while preserving urgent 0ms delivery and monotonic seq', async () => {
  const framesToPush = []
  let pushWake
  const push = frame => { framesToPush.push(frame); pushWake?.(); pushWake = undefined }
  const carrier = {
    upstreamVersion: '0.2.2-rc.5',
    runtimeInterfaceCarrier: true,
    async call() { return { ok: true, value: {} } },
    async *open(endpoint, _payload, signal) {
      if (endpoint !== 'session/control') return
      yield { type: 'baseline', value: { queues: {}, jobs: {}, projections: {} } }
      while (!signal.aborted) {
        if (framesToPush.length === 0) {
          await new Promise(resolve => {
            pushWake = resolve
            signal.addEventListener('abort', () => resolve(), { once: true })
          })
          if (signal.aborted) break
        }
        while (framesToPush.length > 0) yield framesToPush.shift()
      }
    },
  }
  const hub = new BrowserHostHub({
    perHost: new Map([['local', carrier]]),
    browserVersion: '0.2.2-rc.5',
    controlCoalesceMs: 120,
  })
  const life = new AbortController()
  const it = hub.openStream('session/control', { args: {} }, life.signal)[Symbol.asyncIterator]()
  const base = await it.next()
  assert.equal(base.value.type, 'baseline')

  for (let i = 1; i <= 10; i++) {
    push({ type: 'projection', sessionId: 's1', seq: i * 2 - 1, changes: [{ key: 'tokenUsage', val: { tokens: i * 100 } }] })
    push({ type: 'projection', sessionId: 's1', seq: i * 2, changes: [{ key: 'sessionStats', val: { steps: i } }] })
  }
  const batched = (await it.next()).value
  assert.equal(batched.type, 'projection')
  assert.equal(batched.seq, 20)
  assert.deepEqual(
    Object.fromEntries(batched.changes.map(c => [c.key, c.val])),
    { tokenUsage: { tokens: 1000 }, sessionStats: { steps: 10 } },
  )

  const t0 = Date.now()
  push({ type: 'projection', sessionId: 's1', seq: 21, changes: [{ key: 'contextPressure', val: { projectedTokens: 5000 } }] })
  push({ type: 'projection', sessionId: 's1', seq: 22, changes: [{ key: 'userQuestions', val: { active: [{ id: 'q1' }] } }] })
  const f1 = (await it.next()).value
  const f2 = (await it.next()).value
  const elapsed = Date.now() - t0
  assert.ok(elapsed < 80, `expected urgent userQuestions in <80ms (bypassing 120ms coalesce), got ${elapsed}ms`)
  assert.equal(f1.seq, 21)
  assert.equal(f1.changes[0].key, 'contextPressure')
  assert.equal(f2.seq, 22)
  assert.equal(f2.changes[0].key, 'userQuestions')

  life.abort()
  await it.return()
})

test('LOAD156: $events api-session/activity uses 0ms leading + trailing coalesce and drops stale activity on removed', async () => {
  const framesToPush = []
  let pushWake
  const push = frame => { framesToPush.push(frame); pushWake?.(); pushWake = undefined }
  const carrier = {
    upstreamVersion: '0.2.2-rc.5',
    runtimeInterfaceCarrier: true,
    async call(ep) {
      if (ep === 'session/list') return { ok: true, value: { items: [] } }
      return { ok: true, value: {} }
    },
    async *open(endpoint, _payload, signal) {
      if (endpoint !== '$events') return
      yield { type: 'ready', clientId: 'c1', host: { home: '/home/test' } }
      while (!signal.aborted) {
        if (framesToPush.length === 0) {
          await new Promise(resolve => {
            pushWake = resolve
            signal.addEventListener('abort', () => resolve(), { once: true })
          })
          if (signal.aborted) break
        }
        while (framesToPush.length > 0) yield framesToPush.shift()
      }
    },
  }
  const hub = new BrowserHostHub({
    perHost: new Map([['local', carrier]]),
    browserVersion: '0.2.2-rc.5',
    activityCoalesceMs: 120,
  })
  const life = new AbortController()
  const it = hub.openStream('$events', { args: {} }, life.signal)[Symbol.asyncIterator]()
  const ready = await it.next()
  assert.equal(ready.value.type, 'ready')

  const t0 = Date.now()
  push({ type: 'emit', event: 'api-session/activity', args: ['sess-a', 1000] })
  const first = (await it.next()).value
  assert.equal(first.event, 'api-session/activity')
  assert.equal(first.args[1], 1000)
  assert.ok(Date.now() - t0 < 80, 'leading-edge activity must be immediate')

  for (let i = 1; i <= 10; i++) {
    push({ type: 'emit', event: 'api-session/activity', args: ['sess-a', 2000 + i] })
  }
  const trailing = (await it.next()).value
  assert.equal(trailing.event, 'api-session/activity')
  assert.equal(trailing.args[1], 2010)

  push({ type: 'emit', event: 'api-session/activity', args: ['sess-a', 3001] })
  push({ type: 'emit', event: 'api-session/status', args: ['sess-a', false] })
  const flushedAct = (await it.next()).value
  const statusEv = (await it.next()).value
  assert.equal(flushedAct.event, 'api-session/activity')
  assert.equal(flushedAct.args[1], 3001)
  assert.equal(statusEv.event, 'api-session/status')
  assert.equal(statusEv.args[1], false)

  life.abort()
  await it.return()
})

test('LOAD156b: session/control drops unchanged coalescible projections and $events deduplicates identical status/activity/added frames', async () => {
  const controlFrames = []
  let controlWake
  const pushControl = frame => { controlFrames.push(frame); controlWake?.(); controlWake = undefined }
  const eventFrames = []
  let eventWake
  const pushEvent = frame => { eventFrames.push(frame); eventWake?.(); eventWake = undefined }

  const carrier = {
    upstreamVersion: '0.4.0-rc.1',
    runtimeInterfaceCarrier: true,
    async call(ep) {
      if (ep === 'session/list') return { ok: true, value: { items: [] } }
      return { ok: true, value: {} }
    },
    async *open(endpoint, _payload, signal) {
      if (endpoint === 'session/control') {
        yield { type: 'baseline', value: { queues: {}, jobs: {}, projections: { s1: { asOfSeq: 1, values: { tokenUsage: { tokens: 100 } } } } } }
        while (!signal.aborted) {
          if (controlFrames.length === 0) {
            await new Promise(resolve => { controlWake = resolve; signal.addEventListener('abort', () => resolve(), { once: true }) })
            if (signal.aborted) break
          }
          while (controlFrames.length > 0) yield controlFrames.shift()
        }
        return
      }
      if (endpoint === '$events') {
        yield { type: 'ready', clientId: 'c1', host: { home: '/home/test' } }
        while (!signal.aborted) {
          if (eventFrames.length === 0) {
            await new Promise(resolve => { eventWake = resolve; signal.addEventListener('abort', () => resolve(), { once: true }) })
            if (signal.aborted) break
          }
          while (eventFrames.length > 0) yield eventFrames.shift()
        }
      }
    },
  }

  const hub = new BrowserHostHub({
    perHost: new Map([['local', carrier]]),
    browserVersion: '0.4.0-rc.1',
    controlCoalesceMs: 60,
    activityCoalesceMs: 60,
  })
  const life = new AbortController()

  // 1. Control value-change dedup: identical tokenUsage must NOT emit; changed value MUST emit
  const ctrlIt = hub.openStream('session/control', { args: {} }, life.signal)[Symbol.asyncIterator]()
  assert.equal((await ctrlIt.next()).value.type, 'baseline')
  pushControl({ type: 'projection', sessionId: 's1', seq: 2, changes: [{ key: 'tokenUsage', val: { tokens: 100 } }] })
  await new Promise(r => setTimeout(r, 90))
  pushControl({ type: 'projection', sessionId: 's1', seq: 3, changes: [{ key: 'tokenUsage', val: { tokens: 200 } }] })
  const changed = (await ctrlIt.next()).value
  assert.equal(changed.seq, 3)
  assert.deepEqual(changed.changes, [{ key: 'tokenUsage', val: { tokens: 200 } }])

  // 2. $events dedup: duplicate status, activity, and added frames are suppressed while real transitions pass
  const evIt = hub.openStream('$events', { args: {} }, life.signal)[Symbol.asyncIterator]()
  assert.equal((await evIt.next()).value.type, 'ready')

  pushEvent({ type: 'emit', event: 'api-session/status', args: ['s1', true] })
  pushEvent({ type: 'emit', event: 'api-session/status', args: ['s1', true] })
  pushEvent({ type: 'emit', event: 'api-session/status', args: ['s1', false] })
  assert.deepEqual((await evIt.next()).value, { type: 'emit', event: 'api-session/status', args: ['s1', true] })
  assert.deepEqual((await evIt.next()).value, { type: 'emit', event: 'api-session/status', args: ['s1', false] })

  pushEvent({ type: 'emit', event: 'api-session/activity', args: ['s1', 5000] })
  pushEvent({ type: 'emit', event: 'api-session/activity', args: ['s1', 5000] })
  pushEvent({ type: 'emit', event: 'api-session/activity', args: ['s1', 5001] })
  assert.deepEqual((await evIt.next()).value, { type: 'emit', event: 'api-session/activity', args: ['s1', 5000] })
  assert.deepEqual((await evIt.next()).value, { type: 'emit', event: 'api-session/activity', args: ['s1', 5001] })

  const item = { sessionId: 's2', title: 'Hello', running: false }
  pushEvent({ type: 'emit', event: 'api-session/added', args: [item] })
  pushEvent({ type: 'emit', event: 'api-session/added', args: [{ ...item }] })
  pushEvent({ type: 'emit', event: 'api-session/added', args: [{ ...item, title: 'Updated' }] })
  const a1 = (await evIt.next()).value
  const a2 = (await evIt.next()).value
  assert.equal(a1.args[0].title, 'Hello')
  assert.equal(a2.args[0].title, 'Updated')

  life.abort()
  await Promise.all([ctrlIt.return(), evIt.return()])
})

test('LOAD157m: lazyCarrier releases probe leadership on 401 auth-refused and non-transport errors (no waitReady self-deadlock)', async () => {
  const life = new AbortController()
  let connectAttempt = 0
  let openAttempt = 0
  const carrier = lazyCarrier(async () => {
    connectAttempt++
    const attemptId = connectAttempt
    return {
      entryId: `entry-${attemptId}`,
      closed: new Promise(() => {}),
      close() {},
      carrier: {
        upstreamVersion: '0.2.2-rc.5',
        async call() { return { ok: true, value: {} } },
        async *open() {
          openAttempt++
          if (openAttempt === 1 || openAttempt === 2) {
            // Two transport failures on cached entry push consecutiveFailures=2 (offline) while entry remains current
            throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })
          }
          if (openAttempt === 3) {
            // Peer restarted and rejects stale WS cookie with 401 while elected leader holds probeLeaderActive=true!
            throw Object.assign(new Error('CARRIER_STREAM_UNAUTHORIZED'), { httpStatus: 401 })
          }
          if (openAttempt === 4) {
            // Non-transport error on leader must also release probeLeaderActive cleanly
            throw new Error('UNEXPECTED_BUSINESS_ERROR')
          }
          yield { type: 'ready', clientId: `c-recovered-${attemptId}`, host: { home: '/tmp' } }
        },
      },
    }
  }, life.signal, { probeBackoffMs: [15, 30, 50], offlineThreshold: 2, jitterRatio: 0 })

  const raceTimeout = (p, ms, msg) => Promise.race([p, delay(ms).then(() => { throw new Error(msg) })])
  const drainErr = async () => {
    try {
      for await (const _ of carrier.open('$events', { args: {} }, life.signal)) {}
      return undefined
    } catch (e) { return e }
  }

  // 1. Two connect-failed errors on cached entry push carrier to offline (consecutiveFailures=2)
  assert.match((await drainErr())?.message ?? '', /ECONNREFUSED/)
  assert.match((await drainErr())?.message ?? '', /ECONNREFUSED/)
  assert.equal(carrier.getState(), 'offline')

  // 2. Leader wins waitReady() (probeLeaderActive=true) -> open() hits HTTP 401 on cached entry
  await carrier.waitReady(life.signal)
  const err401 = await drainErr()
  assert.equal(err401?.message, 'CARRIER_DISCONNECTED', 'first 401 drops stale entry and maps to recoverable CARRIER_DISCONNECTED')

  // 3. Subsequent waitReady() MUST NOT self-deadlock in healthyWaiters
  await raceTimeout(carrier.waitReady(life.signal), 300, 'DEADLOCK: waitReady hung after 401 auth-refused')

  // 4. Non-transport error while leader is active must also release leadership
  assert.match((await drainErr())?.message ?? '', /UNEXPECTED_BUSINESS_ERROR/)
  await raceTimeout(carrier.waitReady(life.signal), 300, 'DEADLOCK: waitReady hung after non-transport error')

  // 5. Next open() succeeds on fresh entry and returns carrier to connected
  const frames = []
  for await (const frame of carrier.open('$events', { args: {} }, life.signal)) {
    frames.push(frame)
    break
  }
  assert.equal(frames[0]?.type, 'ready')
  assert.equal(carrier.getState(), 'connected')
  assert.equal(connectAttempt, 2, 'fresh entry created after 401 drop')
  life.abort()
})

test('cold-start optimization: mapSessionListValue prunes historical stopped subagents and slims idle non-sidebar projections', () => {
  const codec = { encodeCompositeId: (h, id) => (h === 'local' ? id : `${id}__${h}`) }
  const input = {
    items: [
      {
        sessionId: 'top-idle',
        running: false,
        agentAvailable: false,
        updatedAt: 1000,
        projections: {
          kind: 'cached',
          asOfSeq: 10,
          values: {
            title: 'Idle Top Session',
            sessionListMetadata: { blank: false, lastPromptAt: 1000 },
            workingDirectory: '/work',
            agentPreset: 'standard',
            tokenUsage: { uncachedInputTokens: 999999 },
            modelSelection: { provider: 'p', model: 'm' },
            subagentTiming: { totalMs: 5000 },
            permissions: { preset: 'default' },
            userQuestions: { active: [], settled: [] },
            inbox: { 'next-turn': [], 'next-step': [] },
            subagentCatalog: [{ id: 'sub-dead', mode: 'one-shot', label: 'old' }],
          },
        },
      },
      {
        sessionId: 'top-parent-with-running-child',
        running: false,
        agentAvailable: false,
        updatedAt: 2000,
        projections: {
          kind: 'sequenced',
          asOfSeq: 20,
          values: {
            title: 'Parent With Live Child',
            userQuestions: { active: [{ id: 'q1' }], settled: [] },
            subagentCatalog: [{ id: 'sub-live', mode: 'continuable', label: 'live' }],
            tokenUsage: { uncachedInputTokens: 123 },
          },
        },
      },
      {
        sessionId: 'top-running',
        running: true,
        agentAvailable: true,
        updatedAt: 3000,
        projections: {
          kind: 'sequenced',
          asOfSeq: 30,
          values: {
            title: 'Active Running',
            tokenUsage: { uncachedInputTokens: 456 },
            modelSelection: { provider: 'p', model: 'm' },
            subagentCatalog: [{ id: 'sub-x', mode: 'continuable' }],
          },
        },
      },
      {
        sessionId: 'forked-user',
        parentSessionId: 'top-idle',
        running: false,
        agentAvailable: false,
        updatedAt: 1500,
        projections: { kind: 'cached', asOfSeq: 5, values: { title: 'Forked User Chat', tokenUsage: { uncachedInputTokens: 50 } } },
      },
      {
        sessionId: 'side-chat-1',
        parentSessionId: 'top-idle',
        origin: 'side',
        running: false,
        agentAvailable: false,
        updatedAt: 1600,
      },
      {
        sessionId: 'sub-dead',
        parentSessionId: 'top-idle',
        origin: 'subagent',
        running: false,
        agentAvailable: false,
        updatedAt: 900,
        projections: { kind: 'cached', asOfSeq: 4, values: { title: 'Dead Subagent', tokenUsage: { uncachedInputTokens: 888 } } },
      },
      {
        sessionId: 'sub-live',
        parentSessionId: 'top-parent-with-running-child',
        origin: 'subagent',
        running: true,
        agentAvailable: true,
        updatedAt: 2500,
        projections: { kind: 'sequenced', asOfSeq: 8, values: { title: 'Live Subagent', tokenUsage: { uncachedInputTokens: 77 } } },
      },
    ],
  }

  const out = mapSessionListValue(input, 'ubuntu', codec)
  const ids = out.items.map(i => i.sessionId)
  assert.deepEqual(ids, [
    'top-idle__ubuntu',
    'top-parent-with-running-child__ubuntu',
    'top-running__ubuntu',
    'forked-user__ubuntu',
    'side-chat-1__ubuntu',
    'sub-live__ubuntu',
  ], 'only historical stopped origin=subagent is pruned; forks, side-chats, and live subagents stay')

  const idleProj = out.items[0].projections.values
  assert.equal(idleProj.title, 'Idle Top Session')
  assert.deepEqual(idleProj.sessionListMetadata, { blank: false, lastPromptAt: 1000 })
  assert.equal(idleProj.workingDirectory, '/work')
  assert.equal(idleProj.agentPreset, 'standard')
  assert.equal('tokenUsage' in idleProj, false)
  assert.equal('modelSelection' in idleProj, false)
  assert.equal('subagentTiming' in idleProj, false)
  assert.equal('permissions' in idleProj, false)
  assert.equal('userQuestions' in idleProj, false)
  assert.equal('inbox' in idleProj, false)
  assert.equal('subagentCatalog' in idleProj, false)

  const parentProj = out.items[1].projections.values
  assert.deepEqual(parentProj.userQuestions, { active: [{ id: 'q1' }], settled: [] }, 'non-empty userQuestions kept')
  assert.deepEqual(parentProj.subagentCatalog, [{ id: 'sub-live__ubuntu', mode: 'continuable', label: 'live' }], 'subagentCatalog kept when a child is active')
  assert.equal('tokenUsage' in parentProj, false)

  const runningProj = out.items[2].projections.values
  assert.deepEqual(runningProj.tokenUsage, { uncachedInputTokens: 456 }, 'running session keeps full projections untouched')
  assert.deepEqual(runningProj.modelSelection, { provider: 'p', model: 'm' })
})

test('cold-start optimization: prewarmDirectory warms newly added remote hosts once without duplicating existing hosts', async () => {
  let localCalls = 0
  let homeCalls = 0
  const perHost = new Map([
    ['local', {
      upstreamVersion: '0.3.0-rc.4',
      async call(ep) { if (ep === 'session/list') localCalls++; return { ok: true, value: { items: [] } } },
      async *open() {},
    }],
  ])
  const hub = new BrowserHostHub({ perHost, directoryCacheTtlMs: 30_000 })
  hub.prewarmDirectory()
  await delay(30)
  assert.equal(localCalls, 1)

  perHost.set('home', {
    upstreamVersion: '0.3.0-rc.4',
    async call(ep) { if (ep === 'session/list') homeCalls++; return { ok: true, value: { items: [] } } },
    async *open() {},
  })
  hub.prewarmDirectory()
  await delay(30)
  assert.equal(localCalls, 1, 'already-prewarmed local host is not re-prewarmed')
  assert.equal(homeCalls, 1, 'newly added remote host is prewarmed immediately')
  hub.closeDirectoryCache()
})
