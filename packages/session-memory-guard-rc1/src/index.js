// Public change history: docs/PUBLIC-CHANGES.md
/**
 * Bounded session memory guard for DSH hosts (0.3.x & 0.4.x).
 *
 * Two non-invasive layers that never modify disk logs, never split sessions,
 * and never interfere with search, rewind, or scroll-up pagination:
 *   1. Idle live-agent eviction: captures the official `{ dispose }` returned
 *      by `ctx.agents.{create,resume,createFromData}` and disposes strictly
 *      idle, unfollowed, non-active agents via the official teardown path.
 *   2. Cold observation cache guard: caps `SessionObservationReader.cacheCapacity`
 *      (default 1, keeping the active scroll-up session warm) and sweeps
 *      unpinned (`refs === 0`) cold entries once idle.
 */

export const name = 'session-memory-guard-rc1'
export const inject = []

export const FOLLOWED_LOCAL_SESSIONS_KEY = Symbol.for('dsh-remote-hosts.followedLocalSessions')
export const FOLLOWED_LOCAL_SESSION_LISTENERS_KEY = Symbol.for('dsh-remote-hosts.followedLocalSessionListeners')
export const MEMORY_GUARD_KEY = Symbol.for('dsh-remote-hosts.memoryGuard')

const DEFAULT_SWEEP_INTERVAL_MS = 60_000
const DEFAULT_IDLE_EVICT_MS = 15 * 60_000
const DEFAULT_HEAVY_IDLE_EVICT_MS = 5 * 60_000
const DEFAULT_HEAVY_EVENT_THRESHOLD = 500
const DEFAULT_MAX_IDLE_LIVE_AGENTS = 4
const DEFAULT_MIN_PRESSURE_IDLE_MS = 60_000
const DEFAULT_COLD_CACHE_CAPACITY = 1
const DEFAULT_COLD_IDLE_EVICT_MS = 3 * 60_000
const CORDIS_ORIGINAL = Symbol.for('cordis.original')

function unwrapCordisTarget(service) {
  let current = service
  for (let depth = 0; depth < 8 && current && typeof current === 'object'; depth += 1) {
    const raw = current[CORDIS_ORIGINAL]
    if (!raw || raw === current) break
    current = raw
  }
  return current
}

function wrapOwnMethod(service, key, buildWrapper) {
  const target = unwrapCordisTarget(service)
  if (!target || typeof target !== 'object') return () => {}
  const hadOwn = Object.prototype.hasOwnProperty.call(target, key)
  const prevDescriptor = hadOwn ? Object.getOwnPropertyDescriptor(target, key) : undefined
  const original = target[key]
  if (typeof original !== 'function') return () => {}
  const wrapped = buildWrapper(original, target)
  Object.defineProperty(target, key, {
    configurable: true,
    writable: true,
    enumerable: prevDescriptor ? prevDescriptor.enumerable : false,
    value: wrapped,
  })
  return () => {
    if (Object.getOwnPropertyDescriptor(target, key)?.value !== wrapped) return
    if (prevDescriptor) Object.defineProperty(target, key, prevDescriptor)
    else delete target[key]
  }
}

function positiveInt(value, fallback, min = 0) {
  return Number.isFinite(value) && value >= min ? Math.floor(value) : fallback
}

function extractFollowSessionId(request) {
  if (!request || typeof request !== 'object') return undefined
  const addr = request.address
  if (addr && typeof addr === 'object') {
    if (addr.kind === 'session' && typeof addr.sessionId === 'string' && addr.sessionId) return addr.sessionId
    if (addr.kind === 'subagent' && typeof addr.childSessionId === 'string' && addr.childSessionId) return addr.childSessionId
  }
  return typeof request.sessionId === 'string' && request.sessionId ? request.sessionId : undefined
}

export function sharedFollowedSessions() {
  return new Map()
}

export function sharedFollowListeners() {
  return new Set()
}

export function createSessionMemoryGuard(ctx, config = {}) {
  const enabled = config?.enabled !== false
  const now = typeof config?.now === 'function' ? config.now : () => Date.now()
  const sweepIntervalMs = positiveInt(config?.sweepIntervalMs, DEFAULT_SWEEP_INTERVAL_MS, 100)
  const idleEvictMs = positiveInt(config?.idleEvictMs, DEFAULT_IDLE_EVICT_MS, 0)
  const heavyIdleEvictMs = positiveInt(config?.heavyIdleEvictMs, DEFAULT_HEAVY_IDLE_EVICT_MS, 0)
  const heavyEventThreshold = positiveInt(config?.heavyEventThreshold, DEFAULT_HEAVY_EVENT_THRESHOLD, 1)
  const maxIdleLiveAgents = positiveInt(config?.maxIdleLiveAgents, DEFAULT_MAX_IDLE_LIVE_AGENTS, 0)
  const minPressureIdleMs = positiveInt(config?.minPressureIdleMs, DEFAULT_MIN_PRESSURE_IDLE_MS, 0)
  const coldCacheCapacity = positiveInt(config?.coldCacheCapacity, DEFAULT_COLD_CACHE_CAPACITY, 1)
  const coldIdleEvictMs = positiveInt(config?.coldIdleEvictMs, DEFAULT_COLD_IDLE_EVICT_MS, 0)
  const log = typeof config?.log === 'function'
    ? config.log
    : line => { try { ctx?.logger?.info?.(`[${name}] ${line}`) } catch {} }

  const followedSessions = config?.followedLocalSessions instanceof Map
    ? config.followedLocalSessions
    : config?.followedSessions instanceof Map
      ? config.followedSessions
      : new Map()
  const followListeners = config?.followLocalSessionListeners instanceof Set
    ? config.followLocalSessionListeners
    : new Set()

  const handles = new Map() // sessionId -> { dispose, createdAt, lastActivityAt }
  const nativeFollowedSessions = new Map() // sessionId -> active session/follow stream count (local + remote gateway + mobile)
  const activeUploads = new Map() // sessionId -> in-flight uploadStream/uploadImageStream/upload count
  const coldLastTouched = new Map() // sessionId -> timestamp
  const evicting = new Set()
  let agentsService
  let sessionQueryService
  let fileUploadsService
  let sweeping = false
  let totalLiveEvicted = 0
  let totalColdEvicted = 0
  let lastSweepAt = 0

  const touch = id => {
    if (typeof id !== 'string' || !id) return
    const ts = now()
    const rec = handles.get(id)
    if (rec) rec.lastActivityAt = ts
    if (coldLastTouched.has(id)) coldLastTouched.set(id, ts)
  }

  const isFollowed = id => (followedSessions.get(id) ?? 0) > 0 || (nativeFollowedSessions.get(id) ?? 0) > 0

  const hasStagedUploads = agent => {
    const id = agent?.id
    if (typeof id === 'string' && (activeUploads.get(id) ?? 0) > 0) return true
    const staged = fileUploadsService?.stagedFiles?.get?.(agent?.session)
    return Boolean(staged && typeof staged.size === 'number' && staged.size > 0)
  }

  const attachSessionController = controller => {
    const rawController = unwrapCordisTarget(controller)
    if (!rawController || typeof rawController !== 'object') return () => {}
    const target = typeof rawController.webController?.follow === 'function'
      ? unwrapCordisTarget(rawController.webController)
      : typeof rawController.follow === 'function'
        ? rawController
        : undefined
    if (!target) return () => {}
    const restore = wrapOwnMethod(target, 'follow', original => function (request, signal) {
      const sid = extractFollowSessionId(request)
      if (!sid || signal?.aborted) return original.call(this, request, signal)
      let released = false
      const release = () => {
        if (released) return
        released = true
        if (signal && onAbort) signal.removeEventListener('abort', onAbort)
        const next = Math.max(0, (nativeFollowedSessions.get(sid) ?? 1) - 1)
        if (next === 0) nativeFollowedSessions.delete(sid)
        else nativeFollowedSessions.set(sid, next)
        touch(sid)
      }
      const onAbort = () => release()
      nativeFollowedSessions.set(sid, (nativeFollowedSessions.get(sid) ?? 0) + 1)
      touch(sid)
      signal?.addEventListener?.('abort', onAbort, { once: true })
      let inner
      try {
        inner = original.call(this, request, signal)
      } catch (error) {
        release()
        throw error
      }
      return (async function* () {
        try {
          yield* inner
        } finally {
          release()
        }
      })()
    })
    return () => {
      restore()
      nativeFollowedSessions.clear()
    }
  }

  const attachFileUploads = fileUploads => {
    const rawUploads = unwrapCordisTarget(fileUploads)
    if (!rawUploads || typeof rawUploads !== 'object') return () => {}
    fileUploadsService = rawUploads
    const restorers = []
    const beginUpload = sid => {
      if (typeof sid !== 'string' || !sid) return () => {}
      activeUploads.set(sid, (activeUploads.get(sid) ?? 0) + 1)
      touch(sid)
      let done = false
      return () => {
        if (done) return
        done = true
        const next = Math.max(0, (activeUploads.get(sid) ?? 1) - 1)
        if (next === 0) activeUploads.delete(sid)
        else activeUploads.set(sid, next)
        touch(sid)
      }
    }
    for (const method of ['uploadStream', 'uploadImageStream']) {
      restorers.push(wrapOwnMethod(rawUploads, method, original => async function (request, ...rest) {
        const end = beginUpload(request?.sessionId)
        try {
          return await original.call(this, request, ...rest)
        } finally {
          end()
        }
      }))
    }
    restorers.push(wrapOwnMethod(rawUploads, 'upload', original => async function (agent, ...rest) {
      const end = beginUpload(agent?.id)
      try {
        return await original.call(this, agent, ...rest)
      } finally {
        end()
      }
    }))
    return () => {
      for (const restore of restorers.reverse()) restore()
      activeUploads.clear()
      if (fileUploadsService === rawUploads) fileUploadsService = undefined
    }
  }

  const hasPendingActivity = async id => {
    if (typeof ctx?.serial !== 'function') return false
    try {
      const activities = await ctx.serial('workspace/session-activity', { sessionId: id })
      return Array.isArray(activities) && activities.length > 0
    } catch {
      return false
    }
  }

  const attachAgents = agents => {
    const rawAgents = unwrapCordisTarget(agents)
    if (!rawAgents || typeof rawAgents !== 'object') return () => {}
    agentsService = rawAgents
    const restorers = []
    for (const method of ['create', 'resume', 'createFromData']) {
      restorers.push(wrapOwnMethod(rawAgents, method, original => async function (...args) {
        const result = await original.apply(this, args)
        if (result && result.agent && typeof result.agent.id === 'string' && typeof result.dispose === 'function') {
          const ts = now()
          handles.set(result.agent.id, { dispose: result.dispose, createdAt: ts, lastActivityAt: ts })
        }
        return result
      }))
    }
    return () => {
      for (const restore of restorers.reverse()) restore()
      if (agentsService === rawAgents) agentsService = undefined
    }
  }

  const attachSessionQuery = query => {
    const rawQuery = unwrapCordisTarget(query)
    if (!rawQuery || typeof rawQuery !== 'object') return () => {}
    sessionQueryService = rawQuery
    const obs = unwrapCordisTarget(rawQuery._observations)
    if (!obs || typeof obs !== 'object') {
      return () => { if (sessionQueryService === rawQuery) sessionQueryService = undefined }
    }
    const restorers = []
    if (typeof obs.cacheCapacity === 'number' && obs.cacheCapacity > coldCacheCapacity) {
      const originalCap = obs.cacheCapacity
      obs.cacheCapacity = coldCacheCapacity
      if (typeof obs.evictPastCapacity === 'function') {
        try { obs.evictPastCapacity() } catch {}
      }
      restorers.push(() => {
        if (obs.cacheCapacity === coldCacheCapacity) obs.cacheCapacity = originalCap
      })
    }
    restorers.push(wrapOwnMethod(obs, 'read', originalRead => async function (sessionId, options) {
      if (typeof sessionId === 'string' && sessionId) coldLastTouched.set(sessionId, now())
      const res = await originalRead.call(this, sessionId, options)
      if (typeof sessionId === 'string' && sessionId) coldLastTouched.set(sessionId, now())
      return res
    }))
    return () => {
      for (const restore of restorers.reverse()) restore()
      if (sessionQueryService === rawQuery) sessionQueryService = undefined
    }
  }

  const sweepCold = (opts = {}) => {
    const obsCache = sessionQueryService?._observations?.cache
    if (!(obsCache instanceof Map)) return []
    const ts = now()
    const cutoffMs = opts.coldIdleEvictMs !== undefined ? positiveInt(opts.coldIdleEvictMs, coldIdleEvictMs, 0) : coldIdleEvictMs
    const evicted = []
    for (const [id, entry] of [...obsCache.entries()]) {
      if (!entry || entry.refs !== 0) {
        coldLastTouched.set(id, ts)
        continue
      }
      if (isFollowed(id)) {
        coldLastTouched.set(id, ts)
        continue
      }
      const last = coldLastTouched.get(id)
      if (last === undefined) {
        coldLastTouched.set(id, ts)
        if (cutoffMs > 0) continue
      } else if (ts - last < cutoffMs) {
        continue
      }
      obsCache.delete(id)
      coldLastTouched.delete(id)
      evicted.push(id)
      totalColdEvicted += 1
    }
    // Prune stale timestamp entries no longer in cache
    for (const id of [...coldLastTouched.keys()]) {
      if (!obsCache.has(id)) coldLastTouched.delete(id)
    }
    return evicted
  }

  const sweep = async (opts = {}) => {
    if (!enabled && opts.force !== true) return { liveEvicted: [], coldEvicted: [], skipped: [] }
    if (sweeping) return { liveEvicted: [], coldEvicted: [], skipped: [], busy: true }
    sweeping = true
    lastSweepAt = now()
    const liveEvicted = []
    const skipped = []
    try {
      const ts = now()
      const effIdleMs = opts.idleEvictMs !== undefined ? positiveInt(opts.idleEvictMs, idleEvictMs, 0) : idleEvictMs
      const effHeavyIdleMs = opts.heavyIdleEvictMs !== undefined ? positiveInt(opts.heavyIdleEvictMs, heavyIdleEvictMs, 0) : heavyIdleEvictMs
      const effMaxIdle = opts.maxIdleLiveAgents !== undefined ? positiveInt(opts.maxIdleLiveAgents, maxIdleLiveAgents, 0) : maxIdleLiveAgents
      const effMinPressureMs = opts.minPressureIdleMs !== undefined ? positiveInt(opts.minPressureIdleMs, minPressureIdleMs, 0) : minPressureIdleMs

      const liveList = typeof agentsService?.list === 'function' ? agentsService.list() : []
      const idleCandidates = []
      for (const agent of liveList) {
        const id = agent?.id
        if (typeof id !== 'string' || !id) continue
        if (evicting.has(id)) { skipped.push({ id, reason: 'evicting' }); continue }
        if (agent.status !== 'idle') { touch(id); skipped.push({ id, reason: 'running' }); continue }
        if (isFollowed(id)) { touch(id); skipped.push({ id, reason: 'followed' }); continue }
        if (hasStagedUploads(agent)) { touch(id); skipped.push({ id, reason: 'staged-uploads' }); continue }
        const rec = handles.get(id)
        if (!rec) { skipped.push({ id, reason: 'no-disposer' }); continue }
        if (await hasPendingActivity(id)) { touch(id); skipped.push({ id, reason: 'pending-activity' }); continue }
        const seq = Number.isFinite(agent.session?.seq) ? agent.session.seq : 0
        const idleMs = Math.max(0, ts - rec.lastActivityAt)
        idleCandidates.push({ id, agent, rec, seq, idleMs })
      }

      // First evict agents past their idle threshold (heaviest / oldest first)
      idleCandidates.sort((a, b) => (b.seq - a.seq) || (b.idleMs - a.idleMs))
      const toEvict = new Set()
      for (const item of idleCandidates) {
        const threshold = item.seq >= heavyEventThreshold ? effHeavyIdleMs : effIdleMs
        if (item.idleMs >= threshold) toEvict.add(item)
      }

      // Soft cap on remaining idle unfollowed live agents (only if idle >= minPressureIdleMs)
      const remaining = idleCandidates.filter(item => !toEvict.has(item))
      if (remaining.length > effMaxIdle) {
        let excess = remaining.length - effMaxIdle
        for (const item of remaining) {
          if (excess <= 0) break
          if (item.idleMs >= effMinPressureMs) {
            toEvict.add(item)
            excess -= 1
          }
        }
      }

      for (const item of toEvict) {
        const { id, agent, rec } = item
        // Re-verify invariants right before disposing (state may have changed during async checks)
        if (agent.status !== 'idle' || isFollowed(id) || hasStagedUploads(agent) || await hasPendingActivity(id)) {
          skipped.push({ id, reason: hasStagedUploads(agent) ? 'staged-uploads' : 'raced-active' })
          continue
        }
        evicting.add(id)
        try {
          await rec.dispose()
          handles.delete(id)
          liveEvicted.push(id)
          totalLiveEvicted += 1
        } catch (error) {
          skipped.push({ id, reason: 'dispose-error', error: error instanceof Error ? error.message : String(error) })
        } finally {
          evicting.delete(id)
        }
      }

      const coldEvicted = sweepCold(opts)
      if (liveEvicted.length > 0 || coldEvicted.length > 0) {
        log(`evicted live=${liveEvicted.length} cold=${coldEvicted.length} remainingLive=${typeof agentsService?.list === 'function' ? agentsService.list().length : 0}`)
      }
      return { liveEvicted, coldEvicted, skipped }
    } finally {
      sweeping = false
    }
  }

  const stats = () => {
    const obsCache = sessionQueryService?._observations?.cache
    const mem = process.memoryUsage()
    return {
      enabled,
      liveAgents: typeof agentsService?.list === 'function' ? agentsService.list().length : 0,
      trackedDisposers: handles.size,
      followedLocalSessions: followedSessions.size,
      nativeFollowedSessions: nativeFollowedSessions.size,
      coldCachedEntries: obsCache instanceof Map ? obsCache.size : 0,
      coldCacheCapacity: sessionQueryService?._observations?.cacheCapacity ?? null,
      totalLiveEvicted,
      totalColdEvicted,
      lastSweepAt,
      rssMB: +(mem.rss / 1048576).toFixed(1),
      heapUsedMB: +(mem.heapUsed / 1048576).toFixed(1),
    }
  }

  const start = () => {
    if (!enabled) return () => {}
    const disposers = []
    const onFollowChange = sessionId => { touch(sessionId) }
    followListeners.add(onFollowChange)
    disposers.push(() => { followListeners.delete(onFollowChange) })

    if (typeof ctx?.on === 'function') {
      disposers.push(ctx.on('agent/disposed', ({ agent }) => {
        if (agent?.id) handles.delete(agent.id)
      }))
      disposers.push(ctx.on('agent/status', ({ agent }) => {
        if (agent?.id) touch(agent.id)
      }))
      disposers.push(ctx.on('session/event', session => {
        if (session?.id) touch(session.id)
      }))
    }

    if (typeof ctx?.inject === 'function') {
      ctx.inject(['agents'], scoped => {
        const detach = attachAgents(scoped.agents)
        scoped.effect(() => detach, `${name}: agents-disposer-capture`)
      })
      ctx.inject(['sessionQuery'], scoped => {
        const detach = attachSessionQuery(scoped.sessionQuery)
        scoped.effect(() => detach, `${name}: session-query-cold-guard`)
      })
      ctx.inject(['sessionController'], scoped => {
        const detach = attachSessionController(scoped.sessionController)
        scoped.effect(() => detach, `${name}: session-controller-follow-guard`)
      })
      ctx.inject(['fileUploads'], scoped => {
        const detach = attachFileUploads(scoped.fileUploads)
        scoped.effect(() => detach, `${name}: file-uploads-staged-guard`)
      })
    } else {
      if (ctx?.agents) disposers.push(attachAgents(ctx.agents))
      if (ctx?.sessionQuery) disposers.push(attachSessionQuery(ctx.sessionQuery))
      if (ctx?.sessionController) disposers.push(attachSessionController(ctx.sessionController))
      if (ctx?.fileUploads) disposers.push(attachFileUploads(ctx.fileUploads))
    }

    if (config?.disableTimer !== true) {
      const timer = setInterval(() => {
        void sweep().catch(() => {})
      }, sweepIntervalMs)
      timer.unref?.()
      disposers.push(() => clearInterval(timer))
    }

    return () => {
      for (const dispose of disposers.reverse()) {
        try { dispose?.() } catch {}
      }
      handles.clear()
      coldLastTouched.clear()
    }
  }

  const guard = {
    attachAgents,
    attachSessionQuery,
    attachSessionController,
    attachFileUploads,
    touch,
    sweep,
    sweepCold,
    stats,
    start,
  }
  return guard
}

export function apply(ctx, config = {}) {
  const guard = createSessionMemoryGuard(ctx, config)
  const stop = guard.start()
  if (typeof ctx?.effect === 'function') {
    ctx.effect(() => stop, `${name}: lifecycle`)
  }
  return guard
}
