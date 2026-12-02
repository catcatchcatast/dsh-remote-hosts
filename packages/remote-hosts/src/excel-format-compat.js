// Public change history: docs/PUBLIC-CHANGES.md
// CHG-20261130-213500-excel-format-compat-7e4b2c91

const FORMAT_CELL_RE = /function\s+([A-Za-z_$][\w$]*)\(([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*)\)\{\2\.ht===void 0&&\(\2\.ht=typeof \2\.v===?[`'"]number[`'"]\?2:typeof \2\.v===?[`'"]boolean[`'"]\?0:1\),\2\.ct===void 0&&\(\2\.ct=\{fa:\3,t:typeof \2\.v===?[`'"]number[`'"]\?[`'"]n[`'"]:typeof \2\.v===?[`'"]boolean[`'"]\?[`'"]b[`'"]:[`'"]s[`'"]\}\);(?:let|var|const)\s+([A-Za-z_$][\w$]*)=typeof \2\.v===?[`'"]number[`'"]\?([A-Za-z_$][\w$]*)\(\3,\2\.v\):\2\.v;return \2\.m=\4===void 0\?(?:``|""|''):String\(\4\),\2\}/

/**
 * Normalize mixed decimal masks (e.g. `.00####`, `.##`) into an exact fixed-zero
 * decimal mask for `value` so SheetJS/FortuneSheet SSF formats the number accurately
 * without throwing `unsupported format`.
 */
export function normalizeMixedFractionFormat(format, value) {
  if (typeof format !== 'string' || !format || typeof value !== 'number' || !Number.isFinite(value)) {
    return undefined
  }
  const sections = []
  let start = 0
  let inQuote = false
  let inBracket = false
  for (let i = 0; i < format.length; i += 1) {
    const ch = format[i]
    if (inQuote) {
      if (ch === '"') inQuote = false
      continue
    }
    if (inBracket) {
      if (ch === ']') inBracket = false
      continue
    }
    if (ch === '\\' || ch === '_' || ch === '*') {
      i += 1
      continue
    }
    if (ch === '"') { inQuote = true; continue }
    if (ch === '[') { inBracket = true; continue }
    if (ch === ';') {
      sections.push(format.slice(start, i))
      start = i + 1
    }
  }
  sections.push(format.slice(start))

  let changed = false
  const normalizedSections = sections.map(section => {
    let pctCount = 0
    let fracStart = -1
    let fracEnd = -1
    let trailingCommas = 0
    let q = false
    let b = false
    for (let i = 0; i < section.length; i += 1) {
      const ch = section[i]
      if (q) { if (ch === '"') q = false; continue }
      if (b) { if (ch === ']') b = false; continue }
      if (ch === '\\' || ch === '_' || ch === '*') { i += 1; continue }
      if (ch === '"') { q = true; continue }
      if (ch === '[') { b = true; continue }
      if (ch === '%') { pctCount += 1; continue }
      if (ch === '.' && fracStart === -1) {
        let j = i + 1
        while (j < section.length && (section[j] === '0' || section[j] === '#' || section[j] === '?')) j += 1
        if (j > i + 1) {
          fracStart = i
          fracEnd = j
          let k = j
          while (k < section.length && section[k] === ',') {
            trailingCommas += 1
            k += 1
          }
          i = j - 1
        }
      }
    }
    if (fracStart === -1) return section
    const fracMask = section.slice(fracStart + 1, fracEnd)
    if (!fracMask.includes('#') && !fracMask.includes('?')) return section

    let minFrac = 0
    for (let i = 0; i < fracMask.length; i += 1) {
      if (fracMask[i] === '0') minFrac = i + 1
    }
    const maxFrac = fracMask.length
    let scaled = Math.abs(value)
    if (pctCount > 0) scaled *= Math.pow(100, pctCount)
    if (trailingCommas > 0) scaled /= Math.pow(1000, trailingCommas)

    let chosen = minFrac
    if (Number.isFinite(scaled) && scaled < 1e15 && maxFrac <= 20) {
      const fixed = scaled.toFixed(maxFrac)
      const dot = fixed.indexOf('.')
      if (dot !== -1) {
        let end = fixed.length
        while (end > dot + 1 && fixed[end - 1] === '0') end -= 1
        const actualFrac = end - (dot + 1)
        chosen = Math.max(minFrac, Math.min(maxFrac, actualFrac))
      }
    }
    changed = true
    const replacement = chosen > 0 ? '.' + '0'.repeat(chosen) : ''
    return section.slice(0, fracStart) + replacement + section.slice(fracEnd)
  })

  return changed ? normalizedSections.join(';') : undefined
}

/**
 * Format a numeric Excel cell safely:
 * 1. Official SSF format as-is.
 * 2. On error, normalize mixed decimal masks (e.g. `¥#,##0.00####`) and re-run SSF.
 * 3. On any remaining error, fall back to SSF `General` (or `String(value)`).
 */
export function safeFormatExcelNumber(formatNumber, numberFormat, value) {
  try {
    return { text: formatNumber(numberFormat, value), format: numberFormat }
  } catch {}
  const normalized = normalizeMixedFractionFormat(numberFormat, value)
  if (normalized !== undefined) {
    try {
      return { text: formatNumber(normalized, value), format: normalized }
    } catch {}
  }
  try {
    return { text: formatNumber('General', value), format: 'General' }
  } catch {
    return { text: String(value), format: 'General' }
  }
}

function buildWorkerHelperSource() {
  const normSrc = normalizeMixedFractionFormat.toString().replace(/^export\s+/, '')
  const safeSrc = safeFormatExcelNumber.toString().replace(/^export\s+/, '')
  const safeName = safeFormatExcelNumber.name || 'safeFormatExcelNumber'
  return `const __dshExcelSafeFmt__=(()=>{${normSrc};${safeSrc};return ${safeName}})();`
}

/**
 * Patch the official `dsh-excel` Worker bundle so unsupported Excel number formats
 * cannot crash the entire workbook preview.
 */
export function patchExcelWorkerSource(source) {
  if (typeof source !== 'string' || source.includes('__dshExcelSafeFmt__') || !source.includes('unsupported format |')) {
    return source
  }
  const match = FORMAT_CELL_RE.exec(source)
  if (match === null) return source
  const [full, fnName, cellVar, fmtVar, outVar, ssfFn] = match
  const helper = buildWorkerHelperSource()
  const replacement =
    `${helper}` +
    `function ${fnName}(${cellVar},${fmtVar}){` +
      `${cellVar}.ht===void 0&&(${cellVar}.ht=typeof ${cellVar}.v=="number"?2:typeof ${cellVar}.v=="boolean"?0:1);` +
      `let ${outVar}=${cellVar}.v,__dshFa=${fmtVar};` +
      `if(typeof ${cellVar}.v=="number"){` +
        `const __dshRes=__dshExcelSafeFmt__(${ssfFn},${fmtVar},${cellVar}.v);` +
        `${outVar}=__dshRes.text;__dshFa=__dshRes.format` +
      `}` +
      `${cellVar}.ct===void 0&&(${cellVar}.ct={fa:__dshFa,t:typeof ${cellVar}.v=="number"?"n":typeof ${cellVar}.v=="boolean"?"b":"s"});` +
      `return ${cellVar}.m=${outVar}===void 0?"":String(${outVar}),${cellVar}` +
    `}`
  return source.slice(0, match.index) + replacement + source.slice(match.index + full.length)
}

const COMPAT_MARKER = Symbol.for('dsh-remote-hosts.excel-format-compat')
let lastExcelSource
let lastExcelPatched

/**
 * Install a disposable `Blob` Proxy shim so the official `dsh-excel` Worker script
 * receives the safe number-format patch without touching official core files AND
 * without breaking `nativeFile instanceof Blob` (e.g. `response.formData()`).
 */
export function installExcelFormatCompat(ctx, hostGlobal = globalThis) {
  const NativeBlob = hostGlobal?.Blob
  if (typeof NativeBlob !== 'function' || NativeBlob[COMPAT_MARKER]) return
  const ExcelCompatBlob = new Proxy(NativeBlob, {
    get(target, prop, receiver) {
      if (prop === COMPAT_MARKER) return true
      return Reflect.get(target, prop, receiver)
    },
    construct(target, argList, newTarget) {
      const effectiveTarget = newTarget === ExcelCompatBlob ? target : newTarget
      const options = argList[1]
      const type = options && typeof options === 'object' ? options.type : undefined
      if (typeof type === 'string' && type.length >= 15 && (type.charCodeAt(0) === 116 || type.charCodeAt(0) === 84)) {
        const parts = argList[0]
        if (
          /^text\/javascript\b/i.test(type) &&
          Array.isArray(parts) && parts.length === 1 &&
          typeof parts[0] === 'string' &&
          parts[0].length > 50000 &&
          parts[0].includes('unsupported format |')
        ) {
          const patched = parts[0] === lastExcelSource
            ? lastExcelPatched
            : (lastExcelSource = parts[0], lastExcelPatched = patchExcelWorkerSource(parts[0]))
          return Reflect.construct(target, [[patched], options], effectiveTarget)
        }
      }
      return Reflect.construct(target, argList, effectiveTarget)
    },
  })
  const install = () => {
    hostGlobal.Blob = ExcelCompatBlob
    return () => {
      if (hostGlobal.Blob === ExcelCompatBlob) hostGlobal.Blob = NativeBlob
    }
  }
  if (ctx && typeof ctx.effect === 'function') {
    ctx.effect(install, 'remote-hosts: excel number format compatibility')
    return
  }
  return install()
}
