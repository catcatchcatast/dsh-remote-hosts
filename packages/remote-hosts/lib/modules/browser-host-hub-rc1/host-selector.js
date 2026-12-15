// Public change history: docs/PUBLIC-CHANGES.md

const DEFAULT_HOST_INVENTORY_PATH = '/api/browser-host-hub-rc1/host-inventory'
const DEFAULT_ROOT_ID = 'dsh-browser-host-selector'
const LOCAL_HOST_ID = 'local'

/** Authenticated, read-only inventory route consumed by the browser bootstrap. */
export const HOST_INVENTORY_PATH = DEFAULT_HOST_INVENTORY_PATH
/** Stable DOM root id used by the additive selector. */
export const HOST_SELECTOR_ROOT_ID = DEFAULT_ROOT_ID

function normalizePath(value, label) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || value.includes('\\') || value.includes('?') || value.includes('#') || value.includes('..')) {
    throw new TypeError(`${label} must be an absolute path without query or traversal`)
  }
  const result = value.replace(/\/+$/g, '')
  return result || '/'
}

function normalizeRootId(value) {
  if (typeof value !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]*$/.test(value)) throw new TypeError('rootId must be a valid DOM id')
  return value
}

function scriptLiteral(value) {
  return JSON.stringify(value).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e').replaceAll('&', '\\u0026')
}

function inventorySource(perHost) {
  const source = typeof perHost === 'function' ? perHost() : perHost
  if (source instanceof Map) return [...source.entries()]
  if (source !== null && typeof source === 'object' && !Array.isArray(source)) return Object.entries(source)
  throw new TypeError('perHost carrier map is required')
}

function hostLabel(hostId, value) {
  const metadata = value !== null && typeof value === 'object' ? value : undefined
  const candidate = metadata?.label ?? metadata?.hostLabel ?? metadata?.alias
  if (typeof candidate === 'string' && candidate.trim()) return candidate
  return hostId === LOCAL_HOST_ID ? 'Local' : hostId
}

function hostState(value) {
  let candidate
  try {
    candidate = typeof value?.getState === 'function' ? value.getState() : value?.state ?? value?.phase
  } catch { candidate = undefined }
  const phase = typeof candidate === 'string' ? candidate : candidate?.phase
  return typeof phase === 'string' && phase.trim() ? phase : 'offline'
}

export function readInventory(perHost) {
  const seen = new Set()
  const hosts = []
  for (const [rawHostId, value] of inventorySource(perHost)) {
    if (typeof rawHostId !== 'string' || rawHostId.length === 0 || seen.has(rawHostId)) continue
    seen.add(rawHostId)
    hosts.push({ hostId: rawHostId, label: hostLabel(rawHostId, value), state: hostState(value) })
  }
  hosts.sort((left, right) => left.hostId === LOCAL_HOST_ID ? -1 : right.hostId === LOCAL_HOST_ID ? 1 : 0)
  return hosts
}

/** Safe display-only inventory embedded into the authenticated bootstrap. */
export function readBootstrapHostInventory(perHost) {
  return readInventory(perHost).map(({ hostId, label }) => ({ hostId, label }))
}

function writeText(response, status, body) {
  response.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store'
  })
  response.end(body)
}

function writeJson(response, status, value) {
  const body = JSON.stringify(value)
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': String(Buffer.byteLength(body))
  })
  response.end(body)
}

function writeRejection(response, rejection) {
  const status = rejection === 401 || rejection === 403 ? rejection : 503
  writeText(response, status, status === 401 ? 'unauthorized' : status === 403 ? 'forbidden' : 'service unavailable')
}

/**
 * Register one authenticated, read-only Host inventory route.
 *
 * `perHost` may be the injected Map itself or a function returning that Map.
 * Values are never called: a value may optionally carry only `label`,
 * `hostLabel`, or `alias` metadata; the route never starts or stops a Host.
 */
export function registerHostInventory(ctx, perHost, options = {}) {
  if (!ctx?.webServer || typeof ctx.webServer.register !== 'function') throw new TypeError('webServer.register is required')
  if (typeof ctx?.authorizeRequest !== 'function') throw new TypeError('interface authorization port is required')
  const path = normalizePath(options.path ?? DEFAULT_HOST_INVENTORY_PATH, 'inventoryPath')
  const handler = async (request, response) => {
    let rejection
    try { rejection = await ctx.authorizeRequest(request) } catch { rejection = 503 }
    if (rejection !== undefined) {
      writeRejection(response, rejection)
      return
    }
    if (String(request?.method ?? '').toUpperCase() !== 'GET') {
      writeText(response, 405, 'method not allowed')
      return
    }
    try {
      writeJson(response, 200, { hosts: readInventory(perHost) })
    } catch {
      writeJson(response, 500, { error: 'host-inventory-unavailable' })
    }
  }
  const dispose = ctx.webServer.register({ kind: 'exact', path, handler })
  return typeof dispose === 'function' ? dispose : () => {}
}
