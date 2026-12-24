// Public change history: docs/PUBLIC-CHANGES.md
// CHG-20261201-190300-stream-stall-recovery-8a3f91c2
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import React from 'react'
import { createBrowserBootstrapScript, encodeCompositeId } from '../packages/browser-host-hub-rc1/src/index.js'
import { installStreamStallRecovery } from '../packages/remote-hosts/src/stream-stall-recovery.js'

function createBootstrapHarness({ stallTimeoutMs = 40 } = {}) {
  const sentFrames = []
  let activeSocket
  class FakeWebSocket {
    static OPEN = 1
    readyState = 0
    #listeners = new Map()
    constructor(url) {
      this.url = url
      activeSocket = this
      queueMicrotask(() => {
        this.readyState = 1
        this.#emit('open', {})
      })
    }
    addEventListener(type, fn) {
      if (!this.#listeners.has(type)) this.#listeners.set(type, new Set())
      this.#listeners.get(type).add(fn)
    }
    send(raw) {
      sentFrames.push(JSON.parse(raw))
    }
    close(code = 1000) {
      this.readyState = 3
      this.#emit('close', { code })
    }
    pushServerFrame(frame) {
      this.#emit('message', { data: JSON.stringify(frame) })
    }
    #emit(type, event) {
      for (const fn of [...(this.#listeners.get(type) ?? [])]) fn(event)
    }
  }

  let timerCalls = 0
  let activeTimers = new Set()
  const trackedSetTimeout = (fn, ms) => {
    timerCalls += 1
    const handle = setTimeout(() => {
      activeTimers.delete(handle)
      fn()
    }, ms)
    activeTimers.add(handle)
    return handle
  }
  const trackedClearTimeout = handle => {
    activeTimers.delete(handle)
    clearTimeout(handle)
  }

  const windowListeners = new Map()
  const sandbox = {
    location: { href: 'http://127.0.0.1:54740/', origin: 'http://127.0.0.1:54740' },
    console, URL, TextEncoder, TextDecoder, Uint8Array, Promise, Error, TypeError, Set, Map, WeakMap, Object, Array, String, Number, Math, RegExp, Date, JSON,
    WebSocket: FakeWebSocket,
    setTimeout: trackedSetTimeout,
    clearTimeout: trackedClearTimeout,
    fetch: async () => ({ ok: true, headers: new Map(), json: async () => ({ result: { ok: true, value: {} } }) }),
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, new Set())
      windowListeners.get(type).add(fn)
    },
    removeEventListener(type, fn) {
      windowListeners.get(type)?.delete(fn)
    },
    dispatchWindowEvent(type, event) {
      for (const fn of [...(windowListeners.get(type) ?? [])]) fn(event)
    },
  }
  sandbox.globalThis = sandbox
  vm.runInNewContext(createBrowserBootstrapScript({ stallTimeoutMs }), sandbox)

  return {
    sandbox,
    sentFrames,
    getSocket: () => activeSocket,
    getTimerCalls: () => timerCalls,
    resetTimerCalls: () => { timerCalls = 0 },
    getActiveTimerCount: () => activeTimers.size,
    windowListeners,
  }
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

test('hot path: active streaming of 2500 assistant-stream chunks arms zero timers and fires zero observer callbacks', async () => {
  const h = createBootstrapHarness({ stallTimeoutMs: 40 })
  const hub = h.sandbox.__DSH_BROWSER_HOST_HUB__
  const transport = h.sandbox.__DSH_TRANSPORT__
  const sessionId = encodeCompositeId('local', 'sess-hot')
  const observed = []
  const off = hub.onStreamHealth((kind, detail) => observed.push({ kind, detail }))

  const ac = new AbortController()
  const stream = transport.openStream('session/follow', { args: { request: { address: { kind: 'session', sessionId } } } }, ac.signal)
  const firstPull = stream.next()
  await wait(10)
  const openMsg = h.sentFrames.find(f => f.type === 'open' && f.endpoint === 'session/follow')
  assert.ok(openMsg)
  const sock = h.getSocket()

  h.resetTimerCalls()
  sock.pushServerFrame({ type: 'item', streamId: openMsg.streamId, value: { type: 'snapshot', cursor: 10, records: [], hasMore: false } })
  const snap = await firstPull
  assert.equal(snap.value.type, 'snapshot')

  for (let i = 0; i < 2500; i++) {
    const pending = stream.next()
    sock.pushServerFrame({
      type: 'item',
      streamId: openMsg.streamId,
      value: { type: 'assistant-stream', frame: { type: 'chunk', revision: i + 1, index: i } },
    })
    const item = await pending
    assert.equal(item.done, false)
  }

  assert.equal(h.getTimerCalls(), 0, 'normal active streaming must never arm stall timers')
  assert.equal(observed.length, 0, 'assistant-stream chunks must never invoke stream health observers')

  off()
  ac.abort()
  await stream.return()
})

test('normal micro-burst queues 50 frames with only 1 lazy timer and zero false stall resyncs', async () => {
  const h = createBootstrapHarness({ stallTimeoutMs: 45 })
  const hub = h.sandbox.__DSH_BROWSER_HOST_HUB__
  const transport = h.sandbox.__DSH_TRANSPORT__
  const sessionId = encodeCompositeId('local', 'sess-burst')
  const stalls = []
  hub.onStreamHealth((kind, detail) => { if (kind === 'stall') stalls.push(detail) })

  const ac = new AbortController()
  const stream = transport.openStream('session/follow', { args: { request: { address: { kind: 'session', sessionId } } } }, ac.signal)
  const firstPull = stream.next()
  await wait(10)
  const openMsg = h.sentFrames.find(f => f.type === 'open')
  const sock = h.getSocket()

  sock.pushServerFrame({ type: 'item', streamId: openMsg.streamId, value: { type: 'snapshot', cursor: 1, records: [], hasMore: false } })
  await firstPull

  h.resetTimerCalls()
  // Push 50 frames synchronously while no waiter is parked
  for (let i = 0; i < 50; i++) {
    sock.pushServerFrame({ type: 'item', streamId: openMsg.streamId, value: { type: 'assistant-stream', frame: { type: 'chunk', index: i } } })
  }
  assert.equal(h.getTimerCalls(), 1, 'burst must arm at most one lazy timer, never per-frame')

  // Consumer drains all 50 frames immediately
  for (let i = 0; i < 50; i++) {
    const item = await stream.next()
    assert.equal(item.value.frame.index, i)
  }

  await wait(70)
  assert.equal(stalls.length, 0, 'drained burst must never fire stall')
  assert.equal(h.sentFrames.filter(f => f.type === 'cancel').length, 0)

  ac.abort()
  await stream.return()
})

test('stalled dead consumer triggers cancel, frees buffer, records diagnostic, and auto-resyncs with throttling', async () => {
  const h = createBootstrapHarness({ stallTimeoutMs: 40 })
  const transport = h.sandbox.__DSH_TRANSPORT__
  const sessionId = encodeCompositeId('local', 'sess-stall')

  let resyncCount = 0
  let clock = 1000
  const fakeSessions = {
    binding(id) {
      if (id !== sessionId) return undefined
      return {
        session: {
          getSnapshot: () => ({ running: false, removed: false }),
          async resync() { resyncCount += 1 },
        },
      }
    },
  }
  const dispose = installStreamStallRecovery(null, {
    hostGlobal: h.sandbox,
    sessions: fakeSessions,
    now: () => clock,
    resyncCooldownMs: 5000,
    maxResyncsPerWindow: 2,
    resyncWindowMs: 60_000,
  })

  const openAndStall = async () => {
    const stream = transport.openStream('session/follow', { args: { request: { address: { kind: 'session', sessionId } } } })
    const p1 = stream.next()
    await wait(10)
    const openMsg = h.sentFrames.filter(f => f.type === 'open').at(-1)
    const sock = h.getSocket()
    sock.pushServerFrame({ type: 'item', streamId: openMsg.streamId, value: { type: 'snapshot', cursor: 5, records: [], hasMore: false } })
    await p1
    // Simulate consumer dying (never calls stream.next() again) while 120 frames arrive
    for (let i = 0; i < 120; i++) {
      sock.pushServerFrame({ type: 'item', streamId: openMsg.streamId, value: { type: 'assistant-stream', frame: { type: 'chunk', index: i } } })
    }
    await wait(65)
    return openMsg.streamId
  }

  const streamId1 = await openAndStall()
  assert.equal(resyncCount, 1, 'stalled session/follow must automatically trigger session.resync()')
  assert.ok(h.sentFrames.some(f => f.type === 'cancel' && f.streamId === streamId1), 'stalled stream must send cancel to server')

  const snap1 = h.sandbox.__DSH_REMOTE_DIAGNOSTICS__.snapshot()
  const stallEntry = snap1.find(e => e.type === 'logical' && e.phase === 'stall')
  assert.ok(stallEntry, 'stall diagnostic entry must be recorded')
  assert.equal(stallEntry.queued, 120)
  assert.ok(snap1.some(e => e.type === 'client' && e.phase === 'resync' && e.code === 'stall-resync'))

  // Second stall within cooldown must be throttled
  clock += 1000
  await openAndStall()
  assert.equal(resyncCount, 1, 'resync within cooldown window must be throttled')
  const snap2 = h.sandbox.__DSH_REMOTE_DIAGNOSTICS__.snapshot()
  assert.ok(snap2.some(e => e.type === 'client' && e.phase === 'resync' && e.code === 'throttled'))

  // After cooldown passes, second resync allowed; third within 60s window capped by maxResyncsPerWindow=2
  clock += 6000
  await openAndStall()
  assert.equal(resyncCount, 2)
  clock += 6000
  await openAndStall()
  assert.equal(resyncCount, 2, 'resyncs exceeding maxResyncsPerWindow must be capped')

  dispose()
})

test('running-state fallback reconciles missed api-session/status on turn/start and clears on turn/end', async () => {
  const h = createBootstrapHarness({ stallTimeoutMs: 200 })
  const transport = h.sandbox.__DSH_TRANSPORT__
  const sessionId = encodeCompositeId('local', 'sess-run')

  let running = false
  const statusUpdates = []
  const fakeSessions = {
    handleSessionStatus(id, value) {
      statusUpdates.push({ id, value })
      if (id === sessionId) running = value
    },
    binding(id) {
      if (id !== sessionId) return undefined
      return {
        session: {
          getSnapshot: () => ({ running, removed: false }),
          handleRunning(v) { running = v },
          resync: async () => {},
        },
      }
    },
  }
  const dispose = installStreamStallRecovery(null, {
    hostGlobal: h.sandbox,
    sessions: fakeSessions,
    runningSyncDelayMs: 25,
  })

  const ac = new AbortController()
  const stream = transport.openStream('session/follow', { args: { request: { address: { kind: 'session', sessionId } } } }, ac.signal)
  const p1 = stream.next()
  await wait(10)
  const openMsg = h.sentFrames.find(f => f.type === 'open')
  const sock = h.getSocket()

  sock.pushServerFrame({ type: 'item', streamId: openMsg.streamId, value: { type: 'snapshot', cursor: 10, records: [], hasMore: false } })
  await p1

  // Case 1: turn/start arrives, $events fails to set running=true -> fallback flips running=true
  const p2 = stream.next()
  sock.pushServerFrame({ type: 'item', streamId: openMsg.streamId, value: { type: 'event', event: { type: 'turn/start', seq: 11, time: Date.now(), data: { turn: 1 } } } })
  await p2
  await wait(45)
  assert.equal(running, true)
  assert.deepEqual(statusUpdates, [{ id: sessionId, value: true }])

  // Case 2: turn/end arrives, $events also missed running=false -> fallback flips running=false
  const p3 = stream.next()
  sock.pushServerFrame({ type: 'item', streamId: openMsg.streamId, value: { type: 'event', event: { type: 'turn/end', seq: 12, time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } } } })
  await p3
  await wait(45)
  assert.equal(running, false)
  assert.deepEqual(statusUpdates, [{ id: sessionId, value: true }, { id: sessionId, value: false }])

  // Case 3: fast turn completes before runningSyncDelayMs -> zero fallback writes
  const p4 = stream.next()
  sock.pushServerFrame({ type: 'item', streamId: openMsg.streamId, value: { type: 'event', event: { type: 'turn/start', seq: 13, time: Date.now(), data: { turn: 2 } } } })
  await p4
  const p5 = stream.next()
  sock.pushServerFrame({ type: 'item', streamId: openMsg.streamId, value: { type: 'event', event: { type: 'turn/end', seq: 14, time: Date.now(), data: { turn: 2, reason: { kind: 'completed' } } } } })
  await p5
  await wait(45)
  assert.equal(statusUpdates.length, 2, 'fast turn finishing before delay must not flip running')

  dispose()
  ac.abort()
  await stream.return()
})

test('passive unhandledrejection telemetry records scrubbed diagnostics without swallowing rejections', () => {
  const h = createBootstrapHarness({ stallTimeoutMs: 100 })
  const dispose = installStreamStallRecovery(null, { hostGlobal: h.sandbox, sessions: {} })

  let prevented = false
  const err = new TypeError('failed at http://127.0.0.1/?token=SUPER_SECRET_TOKEN Bearer abc.def.ghi')
  err.code = 'ERR_STREAM_BOOM'
  h.sandbox.dispatchWindowEvent('unhandledrejection', {
    reason: err,
    preventDefault() { prevented = true },
  })

  assert.equal(prevented, false, 'diagnostic listener must never swallow rejections')
  const entries = h.sandbox.__DSH_REMOTE_DIAGNOSTICS__.snapshot()
  const rej = entries.find(e => e.type === 'client' && e.phase === 'unhandled-rejection')
  assert.ok(rej)
  assert.equal(rej.name, 'TypeError')
  assert.equal(rej.code, 'ERR_STREAM_BOOM')
  assert.ok(!rej.message.includes('SUPER_SECRET_TOKEN'))
  assert.ok(!rej.message.includes('abc.def.ghi'))
  assert.ok(rej.message.includes('[redacted]'))

  dispose()
  assert.equal(h.windowListeners.get('unhandledrejection')?.size ?? 0, 0)
})

test('compiled dsh-remote-hosts lib/client.js registers stream stall recovery cleanly and disposes on teardown', async () => {
  const code = fs.readFileSync(new URL('../packages/remote-hosts/lib/client.js', import.meta.url), 'utf8')
  const h = createBootstrapHarness({ stallTimeoutMs: 35 })
  let loaded
  h.sandbox.window = { __ModuleLoader__: { load(entry) { loaded = entry } } }
  h.sandbox.document = { baseURI: 'http://127.0.0.1:54740/' }
  h.sandbox.Blob = globalThis.Blob
  h.sandbox.Proxy = Proxy
  h.sandbox.Reflect = Reflect
  h.sandbox.Symbol = Symbol
  h.sandbox.btoa = btoa
  h.sandbox.atob = atob
  vm.runInNewContext(code, h.sandbox)
  assert.equal(loaded?.id, 'dsh-remote-hosts')

  const stub = new Proxy({}, { get: () => () => null })
  const exportsObj = loaded.factory(id => {
    if (id === 'react') return React
    if (id === 'react/jsx-runtime') return { jsx: React.createElement, jsxs: React.createElement, Fragment: React.Fragment }
    return stub
  })

  const sessionId = encodeCompositeId('local', 'sess-compiled')
  let resyncs = 0
  const disposers = []
  const fakeSessions = {
    list: { getSnapshot: () => ({ ids: [], byId: {} }), subscribe: () => () => {} },
    binding(id) {
      return id === sessionId ? { session: { getSnapshot: () => ({ running: false }), async resync() { resyncs += 1 } } } : undefined
    },
  }
  const fakeCtx = {
    provide() {},
    get(name) {
      if (name === 'sessions') return fakeSessions
      if (name === 'workspaces') return { list: { getSnapshot: () => ({ items: [] }), subscribe: () => () => {} } }
      return stub
    },
    effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); return () => {} },
    inject(deps, fn) {
      if (Array.isArray(deps) && deps.length === 1 && deps[0] === 'sessions') fn(fakeCtx)
    },
  }
  exportsObj.apply(fakeCtx)

  const stream = h.sandbox.__DSH_TRANSPORT__.openStream('session/follow', { args: { request: { address: { kind: 'session', sessionId } } } })
  const first = stream.next()
  await wait(10)
  const openMsg = h.sentFrames.find(f => f.type === 'open')
  const sock = h.getSocket()
  sock.pushServerFrame({ type: 'item', streamId: openMsg.streamId, value: { type: 'snapshot', cursor: 1, records: [], hasMore: false } })
  await first
  sock.pushServerFrame({ type: 'item', streamId: openMsg.streamId, value: { type: 'assistant-stream', frame: { type: 'chunk', index: 0 } } })
  await wait(60)
  assert.equal(resyncs, 1, 'compiled client.js must auto-resync stalled session/follow')

  for (const d of disposers.reverse()) d()
  assert.equal(h.windowListeners.get('unhandledrejection')?.size ?? 0, 0)
})

test('title-recovery guard auto-refreshes when reconnect clears titles or list refresh fails, with zero overhead on healthy lists', async () => {
  const h = createBootstrapHarness({ stallTimeoutMs: 200 })
  const listeners = new Set()
  let snapshot = {
    state: 'idle',
    phase: 'ready',
    items: [
      { sessionId: 's1', title: 'Real Title', blank: false },
      { sessionId: 's2', title: 'Another Title', blank: false },
    ],
  }
  let refreshCalls = 0
  let restoreOnAttempt = 2
  const emit = next => {
    snapshot = next
    for (const fn of [...listeners]) fn()
  }
  const fakeSessions = {
    list: {
      getSnapshot: () => snapshot,
      subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn) },
    },
    async refresh() {
      refreshCalls += 1
      if (refreshCalls < restoreOnAttempt) {
        emit({
          state: 'error',
          phase: 'ready',
          items: [
            { sessionId: 's1', blank: false },
            { sessionId: 's2', blank: false },
          ],
        })
        return
      }
      emit({
        state: 'idle',
        phase: 'ready',
        items: [
          { sessionId: 's1', title: 'Restored Title 1', blank: false },
          { sessionId: 's2', title: 'Restored Title 2', blank: false },
        ],
      })
    },
  }

  const dispose = installStreamStallRecovery(null, {
    hostGlobal: h.sandbox,
    sessions: fakeSessions,
    titleRecoveryDelaysMs: [15, 25, 40],
  })

  // 1. Healthy titled list arms zero retries
  await wait(35)
  assert.equal(refreshCalls, 0)

  // 2. Simulate handleConnected() -> store.clear() followed by a failed refreshList() -> all visible items untitled & state=error
  emit({
    state: 'error',
    phase: 'ready',
    items: [
      { sessionId: 's1', blank: false },
      { sessionId: 's2', blank: false },
    ],
  })
  await wait(90)
  assert.equal(refreshCalls, 2, 'must retry with bounded backoff until titles recover')
  assert.equal(snapshot.items[0].title, 'Restored Title 1')

  // 3. Simulate idle ready snapshot where titles were wiped without error
  restoreOnAttempt = 3
  emit({
    state: 'idle',
    phase: 'ready',
    items: [
      { sessionId: 's1', blank: false },
      { sessionId: 's2', blank: false },
    ],
  })
  await wait(50)
  assert.equal(refreshCalls, 3, 'must also recover idle-but-all-untitled list after prior titled state')
  assert.equal(snapshot.items[0].title, 'Restored Title 1')

  dispose()
})
