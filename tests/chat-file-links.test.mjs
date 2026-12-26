// Public change history: docs/PUBLIC-CHANGES.md
import test from 'node:test'
import assert from 'node:assert/strict'
import { parseFileUri, handleChatFileLinkClick, handleChatFileLinkContextMenu } from '../packages/remote-hosts/src/chat-file-links.js'

test('parseFileUri decodes Windows, Chinese, percent-encoded, POSIX, localhost, UNC, and line refs', () => {
  assert.deepEqual(
    parseFileUri('file:///D:/workspace/示例项目/demo-app/src/capture.mjs'),
    { path: 'D:/workspace/示例项目/demo-app/src/capture.mjs' },
  )
  assert.deepEqual(
    parseFileUri('file:///C:/Users/example/Desktop/reports/%E5%B7%A5%E4%BD%9C%E6%B1%87%E6%8A%A5%202026.11.30.pptx'),
    { path: 'C:/Users/example/Desktop/reports/工作汇报 2026.11.30.pptx' },
  )
  assert.deepEqual(
    parseFileUri('file:///D:/workspace/示例项目/README.md#L12-L24'),
    { path: 'D:/workspace/示例项目/README.md', line: 12 },
  )
  assert.deepEqual(
    parseFileUri('file:///D:/workspace/app.ts:42:7'),
    { path: 'D:/workspace/app.ts', line: 42 },
  )
  assert.deepEqual(
    parseFileUri('file:///home/example/repo/src/index.js#L8'),
    { path: '/home/example/repo/src/index.js', line: 8 },
  )
  assert.deepEqual(
    parseFileUri('file://localhost/D:/repo/file.js'),
    { path: 'D:/repo/file.js' },
  )
  assert.deepEqual(
    parseFileUri('file://fileserver/share/docs/spec.md'),
    { path: '//fileserver/share/docs/spec.md' },
  )
  assert.deepEqual(
    parseFileUri('file:///D:/repo/README.md#section-1'),
    { path: 'D:/repo/README.md' },
  )
  assert.deepEqual(
    parseFileUri('file:///D:/repo/README.md#L20-L10'),
    { path: 'D:/repo/README.md' },
  )
})

test('parseFileUri rejects non-file URLs, query strings, control chars, and invalid escapes', () => {
  assert.equal(parseFileUri('https://example.com/a.js'), undefined)
  assert.equal(parseFileUri('http://127.0.0.1:3080/a.js'), undefined)
  assert.equal(parseFileUri('javascript:alert(1)'), undefined)
  assert.equal(parseFileUri('file:///D:/repo/a.js?foo=1'), undefined)
  assert.equal(parseFileUri('file:///D:/repo/%ZZ.js'), undefined)
  assert.equal(parseFileUri('file:///D:/repo/bad%00name.js'), undefined)
  assert.equal(parseFileUri('D:/repo/plain.js'), undefined)
  assert.equal(parseFileUri(''), undefined)
})

test('handleChatFileLinkClick intercepts primary file: clicks inside chat container and respects guards', () => {
  const opened = []
  const openFile = (path, options) => opened.push({ path, options })
  const makeAnchor = href => ({ getAttribute: name => name === 'href' ? href : null })
  const inside = makeAnchor('file:///D:/workspace/示例项目/demo-app/src/capture.mjs#L15')
  const outside = makeAnchor('file:///D:/workspace/other.mjs')
  const httpAnchor = makeAnchor('https://example.com')
  const container = { contains: node => node === inside || node === httpAnchor }

  let prevented = false
  const ok = handleChatFileLinkClick({
    defaultPrevented: false, button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false,
    target: { closest: sel => sel === 'a[href]' ? inside : null },
    preventDefault() { prevented = true },
  }, container, openFile)
  assert.equal(ok, true)
  assert.equal(prevented, true)
  assert.deepEqual(opened, [{ path: 'D:/workspace/示例项目/demo-app/src/capture.mjs', options: { line: 15 } }])

  // Modifier click is ignored
  prevented = false
  assert.equal(handleChatFileLinkClick({
    defaultPrevented: false, button: 0, metaKey: false, ctrlKey: true, shiftKey: false, altKey: false,
    target: { closest: () => inside },
    preventDefault() { prevented = true },
  }, container, openFile), false)
  assert.equal(prevented, false)

  // External HTTP link is ignored
  assert.equal(handleChatFileLinkClick({
    defaultPrevented: false, button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false,
    target: { closest: () => httpAnchor },
    preventDefault() { prevented = true },
  }, container, openFile), false)
  assert.equal(prevented, false)

  // Anchor outside container is ignored
  assert.equal(handleChatFileLinkClick({
    defaultPrevented: false, button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false,
    target: { closest: () => outside },
    preventDefault() { prevented = true },
  }, container, openFile), false)
  assert.equal(opened.length, 1)
})

test('handleChatFileLinkContextMenu opens official file context menu for file: links and ignores http/outside links', () => {
  const opened = []
  const contextMenus = { open(target, point) { opened.push({ target, point }) } }
  const makeAnchor = href => ({
    focused: false,
    getAttribute: name => name === 'href' ? href : null,
    focus() { this.focused = true },
    getBoundingClientRect: () => ({ left: 120, bottom: 240 }),
  })
  const remoteHtml = makeAnchor('file:///home/catcatchcatast/Desktop/project/3506%E7%A0%94%E7%A9%B6/causal_hfsrr_detailed_compare.html#L10')
  const httpAnchor = makeAnchor('https://example.com/report.html')
  const outside = makeAnchor('file:///D:/other.html')
  const container = { contains: node => node === remoteHtml || node === httpAnchor }

  let prevented = false
  let stopped = false
  const ok = handleChatFileLinkContextMenu({
    defaultPrevented: false,
    clientX: 320,
    clientY: 410,
    target: { closest: sel => sel === 'a[href]' ? remoteHtml : null },
    preventDefault() { prevented = true },
    stopPropagation() { stopped = true },
  }, container, {
    sessionId: 'session-abc__ubuntu-dell',
    resolveFilePath: p => p,
    contextMenus,
  })
  assert.equal(ok, true)
  assert.equal(prevented, true)
  assert.equal(stopped, true)
  assert.equal(remoteHtml.focused, true)
  assert.deepEqual(opened, [{
    target: {
      kind: 'file',
      value: {
        sessionId: 'session-abc__ubuntu-dell',
        path: '/home/catcatchcatast/Desktop/project/3506研究/causal_hfsrr_detailed_compare.html',
        line: 10,
      },
    },
    point: { x: 320, y: 410 },
  }])

  // Keyboard context menu (clientX/Y === 0) falls back to anchor bounding rect
  const okKb = handleChatFileLinkContextMenu({
    defaultPrevented: false,
    clientX: 0,
    clientY: 0,
    target: { closest: () => remoteHtml },
    preventDefault() {},
    stopPropagation() {},
  }, container, {
    sessionId: 'session-abc',
    contextMenus,
  })
  assert.equal(okKb, true)
  assert.deepEqual(opened[1].point, { x: 120, y: 240 })

  // HTTP link is left to official MarkdownAnchor handler
  assert.equal(handleChatFileLinkContextMenu({
    defaultPrevented: false,
    clientX: 10,
    clientY: 20,
    target: { closest: () => httpAnchor },
    preventDefault() {},
    stopPropagation() {},
  }, container, { sessionId: 'session-abc', contextMenus }), false)

  // Outside container or missing contextMenus/sessionId is ignored
  assert.equal(handleChatFileLinkContextMenu({
    defaultPrevented: false,
    clientX: 10,
    clientY: 20,
    target: { closest: () => outside },
    preventDefault() {},
    stopPropagation() {},
  }, container, { sessionId: 'session-abc', contextMenus }), false)
  assert.equal(handleChatFileLinkContextMenu({
    defaultPrevented: false,
    clientX: 10,
    clientY: 20,
    target: { closest: () => remoteHtml },
    preventDefault() {},
    stopPropagation() {},
  }, container, { sessionId: '', contextMenus }), false)
  assert.equal(opened.length, 2)
})
