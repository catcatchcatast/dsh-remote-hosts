// Public change history: docs/PUBLIC-CHANGES.md
// Restored from load155-desktop-ultra-efficient-20261202/rollback.zip (originally load144-flat-recency-20261126).
// CHG-20261216-110500-desktop-ctrl-r-sidebar-recovery-7a4b9e21: add self-healing SidebarRecoveryBoundary around sidebar.workspaces.
import { Component, Fragment, createElement, useLayoutEffect, useRef } from 'react'

export const SIDEBAR_RECOVERY_MAX_AUTO_RETRIES = 2
export const SIDEBAR_RECOVERY_WINDOW_MS = 30000

function defaultScheduleRetry(fn) {
  if (typeof requestAnimationFrame === 'function') {
    const id = requestAnimationFrame(fn)
    return () => {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(id)
    }
  }
  const id = setTimeout(fn, 16)
  return () => clearTimeout(id)
}

const ComponentBase = typeof Component === 'function' && Component.prototype
  ? Component
  : class FallbackComponent { constructor(props) { this.props = props } }

/**
 * Self-healing error boundary placed inside official SlotErrorBoundary for
 * `sidebar.workspaces`. Auto-remounts transient React #185 / mount races on the
 * next frame with a bounded circuit breaker, falling back to a manual recovery
 * card instead of leaving the sidebar permanently blank.
 */
export class SidebarRecoveryBoundary extends ComponentBase {
  constructor(props) {
    super(props)
    this.state = { crashed: false, attempt: 0, autoExhausted: false }
    this.crashTimes = []
    this.cancelRetry = null
    this.handleManualRetry = this.handleManualRetry.bind(this)
    this.handleReload = this.handleReload.bind(this)
  }

  static getDerivedStateFromError() {
    return { crashed: true }
  }

  componentDidCatch(error) {
    try {
      console.warn('[dsh-remote-hosts] sidebar.workspaces caught render error:', error)
    } catch {}
    const nowFn = typeof this.props.now === 'function' ? this.props.now : () => Date.now()
    const windowMs = Number.isFinite(this.props.windowMs) ? this.props.windowMs : SIDEBAR_RECOVERY_WINDOW_MS
    const maxAutoRetries = Number.isInteger(this.props.maxAutoRetries)
      ? this.props.maxAutoRetries
      : SIDEBAR_RECOVERY_MAX_AUTO_RETRIES
    const ts = nowFn()
    this.crashTimes = this.crashTimes.filter(t => ts - t <= windowMs)
    this.crashTimes.push(ts)
    if (this.cancelRetry) {
      this.cancelRetry()
      this.cancelRetry = null
    }
    if (this.crashTimes.length <= maxAutoRetries) {
      const schedule = typeof this.props.scheduleRetry === 'function' ? this.props.scheduleRetry : defaultScheduleRetry
      this.cancelRetry = schedule(() => {
        this.cancelRetry = null
        this.setState(prev => ({ crashed: false, autoExhausted: false, attempt: prev.attempt + 1 }))
      })
    } else {
      this.setState({ autoExhausted: true })
    }
  }

  componentWillUnmount() {
    if (this.cancelRetry) {
      this.cancelRetry()
      this.cancelRetry = null
    }
  }

  handleManualRetry() {
    if (this.cancelRetry) {
      this.cancelRetry()
      this.cancelRetry = null
    }
    this.crashTimes = []
    this.setState(prev => ({ crashed: false, autoExhausted: false, attempt: prev.attempt + 1 }))
  }

  handleReload() {
    if (typeof this.props.reload === 'function') {
      this.props.reload()
      return
    }
    globalThis?.window?.location?.reload?.()
  }

  render() {
    if (!this.state.crashed) {
      return createElement(Fragment, { key: this.state.attempt }, this.props.children)
    }
    if (!this.state.autoExhausted) {
      return createElement('div', {
        'data-dsh-sidebar-recovery': 'retrying',
        style: { padding: '8px 12px', fontSize: '12px', color: 'var(--dsw-alias-label-tertiary, #888)' },
      }, '正在恢复侧栏…')
    }
    return createElement(
      'div',
      {
        'data-dsh-sidebar-recovery': 'fallback',
        style: {
          margin: '8px',
          padding: '10px 12px',
          borderRadius: '8px',
          border: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.25))',
          background: 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.08))',
          color: 'var(--dsw-alias-label-secondary, #aaa)',
          fontSize: '12px',
          lineHeight: '18px',
        },
      },
      createElement('div', { style: { marginBottom: '8px' } }, '侧栏渲染出现瞬时异常'),
      createElement(
        'div',
        { style: { display: 'flex', gap: '8px' } },
        createElement(
          'button',
          {
            type: 'button',
            'data-dsh-sidebar-recovery-action': 'retry',
            onClick: this.handleManualRetry,
            style: {
              padding: '4px 10px',
              borderRadius: '6px',
              border: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.3))',
              background: 'transparent',
              color: 'inherit',
              cursor: 'pointer',
              fontSize: '12px',
            },
          },
          '恢复侧栏',
        ),
        createElement(
          'button',
          {
            type: 'button',
            'data-dsh-sidebar-recovery-action': 'reload',
            onClick: this.handleReload,
            style: {
              padding: '4px 10px',
              borderRadius: '6px',
              border: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.3))',
              background: 'transparent',
              color: 'inherit',
              cursor: 'pointer',
              fontSize: '12px',
            },
          },
          '刷新页面',
        ),
      ),
    )
  }
}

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
    const area = anchor.current?.parentElement?.querySelector('[data-sidebar-list-area]')
    if (area) return mount(area, sessions, workspaces, t, translate)
  }, [sessions, workspaces, t, translate])
  return createElement('span', { hidden: true, ref: anchor })
}

const selectFlatRecentMode = s => s.groupBy === 'flat' && s.orderBy === 'updated'

export function flatRecentSidebar(Official, sessions, workspaces, translate) {
  return function FlatRecentSidebar(props) {
    const active = props.useStore(selectFlatRecentMode)
    return createElement(
      SidebarRecoveryBoundary,
      null,
      createElement(Official, props),
      active && createElement(FlatMarks, { sessions, workspaces, t: props.t, translate }),
    )
  }
}
