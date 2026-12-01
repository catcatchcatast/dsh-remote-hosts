// Public change history: docs/PUBLIC-CHANGES.md
import test from 'node:test'
import assert from 'node:assert/strict'
import { parseFileUri, handleChatFileLinkClick } from '../packages/remote-hosts/src/chat-file-links.js'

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
