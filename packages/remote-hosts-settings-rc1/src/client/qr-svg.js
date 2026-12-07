// Public change history: docs/PUBLIC-CHANGES.md
// Minimal ISO/IEC 18004 QR Code encoder (Byte mode, ECC Level L, Versions 1-10) -> SVG path.

const GF_EXP = new Uint8Array(512)
const GF_LOG = new Uint8Array(256)
{
  let x = 1
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x
    GF_LOG[x] = i
    x <<= 1
    if (x & 0x100) x ^= 0x11d
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255]
}

function gfMul(a, b) {
  return a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]]
}

function rsGenerator(degree) {
  let poly = [1]
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0)
    const factor = GF_EXP[i]
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j]
      next[j + 1] ^= gfMul(poly[j], factor)
    }
    poly = next
  }
  return poly
}

function rsRemainder(data, ecCount) {
  const gen = rsGenerator(ecCount)
  const rem = new Uint8Array(ecCount)
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0]
    rem.copyWithin(0, 1)
    rem[ecCount - 1] = 0
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j++) {
        rem[j] ^= gfMul(gen[j + 1], factor)
      }
    }
  }
  return rem
}

// Version 1..10 tables for ECC Level L: [ecPerBlock, [[numBlocks, dataCwPerBlock], ...], alignmentCenters]
const VERSION_SPEC = [
  null,
  [7,  [[1, 19]],           []],
  [10, [[1, 34]],           [6, 18]],
  [15, [[1, 55]],           [6, 22]],
  [20, [[1, 80]],           [6, 26]],
  [26, [[1, 108]],          [6, 30]],
  [18, [[2, 68]],           [6, 34]],
  [20, [[2, 78]],           [6, 22, 38]],
  [24, [[2, 97]],           [6, 24, 42]],
  [30, [[2, 116]],          [6, 26, 46]],
  [18, [[2, 68], [2, 69]],  [6, 28, 50]],
]

function pickVersion(byteLen) {
  for (let v = 1; v < VERSION_SPEC.length; v++) {
    const groups = VERSION_SPEC[v][1]
    const dataCap = groups.reduce((acc, [n, cw]) => acc + n * cw, 0)
    const headerBits = 4 + (v >= 10 ? 16 : 8)
    if (headerBits + byteLen * 8 <= dataCap * 8) return v
  }
  throw new Error('QR_PAYLOAD_TOO_LONG')
}

function encodeCodewords(bytes, version) {
  const [ecPerBlock, groups] = VERSION_SPEC[version]
  const totalData = groups.reduce((acc, [n, cw]) => acc + n * cw, 0)
  const bits = []
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1)
  }
  pushBits(0b0100, 4) // Byte mode
  pushBits(bytes.length, version >= 10 ? 16 : 8)
  for (const b of bytes) pushBits(b, 8)
  const maxBits = totalData * 8
  for (let i = 0; i < 4 && bits.length < maxBits; i++) bits.push(0)
  while (bits.length % 8 !== 0) bits.push(0)
  const pad = [0xec, 0x11]
  for (let i = 0; bits.length < maxBits; i++) pushBits(pad[i & 1], 8)

  const dataBytes = new Uint8Array(totalData)
  for (let i = 0; i < totalData; i++) {
    let b = 0
    for (let k = 0; k < 8; k++) b = (b << 1) | bits[i * 8 + k]
    dataBytes[i] = b
  }

  const dataBlocks = []
  const ecBlocks = []
  let offset = 0
  for (const [count, cw] of groups) {
    for (let i = 0; i < count; i++) {
      const slice = dataBytes.subarray(offset, offset + cw)
      offset += cw
      dataBlocks.push(slice)
      ecBlocks.push(rsRemainder(slice, ecPerBlock))
    }
  }

  const out = []
  const maxDataLen = Math.max(...dataBlocks.map(b => b.length))
  for (let i = 0; i < maxDataLen; i++) {
    for (const blk of dataBlocks) if (i < blk.length) out.push(blk[i])
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (const blk of ecBlocks) out.push(blk[i])
  }
  return out
}

function formatBitsL(mask) {
  const data = (0b01 << 3) | mask // ECC L = 01
  let rem = data << 10
  for (let i = 14; i >= 10; i--) {
    if ((rem >>> i) & 1) rem ^= 0x537 << (i - 10)
  }
  return ((data << 10) | rem) ^ 0x5412
}

function versionBits(version) {
  let rem = version << 12
  for (let i = 17; i >= 12; i--) {
    if ((rem >>> i) & 1) rem ^= 0x1f25 << (i - 12)
  }
  return (version << 12) | rem
}

function buildMatrix(codewords, version, mask) {
  const size = version * 4 + 17
  const mod = Array.from({ length: size }, () => new Uint8Array(size))
  const fn = Array.from({ length: size }, () => new Uint8Array(size))
  const setFn = (r, c, v) => {
    if (r >= 0 && r < size && c >= 0 && c < size) {
      mod[r][c] = v ? 1 : 0
      fn[r][c] = 1
    }
  }

  // Finder patterns + separators
  for (const [fr, fc] of [[0, 0], [0, size - 7], [size - 7, 0]]) {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const inFinder = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6
        const dark = inFinder && (
          dr === 0 || dr === 6 || dc === 0 || dc === 6 ||
          (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4)
        )
        setFn(fr + dr, fc + dc, dark)
      }
    }
  }

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setFn(6, i, (i & 1) === 0)
    setFn(i, 6, (i & 1) === 0)
  }

  // Alignment patterns (skip only the 3 corners occupied by finder patterns)
  const centers = VERSION_SPEC[version][2]
  for (const r of centers) {
    for (const c of centers) {
      const overlapsFinder = (r <= 8 && c <= 8) || (r <= 8 && c >= size - 9) || (r >= size - 9 && c <= 8)
      if (overlapsFinder) continue
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1
          setFn(r + dr, c + dc, dark)
        }
      }
    }
  }

  // Dark module & reserve format/version areas
  setFn(size - 8, 8, 1)
  const fmt = formatBitsL(mask)
  const fmtBit = i => (fmt >>> i) & 1
  for (let i = 0; i <= 5; i++) setFn(8, i, fmtBit(14 - i))
  setFn(8, 7, fmtBit(8))
  setFn(8, 8, fmtBit(7))
  setFn(7, 8, fmtBit(6))
  for (let i = 0; i <= 5; i++) setFn(5 - i, 8, fmtBit(5 - i))
  for (let i = 0; i <= 7; i++) setFn(8, size - 1 - i, fmtBit(i))
  for (let i = 0; i <= 6; i++) setFn(size - 1 - i, 8, fmtBit(14 - i))

  if (version >= 7) {
    const vb = versionBits(version)
    for (let i = 0; i < 18; i++) {
      const bit = (vb >>> i) & 1
      const a = Math.floor(i / 3)
      const b = size - 11 + (i % 3)
      setFn(a, b, bit)
      setFn(b, a, bit)
    }
  }

  // Place data bits in zigzag
  const maskFn = [
    (r, c) => ((r + c) & 1) === 0,
    (r) => (r & 1) === 0,
    (_, c) => c % 3 === 0,
    (r, c) => (r + c) % 3 === 0,
    (r, c) => (((r >> 1) + Math.floor(c / 3)) & 1) === 0,
    (r, c) => ((r * c) & 1) + ((r * c) % 3) === 0,
    (r, c) => ((((r * c) & 1) + ((r * c) % 3)) & 1) === 0,
    (r, c) => ((((r + c) & 1) + ((r * c) % 3)) & 1) === 0,
  ][mask]

  let bitIdx = 0
  const totalBits = codewords.length * 8
  let upward = true
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step
      for (let dx = 0; dx < 2; dx++) {
        const c = right - dx
        if (fn[r][c]) continue
        const bit = bitIdx < totalBits ? (codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1 : 0
        bitIdx++
        mod[r][c] = bit ^ (maskFn(r, c) ? 1 : 0)
      }
    }
    upward = !upward
  }
  return mod
}

function penaltyScore(mod) {
  const n = mod.length
  let score = 0
  let dark = 0
  for (let r = 0; r < n; r++) {
    let runH = 1, runV = 1
    for (let c = 0; c < n; c++) {
      if (mod[r][c]) dark++
      if (c > 0) {
        if (mod[r][c] === mod[r][c - 1]) runH++
        else { if (runH >= 5) score += runH - 2; runH = 1 }
        if (mod[c][r] === mod[c - 1][r]) runV++
        else { if (runV >= 5) score += runV - 2; runV = 1 }
      }
      if (r < n - 1 && c < n - 1) {
        const v = mod[r][c]
        if (v === mod[r][c + 1] && v === mod[r + 1][c] && v === mod[r + 1][c + 1]) score += 3
      }
    }
    if (runH >= 5) score += runH - 2
    if (runV >= 5) score += runV - 2
  }
  const ratio = Math.abs(Math.floor((dark * 100) / (n * n)) - 50)
  score += Math.floor(ratio / 5) * 10
  return score
}

export function encodeQrMatrix(text) {
  const bytes = new TextEncoder().encode(String(text))
  const version = pickVersion(bytes.length)
  const codewords = encodeCodewords(bytes, version)
  let best = null
  let bestScore = Infinity
  for (let mask = 0; mask < 8; mask++) {
    const m = buildMatrix(codewords, version, mask)
    const s = penaltyScore(m)
    if (s < bestScore) { bestScore = s; best = m }
  }
  return best
}

export function qrSvgPath(text, quietZone = 4) {
  const matrix = encodeQrMatrix(text)
  const n = matrix.length
  const parts = []
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (matrix[r][c]) parts.push(`M${c + quietZone},${r + quietZone}h1v1h-1z`)
    }
  }
  return { size: n + quietZone * 2, modules: n, path: parts.join('') }
}
