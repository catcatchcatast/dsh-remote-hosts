// Public change history: docs/PUBLIC-CHANGES.md
// CHG-20261125-095408-sidebar-hit-3a74d1f6：共用原侧栏的会话订阅，排序不变时保留工作区数组。
import { createElement, useMemo, useState, useEffect } from 'react'

const RECENCY = Symbol.for('dsh.runtime-interface.workspace-recency')
const identity = value => value
const selectRankedMode = state => state.groupBy === 'workspace' && state.orderBy === 'updated'
const adapters = new WeakMap()

/** Focus changes replace official session summaries without changing workspace recency. */
export function createRecencyView() {
  const bySnapshot = new WeakMap()
  let lastItems, lastSummaries, lastTimes, lastOrdered
  return (snapshot, byId) => {
    const cached = snapshot && typeof snapshot === 'object' ? bySnapshot.get(snapshot) : undefined
    if (cached && cached.summaries === byId) return cached.view
    const items = snapshot.items
    let ordered = lastOrdered
    if (items !== lastItems || byId !== lastSummaries) {
      const latest = items.map(workspace => workspace.sessionIds.reduce((time, id) => {
        const updated = byId[id]?.updatedAt
        return Number.isFinite(updated) && updated > time ? updated : time
      }, -Infinity))
      if (items !== lastItems || !lastTimes || latest.length !== lastTimes.length || latest.some((time, i) => time !== lastTimes[i])) {
        const order = items.map((_, i) => i).sort((a, b) => latest[b] - latest[a] || a - b)
        if (order.every((index, i) => index === i)) ordered = items
        else if (!ordered || ordered.length !== items.length || order.some((index, i) => items[index] !== ordered[i])) {
          ordered = order.map(index => items[index])
        }
      }
      lastItems = items
      lastSummaries = byId
      lastTimes = latest
      lastOrdered = ordered
    }
    const view = ordered === items
      ? snapshot
      : (cached && cached.view?.items === ordered ? cached.view : { ...snapshot, items: ordered })
    if (snapshot && typeof snapshot === 'object') {
      bySnapshot.set(snapshot, { summaries: byId, view })
    }
    return view
  }
}

/** 保原entry/children/store授权。只恢复仍由本次拥有的component，不覆盖其它后装所有者。 */
export function installWorkspaceRecency(entry, sessionList) {
  const original = entry?.component
  if (typeof original !== 'function' || original[RECENCY]) return () => {}
  const previous = adapters.get(entry)
  if (previous?.original === original) return previous.mount(sessionList)
  const mounted = new Set()
  let active = true
  function WorkspaceRecency(props) {
    const [enabled, setEnabled] = useState(active)
    const ranked = props.useStore(selectRankedMode)
    const useWorkspaces = useMemo(() => {
      const project = createRecencyView()
      return function useRankedWorkspaces(selector = identity) {
        // Keep the EXACT same React hook count/order as `props.useWorkspaces`
        // (zero extra hooks!) so toggling `ranked` between flat/manual/updated
        // never shifts Fiber hook slots, while passing constant `identity` so
        // `useSyncExternalStoreWithSelector` never invalidates its memo or reads
        // `sessionList` inside `[workspace-controller]` store notifications.
        const baseSnapshot = props.useWorkspaces(identity)
        return selector(project(baseSnapshot, sessionList.getSnapshot().byId))
      }
    }, [props.useWorkspaces])
    useEffect(() => {
      mounted.add(setEnabled)
      setEnabled(prev => (prev === active ? prev : active))
      return () => mounted.delete(setEnabled)
    }, [])
    const rankedProps = useMemo(() => ({ ...props, useWorkspaces }), [props, useWorkspaces])
    return createElement(original, enabled && ranked ? rankedProps : props)
  }
  Object.defineProperty(WorkspaceRecency, RECENCY, { value: true })
  let notifyScheduled = false
  function notifyMounted() {
    if (notifyScheduled || mounted.size === 0) return
    notifyScheduled = true
    const flush = () => {
      notifyScheduled = false
      for (const update of mounted) update(prev => (prev === active ? prev : active))
    }
    if (typeof queueMicrotask === 'function') queueMicrotask(flush)
    else flush()
  }
  // Hot reload restores the original slot and reuses the wrapper in any still-mounted view.
  function mount(currentSessions) {
    sessionList = currentSessions
    active = true
    entry.component = WorkspaceRecency
    notifyMounted()
    return () => {
      active = false
      notifyMounted()
      if (entry.component === WorkspaceRecency) entry.component = original
    }
  }
  adapters.set(entry, { original, mount })
  return mount(sessionList)
}
