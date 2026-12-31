// Public change history: docs/PUBLIC-CHANGES.md
import { createElement, useSyncExternalStore } from 'react'
import { installWorkspaceRecency } from '../../runtime-interface/src/client/workspace-recency.js'
import { hasRemoteIdentity } from '../../runtime-interface/src/client/workspace-host-labels.js'
import { dayLabels, flatRecentSidebar, flatRecentStyles } from './flat-recent.js'
const NS = 'remote-hosts.workspace-host-labels'
const ONLINE_STATES = new Set(['connected', 'online', 'ready'])
const SESSION_SYNC_DEBOUNCE_MS = 250
const SESSION_SYNC_COOLDOWN_MS = 3000
const SESSION_SYNC_MAX_MISSING_RETRIES = 2

/** CSS字符串和style闭标签均作转义，名称只作为文字，不成为选择器或HTML。 */
function quoted(value) {
  return '"' + String(value).replace(/[\u0000-\u001f\u007f"\\<>]/g, char => '\\' + char.codePointAt(0).toString(16) + ' ') + '"'
}

export function workspaceHostStyles(hosts, selector, unknown, flat = false) {
  const unlabeledLocal = selector('local') + (flat ? ':not([data-dsh-flat-workspace])' : '')
  // CHG-20261125-095408-sidebar-hit-3a74d1f6：移动中的行保留官方点击处理，空包装层让鼠标命中可见行。
  const rules = [
    '[data-sidebar-list-area] span:has(> [role="treeitem"][data-row-key]){pointer-events:none}[data-sidebar-list-area] span:has(> [role="treeitem"][data-row-key]) > *{pointer-events:auto}',
    selector() + '::after{content:' + quoted(unknown) + ';order:1;flex:0 1 auto;min-inline-size:0;max-inline-size:112px;margin-inline-start:4px;font-size:12px;line-height:16px;color:var(--dsw-alias-label-tertiary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;pointer-events:none;}',
    selector() + '::before{content:"";order:2;width:7px;height:7px;border-radius:50%;flex:none;margin-inline-start:1px;background:var(--dsw-alias-label-tertiary,#777);pointer-events:none;}',
  ]
  if (flat) {
    rules.push(selector() + '::before{margin-inline-end:4px;align-self:center;}')
    rules.push(selector() + ' > span[class$="_time"]{order:3;}')
    rules.push(selector() + ':not(' + unlabeledLocal + ') > span[class$="_time"]{min-inline-size:4em;text-align:right;}')
    rules.push(selector() + ':not(' + unlabeledLocal + ') > span[class$="_rowResting"]{order:3;min-inline-size:40px;justify-content:flex-end;}')
    rules.push(selector() + ' > span[class$="_pinIndicator"]{order:4;}')
    rules.push(selector() + ' > span[class$="_rowActions"]{order:5;}')
  }
  rules.push(unlabeledLocal + '::after{content:none;display:none;}')
  rules.push(unlabeledLocal + '::before{content:none;display:none;}')
  const seen = new Set(flat ? [] : ['local'])
  for (const host of hosts) {
    if (seen.has(host.hostId)) continue
    let target
    try { target = selector(host.hostId) } catch { continue }
    seen.add(host.hostId)
    if (host.hostId !== 'local') rules.push(target + '::after{content:' + quoted(host.label) + ';}')
    const state = String(host.state || '').toLowerCase()
    const color = ['connected', 'online', 'ready'].includes(state)
      ? 'var(--dsw-alias-state-success-primary,#22c55e)'
      : ['connecting', 'reconnecting', 'starting'].includes(state)
        ? 'var(--dsw-alias-state-warn-primary,#f59e0b)'
        : 'var(--dsw-alias-label-tertiary,#777)'
    rules.push(target + '::before{background:' + color + ';}')
  }
  return rules.join('\n')
}

export function installRemoteSessionSync(ctx, labels, options = {}) {
  const sessions = options.sessions ?? ctx.get('sessions')
  const workspaces = options.workspaces ?? ctx.get('workspaces')
  if (typeof sessions?.refresh !== 'function') return () => {}
  const setTimer = options.setTimeout ?? globalThis.setTimeout?.bind(globalThis)
  const clearTimer = options.clearTimeout ?? globalThis.clearTimeout?.bind(globalThis)
  const now = options.now ?? (() => Date.now())
  const debounceMs = options.debounceMs ?? SESSION_SYNC_DEBOUNCE_MS
  const cooldownMs = options.cooldownMs ?? SESSION_SYNC_COOLDOWN_MS

  let disposed = false
  let timer
  let inFlight = false
  let lastRefreshAt = 0
  let missingRetries = 0
  let lastMissingKey = ''
  const previousOnline = new Map()

  const recordRoster = (hosts, initial = false) => {
    let newlyOnline = false
    for (const host of Array.isArray(hosts) ? hosts : []) {
      const id = host?.hostId ?? host?.id
      if (typeof id !== 'string' || !id || id === 'local') continue
      const isOnline = ONLINE_STATES.has(String(host.state || '').toLowerCase())
      const wasOnline = previousOnline.get(id)
      previousOnline.set(id, isOnline)
      if (!initial && isOnline && wasOnline !== true) newlyOnline = true
    }
    return newlyOnline
  }

  const missingRemoteFingerprint = () => {
    const wsItems = workspaces?.list?.getSnapshot?.()?.items
    const byId = sessions?.list?.getSnapshot?.()?.byId
    if (!Array.isArray(wsItems) || !byId) return ''
    let count = 0
    let sample = ''
    for (const group of wsItems) {
      for (const sid of Array.isArray(group?.sessionIds) ? group.sessionIds : []) {
        if (hasRemoteIdentity(sid) && !byId[sid]) {
          count++
          if (!sample) sample = sid
        }
      }
    }
    return count > 0 ? `${count}:${sample}` : ''
  }

  const runRefresh = () => {
    if (disposed || inFlight) return
    inFlight = true
    lastRefreshAt = now()
    Promise.resolve()
      .then(() => sessions.refresh())
      .catch(() => {})
      .finally(() => { inFlight = false })
  }

  const scheduleRefresh = force => {
    if (disposed) return
    const elapsed = now() - lastRefreshAt
    const wait = force ? debounceMs : Math.max(debounceMs, cooldownMs - elapsed)
    if (timer !== undefined) clearTimer?.(timer)
    timer = setTimer?.(() => {
      timer = undefined
      runRefresh()
    }, Math.max(0, wait))
  }

  const checkMissing = () => {
    const fp = missingRemoteFingerprint()
    if (!fp) {
      missingRetries = 0
      lastMissingKey = ''
      return
    }
    if (fp !== lastMissingKey) {
      lastMissingKey = fp
      missingRetries = 0
    }
    if (missingRetries >= SESSION_SYNC_MAX_MISSING_RETRIES) return
    missingRetries++
    scheduleRefresh(false)
  }

  recordRoster(labels.getSnapshot?.() ?? [], true)
  const stopLabels = labels.subscribe(() => {
    if (disposed) return
    if (recordRoster(labels.getSnapshot?.() ?? [], false)) {
      missingRetries = 0
      scheduleRefresh(true)
    }
  })
  const stopWorkspaces = typeof workspaces?.list?.subscribe === 'function'
    ? workspaces.list.subscribe(() => { if (!disposed) checkMissing() })
    : () => {}
  // Catch the case where workspaces already arrived with remote sessionIds before mount.
  checkMissing()

  return () => {
    disposed = true
    if (timer !== undefined) { clearTimer?.(timer); timer = undefined }
    stopLabels?.()
    stopWorkspaces?.()
  }
}

const selectGroupBy = state => state.groupBy

export function installWorkspaceHostLabels(ctx, labels) {
  const copy = (lang, unknown) => ({
    unknown,
    ...Object.fromEntries(dayLabels[lang].map((label, day) => ['flatDay' + day, label])),
  })
  ctx.effect(() => ctx.locale.register(NS, {
    zh: copy('zh', '未知主机'),
    en: copy('en', 'Unknown host'),
  }), 'remote-hosts: workspace Host label copy')
  ctx.effect(() => installRemoteSessionSync(ctx, labels), 'remote-hosts: remote session sync on host online')
  function WorkspaceHostLabels({ t, useStore }) {
    const hosts = useSyncExternalStore(labels.subscribe, labels.getSnapshot)
    const groupBy = useStore(selectGroupBy)
    const selector = groupBy === 'flat' ? labels.sessionHostSelector : labels.workspaceHostSelector
    return createElement(
      'style',
      { 'data-dsh-workspace-host-labels': '' },
      workspaceHostStyles(hosts, selector, t('unknown'), groupBy === 'flat') + flatRecentStyles,
    )
  }
  // 原生entry声明子插槽时同步接入，早于其首mount；卸载声明即释放共享Store和适配。
  ctx.slots.inject('shell.overlay', () => ctx.slots.inject('sidebar.workspaces.directoryFlow', () => {
    const entry = ctx.slots.entries('sidebar.workspaces').find(item => item.children?.['sidebar.workspaces.directoryFlow'])
    if (!entry?.store || typeof entry.component !== 'function') return () => {}
    const restore = installWorkspaceRecency(entry, ctx.get('sessions').list)
    const ranked = entry.component
    const decorated = flatRecentSidebar(ranked, ctx.get('sessions').list, ctx.get('workspaces').list, ctx.locale.bind(NS))
    entry.component = decorated
    const release = () => {
      if (entry.component === decorated) entry.component = ranked
      restore()
    }
    let stop
    try {
      stop = ctx.slots.register({
        name: 'shell.overlay',
        id: 'dsh-remote-hosts.workspace-host-labels',
        locale: NS,
        store: entry.store,
      }, WorkspaceHostLabels)
    } catch (error) {
      release()
      throw error
    }
    return () => { try { stop() } finally { release() } }
  }))
}
