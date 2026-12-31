// Public change history: docs/PUBLIC-CHANGES.md
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { WebSocket, WebSocketServer } from 'ws'
import { BrowserHostHub } from '../packages/browser-host-hub-rc1/src/index.js'
import { createCarrier } from '../packages/runtime-interface/src/http-carrier.js'
import { lazyCarrier } from '../packages/rc1-host-carriers/src/lazy-carrier.js'
import { createSessionMemoryGuard } from '../packages/session-memory-guard-rc1/src/index.js'

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

test('Bug #1 regression: api-session/removed from idle agent eviction reconciles with disk and keeps directoryCache intact, while genuine disk deletion removes it', async () => {
  let diskItems = [
    { sessionId: 's-keep', title: 'Keep Me', blank: false, agentAvailable: true, running: false, updatedAt: 1000 },
    { sessionId: 's-delete', title: 'Delete Me', blank: false, agentAvailable: true, running: false, updatedAt: 900 },
  ]
  const eventQueue = []
  let eventWake
  const pushEvent = frame => {
    eventQueue.push(frame)
    eventWake?.()
    eventWake = undefined
  }
  let listCalls = 0
  const carrier = {
    upstreamVersion: '0.4.0-rc.1',
    runtimeInterfaceCarrier: true,
    async call(endpoint) {
      if (endpoint === 'session/list') {
        listCalls++
        return { ok: true, value: { items: diskItems.map(item => ({ ...item })) } }
      }
      return { ok: true, value: {} }
    },
    async *open(endpoint, _payload, signal) {
      if (endpoint !== '$events') return
      yield { type: 'ready', clientId: 'c-ubuntu', host: { home: '/home/ubuntu' } }
      while (!signal.aborted) {
        if (eventQueue.length > 0) {
          yield eventQueue.shift()
          continue
        }
        await new Promise(resolve => {
          eventWake = resolve
          signal.addEventListener('abort', resolve, { once: true })
        })
      }
    },
  }

  const hub = new BrowserHostHub({
    perHost: new Map([['ubuntu', carrier]]),
    directoryCacheTtlMs: 30_000,
    retryDelayMs: 5,
  })

  // Open $events stream so liveEventsHealthy becomes true
  const evLife = new AbortController()
  const evStream = hub.openStream('$events', { args: {} }, evLife.signal)
  const evIter = evStream[Symbol.asyncIterator]()
  const ready = await evIter.next()
  assert.equal(ready.value?.type, 'ready')

  // Prime directoryCache via authoritative session/list
  const initial = await hub.call('session/list', { args: { _request: {} } })
  assert.equal(initial.ok, true)
  assert.deepEqual(initial.value.items.map(i => i.sessionId).sort(), ['s-delete__ubuntu', 's-keep__ubuntu'])
  const callsAfterSeed = listCalls

  // 1) Simulate session-memory-guard-rc1 disposing s-keep (still on disk with agentAvailable: false)
  diskItems = [
    { sessionId: 's-keep', title: 'Keep Me', blank: false, agentAvailable: false, running: false, updatedAt: 1000 },
    { sessionId: 's-delete', title: 'Delete Me', blank: false, agentAvailable: true, running: false, updatedAt: 900 },
  ]
  pushEvent({ type: 'emit', event: 'api-session/removed', args: ['s-keep'] })

  // Reconcile emits api-session/added with updated disk item
  const reconciledKeep = await evIter.next()
  assert.equal(reconciledKeep.value?.event, 'api-session/added')
  assert.equal(reconciledKeep.value?.args?.[0]?.sessionId, 's-keep__ubuntu')
  assert.equal(reconciledKeep.value?.args?.[0]?.agentAvailable, false)

  // Fresh directoryCache hit MUST still contain s-keep (and NOT have spliced it out!)
  const afterEvict = await hub.call('session/list', { args: { _request: {} } })
  assert.equal(afterEvict.ok, true)
  assert.deepEqual(afterEvict.value.items.map(i => i.sessionId).sort(), ['s-delete__ubuntu', 's-keep__ubuntu'])
  const kept = afterEvict.value.items.find(i => i.sessionId === 's-keep__ubuntu')
  assert.equal(kept?.agentAvailable, false)
  assert.equal(listCalls, callsAfterSeed + 1, 'session/list hit fresh directoryCache after reconcile')

  // 2) Now simulate genuine disk deletion of s-delete
  diskItems = [
    { sessionId: 's-keep', title: 'Keep Me', blank: false, agentAvailable: false, running: false, updatedAt: 1000 },
  ]
  pushEvent({ type: 'emit', event: 'api-session/removed', args: ['s-delete'] })

  const reconciledDelete = await evIter.next()
  assert.equal(reconciledDelete.value?.event, 'api-session/removed')
  assert.equal(reconciledDelete.value?.args?.[0], 's-delete__ubuntu')

  // Fresh directoryCache hit MUST now reflect deletion of s-delete while keeping s-keep
  const afterDelete = await hub.call('session/list', { args: { _request: {} } })
  assert.equal(afterDelete.ok, true)
  assert.deepEqual(afterDelete.value.items.map(i => i.sessionId), ['s-keep__ubuntu'])

  evLife.abort()
  await evIter.return().catch(() => {})
  hub.closeDirectoryCache()
})

test('Bug #2 regression: normal end of finite session/searchStream never marks lazyCarrier reconnecting/offline, while unexpected end of $events still triggers degradation', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/_gateway/session' && req.method === 'POST') {
      res.writeHead(303, { Location: '/', 'Set-Cookie': 'dsh_sess=test-cookie; Path=/' })
      res.end()
      return
    }
    res.writeHead(404)
    res.end()
  })
  const wss = new WebSocketServer({ noServer: true })
  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, ws => {
      ws.on('message', raw => {
        const msg = JSON.parse(raw.toString())
        if (msg.type !== 'open') return
        if (msg.endpoint === 'session/searchStream') {
          ws.send(JSON.stringify({
            type: 'item',
            streamId: msg.streamId,
            value: { type: 'matches', items: [{ sessionId: 's-match', title: 'MAA Handoff', field: 'title', snippet: 'MAA Handoff', highlights: [] }] },
          }))
          ws.send(JSON.stringify({
            type: 'item',
            streamId: msg.streamId,
            value: { type: 'done', hasMore: false, available: true, complete: true },
          }))
          ws.send(JSON.stringify({ type: 'end', streamId: msg.streamId }))
          return
        }
        if (msg.endpoint === '$events') {
          ws.send(JSON.stringify({ type: 'item', streamId: msg.streamId, value: { type: 'ready', clientId: 'c1', host: { home: '/h' } } }))
          ws.send(JSON.stringify({ type: 'end', streamId: msg.streamId }))
        }
      })
    })
  })

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const origin = `http://127.0.0.1:${port}`
  const life = new AbortController()
  try {
    const carrier = lazyCarrier(async signal => ({
      entryId: 'e-search',
      closed: new Promise(() => {}),
      close() {},
      carrier: await createCarrier(origin, null, WebSocket, signal, { bearerToken: 'tok-test' }),
    }), life.signal, { offlineThreshold: 2, jitterRatio: 0 })

    const states = []
    carrier.onStateChange(s => states.push(s))
    await carrier.connect()
    assert.equal(carrier.getState(), 'connected')
    states.length = 0

    const hub = new BrowserHostHub({
      perHost: new Map([['ubuntu', { ...carrier, label: 'Ubuntu Dell', upstreamVersion: '0.4.0-rc.1', runtimeInterfaceCarrier: true }]]),
    })

    // Run 3 consecutive searches (would previously flip connected -> reconnecting -> offline!)
    for (let i = 0; i < 3; i++) {
      const received = []
      for await (const frame of hub.openStream('session/searchStream', { args: { request: { query: `maa-${i}` } } }, life.signal)) {
        received.push(frame)
      }
      assert.equal(received.some(f => f.type === 'matches' && f.items[0]?.sessionId === 's-match__ubuntu'), true)
      assert.equal(received.at(-1)?.type, 'done')
      assert.equal(carrier.getState(), 'connected')
    }
    assert.deepEqual(states, [], 'finite session/searchStream normal end must NEVER flip carrier to reconnecting/offline')

    // Contrast: unexpected protocol end on long-lived $events MUST still throw CARRIER_STREAM_ENDED & degrade
    await assert.rejects(async () => {
      for await (const _frame of carrier.open('$events', { args: {} }, life.signal)) {
        // consumes ready, then receives unexpected end
      }
    }, /CARRIER_STREAM_ENDED/)
    assert.equal(carrier.getState(), 'reconnecting')
    hub.closeDirectoryCache()
  } finally {
    life.abort()
    for (const ws of wss.clients) ws.terminate()
    wss.close()
    await new Promise(resolve => server.close(resolve))
  }
})

test('Bug #3 regression: session-memory-guard-rc1 protects sessions followed via native sessionController (remote gateway) and sessions with staged fileUploads', async () => {
  let clock = 1_000_000
  const liveAgents = []
  const disposedIds = []
  const agents = {
    list: () => [...liveAgents],
    async resume(id, seq = 1200) {
      const session = { id, seq }
      const agent = { id, status: 'idle', session }
      liveAgents.push(agent)
      return {
        agent,
        async dispose() {
          const idx = liveAgents.indexOf(agent)
          if (idx >= 0) liveAgents.splice(idx, 1)
          disposedIds.push(id)
        },
      }
    },
  }

  // Mock official SessionController with webController.follow (used by remote gateway X-DSH-Gateway-Scope: local)
  const sessionController = {
    webController: {
      async *follow(_request, signal) {
        yield { type: 'snapshot' }
        await new Promise(resolve => {
          if (signal?.aborted) return resolve()
          signal?.addEventListener('abort', resolve, { once: true })
        })
      },
    },
    follow(request, signal) {
      return this.webController.follow(request, signal)
    },
  }

  // Mock official FileUploads with WeakMap<Session, Map<receiptId, staged>>
  const stagedFiles = new WeakMap()
  const fileUploads = {
    stagedFiles,
    async uploadImageStream(req) {
      const agent = liveAgents.find(a => a.id === req.sessionId)
      if (agent) {
        let map = stagedFiles.get(agent.session)
        if (!map) { map = new Map(); stagedFiles.set(agent.session, map) }
        map.set('rcpt-img-1', { type: 'image' })
      }
      return { receiptId: 'rcpt-img-1' }
    },
  }

  const guard = createSessionMemoryGuard({ agents, sessionController, fileUploads }, {
    now: () => clock,
    disableTimer: true,
    heavyIdleEvictMs: 5 * 60_000,
    idleEvictMs: 15 * 60_000,
    maxIdleLiveAgents: 0,
    minPressureIdleMs: 60_000,
  })
  const stop = guard.start()
  try {
    const rFollow = await agents.resume('s-remote-followed', 1500)
    const rStaged = await agents.resume('s-staged-upload', 1500)
    const rIdle = await agents.resume('s-truly-idle', 1500)

    // 1) Remote peer opens session/follow via native sessionController (bypassing BrowserHostHub followedLocalSessions!)
    const followAc = new AbortController()
    const followIter = sessionController.follow({ address: { kind: 'session', sessionId: 's-remote-followed' } }, followAc.signal)[Symbol.asyncIterator]()
    const snap = await followIter.next()
    assert.equal(snap.value?.type, 'snapshot')
    assert.equal(guard.stats().nativeFollowedSessions, 1)

    // 2) User uploads an image into s-staged-upload (even with NO active follower)
    await fileUploads.uploadImageStream({ sessionId: 's-staged-upload' })

    // Advance 10 minutes (> heavyIdleEvictMs = 5 min) and sweep
    clock += 10 * 60_000
    const res1 = await guard.sweep()
    assert.deepEqual(res1.liveEvicted, ['s-truly-idle'], 'only truly idle session evicted')
    assert.ok(res1.skipped.some(s => s.id === 's-remote-followed' && s.reason === 'followed'))
    assert.ok(res1.skipped.some(s => s.id === 's-staged-upload' && s.reason === 'staged-uploads'))

    // 3) Close remote follow -> nativeFollowedSessions drops to 0 and idle timer refreshes
    followAc.abort()
    await followIter.next().catch(() => {})
    assert.equal(guard.stats().nativeFollowedSessions, 0)

    // Still within 30s of close -> must NOT evict immediately
    clock += 30_000
    const res2 = await guard.sweep()
    assert.deepEqual(res2.liveEvicted, [])

    // Clear staged uploads on s-staged-upload, advance 6 min -> both now evict cleanly
    stagedFiles.get(rStaged.agent.session).clear()
    clock += 6 * 60_000
    const res3 = await guard.sweep()
    assert.deepEqual(res3.liveEvicted.sort(), ['s-remote-followed', 's-staged-upload'])
    assert.ok(rFollow.agent && rIdle.agent)
  } finally {
    stop()
  }
})

test('Bug #4 regression: session-memory-guard-rc1 unwraps Cordis service proxies, preserves caller ownerCtx on resume/create, and restores cleanly on hot-reload', async () => {
  const { Context, Service } = await import('@deepseek-ai/cordis')
  const memoryGuardPlugin = await import('../packages/session-memory-guard-rc1/src/index.js')

  const observedCallers = []
  let rawAgentsInstance = null
  class MockAgentsService extends Service {
    constructor(ctx) {
      super(ctx, 'agents')
      rawAgentsInstance = this
    }
    list() { return [] }
    async resume(options) {
      const ownerCtx = this.ctx
      observedCallers.push(ownerCtx?.fiber?.name ?? null)
      // Mirrors official dsh-agent-loop acquireSessionData(): creates effect on ownerCtx
      const stop = ownerCtx.effect(() => () => {}, 'mock-agent-loop-acquire')
      stop()
      return { agent: { id: options.resumeSessionId, status: 'idle', session: { id: options.resumeSessionId, seq: 1 } }, dispose: async () => {} }
    }
  }

  const root = new Context()
  await root.plugin(MockAgentsService).await()

  // Mount session-memory-guard-rc1 through real Cordis ctx.inject(['agents']) proxy
  const guardFiber1 = root.plugin(memoryGuardPlugin, { disableTimer: true })
  await guardFiber1.await()
  assert.equal(Object.hasOwn(rawAgentsInstance, 'resume'), true, 'wrapper installed on raw target')

  // Caller 1 invokes resume while guard is active -> ownerCtx MUST be api-session-controller, NOT session-memory-guard-rc1!
  let controllerCtx = null
  const ctrlFiber = root.plugin({
    name: 'api-session-controller',
    inject: ['agents'],
    async apply(ctx) {
      controllerCtx = ctx
      await ctx.agents.resume({ resumeSessionId: 's-active' })
    },
  })
  await ctrlFiber.await()
  assert.equal(observedCallers.at(-1), 'api-session-controller')

  // Simulate hot-reload: dispose guardFiber1 -> own property MUST be removed from raw target!
  await guardFiber1.dispose()
  assert.equal(Object.hasOwn(rawAgentsInstance, 'resume'), false, 'detach must cleanly remove wrapper from raw Cordis service instance')

  // Resume AFTER guardFiber1 disposal MUST succeed (would previously throw "cannot create effect on inactive context"!)
  await controllerCtx.agents.resume({ resumeSessionId: 's-after-unload' })
  assert.equal(observedCallers.at(-1), 'api-session-controller')

  // Re-mount guardFiber2 (full hot-reload cycle) -> resume still preserves api-session-controller ownerCtx
  const guardFiber2 = root.plugin(memoryGuardPlugin, { disableTimer: true })
  await guardFiber2.await()
  await controllerCtx.agents.resume({ resumeSessionId: 's-after-reload' })
  assert.equal(observedCallers.at(-1), 'api-session-controller')
  await guardFiber2.dispose()
  assert.equal(Object.hasOwn(rawAgentsInstance, 'resume'), false)
  await ctrlFiber.dispose()
})

test('Bug #5 regression: session-memory-guard-rc1 accelerates idle heavy & cold eviction under V8 heap pressure while keeping active/followed sessions intact', async () => {
  let clock = 2_000_000
  const MB = 1048576
  let heapUsed = 1200 * MB // 28.6% of 4192 MB Electron V8 cage (normal)
  const heapLimit = 4192 * MB
  const liveAgents = []
  const followed = new Map()
  const coldCache = new Map([['s-cold-old', { refs: 0 }]])
  const logs = []

  const agents = {
    list: () => [...liveAgents],
    async resume(id, seq = 2000, status = 'idle') {
      const agent = { id, status, session: { id, seq } }
      liveAgents.push(agent)
      return {
        agent,
        async dispose() {
          const idx = liveAgents.indexOf(agent)
          if (idx >= 0) liveAgents.splice(idx, 1)
        },
      }
    },
  }
  const sessionQuery = {
    _observations: {
      cacheCapacity: 5,
      cache: coldCache,
      async read(id) { return { id } },
      evictPastCapacity() {},
    },
  }

  const guard = createSessionMemoryGuard({ agents, sessionQuery }, {
    now: () => clock,
    disableTimer: true,
    followedLocalSessions: followed,
    memoryProbe: () => ({ rss: heapUsed + 200 * MB, heapUsed, heapLimit }),
    log: line => logs.push(line),
  })
  const stop = guard.start()
  try {
    await agents.resume('s-heavy-1', 10_000, 'idle')
    await agents.resume('s-light-1', 40, 'idle')
    await agents.resume('s-followed', 10_000, 'idle')
    await agents.resume('s-running', 10_000, 'running')
    followed.set('s-followed', 1)

    // Seed cold timestamp at t=0
    await guard.sweep()
    assert.equal(guard.stats().pressure, 'normal')
    assert.equal(coldCache.has('s-cold-old'), true)

    // 1) Normal pressure (29%): at t+25s nothing should be evicted yet
    clock += 25_000
    const rNormal = await guard.sweep()
    assert.equal(rNormal.pressure, 'normal')
    assert.deepEqual(rNormal.liveEvicted, [])
    assert.deepEqual(rNormal.coldEvicted, [])

    // 2) Elevated pressure (58% ~ 2.43 GB / 4192 MB): heavy idle >= 20s and cold >= 15s evict immediately!
    heapUsed = 2430 * MB
    const rElevated = await guard.sweep()
    assert.equal(rElevated.pressure, 'elevated')
    assert.deepEqual(rElevated.liveEvicted, ['s-heavy-1'])
    assert.deepEqual(rElevated.coldEvicted, ['s-cold-old'])
    assert.equal(liveAgents.some(a => a.id === 's-light-1'), true, 'light session kept under elevated pressure at 25s')
    assert.equal(liveAgents.some(a => a.id === 's-followed'), true, 'followed heavy session protected')
    assert.equal(liveAgents.some(a => a.id === 's-running'), true, 'running heavy session protected')

    // 3) Critical pressure (70% ~ 2.93 GB / 4192 MB): remaining unfollowed idle agent past 10s evicts down to 0!
    heapUsed = 2930 * MB
    const rCritical = await guard.sweep()
    assert.equal(rCritical.pressure, 'critical')
    assert.deepEqual(rCritical.liveEvicted, ['s-light-1'])
    assert.deepEqual(liveAgents.map(a => a.id).sort(), ['s-followed', 's-running'])
    assert.equal(guard.stats().heapLimitMB, 4192)
    assert.ok(logs.some(l => l.includes('pressure=elevated')), 'logs pressure level and heap usage')
  } finally {
    stop()
  }
})
