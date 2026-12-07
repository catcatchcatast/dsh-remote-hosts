// Public change history: docs/PUBLIC-CHANGES.md
// CHG-20261126-115300-flat-recency-a40e16b2：按本地零点分段；第七天和更早的会话共享末组。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { dayBoundaries, dayIndex, flatRecentStyles } from '../packages/remote-hosts/src/flat-recent.js'
import { installRemoteSessionSync, workspaceHostStyles } from '../packages/remote-hosts/src/workspace-host-labels.js'
import { sessionHostSelector } from '../packages/runtime-interface/src/client/workspace-host-labels.js'

test('bucket edges use local calendar dates and include their starting instant', () => {
  for (const [month, date] of [[2, 12], [10, 5], [0, 3]]) {
    const today = new Date(2026, month, date, 18).getTime()
    const bounds = dayBoundaries(today)
    for (let ago = 0; ago < 7; ago++) {
      const edge = new Date(2026, month, date - ago).getTime()
      assert.equal(dayIndex(edge, bounds), ago)
      assert.equal(dayIndex(edge - 1, bounds), ago + 1)
    }
    assert.equal(dayIndex(new Date(2023, 0, 1).getTime(), bounds), 7)
  }
})

test('remote-hosts client injects workspaces for installWorkspaceHostLabels', () => {
  const clientPath = fileURLToPath(new URL('../packages/remote-hosts/src/client.js', import.meta.url))
  const source = fs.readFileSync(clientPath, 'utf8')
  assert.match(
    source,
    /ctx\.inject\(\[\s*'slots'\s*,\s*'locale'\s*,\s*'sessions'\s*,\s*'workspaces'\s*\],\s*scope\s*=>\s*\{\s*installWorkspaceHostLabels\(scope,\s*labels\)\s*\}\)/,
    'installWorkspaceHostLabels calls ctx.get("workspaces").list and must declare workspaces in ctx.inject',
  )
})

test('flat recent styles preserve local workspace badge and host status dots', () => {
  const css = workspaceHostStyles(
    [
      { hostId: 'local', label: 'Local', state: 'connected' },
      { hostId: 'ubuntu-dell', label: 'Ubuntu Dell', state: 'connected' },
    ],
    sessionHostSelector,
    'Unknown host',
    true,
  ) + flatRecentStyles

  assert.ok(css.includes(':not([data-dsh-flat-workspace])::after{content:none;display:none;}'))
  assert.ok(css.includes(':not([data-dsh-flat-workspace])::before{content:none;display:none;}'))
  assert.ok(css.includes('[data-dsh-flat-workspace]::after{display:block;content:attr(data-dsh-flat-workspace)}'))
  assert.ok(css.includes('[data-dsh-flat-heading]::before{content:attr(data-dsh-flat-heading)'))
  assert.ok(css.includes('--dsw-alias-state-success-primary,#22c55e'))
})

test('installRemoteSessionSync refreshes sessions when a remote host transitions online or workspaces carry missing remote sessions', async () => {
  const labelListeners = new Set()
  let roster = [{ hostId: 'local', state: 'connected' }, { hostId: 'ubuntu-dell', state: 'connecting' }]
  const labels = {
    getSnapshot: () => roster,
    subscribe: fn => { labelListeners.add(fn); return () => labelListeners.delete(fn) },
  }
  const wsListeners = new Set()
  let wsItems = []
  let byId = { 'local-1': { id: 'local-1' } }
  let refreshCount = 0
  const sessions = {
    list: { getSnapshot: () => ({ byId }) },
    refresh: async () => {
      refreshCount++
      byId = { ...byId, 'session-ubu-1__ubuntu-dell': { id: 'session-ubu-1__ubuntu-dell' } }
    },
  }
  const workspaces = {
    list: {
      getSnapshot: () => ({ items: wsItems }),
      subscribe: fn => { wsListeners.add(fn); return () => wsListeners.delete(fn) },
    },
  }
  let fakeNow = 10_000
  const timers = []
  const flushTimers = async () => {
    while (timers.length > 0) {
      const t = timers.shift()
      if (!t.cleared) t.fn()
      await new Promise(resolve => setImmediate(resolve))
    }
  }
  const stop = installRemoteSessionSync(
    { get: k => (k === 'sessions' ? sessions : workspaces) },
    labels,
    {
      now: () => fakeNow,
      debounceMs: 10,
      cooldownMs: 1000,
      setTimeout: (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t },
      clearTimeout: t => { if (t) t.cleared = true },
    },
  )

  // 1. Remote host comes online after initial startup failure -> must trigger sessions.refresh()
  roster = [{ hostId: 'local', state: 'connected' }, { hostId: 'ubuntu-dell', state: 'connected' }]
  for (const fn of labelListeners) fn()
  await flushTimers()
  assert.equal(refreshCount, 1)

  // 2. Workspaces arrive containing another missing remote session -> triggers bounded refresh
  fakeNow += 5000
  wsItems = [{ workspaceId: 'ws-1__ubuntu-dell', sessionIds: ['session-ubu-2__ubuntu-dell'] }]
  for (const fn of wsListeners) fn()
  await flushTimers()
  assert.equal(refreshCount, 2)

  // 3. Repeated workspace updates with same missing session stop after max retries (no infinite loop)
  for (let i = 0; i < 5; i++) {
    fakeNow += 5000
    for (const fn of wsListeners) fn()
    await flushTimers()
  }
  assert.equal(refreshCount, 3)

  stop()
})
