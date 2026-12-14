// Public change history: docs/PUBLIC-CHANGES.md
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { normalizeRuntimeVersion } from 'dsh-runtime-interface'
import { isGatewayTarget, validateTarget } from '../rc1-host-carriers/index.js'

export function resolveDshHome(env = process.env) {
  const configured = typeof env?.DSH_HOME === 'string' ? env.DSH_HOME.trim() : ''
  return configured || join(homedir(), '.dsh')
}

export function storePath(home, env = process.env) {
  const root = home === undefined ? resolveDshHome(env) : join(home, '.dsh')
  return join(root, 'plugins', 'remote-hosts', 'targets.json')
}

function asTarget(value) {
  const upstreamVersion = value.upstreamVersion === undefined
    ? undefined
    : normalizeRuntimeVersion(value.upstreamVersion)
  const target = validateTarget({
    id: value.id,
    label: typeof value.label === 'string' && value.label.trim() ? value.label.trim() : value.id,
    transport: 'gateway',
    gatewayUrl: value.gatewayUrl,
    ...(value.connectIp === undefined ? {} : { connectIp: value.connectIp }),
    tokenFile: value.tokenFile,
    ...(value.runtime === 'desktop' ? { runtime: 'desktop' } : {}),
  })
  return { ...target, ...(upstreamVersion === undefined ? {} : { upstreamVersion }), enabled: value.enabled !== false }
}

export function mergeTargets(seed, ui, removed = []) {
  const skip = new Set(removed)
  const merged = new Map()
  for (const item of seed ?? []) {
    if (skip.has(item?.id) || !isGatewayTarget(item)) continue
    merged.set(item.id, asTarget(item))
  }
  for (const item of ui ?? []) {
    if (skip.has(item?.id) || !isGatewayTarget(item)) continue
    const inherited = merged.get(item.id)
    merged.set(item.id, asTarget(inherited === undefined ? item : { ...inherited, ...item }))
  }
  const ids = new Set(['local'])
  const list = []
  for (const target of merged.values()) {
    if (ids.has(target.id)) throw new Error('DUPLICATE_HOST_TARGET')
    ids.add(target.id)
    list.push(target)
  }
  return list
}

export const DEFAULT_STANDARD_GATEWAY_HOST = '127.0.0.1'
export const DEFAULT_STANDARD_GATEWAY_PORT = 58942

export function normalizeStandardGatewayState(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const host = typeof raw.host === 'string' && raw.host.trim() ? raw.host.trim() : DEFAULT_STANDARD_GATEWAY_HOST
  if (host.length > 255 || /[\s/\\?#]/.test(host)) throw new Error('GATEWAY_HOST_INVALID')
  const port = raw.port === undefined || raw.port === null || raw.port === ''
    ? DEFAULT_STANDARD_GATEWAY_PORT
    : Number(raw.port)
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('GATEWAY_PORT_INVALID')
  const tlsCertFile = typeof raw.tlsCertFile === 'string' && raw.tlsCertFile.trim() ? raw.tlsCertFile.trim() : undefined
  const tlsKeyFile = typeof raw.tlsKeyFile === 'string' && raw.tlsKeyFile.trim() ? raw.tlsKeyFile.trim() : undefined
  const requireTailscale = raw.requireTailscale === true
  const allowedNodes = Array.isArray(raw.allowedNodes)
    ? raw.allowedNodes.map(v => typeof v === 'string' ? v.trim() : '').filter(Boolean)
    : undefined
  const authFile = typeof raw.authFile === 'string' && raw.authFile.trim() ? raw.authFile.trim() : undefined
  return {
    enabled: raw.enabled === true,
    host,
    port,
    tagRemoteWorkspaces: raw.tagRemoteWorkspaces !== false,
    ...(tlsCertFile ? { tlsCertFile } : {}),
    ...(tlsKeyFile ? { tlsKeyFile } : {}),
    ...(requireTailscale ? { requireTailscale: true } : {}),
    ...(allowedNodes && allowedNodes.length > 0 ? { allowedNodes } : {}),
    ...(authFile ? { authFile } : {}),
  }
}

export async function loadUiState(path) {
  try {
    const raw = JSON.parse(await readFile(path, 'utf8'))
    if (!raw || raw.version !== 1) return { targets: [], removed: [] }
    let standardGateway
    try { standardGateway = normalizeStandardGatewayState(raw.standardGateway) } catch { standardGateway = undefined }
    return {
      targets: Array.isArray(raw.targets) ? raw.targets : [],
      removed: Array.isArray(raw.removed) ? raw.removed.filter(id => typeof id === 'string') : [],
      ...(standardGateway === undefined ? {} : { standardGateway }),
    }
  } catch (error) {
    if (error && error.code === 'ENOENT') return { targets: [], removed: [] }
    throw new Error('HOST_UNAVAILABLE')
  }
}

export async function saveUiState(path, targets, removed = [], standardGateway = undefined) {
  const cleanTargets = (Array.isArray(targets) ? targets : [])
    .filter(item => isGatewayTarget(item))
    .map(item => asTarget(item))
  const payload = {
    version: 1,
    targets: cleanTargets,
    removed: [...removed],
    ...(standardGateway === undefined ? {} : { standardGateway: normalizeStandardGatewayState(standardGateway) }),
  }
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`
  await writeFile(temporary, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600 })
  await rename(temporary, path)
}
