// Public change history: docs/PUBLIC-CHANGES.md
import { classifyStreamFailure, markStreamFailure, INTERACTION_READ } from 'dsh-runtime-interface'

const DEFAULT_PROBE_BACKOFF_MS = Object.freeze([500, 1_000, 2_000, 5_000, 10_000, 15_000, 30_000])
const DEFAULT_OFFLINE_THRESHOLD = 2

function isTransportDegradation(error) {
  if (!error) return false
  const reason = classifyStreamFailure(error).reason
  if (['connect-failed', 'transport-disconnected', 'stream-ended', 'transport-timeout'].includes(reason)) return true
  const msg = String(error?.message ?? '')
  return ['CARRIER_DISCONNECTED', 'CARRIER_STREAM_ENDED', 'CARRIER_HTTP_FAILED', 'CARRIER_RESULT_HTTP_401'].includes(msg)
    || /ECONNREFUSED|ECONNRESET|EPIPE|ETIMEDOUT|fetch failed|socket hang up/i.test(msg)
}

function jitteredDelay(baseMs, jitterRatio = 0.15) {
  if (baseMs <= 0) return 0
  if (jitterRatio <= 0) return baseMs
  const spread = baseMs * jitterRatio
  return Math.max(1, Math.round(baseMs + (Math.random() * 2 - 1) * spread))
}

/** One transport generation per Host with unified link health state & single-flight probe backoff. */
export function lazyCarrier(connect, lifetime, { diagnostics, hostId, probeBackoffMs, offlineThreshold, jitterRatio } = {}) {
  const backoffSteps = Array.isArray(probeBackoffMs) && probeBackoffMs.length > 0 ? probeBackoffMs : DEFAULT_PROBE_BACKOFF_MS
  const offlineAfter = Number.isInteger(offlineThreshold) && offlineThreshold >= 1 ? offlineThreshold : DEFAULT_OFFLINE_THRESHOLD
  const jitter = typeof jitterRatio === 'number' && jitterRatio >= 0 ? jitterRatio : 0.15

  let pending
  let current
  let phase = 'offline'
  let disposed = false
  let authenticationRefreshed = false
  let authenticationFailure
  let consecutiveFailures = 0
  let gatePromise
  let gateRelease
  let gateTimer
  let probeLeaderActive = false
  let leaderAbortCleanup
  let healthyWaiters = []

  const stateListeners = new Set()
  const closedEntries = new WeakSet()
  const failedEntries = new WeakSet()
  const authRecovery = new WeakMap()
  const endpointChecks = new WeakMap()

  function clearLeaderAbort() {
    const cleanup = leaderAbortCleanup
    leaderAbortCleanup = undefined
    cleanup?.()
  }

  function setPhase(next) {
    if (phase === next) return
    phase = next
    for (const listener of [...stateListeners]) {
      try { listener(phase) } catch { /* state observers must not affect carrier lifecycle */ }
    }
  }

  function releaseWaiters() {
    if (healthyWaiters.length === 0) return
    const list = healthyWaiters
    healthyWaiters = []
    for (const fn of list) fn()
  }

  function releaseProbeLeadership() {
    if (!probeLeaderActive) return
    probeLeaderActive = false
    clearLeaderAbort()
    releaseWaiters()
  }

  function clearGate() {
    if (gateTimer !== undefined) {
      clearTimeout(gateTimer)
      gateTimer = undefined
    }
    const release = gateRelease
    gateRelease = undefined
    gatePromise = undefined
    release?.()
  }

  function noteSuccess(entry) {
    if (entry && current !== entry) return
    consecutiveFailures = 0
    probeLeaderActive = false
    clearLeaderAbort()
    clearGate()
    releaseWaiters()
    if (!disposed && !lifetime.aborted && current) setPhase('connected')
  }

  function noteTransportFailure(entry, error) {
    if (disposed || lifetime.aborted) return
    if (entry && current !== undefined && current !== entry) return
    if (!isTransportDegradation(error)) {
      releaseProbeLeadership()
      return
    }
    // Deduplicate concurrent stream errors from the same dead tunnel entry so a single
    // disconnect increments consecutiveFailures once instead of jumping straight to 15-30s.
    if (entry && current === undefined) {
      if (failedEntries.has(entry)) {
        releaseProbeLeadership()
        return
      }
      failedEntries.add(entry)
    }
    consecutiveFailures += 1
    probeLeaderActive = false
    clearLeaderAbort()
    setPhase(consecutiveFailures >= offlineAfter ? 'offline' : 'reconnecting')
    // Release next queued follower into backoff election if the leader just failed
    releaseWaiters()
  }

  function raceAbort(promise, signal) {
    if (!signal) return promise
    let onAbort
    const aborted = new Promise((_, reject) => {
      onAbort = () => reject(signal.reason)
      signal.addEventListener('abort', onAbort, { once: true })
      if (signal.aborted) onAbort()
    })
    return Promise.race([promise, aborted]).finally(() => signal.removeEventListener('abort', onAbort))
  }

  function scheduleGate() {
    if (gatePromise) return gatePromise
    const stepIndex = Math.min(Math.max(0, consecutiveFailures - 1), backoffSteps.length - 1)
    const delayMs = jitteredDelay(backoffSteps[stepIndex], jitter)
    gatePromise = new Promise(resolve => {
      gateRelease = resolve
      gateTimer = setTimeout(() => {
        gateTimer = undefined
        const release = gateRelease
        gateRelease = undefined
        gatePromise = undefined
        release?.()
      }, delayMs)
      gateTimer.unref?.()
    })
    return gatePromise
  }

  /**
   * Single-flight leader-elected backoff gate shared by all streams on this Host when degraded.
   * Only ONE leader stream probes per exponential backoff interval; follower streams stay parked
   * with zero traffic until the leader succeeds (noteSuccess) or fails/aborts.
   */
  async function waitReady(signal) {
    lifetime.throwIfAborted()
    signal?.throwIfAborted()
    if (disposed) throw new Error('HOST_CARRIER_CLOSED')
    while (!disposed && !lifetime.aborted && consecutiveFailures > 0) {
      if (probeLeaderActive) {
        await raceAbort(new Promise(resolve => healthyWaiters.push(resolve)), signal)
        continue
      }
      await raceAbort(scheduleGate(), signal)
      if (disposed || lifetime.aborted) throw new Error('HOST_CARRIER_CLOSED')
      if (consecutiveFailures === 0) return
      if (!probeLeaderActive) {
        probeLeaderActive = true
        clearLeaderAbort()
        // If this leader's caller signal aborts before completing a probe, relinquish leadership immediately.
        if (signal) {
          const onLeaderAbort = () => {
            leaderAbortCleanup = undefined
            if (probeLeaderActive) {
              probeLeaderActive = false
              releaseWaiters()
            }
          }
          signal.addEventListener('abort', onLeaderAbort, { once: true })
          leaderAbortCleanup = () => signal.removeEventListener('abort', onLeaderAbort)
        }
        return
      }
    }
  }

  /** Immediately wake any backoff gate (e.g. user clicked retry or opened a session on this Host). */
  function wake() {
    if (disposed || lifetime.aborted) return
    consecutiveFailures = Math.min(consecutiveFailures, 1)
    probeLeaderActive = false
    clearLeaderAbort()
    clearGate()
    releaseWaiters()
  }

  function drop(entry, closeSource = 'entry-death', errorCode, endpoint = 'host/describe') {
    if (current === entry) {
      current = undefined
      setPhase('offline')
    }
    releaseProbeLeadership()
    if (entry && !closedEntries.has(entry)) {
      closedEntries.add(entry)
      try { diagnostics?.record({ phase: 'carrier_drop', endpoint, hostId, entryId: entry.entryId, operation: 'lazy-drop', closeSource, errorCode }) } catch { /* diagnostics must not affect lifecycle */ }
      entry.close(closeSource)
    }
  }

  function refreshAuthentication(entry, endpoint) {
    if (!authRecovery.has(entry)) {
      const superseded = current !== undefined && current !== entry
      const refresh = superseded || !authenticationRefreshed
      authRecovery.set(entry, refresh)
      if (!superseded) authenticationRefreshed = true
      if (!refresh) authenticationFailure = new Error('CARRIER_RESULT_HTTP_401')
      else consecutiveFailures = Math.min(consecutiveFailures, 1)
      clearGate()
      drop(entry, 'auth-refused', 'CARRIER_RESULT_HTTP_401', endpoint)
    }
    return authRecovery.get(entry)
      ? markStreamFailure(new Error('CARRIER_DISCONNECTED'), classifyStreamFailure({ reason: 'transport-disconnected' }))
      : undefined
  }

  async function get() {
    lifetime.throwIfAborted()
    if (disposed) throw new Error('HOST_CARRIER_CLOSED')
    if (authenticationFailure) throw authenticationFailure
    if (current) return current
    if (!pending) {
      setPhase(consecutiveFailures > 0 ? 'reconnecting' : 'connecting')
      pending = Promise.resolve().then(() => connect(lifetime)).then(entry => {
        if (disposed || lifetime.aborted || authenticationFailure) { entry.close(); throw authenticationFailure ?? new Error('HOST_CARRIER_CLOSED') }
        current = entry
        consecutiveFailures = 0
        probeLeaderActive = false
        clearLeaderAbort()
        clearGate()
        setPhase('connected')
        releaseWaiters()
        const ended = () => {
          if (current === entry) {
            current = undefined
            failedEntries.add(entry)
            consecutiveFailures = Math.max(consecutiveFailures, 1)
            probeLeaderActive = false
            clearLeaderAbort()
            setPhase('offline')
            releaseWaiters()
          }
        }
        entry.closed?.then(ended, ended)
        return entry
      }).catch(error => {
        consecutiveFailures += 1
        probeLeaderActive = false
        clearLeaderAbort()
        if (current === undefined) setPhase('offline')
        releaseWaiters()
        throw error
      }).finally(() => { pending = undefined })
    }
    return pending
  }

  const close = (closeSource = 'caller-close') => {
    disposed = true
    probeLeaderActive = false
    clearGate()
    releaseWaiters()
    drop(current, closeSource)
    setPhase('offline')
  }

  async function forCaller(signal, work = get) {
    signal?.throwIfAborted()
    const connection = work()
    if (!signal) return connection
    let abort
    const cancelled = new Promise((_, reject) => {
      abort = () => reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) abort()
    })
    try { return await Promise.race([connection, cancelled]) }
    finally { signal.removeEventListener('abort', abort) }
  }

  async function refreshEndpoint(entry, error, endpoint, signal) {
    if (current !== entry || signal?.aborted || lifetime.aborted || typeof entry.endpointChanged !== 'function') return
    if (!['connect-failed', 'transport-disconnected', 'stream-ended'].includes(classifyStreamFailure(error).reason)) return
    let checking = endpointChecks.get(entry)
    if (!checking) {
      checking = Promise.resolve().then(() => entry.endpointChanged(entry.signal ?? lifetime))
        .catch(() => false).finally(() => endpointChecks.delete(entry))
      endpointChecks.set(entry, checking)
    }
    if (await forCaller(signal, () => checking) && current === entry && !signal?.aborted && !lifetime.aborted) {
      drop(entry, 'desktop-endpoint-changed', 'CARRIER_DISCONNECTED', endpoint)
    }
  }

  const lostAuthenticationOrConnection = error => ['CARRIER_RESULT_HTTP_401', 'CARRIER_DISCONNECTED', 'CARRIER_STREAM_ENDED'].includes(error?.message)
  lifetime.addEventListener('abort', () => close('host-lifetime'), { once: true })

  return {
    get upstreamVersion() { return current?.carrier.upstreamVersion },
    getState() { return phase },
    onStateChange(listener) {
      if (typeof listener !== 'function') return () => {}
      stateListeners.add(listener)
      return () => { stateListeners.delete(listener) }
    },
    waitReady,
    wake,
    async connect(signal) { await forCaller(signal); return phase },
    async ensureCapability(endpoint, signal) {
      const entry = await forCaller(signal)
      try {
        await entry.carrier.ensureCapability?.(endpoint, signal ?? lifetime)
        noteSuccess(entry)
      } catch (error) {
        if (!signal?.aborted) noteTransportFailure(entry, error)
        await refreshEndpoint(entry, error, endpoint, signal)
        if (lostAuthenticationOrConnection(error)) drop(entry, error?.message === 'CARRIER_RESULT_HTTP_401' ? 'auth-refused' : 'entry-death', error?.message, endpoint)
        throw error
      }
    },
    async raw(path, init = {}) {
      const entry = await forCaller(init.signal)
      init.signal?.throwIfAborted()
      let response
      try {
        response = await entry.carrier.raw(path, init)
        if (response.status !== 401) noteSuccess(entry)
      } catch (error) {
        if (!init.signal?.aborted) noteTransportFailure(entry, error)
        await refreshEndpoint(entry, error, 'other', init.signal)
        throw error
      }
      if (response.status === 401) drop(entry, 'auth-refused', 'CARRIER_RESULT_HTTP_401', 'other')
      return response
    },
    async call(endpoint, payload, signal) {
      const entry = await forCaller(signal)
      signal?.throwIfAborted()
      // Only a connection death invalidates the carrier. Business/timeout errors do not
      // destroy another browser's active streams, nor replay this side-effectful call.
      try {
        const result = await entry.carrier.call(endpoint, payload, signal ?? lifetime)
        noteSuccess(entry)
        if (endpoint === INTERACTION_READ && current === entry && result?.ok === true) authenticationRefreshed = false
        return result
      } catch (error) {
        if (!signal?.aborted && !lifetime.aborted && endpoint === INTERACTION_READ && error?.message === 'CARRIER_RESULT_HTTP_401') {
          throw refreshAuthentication(entry, endpoint) ?? error
        }
        if (!signal?.aborted) noteTransportFailure(entry, error)
        await refreshEndpoint(entry, error, endpoint, signal)
        if (lostAuthenticationOrConnection(error)) drop(entry, error?.message === 'CARRIER_RESULT_HTTP_401' ? 'auth-refused' : 'entry-death', error?.message, endpoint)
        throw error
      }
    },
    async *open(endpoint, payload, signal, options) {
      const entry = await forCaller(signal)
      // 普通读流错误保持隔离；握手401说明这代Cookie失效，交回Hub已有退避重开。
      try {
        for await (const item of entry.carrier.open(endpoint, payload, signal ?? lifetime, options)) {
          noteSuccess(entry)
          if (current === entry) authenticationRefreshed = false
          yield item
        }
      } catch (error) {
        if (!signal?.aborted && !lifetime.aborted && error?.message === 'CARRIER_STREAM_UNAUTHORIZED' && error.httpStatus === 401) {
          throw refreshAuthentication(entry, endpoint) ?? error
        }
        if (!signal?.aborted) noteTransportFailure(entry, error)
        await refreshEndpoint(entry, error, endpoint, signal)
        throw error
      }
    },
    close,
  }
}
