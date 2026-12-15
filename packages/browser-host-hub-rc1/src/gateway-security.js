// Public change history: docs/PUBLIC-CHANGES.md
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { execFile } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { appendFile, mkdir, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const GATEWAY_COOKIE_NAME = 'dsh-auth-gateway'
const LEGACY_GATEWAY_COOKIE_NAME = 'dsh_gw_session'
const DEFAULT_RATE_LIMIT_MAX = 5
const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000
const DEFAULT_RATE_LIMIT_LOCK_MS = 60_000
const DEFAULT_SESSION_TTL_MS = 12 * 60 * 60 * 1000
const DEFAULT_WHOIS_CACHE_MS = 30_000
const DEFAULT_PAIR_TTL_MS = 60_000

export function normalizeRemoteIp(raw) {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  if (trimmed.startsWith('::ffff:')) return trimmed.slice(7)
  return trimmed
}

export function isLoopbackIp(raw) {
  const ip = normalizeRemoteIp(raw)
  return ip === '127.0.0.1' || ip === '::1'
}

export function isTailnetIp(raw) {
  const ip = normalizeRemoteIp(raw).toLowerCase()
  if (!ip) return false
  // Tailscale CGNAT IPv4: 100.64.0.0/10 (100.64.0.0 - 100.127.255.255)
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip)
  if (v4) {
    const a = Number(v4[1]), b = Number(v4[2]), c = Number(v4[3]), d = Number(v4[4])
    return a === 100 && b >= 64 && b <= 127 && c <= 255 && d <= 255
  }
  // Tailscale ULA IPv6: fd7a:115c:a1e0::/48
  return ip.startsWith('fd7a:115c:a1e0:')
}

export function hashSecret(secret) {
  return 'sha256:' + createHash('sha256').update(String(secret), 'utf8').digest('hex')
}

export function verifySecretHash(secret, expectedHash) {
  if (typeof secret !== 'string' || !secret || typeof expectedHash !== 'string' || !expectedHash.startsWith('sha256:')) {
    return false
  }
  const actual = Buffer.from(hashSecret(secret), 'utf8')
  const expected = Buffer.from(expectedHash, 'utf8')
  if (actual.length !== expected.length) return false
  return timingSafeEqual(actual, expected)
}

export function loadTlsCredentials({ certFile, keyFile }) {
  if (typeof certFile !== 'string' || !certFile.trim() || typeof keyFile !== 'string' || !keyFile.trim()) {
    throw new Error('GATEWAY_TLS_FILES_REQUIRED')
  }
  const certPath = certFile.trim()
  const keyPath = keyFile.trim()
  if (!existsSync(certPath) || !existsSync(keyPath)) {
    throw new Error('GATEWAY_TLS_FILES_MISSING')
  }
  const cert = readFileSync(certPath)
  const key = readFileSync(keyPath)
  if (!cert.length || !key.length) throw new Error('GATEWAY_TLS_FILES_EMPTY')
  return {
    cert,
    key,
    certMtimeMs: statSync(certPath).mtimeMs,
    keyMtimeMs: statSync(keyPath).mtimeMs,
  }
}

export function watchTlsContext(httpsServer, { certFile, keyFile, intervalMs = 6 * 60 * 60 * 1000 }) {
  let lastCertMtime = 0
  let lastKeyMtime = 0
  try {
    lastCertMtime = statSync(certFile).mtimeMs
    lastKeyMtime = statSync(keyFile).mtimeMs
  } catch { /* initial mtime best effort */ }
  const timer = setInterval(() => {
    try {
      const cM = statSync(certFile).mtimeMs
      const kM = statSync(keyFile).mtimeMs
      if (cM !== lastCertMtime || kM !== lastKeyMtime) {
        const next = loadTlsCredentials({ certFile, keyFile })
        httpsServer.setSecureContext({ cert: next.cert, key: next.key })
        lastCertMtime = next.certMtimeMs
        lastKeyMtime = next.keyMtimeMs
      }
    } catch { /* keep existing TLS context if renewal is mid-write */ }
  }, intervalMs)
  timer.unref?.()
  return () => clearInterval(timer)
}

function defaultTailscaleBin() {
  if (process.platform === 'win32') {
    for (const candidate of [
      'C:\\Program Files\\Tailscale\\tailscale.exe',
      'C:\\Program Files (x86)\\Tailscale\\tailscale.exe',
    ]) {
      if (existsSync(candidate)) return candidate
    }
  }
  return 'tailscale'
}

function execTailscaleJson(bin, args, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { windowsHide: true, timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 }, (err, stdout) => {
      if (err) { reject(err); return }
      try { resolve(JSON.parse(String(stdout || ''))) } catch (parseErr) { reject(parseErr) }
    })
  })
}

function normalizeNodeName(name) {
  return String(name || '').trim().toLowerCase().replace(/\.$/, '')
}

function matchesAllowedNode(identity, allowedNodes) {
  if (!Array.isArray(allowedNodes) || allowedNodes.length === 0) return true
  const candidates = new Set([
    normalizeNodeName(identity.nodeName),
    normalizeNodeName(identity.hostName),
    normalizeNodeName(identity.nodeName).split('.')[0],
  ].filter(Boolean))
  for (const pattern of allowedNodes) {
    const p = normalizeNodeName(pattern)
    if (!p) continue
    if (p.endsWith('*')) {
      const prefix = p.slice(0, -1)
      for (const c of candidates) if (c.startsWith(prefix)) return true
    } else if (candidates.has(p)) {
      return true
    }
  }
  return false
}

export function createTailscaleWhoIsGate(options = {}) {
  const {
    enabled = false,
    allowedNodes = [],
    tailscaleBin = defaultTailscaleBin(),
    cacheTtlMs = DEFAULT_WHOIS_CACHE_MS,
    lookupWhoIs = null,
    lookupSelfUserId = null,
  } = options

  let cachedSelfUserId = null
  let selfUserCheckedAt = 0
  const peerCache = new Map()

  async function resolveSelfUserId() {
    const now = Date.now()
    if (cachedSelfUserId !== null && now - selfUserCheckedAt < 5 * 60 * 1000) return cachedSelfUserId
    if (typeof lookupSelfUserId === 'function') {
      cachedSelfUserId = await lookupSelfUserId()
      selfUserCheckedAt = now
      return cachedSelfUserId
    }
    const status = await execTailscaleJson(tailscaleBin, ['status', '--json'])
    const uid = status?.Self?.UserID
    if (uid === undefined || uid === null) throw new Error('TAILSCALE_SELF_USER_UNKNOWN')
    cachedSelfUserId = String(uid)
    selfUserCheckedAt = now
    return cachedSelfUserId
  }

  async function resolvePeer(ip) {
    const now = Date.now()
    const hit = peerCache.get(ip)
    if (hit && now < hit.expiresAt) return hit.value
    let raw
    if (typeof lookupWhoIs === 'function') {
      raw = await lookupWhoIs(ip)
    } else {
      raw = await execTailscaleJson(tailscaleBin, ['whois', '--json', ip])
    }
    const value = {
      ip,
      userId: raw?.Node?.User !== undefined && raw?.Node?.User !== null ? String(raw.Node.User) : '',
      nodeName: normalizeNodeName(raw?.Node?.Name || ''),
      hostName: normalizeNodeName(raw?.Node?.Hostinfo?.Hostname || raw?.Node?.ComputedName || ''),
      loginName: String(raw?.UserProfile?.LoginName || ''),
    }
    peerCache.set(ip, { value, expiresAt: now + cacheTtlMs })
    return value
  }

  return {
    async check(request) {
      const ip = normalizeRemoteIp(request?.socket?.remoteAddress || '')
      if (isLoopbackIp(ip)) {
        return { allowed: true, identity: { ip, loopback: true, nodeName: 'localhost', hostName: 'localhost', userId: 'local' } }
      }
      if (!enabled) {
        return { allowed: true, identity: { ip, loopback: false, nodeName: '', hostName: '', userId: '' } }
      }
      if (!isTailnetIp(ip)) {
        return { allowed: false, status: 403, reason: 'NON_TAILNET_SOURCE', ip }
      }
      try {
        const [selfUserId, peer] = await Promise.all([resolveSelfUserId(), resolvePeer(ip)])
        if (!peer.userId || peer.userId !== String(selfUserId)) {
          return { allowed: false, status: 403, reason: 'TAILNET_USER_MISMATCH', ip, identity: peer }
        }
        if (!matchesAllowedNode(peer, allowedNodes)) {
          return { allowed: false, status: 403, reason: 'TAILNET_NODE_NOT_ALLOWED', ip, identity: peer }
        }
        return { allowed: true, identity: peer }
      } catch {
        return { allowed: false, status: 403, reason: 'TAILNET_WHOIS_UNAVAILABLE', ip }
      }
    },
  }
}

export function defaultGatewayAuthFile() {
  return join(homedir(), '.dsh-mobile', 'gateway-auth.json')
}

export function defaultGatewayAuditFile() {
  return join(homedir(), '.dsh', 'logs', 'gateway-audit.jsonl')
}

function parseCookies(header) {
  const map = new Map()
  if (typeof header !== 'string' || !header) return map
  for (const part of header.split(';')) {
    const idx = part.indexOf('=')
    if (idx <= 0) continue
    const key = part.slice(0, idx).trim()
    const val = part.slice(idx + 1).trim()
    if (key) map.set(key, val)
  }
  return map
}

function extractBearer(request) {
  const auth = request?.headers?.authorization
  if (typeof auth !== 'string') return ''
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim())
  return match ? match[1].trim() : ''
}

export function createGatewayAuthStore(options = {}) {
  const {
    authFile = defaultGatewayAuthFile(),
    auditLogFile = defaultGatewayAuditFile(),
    secureCookie = false,
    rateLimitMax = DEFAULT_RATE_LIMIT_MAX,
    rateLimitWindowMs = DEFAULT_RATE_LIMIT_WINDOW_MS,
    rateLimitLockMs = DEFAULT_RATE_LIMIT_LOCK_MS,
    sessionTtlMs = DEFAULT_SESSION_TTL_MS,
    devicesCacheTtlMs = 2_000,
    onDevicesChanged = null,
  } = options

  function notifyDevicesChanged() {
    if (typeof onDevicesChanged === 'function') {
      try { onDevicesChanged() } catch {}
    }
  }

  let cachedFileMtime = -1
  let cachedCheckedAt = 0
  let cachedDevices = {}
  const sessions = new Map() // sid -> { deviceId, scope, ip, expiresAt }
  const rateState = new Map() // ip -> { count, windowStart, lockedUntil }
  const pairingCodes = new Map() // code -> { deviceId, label, scope, expiresAt }

  function loadDevices({ force = false } = {}) {
    if (!authFile) {
      cachedDevices = {}
      cachedFileMtime = -1
      cachedCheckedAt = 0
      return cachedDevices
    }
    const now = Date.now()
    if (!force && cachedCheckedAt > 0 && devicesCacheTtlMs > 0 && now - cachedCheckedAt < devicesCacheTtlMs) {
      return cachedDevices
    }
    cachedCheckedAt = now
    if (!existsSync(authFile)) {
      cachedDevices = {}
      cachedFileMtime = -1
      return cachedDevices
    }
    try {
      const mtime = statSync(authFile).mtimeMs
      if (mtime === cachedFileMtime) return cachedDevices
      const parsed = JSON.parse(readFileSync(authFile, 'utf8'))
      cachedDevices = parsed && typeof parsed.devices === 'object' && !Array.isArray(parsed.devices) ? parsed.devices : {}
      cachedFileMtime = mtime
    } catch {
      cachedDevices = {}
    }
    return cachedDevices
  }

  async function saveDevices(devices) {
    const payload = JSON.stringify({ version: 1, devices }, null, 2) + '\n'
    await mkdir(dirname(authFile), { recursive: true })
    const tmp = `${authFile}.${process.pid}.${Date.now()}.tmp`
    await writeFile(tmp, payload, { encoding: 'utf8', mode: 0o600 })
    await rename(tmp, authFile)
    cachedDevices = devices
    cachedCheckedAt = Date.now()
    try { cachedFileMtime = statSync(authFile).mtimeMs } catch { cachedFileMtime = -1 }
  }

  function audit(entry) {
    if (!auditLogFile) return
    const line = JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n'
    void mkdir(dirname(auditLogFile), { recursive: true })
      .then(() => appendFile(auditLogFile, line, 'utf8'))
      .catch(() => {})
  }

  function checkRateLimit(ip) {
    if (!ip || isLoopbackIp(ip)) return { limited: false }
    const now = Date.now()
    const st = rateState.get(ip)
    if (!st) return { limited: false }
    if (st.lockedUntil && now < st.lockedUntil) {
      return { limited: true, retryAfterSec: Math.ceil((st.lockedUntil - now) / 1000) }
    }
    if (now - st.windowStart > rateLimitWindowMs) {
      rateState.delete(ip)
    }
    return { limited: false }
  }

  function recordAuthFailure(ip, identity, reason, { countRateLimit = true } = {}) {
    if (countRateLimit && ip && !isLoopbackIp(ip)) {
      const now = Date.now()
      const st = rateState.get(ip)
      if (!st || now - st.windowStart > rateLimitWindowMs) {
        rateState.set(ip, { count: 1, windowStart: now, lockedUntil: 0 })
      } else {
        st.count += 1
        if (st.count >= rateLimitMax) {
          st.lockedUntil = now + rateLimitLockMs
        }
      }
    }
    audit({ event: 'auth_failed', remoteIp: ip, tsNode: identity?.nodeName || '', reason })
  }

  function matchDeviceSecret(secret) {
    if (typeof secret !== 'string' || secret.length < 16) return null
    const devices = loadDevices()
    for (const [deviceId, record] of Object.entries(devices)) {
      if (!record || record.revokedAt) continue
      if (verifySecretHash(secret, record.secretHash)) {
        return { deviceId, label: record.label || deviceId, scope: record.scope === 'peer' ? 'peer' : 'client' }
      }
    }
    return null
  }

  function mintSessionCookie(device, ip) {
    const sid = randomBytes(32).toString('base64url')
    sessions.set(sid, {
      deviceId: device.deviceId,
      scope: device.scope,
      ip,
      expiresAt: Date.now() + sessionTtlMs,
    })
    // Opportunistic prune
    if (sessions.size > 256) {
      const now = Date.now()
      for (const [k, v] of sessions) if (now >= v.expiresAt) sessions.delete(k)
    }
    const parts = [
      `${GATEWAY_COOKIE_NAME}=${sid}`,
      'Path=/',
      'HttpOnly',
      'SameSite=Strict',
      `Max-Age=${Math.floor(sessionTtlMs / 1000)}`,
    ]
    if (secureCookie) parts.push('Secure')
    return parts.join('; ')
  }

  function verifySessionCookie(request) {
    const cookies = parseCookies(request?.headers?.cookie)
    const sid = cookies.get(GATEWAY_COOKIE_NAME) || cookies.get(LEGACY_GATEWAY_COOKIE_NAME)
    if (!sid) return null
    const rec = sessions.get(sid)
    if (!rec) return null
    if (Date.now() >= rec.expiresAt) {
      sessions.delete(sid)
      return null
    }
    // Re-check revocation on live device map
    const devices = loadDevices()
    const dev = devices[rec.deviceId]
    if (!dev || dev.revokedAt) {
      sessions.delete(sid)
      return null
    }
    return { deviceId: rec.deviceId, label: dev.label || rec.deviceId, scope: dev.scope === 'peer' ? 'peer' : 'client', via: 'cookie' }
  }

  return {
    hasConfiguredDevices() {
      const devices = loadDevices()
      return Object.values(devices).some(d => d && !d.revokedAt && typeof d.secretHash === 'string')
    },
    listDevices() {
      const devices = loadDevices()
      return Object.entries(devices).map(([deviceId, entry]) => ({
        deviceId,
        label: entry?.label || deviceId,
        scope: entry?.scope === 'peer' ? 'peer' : 'client',
        createdAt: typeof entry?.createdAt === 'number' ? entry.createdAt : undefined,
        revokedAt: entry?.revokedAt ?? null,
      }))
    },
    checkRateLimit,
    recordAuthFailure,
    audit,
    hasBearerHeader(request) {
      return Boolean(extractBearer(request))
    },
    matchDeviceSecret,
    mintSessionCookie,
    authenticateRequest(request) {
      const bearer = extractBearer(request)
      if (bearer) {
        const matched = matchDeviceSecret(bearer)
        if (matched) return { ...matched, via: 'bearer' }
        return null
      }
      return verifySessionCookie(request)
    },
    createPairingCode({ deviceId, label = deviceId, scope = 'client', ttlMs = DEFAULT_PAIR_TTL_MS }) {
      const code = randomBytes(18).toString('base64url')
      pairingCodes.set(code, { deviceId, label, scope: scope === 'peer' ? 'peer' : 'client', expiresAt: Date.now() + ttlMs })
      return { code, expiresAt: Date.now() + ttlMs }
    },
    async redeemPairingCode(code, ip, identity) {
      const entry = pairingCodes.get(code)
      pairingCodes.delete(code)
      if (!entry || Date.now() >= entry.expiresAt) {
        recordAuthFailure(ip, identity, 'PAIRING_CODE_INVALID')
        return null
      }
      const secret = randomBytes(32).toString('base64url')
      const devices = { ...loadDevices({ force: true }) }
      devices[entry.deviceId] = {
        label: entry.label,
        secretHash: hashSecret(secret),
        scope: entry.scope,
        createdAt: Date.now(),
        revokedAt: null,
      }
      await saveDevices(devices)
      notifyDevicesChanged()
      const device = { deviceId: entry.deviceId, label: entry.label, scope: entry.scope }
      const setCookie = mintSessionCookie(device, ip)
      audit({ event: 'device_paired', remoteIp: ip, tsNode: identity?.nodeName || '', deviceId: device.deviceId, scope: device.scope })
      return { device, secret, setCookie }
    },
    async revokeDevice(deviceId) {
      const devices = { ...loadDevices({ force: true }) }
      if (!devices[deviceId]) return false
      devices[deviceId] = { ...devices[deviceId], revokedAt: Date.now() }
      await saveDevices(devices)
      for (const [sid, rec] of sessions) if (rec.deviceId === deviceId) sessions.delete(sid)
      notifyDevicesChanged()
      audit({ event: 'device_revoked', deviceId })
      return true
    },
    clearPairingCodes() {
      const cleared = pairingCodes.size
      pairingCodes.clear()
      return cleared
    },
  }
}

/**
 * Automatically bridges gateway-authenticated requests to the local official DSH
 * loopback server by exchanging the live bootstrap token for an official session cookie.
 * Refreshes transparently if Desktop restarts on a new internal port or invalidates its cookie.
 */
export function createUpstreamCookieBridge({ upstreamOrigin, getBootstrapToken }) {
  let cachedCookie = ''
  let cachedOrigin = ''
  let inflight = null

  async function refresh(force = false) {
    const origin = typeof upstreamOrigin === 'function' ? upstreamOrigin() : upstreamOrigin
    if (!force && cachedCookie && cachedOrigin === origin) return cachedCookie
    if (inflight) return inflight
    inflight = (async () => {
      try {
        const token = typeof getBootstrapToken === 'function' ? await getBootstrapToken(origin) : ''
        if (!token) return ''
        const entry = new URL('/', origin)
        entry.searchParams.set('token', token)
        const res = await fetch(entry, { redirect: 'manual', signal: AbortSignal.timeout(8000) })
        const raw = typeof res.headers.getSetCookie === 'function'
          ? res.headers.getSetCookie()
          : [res.headers.get('set-cookie')].filter(Boolean)
        await res.body?.cancel().catch(() => {})
        const cookie = raw.map(v => v.split(';', 1)[0]).filter(Boolean).join('; ')
        if (cookie) {
          cachedCookie = cookie
          cachedOrigin = origin
        }
        return cachedCookie
      } catch {
        return ''
      } finally {
        inflight = null
      }
    })()
    return inflight
  }

  return {
    getCookie: () => refresh(false),
    refresh: () => refresh(true),
    invalidate() { cachedCookie = '' },
  }
}
