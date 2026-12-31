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

import v8 from 'node:v8'

export const name = 'session-memory-guard-rc1'
export const inject = []

export const FOLLOWED_LOCAL_SESSIONS_KEY = Symbol.for('dsh-remote-hosts.followedLocalSessions')
export const FOLLOWED_LOCAL_SESSION_LISTENERS_KEY = Symbol.for('dsh-remote-hosts.followedLocalSessionListeners')
export const MEMORY_GUARD_KEY = Symbol.for('dsh-remote-hosts.memoryGuard')

const DEFAULT_SWEEP_INTERVAL_MS = 15_000
const DEFAULT_IDLE_EVICT_MS = 15 * 60_000
const DEFAULT_HEAVY_IDLE_EVICT_MS = 2 * 60_000
const DEFAULT_HEAVY_EVENT_THRESHOLD = 500
const DEFAULT_MAX_IDLE_LIVE_AGENTS = 2
const DEFAULT_MIN_PRESSURE_IDLE_MS = 30_000
const DEFAULT_COLD_CACHE_CAPACITY = 1
const DEFAULT_COLD_IDLE_EVICT_MS = 3 * 60_000
// Electron 44 compiles V8 with 4 GB pointer-compression cage (~4192 MB hard limit).
// When heapUsed climbs past these fractions of heap_size_limit, accelerate idle eviction
// so giant unfollowed sessions release memory within seconds instead of waiting minutes.
const DEFAULT_ELEVATED_HEAP_RATIO = 0.55
const DEFAULT_CRITICAL_HEAP_RATIO = 0.65
const DEFAULT_ELEVATED_HEAVY_IDLE_EVICT_MS = 20_000
const DEFAULT_ELEVATED_IDLE_EVICT_MS = 60_000
const DEFAULT_ELEVATED_MAX_IDLE_LIVE_AGENTS = 1
const DEFAULT_ELEVATED_MIN_PRESSURE_IDLE_MS = 15_000
const DEFAULT_ELEVATED_COLD_IDLE_EVICT_MS = 15_000
const DEFAULT_CRITICAL_HEAVY_IDLE_EVICT_MS = 10_000
const DEFAULT_CRITICAL_IDLE_EVICT_MS = 20_000
const DEFAULT_CRITICAL_MAX_IDLE_LIVE_AGENTS = 0
const DEFAULT_CRITICAL_MIN_PRESSURE_IDLE_MS = 10_000
const DEFAULT_CRITICAL_COLD_IDLE_EVICT_MS = 5_000
const CORDIS_ORIGINAL = Symbol.for('cordis.original')

function positiveRatio(value, fallback) {
  return Number.isFinite(value) && value > 0 && value < 1 ? value : fallback
}

function defaultMemoryProbe() {
  const mem = process.memoryUsage()
  const stats = v8.getHeapStatistics()
  return {
    rss: mem.rss,
    heapUsed: mem.heapUsed,
    heapLimit: Number.isFinite(stats?.heap_size_limit) && stats.heap_size_limit > 0
      ? stats.heap_size_limit
      : 4096 * 1048576,
  }
}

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
  const memoryProbe = typeof config?.memoryProbe === 'function' ? config.memoryProbe : defaultMemoryProbe
  const elevatedHeapRatio = positiveRatio(config?.elevatedHeapRatio, DEFAULT_ELEVATED_HEAP_RATIO)
  const criticalHeapRatio = Math.max(elevatedHeapRatio, positiveRatio(config?.criticalHeapRatio, DEFAULT_CRITICAL_HEAP_RATIO))
  const elevatedHeavyIdleEvictMs = positiveInt(config?.elevatedHeavyIdleEvictMs, DEFAULT_ELEVATED_HEAVY_IDLE_EVICT_MS, 0)
  const elevatedIdleEvictMs = positiveInt(config?.elevatedIdleEvictMs, DEFAULT_ELEVATED_IDLE_EVICT_MS, 0)
  const elevatedMaxIdleLiveAgents = positiveInt(config?.elevatedMaxIdleLiveAgents, DEFAULT_ELEVATED_MAX_IDLE_LIVE_AGENTS, 0)
  const elevatedMinPressureIdleMs = positiveInt(config?.elevatedMinPressureIdleMs, DEFAULT_ELEVATED_MIN_PRESSURE_IDLE_MS, 0)
  const elevatedColdIdleEvictMs = positiveInt(config?.elevatedColdIdleEvictMs, DEFAULT_ELEVATED_COLD_IDLE_EVICT_MS, 0)
  const criticalHeavyIdleEvictMs = positiveInt(config?.criticalHeavyIdleEvictMs, DEFAULT_CRITICAL_HEAVY_IDLE_EVICT_MS, 0)
  const criticalIdleEvictMs = positiveInt(config?.criticalIdleEvictMs, DEFAULT_CRITICAL_IDLE_EVICT_MS, 0)
  const criticalMaxIdleLiveAgents = positiveInt(config?.criticalMaxIdleLiveAgents, DEFAULT_CRITICAL_MAX_IDLE_LIVE_AGENTS, 0)
  const criticalMinPressureIdleMs = positiveInt(config?.criticalMinPressureIdleMs, DEFAULT_CRITICAL_MIN_PRESSURE_IDLE_MS, 0)
  const criticalColdIdleEvictMs = positiveInt(config?.criticalColdIdleEvictMs, DEFAULT_CRITICAL_COLD_IDLE_EVICT_MS, 0)
  const log = typeof config?.log === 'function'
    ? config.log
    : line => { try { ctx?.logger?.info?.(`[${name}] ${line}`) } catch {} }

  const readHeapState = () => {
    const sample = memoryProbe() || {}
    const heapUsed = Number.isFinite(sample.heapUsed) && sample.heapUsed >= 0 ? sample.heapUsed : 0
    const heapLimit = Number.isFinite(sample.heapLimit) && sample.heapLimit > 0 ? sample.heapLimit : 4096 * 1048576
    const rss = Number.isFinite(sample.rss) && sample.rss >= 0 ? sample.rss : heapUsed
    const heapRatio = heapUsed / heapLimit
    const pressure = heapRatio >= criticalHeapRatio
      ? 'critical'
      : heapRatio >= elevatedHeapRatio
        ? 'elevated'
        : 'normal'
    return { rss, heapUsed, heapLimit, heapRatio, pressure }
  }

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
  let pressureTimer = null
  let totalLiveEvicted = 0
  let totalColdEvicted = 0
  let lastSweepAt = 0

  const schedulePressureSweep = () => {
    if (!enabled || config?.disableTimer === true || pressureTimer !== null) return
    const { pressure } = readHeapState()
    if (pressure === 'normal') return
    const delayMs = pressure === 'critical'
      ? Math.max(1_000, Math.min(criticalHeavyIdleEvictMs, 10_000))
      : Math.max(1_000, Math.min(elevatedHeavyIdleEvictMs, 20_000))
    pressureTimer = setTimeout(() => {
      pressureTimer = null
      void sweep().catch(() => {})
    }, delayMs)
    pressureTimer.unref?.()
  }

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
        if (next === 0) schedulePressureSweep()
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
    const { pressure } = readHeapState()
    const pressureColdMs = pressure === 'critical'
      ? Math.min(coldIdleEvictMs, criticalColdIdleEvictMs)
      : pressure === 'elevated'
        ? Math.min(coldIdleEvictMs, elevatedColdIdleEvictMs)
        : coldIdleEvictMs
    const cutoffMs = opts.coldIdleEvictMs !== undefined ? positiveInt(opts.coldIdleEvictMs, coldIdleEvictMs, 0) : pressureColdMs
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
      const heap = readHeapState()
      const pressure = heap.pressure
      const baseIdleMs = pressure === 'critical'
        ? Math.min(idleEvictMs, criticalIdleEvictMs)
        : pressure === 'elevated'
          ? Math.min(idleEvictMs, elevatedIdleEvictMs)
          : idleEvictMs
      const baseHeavyIdleMs = pressure === 'critical'
        ? Math.min(heavyIdleEvictMs, criticalHeavyIdleEvictMs)
        : pressure === 'elevated'
          ? Math.min(heavyIdleEvictMs, elevatedHeavyIdleEvictMs)
          : heavyIdleEvictMs
      const baseMaxIdle = pressure === 'critical'
        ? Math.min(maxIdleLiveAgents, criticalMaxIdleLiveAgents)
        : pressure === 'elevated'
          ? Math.min(maxIdleLiveAgents, elevatedMaxIdleLiveAgents)
          : maxIdleLiveAgents
      const baseMinPressureMs = pressure === 'critical'
        ? Math.min(minPressureIdleMs, criticalMinPressureIdleMs)
        : pressure === 'elevated'
          ? Math.min(minPressureIdleMs, elevatedMinPressureIdleMs)
          : minPressureIdleMs

      const effIdleMs = opts.idleEvictMs !== undefined ? positiveInt(opts.idleEvictMs, idleEvictMs, 0) : baseIdleMs
      const effHeavyIdleMs = opts.heavyIdleEvictMs !== undefined ? positiveInt(opts.heavyIdleEvictMs, heavyIdleEvictMs, 0) : baseHeavyIdleMs
      const effMaxIdle = opts.maxIdleLiveAgents !== undefined ? positiveInt(opts.maxIdleLiveAgents, maxIdleLiveAgents, 0) : baseMaxIdle
      const effMinPressureMs = opts.minPressureIdleMs !== undefined ? positiveInt(opts.minPressureIdleMs, minPressureIdleMs, 0) : baseMinPressureMs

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
        log(`evicted live=${liveEvicted.length} cold=${coldEvicted.length} remainingLive=${typeof agentsService?.list === 'function' ? agentsService.list().length : 0} pressure=${pressure} heap=${(heap.heapUsed / 1048576).toFixed(0)}/${(heap.heapLimit / 1048576).toFixed(0)}MB`)
      }
      return { liveEvicted, coldEvicted, skipped, pressure }
    } finally {
      sweeping = false
    }
  }

  const stats = () => {
    const obsCache = sessionQueryService?._observations?.cache
    const heap = readHeapState()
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
      rssMB: +(heap.rss / 1048576).toFixed(1),
      heapUsedMB: +(heap.heapUsed / 1048576).toFixed(1),
      heapLimitMB: +(heap.heapLimit / 1048576).toFixed(1),
      heapRatio: +heap.heapRatio.toFixed(3),
      pressure: heap.pressure,
    }
  }

  const start = () => {
    if (!enabled) return () => {}
    const disposers = []
    const onFollowChange = sessionId => {
      touch(sessionId)
      if (!isFollowed(sessionId)) schedulePressureSweep()
    }
    followListeners.add(onFollowChange)
    disposers.push(() => { followListeners.delete(onFollowChange) })

    if (typeof ctx?.on === 'function') {
      disposers.push(ctx.on('agent/disposed', ({ agent }) => {
        if (agent?.id) handles.delete(agent.id)
      }))
      disposers.push(ctx.on('agent/status', ({ agent }) => {
        if (agent?.id) {
          touch(agent.id)
          if (agent.status === 'idle') schedulePressureSweep()
        }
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
      if (pressureTimer !== null) {
        clearTimeout(pressureTimer)
        pressureTimer = null
      }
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
