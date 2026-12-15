// Public change history: docs/PUBLIC-CHANGES.md
// Restored from load155-desktop-ultra-efficient-20261202/rollback.zip (originally load144-flat-recency-20261126).
import { Fragment, createElement, useLayoutEffect, useRef } from 'react'

export const dayLabels = {
  zh: ['今天', '一天前', '两天前', '三天前', '四天前', '五天前', '六天前', '一周前'],
  en: ['Today', '1 day ago', ...[2, 3, 4, 5, 6].map(n => n + ' days ago'), 'A week ago'],
}

export const flatRecentStyles = `
[data-sidebar-list-area] [role="treeitem"][data-row-key][data-dsh-flat-workspace]::after{display:block;content:attr(data-dsh-flat-workspace)}
[data-dsh-flat-heading]::before{content:attr(data-dsh-flat-heading);display:block;margin:10px 8px 3px;color:var(--dsw-alias-label-tertiary);font-size:12px;font-weight:600;line-height:18px;pointer-events:none}
`

function midnight(time, offset) {
  const d = new Date(time)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + offset).getTime()
}

export function dayBoundaries(today) {
  return Array.from({ length: 7 }, (_, i) => midnight(today, -i))
}

export function dayIndex(time, starts) {
  for (let i = 0; i < starts.length; i++) if (time >= starts[i]) return i
  return starts.length
}

function mount(area, sessions, workspaces, t, translate) {
  const headings = dayLabels.en.map((_, day) => translate('flatDay' + day))
  let rows = []
  let titles = new Map()
  let source
  let previousPins
  let previousArchives
  let pins
  let starts
  let timer

  function refresh() {
    const { items, pinnedSessionIds, archivedSessionIds } = workspaces.getSnapshot()
    if (items !== source) {
      source = items
      titles = new Map()
      for (const group of items) {
        for (const id of group.sessionIds) {
          if (!titles.has(id)) {
            titles.set(id, group.title === 'default-workspace' ? t('workspace.defaultName') : group.title)
          }
        }
      }
    }
    if (!pins || previousPins !== pinnedSessionIds || previousArchives !== archivedSessionIds) {
      previousPins = pinnedSessionIds
      previousArchives = archivedSessionIds
      pins = new Set(pinnedSessionIds)
      for (const id of archivedSessionIds) pins.delete(id)
    }
    const byId = sessions.getSnapshot().byId
    const ungrouped = t('group.ungrouped')
    let last
    for (const r of rows) {
      const summary = byId[r.id]
      const title = summary && !summary.blank ? titles.get(r.id) || ungrouped : undefined
      if (title !== r.title) {
        if (title) r.node.dataset.dshFlatWorkspace = title
        else delete r.node.dataset.dshFlatWorkspace
        r.title = title
      }
      const day = title && !pins.has(r.id) ? dayIndex(summary.updatedAt, starts) : undefined
      const heading = day !== last ? headings[day] : undefined
      if (heading !== r.heading) {
        if (heading) r.node.parentElement.dataset.dshFlatHeading = heading
        else delete r.node.parentElement.dataset.dshFlatHeading
        r.heading = heading
      }
      last = day
    }
  }

  let observedList
  let rafId
  let disposed = false
  const scheduleIndex = () => {
    if (disposed) return
    if (typeof requestAnimationFrame !== 'function') {
      indexRows()
      return
    }
    if (rafId !== undefined) return
    rafId = requestAnimationFrame(() => {
      rafId = undefined
      if (!disposed) indexRows()
    })
  }
  const changes = new MutationObserver(scheduleIndex)
  function indexRows() {
    const list = area.querySelector('[role="tree"][class$="_flatList"]')
    if (list !== observedList) {
      changes.disconnect()
      changes.observe(area, { childList: true })
      if (list) changes.observe(list, { childList: true })
      observedList = list
    }
    const prior = new Map(rows.map(r => [r.node, r]))
    rows = list
      ? Array.from(list.children).flatMap(wrap => {
          const node = wrap.firstElementChild
          return node?.dataset.rowKey?.startsWith('session:')
            ? [prior.get(node) ?? { node, id: node.dataset.rowKey.slice(8) }]
            : []
        })
      : []
    refresh()
  }

  function tick() {
    const now = Date.now()
    starts = dayBoundaries(now)
    refresh()
    timer = setTimeout(tick, midnight(now, 1) - now)
  }

  tick()
  indexRows()
  const offSessions = sessions.subscribe(refresh)
  const offGroups = workspaces.subscribe(refresh)
  return () => {
    disposed = true
    if (rafId !== undefined && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafId)
      rafId = undefined
    }
    offSessions()
    offGroups()
    clearTimeout(timer)
    changes.disconnect()
    for (const { node } of rows) {
      delete node.dataset.dshFlatWorkspace
      if (node.parentElement) delete node.parentElement.dataset.dshFlatHeading
    }
  }
}

function FlatMarks({ sessions, workspaces, t, translate }) {
  const anchor = useRef(null)
  useLayoutEffect(() => {
    const area = anchor.current.parentElement.querySelector('[data-sidebar-list-area]')
    if (area) return mount(area, sessions, workspaces, t, translate)
  }, [sessions, workspaces, t, translate])
  return createElement('span', { hidden: true, ref: anchor })
}

export function flatRecentSidebar(Official, sessions, workspaces, translate) {
  return function FlatRecentSidebar(props) {
    const active = props.useStore(s => s.groupBy === 'flat' && s.orderBy === 'updated')
    return createElement(
      Fragment,
      null,
      createElement(Official, props),
      active && createElement(FlatMarks, { sessions, workspaces, t: props.t, translate }),
    )
  }
}
