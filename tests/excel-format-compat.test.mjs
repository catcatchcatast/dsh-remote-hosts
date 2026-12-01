import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import crypto from 'node:crypto'
import {
  normalizeMixedFractionFormat,
  safeFormatExcelNumber,
  patchExcelWorkerSource,
  installExcelFormatCompat,
} from '../packages/remote-hosts/src/excel-format-compat.js'

test('normalizeMixedFractionFormat adapts mixed 0/# decimal masks to exact needed digits', () => {
  assert.equal(normalizeMixedFractionFormat('¥#,##0.00####', 769), '¥#,##0.00')
  assert.equal(normalizeMixedFractionFormat('¥#,##0.00####', 76.9), '¥#,##0.00')
  assert.equal(normalizeMixedFractionFormat('¥#,##0.00####', 1234.5), '¥#,##0.00')
  assert.equal(normalizeMixedFractionFormat('¥#,##0.00####', 3.26), '¥#,##0.00')
  assert.equal(normalizeMixedFractionFormat('¥#,##0.00####', 0.4083), '¥#,##0.0000')
  assert.equal(normalizeMixedFractionFormat('¥#,##0.00####', 0.318144), '¥#,##0.000000')
  assert.equal(normalizeMixedFractionFormat('¥#,##0.00####', 0.1299999), '¥#,##0.00')
  assert.equal(normalizeMixedFractionFormat('#,##0.##', 1234), '#,##0')
  assert.equal(normalizeMixedFractionFormat('#,##0.##', 1234.5), '#,##0.0')
  assert.equal(normalizeMixedFractionFormat('0.00##%', 0.12345), '0.000%')
  assert.equal(normalizeMixedFractionFormat('¥#,##0.00####;(¥#,##0.00####);"-"', -0.4083), '¥#,##0.0000;(¥#,##0.0000);"-"')
  assert.equal(normalizeMixedFractionFormat('"$ "#,##0.00###', 12.345), '"$ "#,##0.000')
  assert.equal(normalizeMixedFractionFormat('¥#,##0.00', 76.9), undefined)
  assert.equal(normalizeMixedFractionFormat('General', 76.9), undefined)
})

test('safeFormatExcelNumber preserves native SSF, normalizes mixed decimals, and falls back to General', () => {
  const mockSsf = (fmt, val) => {
    if (fmt === 'General') return String(val)
    if (fmt === '¥#,##0.00') return `¥${val.toFixed(2)}`
    if (fmt === '¥#,##0.0000') return `¥${val.toFixed(4)}`
    throw new Error(`unsupported format |${fmt}|`)
  }
  assert.deepEqual(safeFormatExcelNumber(mockSsf, '¥#,##0.00', 76.9), { text: '¥76.90', format: '¥#,##0.00' })
  assert.deepEqual(safeFormatExcelNumber(mockSsf, '¥#,##0.00####', 76.9), { text: '¥76.90', format: '¥#,##0.00' })
  assert.deepEqual(safeFormatExcelNumber(mockSsf, '¥#,##0.00####', 0.4083), { text: '¥0.4083', format: '¥#,##0.0000' })
  assert.deepEqual(safeFormatExcelNumber(mockSsf, '[ExoticCustom]???', 42.5), { text: '42.5', format: 'General' })
  assert.deepEqual(
    safeFormatExcelNumber(() => { throw new Error('boom') }, 'bad', 12.34),
    { text: '12.34', format: 'General' },
  )
})

test('patchExcelWorkerSource patches formatCell idempotently and ignores unrelated sources', () => {
  assert.equal(patchExcelWorkerSource('console.log(1)'), 'console.log(1)')
  const sample =
    '/* unsupported format | */' +
    'function xr(e,t){e.ht===void 0&&(e.ht=typeof e.v==`number`?2:typeof e.v==`boolean`?0:1),e.ct===void 0&&(e.ct={fa:t,t:typeof e.v==`number`?`n`:typeof e.v==`boolean`?`b`:`s`});let n=typeof e.v==`number`?mr(t,e.v):e.v;return e.m=n===void 0?``:String(n),e}'
  const patched = patchExcelWorkerSource(sample)
  assert.notEqual(patched, sample)
  assert.ok(patched.includes('__dshExcelSafeFmt__'))
  assert.equal(patchExcelWorkerSource(patched), patched)
})

test('installExcelFormatCompat wraps Blob only for dsh-excel worker scripts and restores on dispose', async () => {
  const fakeGlobal = { Blob: globalThis.Blob }
  const disposers = []
  const ctx = { effect(fn) { disposers.push(fn()) } }
  installExcelFormatCompat(ctx, fakeGlobal)
  assert.notEqual(fakeGlobal.Blob, globalThis.Blob)

  // Normal blobs and native File / Response.formData() parts MUST preserve instanceof Blob
  const nativeBlob = new globalThis.Blob(['raw'], { type: 'application/octet-stream' })
  assert.ok(nativeBlob instanceof fakeGlobal.Blob)
  if (typeof globalThis.File === 'function') {
    const nativeFile = new globalThis.File(['docx-bytes'], 'spec.docx', { type: 'application/octet-stream' })
    assert.ok(nativeFile instanceof fakeGlobal.Blob)
  }
  if (typeof globalThis.FormData === 'function' && typeof globalThis.Response === 'function') {
    const fd = new globalThis.FormData()
    fd.append('metadata', JSON.stringify({ ok: true }))
    fd.append('part0', new globalThis.Blob(['binary-payload'], { type: 'application/octet-stream' }), 'part0')
    const parsed = await new globalThis.Response(fd).formData()
    assert.ok(parsed.get('part0') instanceof fakeGlobal.Blob)
  }

  const plain = new fakeGlobal.Blob(['hello'], { type: 'text/plain' })
  assert.ok(plain instanceof globalThis.Blob)
  assert.ok(plain instanceof fakeGlobal.Blob)
  assert.equal(await plain.text(), 'hello')
  const empty = new fakeGlobal.Blob()
  assert.equal(empty.size, 0)

  // Large JS blob matching worker signature gets patched
  const filler = ' '.repeat(60000)
  const workerSrc =
    filler +
    '/* unsupported format | */' +
    'function xr(e,t){e.ht===void 0&&(e.ht=typeof e.v==`number`?2:typeof e.v==`boolean`?0:1),e.ct===void 0&&(e.ct={fa:t,t:typeof e.v==`number`?`n`:typeof e.v==`boolean`?`b`:`s`});let n=typeof e.v==`number`?mr(t,e.v):e.v;return e.m=n===void 0?``:String(n),e}'
  const patchedBlob = new fakeGlobal.Blob([workerSrc], { type: 'text/javascript' })
  assert.ok(patchedBlob instanceof globalThis.Blob)
  const patchedText = await patchedBlob.text()
  assert.ok(patchedText.includes('__dshExcelSafeFmt__'))

  // Dispose cleanly restores native Blob
  disposers.forEach(fn => fn())
  assert.equal(fakeGlobal.Blob, globalThis.Blob)
})

function readOfficialExcelBundle(asarPath) {
  const rel = 'dsh/node_modules/@deepseek-ai/dsh-client-ui-sidebar-documentpreview/lib/client.excel.js'
  if (process.versions?.electron) {
    return fs.readFileSync(`${asarPath}/${rel}`, 'utf8')
  }
  const fd = fs.openSync(asarPath, 'r')
  const sizeBuf = Buffer.alloc(16)
  fs.readSync(fd, sizeBuf, 0, 16, 0)
  const jsonSize = sizeBuf.readUInt32LE(12)
  const jsonBuf = Buffer.alloc(jsonSize)
  fs.readSync(fd, jsonBuf, 0, jsonSize, 16)
  const header = JSON.parse(jsonBuf.toString('utf8'))
  const baseOffset = 8 + sizeBuf.readUInt32LE(4)
  let node = header
  for (const part of rel.split('/')) node = node.files[part]
  const buf = Buffer.alloc(node.size)
  fs.readSync(fd, buf, 0, node.size, baseOffset + Number(node.offset))
  fs.closeSync(fd)
  return buf.toString('utf8')
}

test('end-to-end: patched official Excel Worker parses sample xlsx when env paths are supplied', async (t) => {
  const asarPath = process.env.DSH_TEST_APP_ASAR
  const xlsxPath = process.env.DSH_TEST_EXCEL_SAMPLE
  if (!asarPath || !xlsxPath || !fs.existsSync(asarPath) || !fs.existsSync(xlsxPath)) {
    t.skip('Set DSH_TEST_APP_ASAR and DSH_TEST_EXCEL_SAMPLE to run optional local workbook verification')
    return
  }
  const excelBundle = readOfficialExcelBundle(asarPath)
  const marker = 'var _dsh_excel_worker_source_default='
  const start = excelBundle.indexOf(marker)
  assert.ok(start >= 0)
  const rest = excelBundle.slice(start + marker.length)
  const quote = rest[0]
  let i = 1
  while (i < rest.length) {
    if (rest[i] === '\\') { i += 2; continue }
    if (rest[i] === quote) break
    i += 1
  }
  const workerSource = vm.runInNewContext(rest.slice(0, i + 1))
  const patchedSource = patchExcelWorkerSource(workerSource)
  assert.notEqual(patchedSource, workerSource)

  const xlsxBytes = fs.readFileSync(xlsxPath)
  const u8 = new Uint8Array(xlsxBytes.buffer.slice(xlsxBytes.byteOffset, xlsxBytes.byteOffset + xlsxBytes.byteLength))

  const channels = []
  class TrackedMessageChannel extends MessageChannel {
    constructor() {
      super()
      channels.push(this)
    }
  }
  const result = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('worker timeout')), 10000)
    const sandbox = {
      console, TextDecoder, TextEncoder,
      Uint8Array, Int8Array, Uint16Array, Int16Array, Uint32Array, Int32Array, Float32Array, Float64Array, ArrayBuffer, DataView,
      Set, Map, WeakMap, WeakSet, Promise, Symbol, Reflect, Proxy, RegExp, Date, Error, TypeError, RangeError, Math, JSON, Number, String, Boolean, Array, Object,
      setTimeout, clearTimeout, queueMicrotask, structuredClone, URL, Blob, atob, btoa,
      MessageChannel: TrackedMessageChannel, crypto: crypto.webcrypto, importScripts: () => {}, addEventListener: () => {}, removeEventListener: () => {},
      postMessage(msg) {
        if (!msg || typeof msg !== 'object' || !('ok' in msg)) return
        clearTimeout(timer)
        for (const ch of channels) { ch.port1.close(); ch.port2.close() }
        resolve(msg)
      },
    }
    sandbox.globalThis = sandbox
    sandbox.self = sandbox
    vm.runInNewContext(patchedSource, sandbox)
    sandbox.onmessage({ data: { bytes: u8, format: 'xlsx', limits: { maxBytes: 25 * 1024 * 1024, maxCells: 500000, timeoutMs: 30000 } } })
  })

  assert.equal(result.ok, true)
  assert.ok(result.value.sheets.length >= 1)
  assert.equal(result.value.missingResults, 0)
})
