// CHG-20261125-095408-sidebar-hit-3a74d1f6：切换本地会话时无需解码目录，成员变化仍会刷新主机状态。
import assert from 'node:assert/strict'
import test from 'node:test'
import { createWorkspaceHostLabels } from '../packages/runtime-interface/src/client/workspace-host-labels.js'

test('local focus changes reuse directory membership, remote add/remove updates inventory', async t => {
  let onSessions, onWorkspaces, reads = 0, lookups = 0, pending = false
  const local = 'rh1.bG9jYWw.YQ'
  const remote = 'rh1.dWJ1bnR1.Yg'
  const decode = t.mock.method(globalThis, 'atob')
  const watched = new Proxy([local, local], { get(target, key) {
    if (key === '0' || key === '1') lookups++
    return target[key]
  } })
  let ids = watched, items = []
  const store = (getSnapshot, bind) => ({ getSnapshot, subscribe(fn) { bind(fn); return () => bind(undefined) } })
  const hosts = createWorkspaceHostLabels([])
  const stop = hosts.watchInventory(store(() => ({ items }), fn => { onWorkspaces = fn }), {
    sessions: store(() => ({ ids }), fn => { onSessions = fn }),
    document: { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} },
    fetch: async () => { reads++; return { ok: true, json: async () => ({ hosts: [] }) } },
    setTimeout() { pending = true; return 1 }, clearTimeout() { pending = false },
  })
  assert.equal(lookups, 2)
  onSessions(); onWorkspaces()
  assert.equal(lookups, 2)
  assert.equal(decode.mock.callCount(), 0)
  assert.equal(reads, 0)
  ids = [...watched, remote]; onSessions()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(reads, 1)
  assert.ok(decode.mock.callCount() > 0)
  assert.equal(pending, true)
  ids = [local]; onSessions()
  assert.equal(pending, false)
  items = [{ workspaceId: remote }]; onWorkspaces()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(reads, 2)
  items = [{ workspaceId: 'rh1.!bad.Yg' }]; onWorkspaces()
  assert.equal(pending, false)
  stop()
  assert.equal(onSessions, undefined)
  assert.equal(onWorkspaces, undefined)
})
