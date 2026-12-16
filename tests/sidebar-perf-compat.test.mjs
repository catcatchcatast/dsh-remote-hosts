import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

import {
  SIDEBAR_PERF_CSS,
  SIDEBAR_PERF_STYLE_ATTR,
  installSidebarPerfCompat,
} from '../packages/remote-hosts/src/sidebar-perf-compat.js'

function createFakeDocument() {
  const children = []
  const head = {
    children,
    appendChild(node) {
      node.parentNode = head
      children.push(node)
      return node
    },
    removeChild(node) {
      const idx = children.indexOf(node)
      if (idx >= 0) children.splice(idx, 1)
      node.parentNode = null
      return node
    },
  }
  return {
    head,
    createElement(tag) {
      const attrs = new Map()
      const el = {
        tagName: tag.toUpperCase(),
        textContent: '',
        parentNode: null,
        setAttribute(k, v) { attrs.set(k, String(v)) },
        getAttribute(k) { return attrs.get(k) ?? null },
        remove() {
          if (el.parentNode) el.parentNode.removeChild(el)
        },
      }
      return el
    },
    querySelectorAll(selector) {
      if (selector === `style[${SIDEBAR_PERF_STYLE_ATTR}="1"]`) {
        return children.filter(n => n.tagName === 'STYLE' && n.getAttribute(SIDEBAR_PERF_STYLE_ATTR) === '1')
      }
      return []
    },
  }
}

test('SIDEBAR_PERF_CSS neutralizes quietBars inherited transition while preserving sidebar width animation, and enables content-visibility on sidebar treeitems', () => {
  assert.match(SIDEBAR_PERF_CSS, /\[class\*="_quietBars"\]\s*\{[^}]*--dsh-scrollbar-thumb:\s*var\(--dsw-alias-scrollbar-bg-l2\)\s*!important;/)
  assert.match(SIDEBAR_PERF_CSS, /\[class\*="_quietBars"\]\s*\{[^}]*--dsh-scrollbar-thumb-hover:\s*var\(--dsw-alias-scrollbar-hover-l2\)\s*!important;/)
  assert.match(SIDEBAR_PERF_CSS, /\[class\*="_quietBars"\]:not\(\[data-sidebar-animating\]\)\s*\{[^}]*transition:\s*none\s*!important;/)
  assert.match(SIDEBAR_PERF_CSS, /\[data-sidebar-list-area\]\s+\[role="treeitem"\]\s*\{[^}]*content-visibility:\s*auto;/)
  assert.match(SIDEBAR_PERF_CSS, /contain-intrinsic-block-size:\s*auto 32px;/)
  assert.match(SIDEBAR_PERF_CSS, /\[role="treeitem"\]\[class\*="_searchResultRow"\]\s*\{[^}]*contain-intrinsic-block-size:\s*auto 48px;/)
})

test('installSidebarPerfCompat mounts idempotently via ctx.effect and cleans up on dispose', () => {
  const doc = createFakeDocument()
  let cleanup = null
  const fakeCtx = {
    effect(fn) {
      cleanup = fn()
    },
  }

  installSidebarPerfCompat(fakeCtx, doc)
  assert.equal(doc.head.children.length, 1)
  const first = doc.head.children[0]
  assert.equal(first.getAttribute(SIDEBAR_PERF_STYLE_ATTR), '1')
  assert.equal(first.textContent, SIDEBAR_PERF_CSS)

  // Re-mounting replaces stale style rather than duplicating
  installSidebarPerfCompat(fakeCtx, doc)
  assert.equal(doc.head.children.length, 1)
  assert.notEqual(doc.head.children[0], first)

  assert.equal(typeof cleanup, 'function')
  cleanup()
  assert.equal(doc.head.children.length, 0)
})

test('installSidebarPerfCompat is a safe no-op without document', () => {
  const dispose = installSidebarPerfCompat(null, null)
  assert.equal(typeof dispose, 'function')
  assert.doesNotThrow(() => dispose())
})

test('compiled dsh-remote-hosts lib/client.js installs and disposes sidebar perf stylesheet cleanly', () => {
  const code = fs.readFileSync(new URL('../packages/remote-hosts/lib/client.js', import.meta.url), 'utf8')
  const doc = createFakeDocument()
  let loaded
  const sandbox = {
    window: { __ModuleLoader__: { load(entry) { loaded = entry } } },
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

  assert.equal(doc.head.children.length, 1)
  assert.equal(doc.head.children[0].getAttribute(SIDEBAR_PERF_STYLE_ATTR), '1')
  assert.match(doc.head.children[0].textContent, /content-visibility:\s*auto/)
  assert.match(doc.head.children[0].textContent, /\[class\*="_quietBars"\]/)

  for (const d of disposers.reverse()) d()
  assert.equal(doc.head.children.length, 0)
})
