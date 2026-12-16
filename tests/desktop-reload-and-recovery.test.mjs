// Public change history: docs/PUBLIC-CHANGES.md
// CHG-20261216-110500-desktop-ctrl-r-sidebar-recovery-7a4b9e21
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import {
  DESKTOP_RELOAD_IGNORE_SELECTOR,
  shouldHandleDesktopReload,
  installDesktopReloadShortcut,
} from '../packages/remote-hosts/src/desktop-reload-shortcut.js'
import {
  SIDEBAR_RECOVERY_MAX_AUTO_RETRIES,
  SidebarRecoveryBoundary,
  flatRecentSidebar,
} from '../packages/remote-hosts/src/flat-recent.js'

function fakeElement(matchedSelectors = []) {
  const matched = new Set(matchedSelectors)
  return {
    closest(selector) {
      for (const item of matched) {
        if (selector.includes(item)) return this
      }
      return null
    },
  }
}

function fakeWindow(doc = {}) {
  const listeners = new Map()
  return {
    document: doc,
    location: { reloadCalls: 0, reload() { this.reloadCalls++ } },
    addEventListener(type, fn, capture = false) {
      const key = `${type}:${Boolean(capture)}`
      if (!listeners.has(key)) listeners.set(key, [])
      listeners.get(key).push(fn)
    },
    removeEventListener(type, fn, capture = false) {
      const key = `${type}:${Boolean(capture)}`
      const list = listeners.get(key) || []
      const idx = list.indexOf(fn)
      if (idx >= 0) list.splice(idx, 1)
    },
    dispatch(type, event, capture = false) {
      const key = `${type}:${Boolean(capture)}`
      for (const fn of [...(listeners.get(key) || [])]) fn(event)
    },
    listenerCount(type, capture = false) {
      return (listeners.get(`${type}:${Boolean(capture)}`) || []).length
    },
  }
}

test('shouldHandleDesktopReload handles unclaimed Ctrl+R and yields to modifiers, repeats, prevented events, and ignored surfaces', () => {
  const plainTarget = fakeElement([])
  const doc = { activeElement: plainTarget }

  assert.equal(shouldHandleDesktopReload({ key: 'r', ctrlKey: true, target: plainTarget }, doc), true)
  assert.equal(shouldHandleDesktopReload({ key: 'R', ctrlKey: true, target: plainTarget }, doc), true)

  // Modifiers / repeats / prevented / IME
  assert.equal(shouldHandleDesktopReload({ key: 'r', ctrlKey: true, shiftKey: true, target: plainTarget }, doc), false)
  assert.equal(shouldHandleDesktopReload({ key: 'r', ctrlKey: true, altKey: true, target: plainTarget }, doc), false)
  assert.equal(shouldHandleDesktopReload({ key: 'r', ctrlKey: true, metaKey: true, target: plainTarget }, doc), false)
  assert.equal(shouldHandleDesktopReload({ key: 'r', ctrlKey: true, repeat: true, target: plainTarget }, doc), false)
  assert.equal(shouldHandleDesktopReload({ key: 'r', ctrlKey: true, defaultPrevented: true, target: plainTarget }, doc), false)
  assert.equal(shouldHandleDesktopReload({ key: 'r', ctrlKey: true, isComposing: true, target: plainTarget }, doc), false)
  assert.equal(shouldHandleDesktopReload({ key: 't', ctrlKey: true, target: plainTarget }, doc), false)

  // Ignored surfaces (target or activeElement, including text node parentElement)
  for (const marker of ['.xterm', '[data-terminal-pane]', '[data-shortcut-recorder]', '[data-sidebar-right-session]', '[data-dockkit-host]']) {
    assert.ok(DESKTOP_RELOAD_IGNORE_SELECTOR.includes(marker))
    const el = fakeElement([marker])
    assert.equal(shouldHandleDesktopReload({ key: 'r', ctrlKey: true, target: el }, doc), false)
    assert.equal(shouldHandleDesktopReload({ key: 'r', ctrlKey: true, target: { parentElement: el } }, doc), false)
    assert.equal(shouldHandleDesktopReload({ key: 'r', ctrlKey: true, target: plainTarget }, { activeElement: el }), false)
  }
})

test('installDesktopReloadShortcut binds bubble-phase keydown via ctx.effect, invokes reload, and cleans up on dispose', () => {
  const doc = { activeElement: fakeElement([]) }
  const win = fakeWindow(doc)
  let cleanup = null
  const fakeCtx = {
    effect(fn) {
      cleanup = fn()
    },
  }
  installDesktopReloadShortcut(fakeCtx, { hostWindow: win, hostDocument: doc })
  assert.equal(win.listenerCount('keydown', false), 1)
  assert.equal(win.listenerCount('keydown', true), 0)

  let prevented = false
  let stopped = false
  win.dispatch('keydown', {
    key: 'r',
    ctrlKey: true,
    target: doc.activeElement,
    preventDefault() { prevented = true },
    stopPropagation() { stopped = true },
  })
  assert.equal(prevented, true)
  assert.equal(stopped, true)
  assert.equal(win.location.reloadCalls, 1)

  // Terminal focus must not reload
  win.dispatch('keydown', {
    key: 'r',
    ctrlKey: true,
    target: fakeElement(['.xterm']),
    preventDefault() {},
    stopPropagation() {},
  })
  assert.equal(win.location.reloadCalls, 1)

  assert.equal(typeof cleanup, 'function')
  cleanup()
  assert.equal(win.listenerCount('keydown', false), 0)
})

test('SidebarRecoveryBoundary auto-remounts within budget, trips circuit breaker on repeated crashes, and supports manual recovery', () => {
  let fakeNow = 1000
  const scheduled = []
  let reloadCalls = 0
  const boundary = new SidebarRecoveryBoundary({
    children: createElement('div', null, 'sidebar-content'),
    maxAutoRetries: SIDEBAR_RECOVERY_MAX_AUTO_RETRIES,
    windowMs: 30000,
    now: () => fakeNow,
    scheduleRetry: fn => {
      let cancelled = false
      scheduled.push(() => { if (!cancelled) fn() })
      return () => { cancelled = true }
    },
    reload: () => { reloadCalls++ },
  })
  boundary.setState = patch => {
    const next = typeof patch === 'function' ? patch(boundary.state) : patch
    boundary.state = { ...boundary.state, ...next }
  }

  // Must inherit real React.Component when loaded with real react
  assert.ok(boundary.isReactComponent)

  // Healthy render passes children without extra wrapper element
  const healthyHtml = renderToStaticMarkup(boundary.render())
  assert.equal(healthyHtml, '<div>sidebar-content</div>')

  // Crash #1 -> auto-retry scheduled
  boundary.state = { ...boundary.state, ...SidebarRecoveryBoundary.getDerivedStateFromError(new Error('185')) }
  boundary.componentDidCatch(new Error('185'))
  assert.equal(boundary.state.crashed, true)
  assert.equal(boundary.state.autoExhausted, false)
  assert.match(renderToStaticMarkup(boundary.render()), /data-dsh-sidebar-recovery="retrying"/)
  assert.equal(scheduled.length, 1)

  // Execute retry #1 -> remounts cleanly with attempt=1
  scheduled.shift()()
  assert.equal(boundary.state.crashed, false)
  assert.equal(boundary.state.attempt, 1)

  // Crash #2 within 30s -> auto-retry #2 scheduled
  fakeNow += 5000
  boundary.state = { ...boundary.state, ...SidebarRecoveryBoundary.getDerivedStateFromError(new Error('185')) }
  boundary.componentDidCatch(new Error('185'))
  assert.equal(boundary.state.autoExhausted, false)
  assert.equal(scheduled.length, 1)
  scheduled.shift()()
  assert.equal(boundary.state.attempt, 2)

  // Crash #3 within 30s -> trips circuit breaker, renders fallback card with retry & reload buttons
  fakeNow += 5000
  boundary.state = { ...boundary.state, ...SidebarRecoveryBoundary.getDerivedStateFromError(new Error('185')) }
  boundary.componentDidCatch(new Error('185'))
  assert.equal(boundary.state.autoExhausted, true)
  assert.equal(scheduled.length, 0)
  const fallbackHtml = renderToStaticMarkup(boundary.render())
  assert.match(fallbackHtml, /data-dsh-sidebar-recovery="fallback"/)
  assert.match(fallbackHtml, /data-dsh-sidebar-recovery-action="retry"/)
  assert.match(fallbackHtml, /data-dsh-sidebar-recovery-action="reload"/)

  // Manual retry resets circuit breaker and increments attempt
  boundary.handleManualRetry()
  assert.equal(boundary.state.crashed, false)
  assert.equal(boundary.state.autoExhausted, false)
  assert.equal(boundary.state.attempt, 3)
  assert.equal(boundary.crashTimes.length, 0)

  // Manual reload invokes reload handler
  boundary.handleReload()
  assert.equal(reloadCalls, 1)

  // flatRecentSidebar wraps Official inside SidebarRecoveryBoundary
  const Official = () => createElement('section', { 'data-official-sidebar': '1' }, 'ok')
  const Wrapped = flatRecentSidebar(Official, {}, {}, k => k)
  const element = Wrapped({ useStore: sel => sel({ groupBy: 'workspace', orderBy: 'updated' }), t: k => k })
  assert.equal(element.type, SidebarRecoveryBoundary)
})

test('compiled dsh-remote-hosts lib/client.js installs and disposes desktop Ctrl+R reload shortcut cleanly', () => {
  const code = fs.readFileSync(new URL('../packages/remote-hosts/lib/client.js', import.meta.url), 'utf8')
  const doc = {
    head: { appendChild() {}, removeChild() {} },
    activeElement: fakeElement([]),
    createElement() { return { setAttribute() {}, remove() {}, textContent: '' } },
    querySelectorAll() { return [] },
  }
  const win = fakeWindow(doc)
  let loaded
  win.__ModuleLoader__ = { load(entry) { loaded = entry } }
  const sandbox = {
    window: win,
    document: doc,
    Blob: globalThis.Blob,
    Proxy,
    Reflect,
    Symbol,
    btoa,
    atob,
    TextEncoder,
    TextDecoder,
    URL,
    URLSearchParams,
    console,
    setTimeout,
    clearTimeout,
  }
  sandbox.globalThis = sandbox
  vm.runInNewContext(code, sandbox)
  assert.equal(loaded?.id, 'dsh-remote-hosts')

  const stub = new Proxy({}, { get: () => () => null })
  const exportsObj = loaded.factory(() => stub)
  const disposers = []
  const fakeCtx = {
    provide() {},
    get() { return stub },
    inject() {},
    effect(fn) {
      const d = fn()
      if (typeof d === 'function') disposers.push(d)
      return () => {}
    },
  }
  exportsObj.apply(fakeCtx)

  assert.equal(win.listenerCount('keydown', false), 1)
  win.dispatch('keydown', {
    key: 'r',
    ctrlKey: true,
    target: doc.activeElement,
    preventDefault() {},
    stopPropagation() {},
  })
  assert.equal(win.location.reloadCalls, 1)

  for (const d of disposers.reverse()) d()
  assert.equal(win.listenerCount('keydown', false), 0)
})
