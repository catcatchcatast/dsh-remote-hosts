// Public change history: docs/PUBLIC-CHANGES.md
// CHG-20261201-190300-stream-stall-recovery-8a3f91c2

const DEFAULT_RESYNC_COOLDOWN_MS = 5000
const DEFAULT_RESYNC_WINDOW_MS = 60_000
const DEFAULT_MAX_RESYNCS_PER_WINDOW = 3
const DEFAULT_RUNNING_SYNC_DELAY_MS = 600
const DEFAULT_TITLE_RECOVERY_DELAYS_MS = Object.freeze([350, 1200, 3000])
const MAX_TRACKED_SESSIONS = 128

function sanitizeRejection(reason) {
  if (reason instanceof Error) {
    return {
      name: typeof reason.name === 'string' ? reason.name : 'Error',
      code: typeof reason.code === 'string' ? reason.code : undefined,
      message: typeof reason.message === 'string' ? reason.message : String(reason),
    }
  }
  if (reason && typeof reason === 'object') {
    return {
      name: typeof reason.name === 'string' ? reason.name : 'Rejection',
      code: typeof reason.code === 'string' ? reason.code : undefined,
      message: typeof reason.message === 'string' ? reason.message : undefined,
    }
  }
  return { name: 'Rejection', code: undefined, message: typeof reason === 'string' ? reason : undefined }
}

/**
 * Cold-path stream stall recovery, running-status fallback, and sanitized
 * unhandledrejection telemetry for dsh-remote-hosts.
 *
 * Hot-path invariant: zero polling, zero eventSource/chunk subscriptions, and
 * zero per-frame allocations. Runs only when browser-host-hub-rc1's bootstrap
 * reports a confirmed consumer stall or a durable turn/start|turn/end boundary.
 */
export function installStreamStallRecovery(ctx, options = {}) {
  const hostGlobal = options.hostGlobal ?? globalThis
  const bridge = options.bridge ?? hostGlobal?.__DSH_BROWSER_HOST_HUB__
  const diagnostics = options.diagnostics ?? hostGlobal?.__DSH_REMOTE_DIAGNOSTICS__
  const sessions = options.sessions ?? (typeof ctx?.get === 'function' ? ctx.get('sessions') : undefined)
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  const setTimer = typeof options.setTimeout === 'function' ? options.setTimeout : hostGlobal?.setTimeout?.bind(hostGlobal)
  const clearTimer = typeof options.clearTimeout === 'function' ? options.clearTimeout : hostGlobal?.clearTimeout?.bind(hostGlobal)
  const resyncCooldownMs = Number.isFinite(options.resyncCooldownMs) && options.resyncCooldownMs >= 0
    ? options.resyncCooldownMs : DEFAULT_RESYNC_COOLDOWN_MS
  const resyncWindowMs = Number.isFinite(options.resyncWindowMs) && options.resyncWindowMs > 0
    ? options.resyncWindowMs : DEFAULT_RESYNC_WINDOW_MS
  const maxResyncsPerWindow = Number.isFinite(options.maxResyncsPerWindow) && options.maxResyncsPerWindow >= 1
    ? Math.floor(options.maxResyncsPerWindow) : DEFAULT_MAX_RESYNCS_PER_WINDOW
  const runningSyncDelayMs = Number.isFinite(options.runningSyncDelayMs) && options.runningSyncDelayMs >= 0
    ? options.runningSyncDelayMs : DEFAULT_RUNNING_SYNC_DELAY_MS
  const titleRecoveryDelaysMs = Array.isArray(options.titleRecoveryDelaysMs) && options.titleRecoveryDelaysMs.length > 0
    ? options.titleRecoveryDelaysMs : DEFAULT_TITLE_RECOVERY_DELAYS_MS

  const recordClient = event => {
    try { diagnostics?.recordClient?.(event) } catch {}
  }

  const install = () => {
    let active = true
    const inFlight = new Set()
    const resyncHistory = new Map()
    const turnTimers = new Map()
    const forcedRunning = new Set()
    let hadTitledSessions = false
    let titleRetryCount = 0
    let titleRetryTimer
    let titleRefreshInFlight = false

    const clearTitleRetryTimer = () => {
      if (titleRetryTimer !== undefined) {
        clearTimer?.(titleRetryTimer)
        titleRetryTimer = undefined
      }
    }

    const triggerListRefresh = () => {
      if (typeof sessions?.refresh === 'function') return sessions.refresh()
      if (typeof sessions?.refreshList === 'function') return sessions.refreshList()
      return undefined
    }

    const inspectListSnapshot = () => {
      if (!active || typeof sessions?.list?.getSnapshot !== 'function' || typeof setTimer !== 'function') return
      let snap
      try { snap = sessions.list.getSnapshot() } catch { return }
      const items = Array.isArray(snap?.items) ? snap.items : []
      let visibleCount = 0
      let hasTitle = false
      for (let i = 0; i < items.length; i++) {
        const item = items[i]
        if (!item || item.origin === 'subagent' || item.origin === 'side' || item.blank === true) continue
        visibleCount++
        const title = typeof item.title === 'string' && item.title.trim().length > 0
          ? item.title
          : (typeof item.projectionValues?.title === 'string' && item.projectionValues.title.trim().length > 0 ? item.projectionValues.title : '')
        if (title) {
          hasTitle = true
          break
        }
      }
      if (hasTitle && snap.state !== 'error') {
        hadTitledSessions = true
        titleRetryCount = 0
        clearTitleRetryTimer()
        return
      }
      if (snap.state === 'loading' || titleRefreshInFlight || visibleCount === 0) return
      const needsRetry = snap.state === 'error' || (hadTitledSessions && snap.phase === 'ready' && !hasTitle)
      if (!needsRetry) return
      if (titleRetryTimer !== undefined || titleRetryCount >= titleRecoveryDelaysMs.length) return
      const attempt = titleRetryCount
      const delayMs = titleRecoveryDelaysMs[attempt]
      titleRetryCount++
      const code = snap.state === 'error' ? 'list-error-retry' : 'untitled-list-retry'
      titleRetryTimer = setTimer(() => {
        titleRetryTimer = undefined
        if (!active) return
        titleRefreshInFlight = true
        recordClient({ phase: 'title-recovery', code, attempt: attempt + 1 })
        Promise.resolve()
          .then(() => triggerListRefresh())
          .catch(() => { recordClient({ phase: 'title-recovery', code: 'retry-failed', attempt: attempt + 1 }) })
          .finally(() => {
            titleRefreshInFlight = false
            if (active) inspectListSnapshot()
          })
      }, delayMs)
    }

    const pruneOldest = map => {
      if (map.size > MAX_TRACKED_SESSIONS) {
        const oldestKey = map.keys().next().value
        if (oldestKey !== undefined) map.delete(oldestKey)
      }
    }

    const clearTurnTimer = sessionId => {
      const existing = turnTimers.get(sessionId)
      if (existing !== undefined) {
        clearTimer?.(existing)
        turnTimers.delete(sessionId)
      }
    }

    const applyRunning = (sessionId, session, running, code) => {
      if (typeof sessions?.handleSessionStatus === 'function') {
        sessions.handleSessionStatus(sessionId, running)
      } else if (typeof session?.handleRunning === 'function') {
        session.handleRunning(running)
      } else {
        return false
      }
      recordClient({ phase: 'running-sync', code })
      return true
    }

    const handleStall = detail => {
      if (!active || detail?.endpoint !== 'session/follow' || typeof detail?.sessionId !== 'string' || !detail.sessionId) return
      const sessionId = detail.sessionId
      const binding = sessions?.binding?.(sessionId)
      const session = binding?.session
      if (!session || typeof session.resync !== 'function') return
      if (inFlight.has(sessionId)) return

      const ts = now()
      const recent = (resyncHistory.get(sessionId) ?? []).filter(t => ts - t < resyncWindowMs)
      const last = recent.at(-1)
      if ((last !== undefined && ts - last < resyncCooldownMs) || recent.length >= maxResyncsPerWindow) {
        resyncHistory.set(sessionId, recent)
        recordClient({ phase: 'resync', code: 'throttled', queued: detail.queued })
        return
      }
      recent.push(ts)
      resyncHistory.set(sessionId, recent)
      pruneOldest(resyncHistory)

      inFlight.add(sessionId)
      recordClient({ phase: 'resync', code: 'stall-resync', queued: detail.queued })
      Promise.resolve()
        .then(() => session.resync())
        .catch(() => { recordClient({ phase: 'resync', code: 'resync-failed' }) })
        .finally(() => { inFlight.delete(sessionId) })
    }

    const handleTurn = detail => {
      if (!active || typeof detail?.sessionId !== 'string' || !detail.sessionId || typeof setTimer !== 'function') return
      const { sessionId, eventType } = detail
      clearTurnTimer(sessionId)
      if (eventType === 'turn/start') {
        const timer = setTimer(() => {
          turnTimers.delete(sessionId)
          if (!active) return
          const session = sessions?.binding?.(sessionId)?.session
          const snap = session?.getSnapshot?.()
          if (!snap || snap.removed === true || snap.running === true) return
          if (applyRunning(sessionId, session, true, 'turn-start-fallback')) {
            forcedRunning.add(sessionId)
            pruneOldest(forcedRunning)
          }
        }, runningSyncDelayMs)
        turnTimers.set(sessionId, timer)
        return
      }
      if (eventType === 'turn/end' && forcedRunning.has(sessionId)) {
        const timer = setTimer(() => {
          turnTimers.delete(sessionId)
          forcedRunning.delete(sessionId)
          if (!active) return
          const session = sessions?.binding?.(sessionId)?.session
          const snap = session?.getSnapshot?.()
          if (!snap || snap.removed === true || snap.running !== true) return
          applyRunning(sessionId, session, false, 'turn-end-fallback')
        }, runningSyncDelayMs)
        turnTimers.set(sessionId, timer)
      }
    }

    const onStreamHealth = (kind, detail) => {
      if (kind === 'stall') handleStall(detail)
      else if (kind === 'turn') handleTurn(detail)
    }

    const offHealth = typeof bridge?.onStreamHealth === 'function'
      ? bridge.onStreamHealth(onStreamHealth)
      : undefined
    const offList = typeof sessions?.list?.subscribe === 'function'
      ? sessions.list.subscribe(inspectListSnapshot)
      : undefined
    inspectListSnapshot()

    const onUnhandledRejection = event => {
      if (!active) return
      const info = sanitizeRejection(event?.reason)
      recordClient({ phase: 'unhandled-rejection', ...info })
    }

    const canListenRejection = typeof hostGlobal?.addEventListener === 'function'
      && typeof hostGlobal?.removeEventListener === 'function'
    if (canListenRejection) hostGlobal.addEventListener('unhandledrejection', onUnhandledRejection)

    return () => {
      active = false
      offHealth?.()
      offList?.()
      clearTitleRetryTimer()
      if (canListenRejection) hostGlobal.removeEventListener('unhandledrejection', onUnhandledRejection)
      for (const timer of turnTimers.values()) clearTimer?.(timer)
      turnTimers.clear()
      forcedRunning.clear()
      inFlight.clear()
      resyncHistory.clear()
    }
  }

  if (ctx && typeof ctx.effect === 'function') {
    ctx.effect(install, 'remote-hosts: stream stall recovery and running-state guard')
    return
  }
  return install()
}
