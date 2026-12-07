// Public change history: docs/PUBLIC-CHANGES.md
// CHG-20261125-095408-sidebar-hit-3a74d1f6：库存只关心成员变化；本机身份无需逐条解码。
const HOST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
function encodeHost(hostId) {
  if (typeof hostId !== 'string' || !HOST_ID_RE.test(hostId)) throw new TypeError('HOST_ID_INVALID')
  return btoa(hostId).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}
const localPrefix = 'rh1.' + encodeHost('local') + '.'
function hostRowSelector(kind, hostId) {
  if (hostId === undefined) {
    return `[role="treeitem"][data-row-key^="${kind}:"]`
  }
  const encoded = encodeHost(hostId)
  if (hostId === 'local') {
    return `[role="treeitem"][data-row-key^="${kind}:"]:is([data-row-key$="__local"],[data-row-key$="@local"],[data-row-key^="${kind}:rh1.${encoded}."],:not([data-row-key*="__"]):not([data-row-key*="@"]):not([data-row-key^="${kind}:rh1."]))`
  }
  return `[role="treeitem"][data-row-key^="${kind}:"]:is([data-row-key$="__${hostId}"],[data-row-key$="@${hostId}"],[data-row-key^="${kind}:rh1.${encoded}."])`
}

export const workspaceHostSelector = hostId => hostRowSelector('workspace', hostId)
export const sessionHostSelector = hostId => hostRowSelector('session', hostId)

const validRemoteTokens = new Set()
const invalidRemoteTokens = new Set()

/** 官方复合工作区身份只在接口叶解释；支持 `<id>__<host>`（零解码、兼容插件正则）与 `@`/`rh1.`。 */
export function hasRemoteIdentity(id) {
  if (typeof id !== 'string' || id.length === 0) return false
  if (!id.startsWith('rh1.')) {
    const dunder = id.indexOf('__')
    if (dunder > 0 && dunder < id.length - 2 && id.indexOf('__', dunder + 2) === -1) {
      const host = id.slice(dunder + 2)
      return host !== 'local' && HOST_ID_RE.test(host) && !host.includes('__')
    }
    const at = id.indexOf('@')
    if (at <= 0 || at >= id.length - 1 || id.indexOf('@', at + 1) !== -1) return false
    const host = id.slice(at + 1)
    return host !== 'local' && HOST_ID_RE.test(host)
  }
  if (id.startsWith(localPrefix)) return false
  const secondDot = id.indexOf('.', 4)
  if (secondDot <= 4 || secondDot >= id.length - 1 || id.indexOf('.', secondDot + 1) !== -1) return false
  const hostToken = id.slice(4, secondDot)
  const rawToken = id.slice(secondDot + 1)
  if (!/^[A-Za-z0-9_-]+$/.test(rawToken)) return false
  if (validRemoteTokens.has(hostToken)) return true
  if (invalidRemoteTokens.has(hostToken)) return false
  try {
    const hostId = atob(hostToken.replace(/-/g, '+').replace(/_/g, '/'))
    const ok = encodeHost(hostId) === hostToken
    if (ok) {
      if (validRemoteTokens.size > 256) validRemoteTokens.clear()
      validRemoteTokens.add(hostToken)
    } else {
      if (invalidRemoteTokens.size > 256) invalidRemoteTokens.clear()
      invalidRemoteTokens.add(hostToken)
    }
    return ok
  } catch {
    if (invalidRemoteTokens.size > 256) invalidRemoteTokens.clear()
    invalidRemoteTokens.add(hostToken)
    return false
  }
}
function hasRemoteMember(getId) {
  let previous, found = false
  return items => {
    if (items !== previous) {
      previous = items
      found = Array.isArray(items) && items.some(item => hasRemoteIdentity(getId(item)))
    }
    return found
  }
}

/** 名称和状态共享一份有界显示投影；只读既有认证库存，不触发业务连接。 */
export function createWorkspaceHostLabels(initialHosts) {
  const listeners = new Set()
  let statusViews = 0
  let pendingStatus = 0
  let inventory
  const normalize = hosts => Object.freeze([...new Map((Array.isArray(hosts) ? hosts : []).flatMap(host => {
    const hostId = host?.hostId ?? host?.id
    try { workspaceHostSelector(hostId) } catch { return [] }
    if (typeof hostId !== 'string') return []
    return [[hostId, Object.freeze({ hostId, label: typeof host.label === 'string' && host.label.trim() ? host.label : hostId,
      state: typeof host.state === 'string' ? host.state : 'unknown' })]]
  })).values()])
  let roster = normalize(initialHosts)
  const observe = hosts => {
    const next = normalize(hosts)
    if (next.length === roster.length && next.every((host, i) => host.hostId === roster[i].hostId && host.label === roster[i].label && host.state === roster[i].state)) return
    roster = next
    for (const listener of [...listeners]) { try { listener() } catch { /* 显示订阅异常不改变原管理响应。 */ } }
  }
  return Object.freeze({ getSnapshot: () => roster, subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) }, workspaceHostSelector, sessionHostSelector,
    managementClient(api) { return Object.freeze({ ...api,
      // 设置面板原status刷新拥有读取时，本标签暂停库存读取并复用原成功响应。
      mountStatusView() {
        statusViews++; inventory?.sync()
        let active = true
        return () => { if (active) { active = false; statusViews--; inventory?.sync() } }
      },
      async call(...args) {
        const status = args[0] === 'status'
        if (status) { pendingStatus++; inventory?.sync() }
        try { const result = await api.call(...args); if (Array.isArray(result.hosts)) observe(result.hosts); return result }
        catch (error) { if (args[0] === 'status') observe(roster.map(host => ({ ...host, state: 'unknown' }))); throw error }
        finally { if (status) { pendingStatus--; inventory?.sync() } }
      },
    }) },
    watchInventory(workspaces, environment = {}) {
      if (inventory) throw new Error('WORKSPACE_HOST_INVENTORY_ALREADY_BOUND')
      const document = environment.document ?? globalThis.document
      const customFetch = environment.fetch !== undefined
      const read = environment.fetch ?? globalThis.fetch
      const later = environment.setTimeout ?? globalThis.setTimeout
      const cancel = environment.clearTimeout ?? globalThis.clearTimeout
      const pushSubscribe = !customFetch && typeof globalThis.__DSH_BROWSER_HOST_HUB__?.subscribeHostInventory === 'function'
        ? globalThis.__DSH_BROWSER_HOST_HUB__.subscribeHostInventory
        : undefined
      const fallbackIntervalMs = customFetch ? 4000 : 30000
      let stopped = false, pending, timer, epoch = 0, unsubPush
      const sessions = environment.sessions
      const workspaceHasRemote = hasRemoteMember(item => item?.workspaceId)
      const sessionHasRemote = hasRemoteMember(id => id)
      const pushEligible = () => !stopped && document?.visibilityState === 'visible'
      const pollEligible = () => !stopped && document?.visibilityState === 'visible' && statusViews === 0 && pendingStatus === 0 &&
        (workspaceHasRemote(workspaces.getSnapshot()?.items) || sessionHasRemote(sessions?.getSnapshot()?.ids))
      const eligible = () => pushSubscribe ? pushEligible() : pollEligible()
      const clearTimer = () => { if (timer !== undefined) { cancel(timer); timer = undefined } }
      const applyHostList = hosts => {
        const seen = new Set()
        if (!Array.isArray(hosts) || hosts.some(host => {
          if (!host || typeof host.hostId !== 'string' || typeof host.label !== 'string' || !host.label.trim() || typeof host.state !== 'string' || seen.has(host.hostId)) return true
          try { workspaceHostSelector(host.hostId) } catch { return true }
          seen.add(host.hostId); return false
        })) return false
        const ids = new Set(hosts.map(host => host.hostId))
        observe([...hosts, ...roster.filter(host => !ids.has(host.hostId)).map(host => ({ ...host, state: 'unknown' }))])
        return true
      }
      async function refresh() {
        if (!pollEligible() || pending || unsubPush) return
        const request = { controller: new AbortController(), epoch }
        pending = request
        try {
          const response = await read('/api/browser-host-hub-rc1/host-inventory', { method: 'GET', credentials: 'same-origin', headers: { Accept: 'application/json' }, signal: request.controller.signal })
          if (!response.ok) throw new Error('HOST_INVENTORY_UNAVAILABLE')
          const value = await response.json()
          if (!request.controller.signal.aborted && request.epoch === epoch && pollEligible()) {
            if (!applyHostList(value?.hosts)) throw new Error('HOST_INVENTORY_INVALID')
          }
        } catch {
          if (!request.controller.signal.aborted && request.epoch === epoch && pollEligible()) observe(roster.map(host => ({ ...host, state: 'unknown' })))
        } finally {
          if (pending === request) pending = undefined
          if (pollEligible() && !unsubPush) {
            if (request.controller.signal.aborted) void refresh()
            else timer = later(() => { timer = undefined; void refresh() }, fallbackIntervalMs)
          }
        }
      }
      function sync() {
        if (pushSubscribe) {
          if (!pushEligible()) {
            if (unsubPush) { try { unsubPush() } catch {} unsubPush = undefined }
            return
          }
          if (!unsubPush) {
            clearTimer()
            unsubPush = pushSubscribe(hosts => {
              if (!stopped && pushEligible()) applyHostList(hosts)
            })
          }
          return
        }
        if (!pollEligible()) {
          epoch++
          clearTimer()
          pending?.controller.abort()
          return
        }
        if (!pending && timer === undefined) void refresh()
      }
      const owner = { sync }
      inventory = owner
      // When WS push is available, avoid subscribing to high-frequency sessions.list (3,275+ IDs).
      const stopWorkspaces = pushSubscribe ? () => {} : workspaces.subscribe(sync)
      const stopSessions = pushSubscribe ? undefined : sessions?.subscribe(sync)
      document?.addEventListener('visibilitychange', sync)
      sync()
      return () => {
        if (stopped) return
        stopped = true; epoch++; clearTimer(); pending?.controller.abort()
        if (unsubPush) { try { unsubPush() } catch {} unsubPush = undefined }
        stopWorkspaces(); stopSessions?.(); document?.removeEventListener('visibilitychange', sync)
        if (inventory === owner) inventory = undefined
      }
    },
  })
}
