// Public change history: docs/PUBLIC-CHANGES.md
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { mkdir, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

const CACHE_VERSION = 3
const MAX_PERSISTED_ITEMS_PER_HOST = 10_000
const DEFAULT_PERSIST_DELAY_MS = 10_000
const DEFAULT_TTL_MS = 30_000

function computeStats(items) {
  if (!Array.isArray(items) || items.length === 0) {
    return { fingerprint: '0:', runningCount: 0, maxUpdated: 0 }
  }
  let first = ''
  let last = ''
  let runningCount = 0
  let maxUpdated = 0
  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    const id = item?.sessionId ?? item?.id ?? ''
    if (i === 0) first = id
    if (i === items.length - 1) last = id
    if (item?.running === true) runningCount++
    const updated = Number(item?.updatedAt ?? item?.lastActivityAt ?? 0)
    if (updated > maxUpdated) maxUpdated = updated
  }
  return {
    fingerprint: `${items.length}:${runningCount}:${maxUpdated}:${first}:${last}`,
    runningCount,
    maxUpdated,
  }
}

function formatFingerprint(items, runningCount, maxUpdated) {
  if (!Array.isArray(items) || items.length === 0) return '0:'
  const first = items[0]?.sessionId ?? items[0]?.id ?? ''
  const last = items[items.length - 1]?.sessionId ?? items[items.length - 1]?.id ?? ''
  return `${items.length}:${runningCount}:${maxUpdated}:${first}:${last}`
}

function indexItemId(byId, byRawId, byRawSuffix, id, idx) {
  byId.set(id, idx)
  if (id.startsWith('rh1.')) {
    const dot = id.indexOf('.', 4)
    if (dot > 4) byRawSuffix.set(id.slice(dot + 1), idx)
    return
  }
  const dunder = id.indexOf('__')
  if (dunder > 0 && id.indexOf('__', dunder + 2) === -1) {
    byRawId.set(id.slice(0, dunder), idx)
    return
  }
  const at = id.indexOf('@')
  if (at > 0 && id.indexOf('@', at + 1) === -1) {
    byRawId.set(id.slice(0, at), idx)
  }
}

function buildIndex(items) {
  const byId = new Map()
  const byRawId = new Map()
  const byRawSuffix = new Map()
  for (let i = 0; i < items.length; i++) {
    const id = items[i]?.sessionId ?? items[i]?.id
    if (typeof id !== 'string') continue
    indexItemId(byId, byRawId, byRawSuffix, id, i)
  }
  return { byId, byRawId, byRawSuffix }
}

function findItemIndex(entry, targetId) {
  if (!entry || typeof targetId !== 'string') return -1
  let idx = entry.byId.get(targetId)
  if (idx !== undefined) return idx
  if (entry.byRawId?.size > 0) {
    idx = entry.byRawId.get(targetId)
    if (idx !== undefined) return idx
  }
  if (entry.byRawSuffix.size > 0) {
    const b64 = Buffer.from(targetId, 'utf8').toString('base64url')
    idx = entry.byRawSuffix.get(b64)
    if (idx !== undefined) return idx
  }
  return -1
}

/**
 * Materialized multi-host session directory cache (Primitive C).
 * - Instant warm start from disk cache on startup (<10ms).
 * - O(1) indexed event maintenance from live $events (api-session/added|removed|status|activity).
 * - Non-blocking async disk persistence on normal updates; sync flush only on teardown.
 * - Never strips archived sessions on offline fallback.
 */
export function createDirectoryCache({
  cacheFile,
  ttlMs = DEFAULT_TTL_MS,
  persistDelayMs = DEFAULT_PERSIST_DELAY_MS,
} = {}) {
  const hosts = new Map()
  const healthyHosts = new Set()
  let persistTimer
  let persistPending = false
  let persisting = false

  function loadFromDisk() {
    if (!cacheFile) return
    try {
      if (!existsSync(cacheFile)) return
      const parsed = JSON.parse(readFileSync(cacheFile, 'utf8'))
      if (parsed?.version !== CACHE_VERSION || !parsed.hosts || typeof parsed.hosts !== 'object') return
      for (const [hostId, saved] of Object.entries(parsed.hosts)) {
        if (!Array.isArray(saved?.items)) continue
        const items = saved.items
        const { byId, byRawId, byRawSuffix } = buildIndex(items)
        const stats = computeStats(items)
        hosts.set(hostId, {
          items,
          byId,
          byRawId,
          byRawSuffix,
          fingerprint: typeof saved.fingerprint === 'string' ? saved.fingerprint : stats.fingerprint,
          runningCount: stats.runningCount,
          maxUpdated: stats.maxUpdated,
          authoritative: false,
          hydratedFromDisk: true,
          dirty: true,
          liveEventsHealthy: false,
          syncedAt: 0,
        })
      }
    } catch { /* ignore corrupted or missing cache file */ }
  }

  function buildPayload() {
    const payload = { version: CACHE_VERSION, savedAt: Date.now(), hosts: {} }
    for (const [hostId, entry] of hosts.entries()) {
      if (!Array.isArray(entry.items)) continue
      payload.hosts[hostId] = {
        fingerprint: entry.fingerprint,
        items: entry.items.slice(0, MAX_PERSISTED_ITEMS_PER_HOST),
      }
    }
    return payload
  }

  async function cleanupStaleTempFiles() {
    if (!cacheFile) return
    try {
      const dir = dirname(cacheFile)
      const prefix = `${basename(cacheFile)}.`
      const entries = await readdir(dir)
      const cutoff = Date.now() - 60_000
      for (const name of entries) {
        if (!name.startsWith(prefix) || !name.endsWith('.tmp')) continue
        const full = join(dir, name)
        try {
          const info = await stat(full)
          if (info.isFile() && info.mtimeMs < cutoff) await unlink(full)
        } catch { /* ignore concurrent removal */ }
      }
    } catch { /* ignore missing cache dir */ }
  }

  async function flushAsync() {
    if (persisting || !persistPending || !cacheFile) return
    persisting = true
    try {
      while (persistPending) {
        persistPending = false
        const dir = dirname(cacheFile)
        await mkdir(dir, { recursive: true })
        const tmp = `${cacheFile}.${process.pid}.${Date.now()}.tmp`
        try {
          await writeFile(tmp, JSON.stringify(buildPayload()), 'utf8')
          await rename(tmp, cacheFile)
        } catch (err) {
          await unlink(tmp).catch(() => {})
          throw err
        }
      }
    } catch { /* disk index cache is purely an acceleration layer */ }
    finally {
      persisting = false
    }
  }

  function flushSync() {
    if (persistTimer !== undefined) {
      clearTimeout(persistTimer)
      persistTimer = undefined
    }
    if (!persistPending || !cacheFile) return
    persistPending = false
    try {
      const dir = dirname(cacheFile)
      mkdirSync(dir, { recursive: true })
      const tmp = `${cacheFile}.${process.pid}.${Date.now()}.tmp`
      try {
        writeFileSync(tmp, JSON.stringify(buildPayload()), 'utf8')
        renameSync(tmp, cacheFile)
      } catch (err) {
        try { unlinkSync(tmp) } catch {}
        throw err
      }
    } catch { /* disk index cache is purely an acceleration layer */ }
  }

  function schedulePersist() {
    if (!cacheFile) return
    persistPending = true
    if (persistTimer !== undefined) return
    persistTimer = setTimeout(() => {
      persistTimer = undefined
      void flushAsync()
    }, persistDelayMs)
    persistTimer.unref?.()
  }

  loadFromDisk()
  if (cacheFile) {
    const cleanupTimer = setTimeout(() => { void cleanupStaleTempFiles() }, 1_000)
    cleanupTimer.unref?.()
  }

  return {
    getFresh(hostId, now = Date.now()) {
      if (ttlMs <= 0) return undefined
      const entry = hosts.get(hostId)
      if (!entry || !entry.authoritative || entry.dirty) return undefined
      // While the host's live $events stream is healthy, event-maintained directory
      // state stays fresh without forcing a periodic cross-SSH full rescan.
      if (!entry.liveEventsHealthy && now - entry.syncedAt > ttlMs) return undefined
      return { items: entry.items }
    },
    getFallback(hostId) {
      const entry = hosts.get(hostId)
      if (!entry || !Array.isArray(entry.items)) return undefined
      return { items: entry.items, authoritative: entry.authoritative, hydratedFromDisk: entry.hydratedFromDisk }
    },
    hasAnyCachedHost(hostIds) {
      return hostIds.some(id => hosts.has(id))
    },
    setLiveEventsHealthy(hostId, healthy, now = Date.now()) {
      const next = Boolean(healthy)
      const wasHealthy = healthyHosts.has(hostId)
      if (next) healthyHosts.add(hostId)
      else healthyHosts.delete(hostId)
      const entry = hosts.get(hostId)
      if (!entry) return
      entry.liveEventsHealthy = next
      if (!next) {
        entry.dirty = true
      } else if (!wasHealthy && entry.authoritative && ttlMs > 0 && now - entry.syncedAt > ttlMs) {
        entry.dirty = true
      }
    },
    recordAuthoritative(hostId, value) {
      const items = Array.isArray(value?.items) ? [...value.items] : []
      const stats = computeStats(items)
      const prev = hosts.get(hostId)
      const changed = !prev || prev.fingerprint !== stats.fingerprint
      const { byId, byRawId, byRawSuffix } = buildIndex(items)
      hosts.set(hostId, {
        items,
        byId,
        byRawId,
        byRawSuffix,
        fingerprint: stats.fingerprint,
        runningCount: stats.runningCount,
        maxUpdated: stats.maxUpdated,
        authoritative: true,
        hydratedFromDisk: false,
        dirty: false,
        liveEventsHealthy: healthyHosts.has(hostId) || (prev?.liveEventsHealthy ?? false),
        syncedAt: Date.now(),
      })
      if (changed) schedulePersist()
      return { changed, fingerprint: stats.fingerprint }
    },
    markDirty(hostId) {
      const entry = hosts.get(hostId)
      if (entry) entry.dirty = true
    },
    applySessionEvent(hostId, raw, mappedItem) {
      const entry = hosts.get(hostId)
      if (!entry || !raw || raw.type !== 'emit') return
      const event = raw.event
      const args = raw.args
      if (event === 'api-session/added' && mappedItem && typeof mappedItem === 'object') {
        const id = mappedItem.sessionId ?? mappedItem.id
        if (typeof id === 'string') {
          const existingIdx = findItemIndex(entry, id)
          const nextRunning = mappedItem.running === true
          const nextUpdated = Number(mappedItem.updatedAt ?? mappedItem.lastActivityAt ?? 0)
          if (existingIdx >= 0) {
            const prevRunning = entry.items[existingIdx]?.running === true
            if (prevRunning !== nextRunning) entry.runningCount += nextRunning ? 1 : -1
            entry.items[existingIdx] = mappedItem
          } else {
            const idx = entry.items.length
            if (nextRunning) entry.runningCount += 1
            entry.items.push(mappedItem)
            indexItemId(entry.byId, entry.byRawId, entry.byRawSuffix, id, idx)
          }
          if (nextUpdated > entry.maxUpdated) entry.maxUpdated = nextUpdated
          entry.fingerprint = formatFingerprint(entry.items, entry.runningCount, entry.maxUpdated)
          schedulePersist()
        }
        return
      }
      if (event === 'api-session/removed' && typeof args?.[0] === 'string') {
        const idx = findItemIndex(entry, args[0])
        if (idx >= 0) {
          entry.items.splice(idx, 1)
          const rebuilt = buildIndex(entry.items)
          entry.byId = rebuilt.byId
          entry.byRawId = rebuilt.byRawId
          entry.byRawSuffix = rebuilt.byRawSuffix
          const stats = computeStats(entry.items)
          entry.runningCount = stats.runningCount
          entry.maxUpdated = stats.maxUpdated
          entry.fingerprint = stats.fingerprint
          schedulePersist()
        }
        return
      }
      if (event === 'api-session/status' && typeof args?.[0] === 'string') {
        const running = typeof args[1] === 'boolean'
          ? args[1]
          : (args[1] && typeof args[1] === 'object' ? args[1].running : undefined)
        if (typeof running === 'boolean') {
          const idx = findItemIndex(entry, args[0])
          if (idx >= 0 && entry.items[idx].running !== running) {
            const prevRunning = entry.items[idx].running === true
            entry.items[idx] = { ...entry.items[idx], running }
            if (prevRunning !== running) {
              entry.runningCount = Math.max(0, entry.runningCount + (running ? 1 : -1))
            }
            entry.fingerprint = formatFingerprint(entry.items, entry.runningCount, entry.maxUpdated)
          }
        }
        return
      }
      if (event === 'api-session/activity' && typeof args?.[0] === 'string') {
        const idx = findItemIndex(entry, args[0])
        if (idx >= 0) {
          const ts = typeof args[1] === 'number' ? args[1] : Date.now()
          if (entry.items[idx].updatedAt !== ts) {
            entry.items[idx] = { ...entry.items[idx], updatedAt: ts }
            if (ts > entry.maxUpdated) {
              entry.maxUpdated = ts
              entry.fingerprint = formatFingerprint(entry.items, entry.runningCount, entry.maxUpdated)
            }
          }
        }
        return
      }
      if (event === 'api-session/created' || event === 'api-session/updated' || event === 'api-session/archived' || event === 'api-session/unarchived') {
        entry.dirty = true
      }
    },
    removeHost(hostId) {
      healthyHosts.delete(hostId)
      if (hosts.delete(hostId)) schedulePersist()
    },
    flush: flushSync,
    close() {
      flushSync()
    },
  }
}
