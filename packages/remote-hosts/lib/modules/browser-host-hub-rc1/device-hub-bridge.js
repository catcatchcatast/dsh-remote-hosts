// Public change history: docs/PUBLIC-CHANGES.md
import { createHash } from 'node:crypto'

const ISSUER_NAME = 'dsh-remote-hosts'

/**
 * Deterministic RFC-4122-shaped UUID from an arbitrary gateway deviceId so
 * paired DSH peers have stable official DeviceHub identifiers across reloads.
 */
export function peerDeviceUuid(rawDeviceId) {
  const hash = createHash('sha256').update(`dsh-remote-hosts:peer:${String(rawDeviceId)}`).digest()
  hash[6] = (hash[6] & 0x0f) | 0x50
  hash[8] = (hash[8] & 0x3f) | 0x80
  const hex = hash.subarray(0, 16).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

/**
 * Reuse official DSH 0.3.0 `@deepseek-ai/dsh-device-hub` when present:
 * - Exposes paired remote-host peer credentials in official `deviceHub/list`
 * - Registers a `DeviceLogoutProvider` so revoking a peer from official
 *   Device Management (`deviceHub/requestLogout`) revokes the gateway key and
 *   drops its active peer sessions.
 *
 * Activates lazily via `ctx.inject(['deviceHub', 'connection'], ...)` so older
 * 0.2.2 runtimes without `deviceHub` remain completely unaffected.
 */
export function attachDeviceHubBridge(ctx, standardGatewayControl) {
  if (!ctx || typeof ctx.inject !== 'function' || !standardGatewayControl) {
    return () => {}
  }

  let disposed = false
  const fiber = ctx.inject(['deviceHub', 'connection'], scope => {
    const deviceHub = scope.get?.('deviceHub') ?? scope.deviceHub
    const connection = scope.get?.('connection') ?? scope.connection
    if (!deviceHub || typeof deviceHub.bind !== 'function' || typeof deviceHub.registerLogoutProvider !== 'function') {
      return
    }
    if (!connection || typeof connection.createPeer !== 'function') {
      return
    }

    /** @type {Map<string, { rawId: string, uuid: string, label: string, scope: string, peer: any, unbind: () => void }>} */
    const boundByRawId = new Map()
    /** @type {Map<string, string>} */
    const rawIdByUuid = new Map()

    const releaseEntry = rawId => {
      const entry = boundByRawId.get(rawId)
      if (!entry) return
      boundByRawId.delete(rawId)
      rawIdByUuid.delete(entry.uuid)
      try { entry.unbind() } catch {}
      try { void entry.peer?.dispose?.() } catch {}
    }

    const syncDevices = () => {
      if (disposed) return
      const authStore = standardGatewayControl.getAuthStore?.()
      const status = standardGatewayControl.status?.()
      const secure = status?.protocol === 'https'
      const rows = typeof authStore?.listDevices === 'function' ? authStore.listDevices() : []
      const activeIds = new Set()

      for (const row of rows) {
        if (!row || row.revokedAt) continue
        const rawId = String(row.deviceId || '').trim()
        if (!rawId) continue
        activeIds.add(rawId)
        const uuid = peerDeviceUuid(rawId)
        const existing = boundByRawId.get(rawId)
        if (existing) continue

        try {
          const peer = connection.createPeer({ principal: { kind: 'owner' }, interactions: 'none' })
          const unbind = deviceHub.bind(peer, {
            id: uuid,
            kind: row.scope === 'mobile' ? 'phone' : 'desktop',
            model: row.label || rawId,
            platform: row.scope === 'peer' ? 'DSH Peer' : 'DSH Mobile',
            secure,
            ...(typeof row.createdAt === 'number' ? { loginAt: row.createdAt } : {}),
          })
          boundByRawId.set(rawId, { rawId, uuid, label: row.label || rawId, scope: row.scope || 'peer', peer, unbind })
          rawIdByUuid.set(uuid, rawId)
          try { deviceHub.notifyDeviceCredentialsChanged?.(ISSUER_NAME, uuid) } catch {}
        } catch {
          // Ignore individual binding failures so gateway lifecycle never breaks.
        }
      }

      for (const rawId of [...boundByRawId.keys()]) {
        if (!activeIds.has(rawId)) releaseEntry(rawId)
      }
    }

    const unregisterLogout = deviceHub.registerLogoutProvider(ISSUER_NAME, {
      mode: 'revoke',
      ownsDevice: uuid => rawIdByUuid.has(uuid),
      revokeDevice: async uuid => {
        const rawId = rawIdByUuid.get(uuid)
        if (!rawId) return { state: 'revoked' }
        const authStore = standardGatewayControl.getAuthStore?.()
        if (typeof authStore?.revokeDevice === 'function') {
          await authStore.revokeDevice(rawId)
        }
        releaseEntry(rawId)
        return { state: 'revoked' }
      },
      onLogoutFailed: failure => {
        scope.logger?.warn?.('[dsh-remote-hosts] deviceHub logout failed', failure)
      },
    })

    const unsubscribeGateway = typeof standardGatewayControl.onDevicesChanged === 'function'
      ? standardGatewayControl.onDevicesChanged(() => syncDevices())
      : () => {}

    syncDevices()

    scope.effect(() => () => {
      try { unsubscribeGateway() } catch {}
      try { unregisterLogout() } catch {}
      for (const rawId of [...boundByRawId.keys()]) releaseEntry(rawId)
    }, 'remote-hosts: deviceHub peer bridge')
  })

  return () => {
    disposed = true
    try { void fiber?.dispose?.() } catch {}
  }
}
