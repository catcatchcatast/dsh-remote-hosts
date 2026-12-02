// Public change history: docs/PUBLIC-CHANGES.md
import { createHash } from 'node:crypto'
// Public change history: docs/PUBLIC-CHANGES.md
import { appendFile, mkdir, readFile, rename, rm, stat } from 'node:fs/promises'
import { dirname } from 'node:path'

const LIMIT = 512, FILE_BYTES = 256 * 1024, FLUSH_DELAY_MS = 500, FLUSH_BATCH_LINES = 64, ALIAS_CACHE_MAX = 4096
const PHASES = new Set(['request_start', 'request_success', 'request_error', 'stream_open', 'stream_snapshot', 'stream_end', 'stream_cancel', 'stream_error', 'carrier_connect', 'carrier_drop', 'carrier_auth'])
const ENDPOINTS = new Set(['session/follow', 'session/control', 'workspace/follow', '$events', '$events/result', 'session/list', 'workspace/archiveSession', 'host/describe', 'hostInteractions/v1/read', 'hostInteractions/v1/respond'])
const SOURCES = new Set(['browser-disconnect', 'browser-cancel', 'hub-replace', 'carrier-close', 'entry-death', 'auth-refused', 'dispose', 'upstream-end', 'upstream-error'])
const TOKEN = /^[A-Za-z0-9_.:/-]{1,64}$/, SHA = /^[a-f0-9]{12,64}$/
const text = (value, max = 64) => typeof value === 'string' && value.length > 0 && value.length <= max && TOKEN.test(value) ? value : undefined

/** Bounded, privacy-safe, non-blocking remote diagnostic journal owned by runtime-interface. */
export function createDiagnosticJournal({ file, now = () => Date.now() } = {}) {
  const rows = new Array(LIMIT)
  let head = 0
  let count = 0
  let dropped = 0
  let persistenceAvailable = Boolean(file)
  const aliasCache = new Map()
  let pendingLines = []
  let flushTimer
  let flushing = false
  let dirReady = false
  let currentBytes = -1

  const alias = value => {
    const key = String(value)
    let hit = aliasCache.get(key)
    if (hit !== undefined) return hit
    hit = createHash('sha256').update(key).digest('hex').slice(0, 20)
    if (aliasCache.size >= ALIAS_CACHE_MAX) aliasCache.clear()
    aliasCache.set(key, hit)
    return hit
  }

  const safeRow = input => {
    if (!input || typeof input !== 'object' || !PHASES.has(input.phase)) return undefined
    const row = { time: Math.trunc(Number(now()) || Date.now()), phase: input.phase }
    if (ENDPOINTS.has(input.endpoint)) row.endpoint = input.endpoint
    if (SOURCES.has(input.closeSource)) row.closeSource = input.closeSource
    for (const [key, max] of [['operation', 48], ['reason', 64], ['errorCode', 64], ['failureClass', 48], ['status', 32], ['direction', 24]]) {
      const safe = text(input[key], max)
      if (safe) row[key] = safe
    }
    if (Number.isInteger(input.httpStatus) && input.httpStatus >= 100 && input.httpStatus <= 599) row.httpStatus = input.httpStatus
    if (typeof input.durationMs === 'number' && Number.isFinite(input.durationMs) && input.durationMs >= 0) row.durationMs = Math.round(input.durationMs)
    if (typeof input.recoverable === 'boolean') row.recoverable = input.recoverable
    for (const key of ['count', 'attempts', 'seq', 'bytes']) if (Number.isSafeInteger(input[key]) && input[key] >= 0) row[key] = input[key]
    for (const key of ['sessionListSha256', 'baselineSha256', 'frameSha256']) {
      if (typeof input[key] === 'string' && SHA.test(input[key])) row[key] = input[key].slice(0, 16)
    }
    return row
  }

  const push = row => {
    if (count < LIMIT) {
      rows[(head + count) % LIMIT] = row
      count++
    } else {
      rows[head] = row
      head = (head + 1) % LIMIT
      dropped++
    }
  }

  const orderedRows = () => {
    const out = new Array(count)
    for (let i = 0; i < count; i++) out[i] = { ...rows[(head + i) % LIMIT] }
    return out
  }

  async function flushAsync() {
    if (flushing || !file || pendingLines.length === 0) return
    flushing = true
    try {
      while (pendingLines.length > 0) {
        const batch = pendingLines.join('')
        pendingLines = []
        if (!dirReady) {
          await mkdir(dirname(file), { recursive: true })
          dirReady = true
        }
        if (currentBytes < 0) {
          try { currentBytes = (await stat(file)).size }
          catch (error) {
            if (error?.code !== 'ENOENT') throw error
            currentBytes = 0
          }
        }
        if (currentBytes >= FILE_BYTES) {
          await rm(file + '.1', { force: true }).catch(() => {})
          await rename(file, file + '.1').catch(() => {})
          currentBytes = 0
        }
        await appendFile(file, batch, { encoding: 'utf8', mode: 0o600 })
        currentBytes += Buffer.byteLength(batch, 'utf8')
        persistenceAvailable = true
      }
    } catch {
      persistenceAvailable = false
    } finally {
      flushing = false
    }
  }

  function scheduleFlush() {
    if (!file) return
    if (pendingLines.length >= FLUSH_BATCH_LINES) {
      if (flushTimer !== undefined) { clearTimeout(flushTimer); flushTimer = undefined }
      void flushAsync()
      return
    }
    if (flushTimer !== undefined) return
    flushTimer = setTimeout(() => {
      flushTimer = undefined
      void flushAsync()
    }, FLUSH_DELAY_MS)
    flushTimer.unref?.()
  }

  // Non-blocking historical replay on startup so plugin apply() never stalls on disk I/O.
  if (file) {
    void (async () => {
      const historical = []
      for (const path of [file + '.1', file]) {
        try {
          const st = await stat(path)
          if (st.size > FILE_BYTES + 2048) continue
          if (path === file && currentBytes < 0) currentBytes = st.size
          const content = await readFile(path, 'utf8')
          for (const line of content.split('\n')) {
            if (!line) continue
            try {
              const value = JSON.parse(line), row = safeRow(value)
              if (!row || !Number.isSafeInteger(value.time)) continue
              row.time = value.time
              for (const key of ['host', 'session', 'entry', 'read']) if (/^[a-f0-9]{20}$/.test(value[key] ?? '')) row[key] = value[key]
              historical.push(row)
            } catch { /* ignore interrupted or invalid records */ }
          }
        } catch (error) { if (error?.code !== 'ENOENT') persistenceAvailable = false }
      }
      if (historical.length === 0) return
      const live = orderedRows()
      const merged = [...historical, ...live]
      head = 0
      count = 0
      const start = Math.max(0, merged.length - LIMIT)
      if (start > 0) dropped += start
      for (let i = start; i < merged.length; i++) push(merged[i])
    })()
  }

  return Object.freeze({
    record(input) {
      const row = safeRow(input)
      if (!row) return
      if (typeof input.hostId === 'string') row.host = alias(input.hostId)
      if (typeof input.sessionId === 'string') row.session = alias(`${input.hostId ?? ''}\0${input.sessionId}`)
      for (const key of ['entry', 'read']) if (typeof input[key + 'Id'] === 'string') row[key] = alias(String(input.hostId ?? '') + '\0' + input[key + 'Id'])
      push(row)
      if (!file) return
      pendingLines.push(JSON.stringify(row) + '\n')
      scheduleFlush()
    },
    flush() {
      if (flushTimer !== undefined) { clearTimeout(flushTimer); flushTimer = undefined }
      return flushAsync()
    },
    snapshot() {
      return { schemaVersion: 1, generatedAt: new Date(now()).toISOString(), limit: LIMIT, dropped, persistenceAvailable, scope: 'local-hub-only', events: orderedRows() }
    },
  })
}
