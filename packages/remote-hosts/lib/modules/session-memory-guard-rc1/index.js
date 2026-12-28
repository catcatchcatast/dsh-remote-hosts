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

function positiveInt(value, fallback, min = 0) {
  return Number.isFinite(value) && value >= min ? Math.floor(value) : fallback
}

export function sharedFollowedSessions(ctx) {
  const anchor = ctx?.root ?? ctx
  if (!anchor || typeof anchor !== 'object') return new Map()
  if (!(anchor[FOLLOWED_LOCAL_SESSIONS_KEY] instanceof Map)) {
    anchor[FOLLOWED_LOCAL_SESSIONS_KEY] = new Map()
  }
  return anchor[FOLLOWED_LOCAL_SESSIONS_KEY]
}

export function sharedFollowListeners(ctx) {
  const anchor = ctx?.root ?? ctx
  if (!anchor || typeof anchor !== 'object') return new Set()
  if (!(anchor[FOLLOWED_LOCAL_SESSION_LISTENERS_KEY] instanceof Set)) {
    anchor[FOLLOWED_LOCAL_SESSION_LISTENERS_KEY] = new Set()
  }
  return anchor[FOLLOWED_LOCAL_SESSION_LISTENERS_KEY]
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

  const followedSessions = config?.followedSessions instanceof Map
    ? config.followedSessions
    : sharedFollowedSessions(ctx)
  const followListeners = sharedFollowListeners(ctx)

  const handles = new Map() // sessionId -> { dispose, createdAt, lastActivityAt }
  const coldLastTouched = new Map() // sessionId -> timestamp
  const evicting = new Set()
  let agentsService
  let sessionQueryService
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

  const isFollowed = id => (followedSessions.get(id) ?? 0) > 0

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
    if (!agents || typeof agents !== 'object') return () => {}
    agentsService = agents
    const restorers = []
    for (const method of ['create', 'resume', 'createFromData']) {
      const original = agents[method]
      if (typeof original !== 'function') continue
      const bound = original.bind(agents)
      const wrapped = async function (...args) {
        const result = await bound(...args)
        if (result && result.agent && typeof result.agent.id === 'string' && typeof result.dispose === 'function') {
          const ts = now()
          handles.set(result.agent.id, { dispose: result.dispose, createdAt: ts, lastActivityAt: ts })
        }
        return result
      }
      agents[method] = wrapped
      restorers.push(() => {
        if (agents[method] === wrapped) agents[method] = original
      })
    }
    return () => {
      for (const restore of restorers.reverse()) restore()
      if (agentsService === agents) agentsService = undefined
    }
  }

  const attachSessionQuery = query => {
    if (!query || typeof query !== 'object') return () => {}
    sessionQueryService = query
    const obs = query._observations
    if (!obs || typeof obs !== 'object') {
      return () => { if (sessionQueryService === query) sessionQueryService = undefined }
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
    if (typeof obs.read === 'function') {
      const originalRead = obs.read
      const boundRead = originalRead.bind(obs)
      const wrappedRead = async function (sessionId, options) {
        if (typeof sessionId === 'string' && sessionId) coldLastTouched.set(sessionId, now())
        const res = await boundRead(sessionId, options)
        if (typeof sessionId === 'string' && sessionId) coldLastTouched.set(sessionId, now())
        return res
      }
      obs.read = wrappedRead
      restorers.push(() => {
        if (obs.read === wrappedRead) obs.read = originalRead
      })
    }
    return () => {
      for (const restore of restorers.reverse()) restore()
      if (sessionQueryService === query) sessionQueryService = undefined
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
        if (agent.status !== 'idle' || isFollowed(id) || await hasPendingActivity(id)) {
          skipped.push({ id, reason: 'raced-active' })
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
    } else {
      if (ctx?.agents) disposers.push(attachAgents(ctx.agents))
      if (ctx?.sessionQuery) disposers.push(attachSessionQuery(ctx.sessionQuery))
    }

    if (config?.disableTimer !== true) {
      const timer = setInterval(() => {
        void sweep().catch(() => {})
      }, sweepIntervalMs)
      timer.unref?.()
      disposers.push(() => clearInterval(timer))
    }

    const anchor = ctx?.root ?? ctx
    if (anchor && typeof anchor === 'object') {
      anchor[MEMORY_GUARD_KEY] = guard
      disposers.push(() => { if (anchor[MEMORY_GUARD_KEY] === guard) delete anchor[MEMORY_GUARD_KEY] })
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
