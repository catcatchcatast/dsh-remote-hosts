// Public change history: docs/PUBLIC-CHANGES.md
// CHG-20261125-095408-sidebar-hit-3a74d1f6：验证选中态复用、真实活动排序及热加载。
import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createRecencyView, installWorkspaceRecency } from '../packages/runtime-interface/src/client/workspace-recency.js'

const local = { workspaceId: 'local', sessionIds: ['a', 'b'] }
const remote = { workspaceId: 'remote', sessionIds: ['c', 'missing'] }
const empty = { workspaceId: 'empty', sessionIds: [] }
const snapshot = { items: [local, remote, empty], pinnedSessionIds: ['a'], archivedSessionIds: ['b'] }
const byId = { a: { updatedAt: 2 }, b: { updatedAt: 1 }, c: { updatedAt: 3 } }

test('selection and workspace metadata updates reuse the ordered directory', () => {
  const project = createRecencyView()
  const initial = project(snapshot, byId)
  assert.deepEqual(initial.items, [remote, local, empty])
  const focused = { ...byId, a: { ...byId.a, retainedBy: { mainView: 1 } } }
  assert.equal(project(snapshot, focused), initial)
  const archived = ['c']
  const next = project({ ...snapshot, archivedSessionIds: archived }, focused)
  assert.equal(next.items, initial.items)
  assert.equal(next.archivedSessionIds, archived)
  assert.equal(next.pinnedSessionIds, snapshot.pinnedSessionIds)
})

test('fresh activity, ties, removals and replacements follow the latest official data', () => {
  const project = createRecencyView()
  const initial = project(snapshot, byId)
  assert.equal(project(snapshot, { ...byId, c: { updatedAt: 4 } }).items, initial.items)
  assert.equal(project(snapshot, { ...byId, b: { updatedAt: 5 } }), snapshot)
  assert.equal(project(snapshot, { ...byId, a: { updatedAt: 3 } }), snapshot)
  assert.equal(project(snapshot, { ...byId, c: { updatedAt: NaN } }), snapshot)
  assert.equal(project(snapshot, {}), snapshot)
  const renamed = { ...remote, title: 'Updated' }
  assert.deepEqual(project({ items: [local, renamed] }, byId).items, [renamed, local])
  const moved = { items: [{ ...local, sessionIds: ['a', 'c'] }, { ...remote, sessionIds: [] }] }
  assert.equal(project(moved, byId), moved)
  const added = { workspaceId: 'new', sessionIds: ['new-session'] }
  assert.deepEqual(project({ items: [...snapshot.items, added] }, {
    ...byId, 'new-session': { updatedAt: 99 },
  }).items, [added, remote, local, empty])
  assert.deepEqual(project({ items: [] }, byId).items, [])
})

test('only the updated workspace view adds group ordering, across removal and remount', () => {
  const useWorkspaces = select => select(snapshot)
  const original = props => props.useWorkspaces(s => s.items).map(w => w.workspaceId).join(',')
  const entry = { component: original }
  const list = { getSnapshot: () => ({ byId }) }
  const render = (groupBy, orderBy) => renderToStaticMarkup(createElement(entry.component, {
    useWorkspaces, useStore: select => select({ groupBy, orderBy }),
  }))
  const dispose = installWorkspaceRecency(entry, list)
  const wrapper = entry.component
  assert.equal(render('workspace', 'updated'), 'remote,local,empty')
  for (const [groupBy, orderBy] of [['workspace', 'manual'], ['workspace-tree', 'updated'], ['flat', 'updated']]) {
    assert.equal(render(groupBy, orderBy), 'local,remote,empty')
  }
  dispose()
  assert.equal(entry.component, original)
  const stop = installWorkspaceRecency(entry, { getSnapshot: () => ({ byId: {} }) })
  assert.equal(entry.component, wrapper)
  assert.equal(render('workspace', 'updated'), 'local,remote,empty')
  stop()
})
