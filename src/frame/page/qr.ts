// FRAME-16 (#1730): a small QR encoder for the frame page: byte mode, error-correction level M, versions 1 to 9 (up to 180 bytes). It
// follows ISO/IEC 18004 (Reed-Solomon over GF(256) with polynomial 0x11D, the eight data masks, the 15-bit format word and the 18-bit
// version word) and is checked by decoding its output with jsQR in tests/unit/frame-qr.test.ts. ES5 style: the frame's Chrome 44 runs it.

/** Per version 1..9 at level M: `[EC codewords per block, blocks of the short size, short block data codewords, blocks of the long size, long block data codewords]`. */
var BLOCKS_M: number[][] = [
  [10, 1, 16, 0, 0],
  [16, 1, 28, 0, 0],
  [26, 1, 44, 0, 0],
  [18, 2, 32, 0, 0],
  [24, 2, 43, 0, 0],
  [16, 4, 27, 0, 0],
  [18, 4, 31, 0, 0],
  [22, 2, 38, 2, 39],
  [22, 3, 36, 2, 37],
]
/** Alignment pattern centre coordinates per version 1..9. */
var ALIGNMENT: number[][] = [[], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46]]
/** Remainder bits appended after the last codeword, per version 1..9. */
var REMAINDER_BITS = [0, 7, 7, 7, 7, 7, 0, 0, 0]
var MAX_VERSION = 9

function mul(a: number, b: number): number {
  var z = 0
  for (var i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d)
    z ^= ((b >>> i) & 1) * a
  }
  return z
}

function rsDivisor(degree: number): number[] {
  var result: number[] = []
  for (var i = 0; i < degree; i++) result.push(0)
  result[degree - 1] = 1
  var root = 1
  for (var r = 0; r < degree; r++) {
    for (var j = 0; j < degree; j++) {
      result[j] = mul(result[j] as number, root)
      if (j + 1 < degree) result[j] = (result[j] as number) ^ (result[j + 1] as number)
    }
    root = mul(root, 2)
  }
  return result
}

function rsRemainder(data: number[], divisor: number[]): number[] {
  var result: number[] = []
  for (var i = 0; i < divisor.length; i++) result.push(0)
  for (var d = 0; d < data.length; d++) {
    var factor = (data[d] as number) ^ (result.shift() as number)
    result.push(0)
    for (var k = 0; k < divisor.length; k++) result[k] = (result[k] as number) ^ mul(divisor[k] as number, factor)
  }
  return result
}

function utf8Bytes(text: string): number[] {
  var bytes: number[] = []
  for (var i = 0; i < text.length; i++) {
    var c = text.charCodeAt(i)
    if (c < 0x80) bytes.push(c)
    else if (c < 0x800) bytes.push(0xc0 | (c >> 6), 0x80 | (c & 63))
    else bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63))
  }
  return bytes
}

function dataCodewordsOf(version: number): number {
  var b = BLOCKS_M[version - 1] as number[]
  return (b[1] as number) * (b[2] as number) + (b[3] as number) * (b[4] as number)
}

/** The data codewords for `bytes` at `version`: mode, count, bytes, terminator, then 0xEC 0x11 padding. */
function dataCodewords(bytes: number[], version: number): number[] {
  var bits: number[] = []
  var put = (value: number, count: number): void => {
    for (var i = count - 1; i >= 0; i--) bits.push((value >>> i) & 1)
  }
  put(4, 4)
  put(bytes.length, 8)
  for (var i = 0; i < bytes.length; i++) put(bytes[i] as number, 8)
  var capacity = dataCodewordsOf(version) * 8
  put(0, Math.min(4, capacity - bits.length))
  while (bits.length % 8 !== 0) bits.push(0)
  var words: number[] = []
  for (var w = 0; w < bits.length; w += 8) {
    var word = 0
    for (var k = 0; k < 8; k++) word = (word << 1) | (bits[w + k] as number)
    words.push(word)
  }
  for (var pad = 0xec; words.length < capacity / 8; pad ^= 0xec ^ 0x11) words.push(pad)
  return words
}

/** Splits into blocks, appends each block's Reed-Solomon codewords, and interleaves. */
function interleaved(data: number[], version: number): number[] {
  var spec = BLOCKS_M[version - 1] as number[]
  var ecLen = spec[0] as number
  var divisor = rsDivisor(ecLen)
  var blocks: number[][] = []
  var ecs: number[][] = []
  var at = 0
  for (var group = 0; group < 2; group++) {
    var count = spec[1 + group * 2] as number
    var size = spec[2 + group * 2] as number
    for (var n = 0; n < count; n++) {
      var block = data.slice(at, at + size)
      at += size
      blocks.push(block)
      ecs.push(rsRemainder(block, divisor))
    }
  }
  var out: number[] = []
  var longest = (spec[3] as number) > 0 ? (spec[4] as number) : (spec[2] as number)
  for (var col = 0; col < longest; col++) for (var b = 0; b < blocks.length; b++) if (col < (blocks[b] as number[]).length) out.push((blocks[b] as number[])[col] as number)
  for (var e = 0; e < ecLen; e++) for (var c = 0; c < ecs.length; c++) out.push((ecs[c] as number[])[e] as number)
  return out
}

var bitOf = (value: number, i: number): boolean => ((value >>> i) & 1) !== 0

/** The QR code for `text` as rows of dark (true) modules, without a quiet zone. Throws when the text needs more than version 9. */
export function qrMatrix(text: string): boolean[][] {
  var bytes = utf8Bytes(text)
  var version = 0
  for (var v = 1; v <= MAX_VERSION; v++) {
    if (4 + 8 + bytes.length * 8 <= dataCodewordsOf(v) * 8) {
      version = v
      break
    }
  }
  if (version === 0) throw new Error('qr: text too long for version ' + MAX_VERSION + ' (' + bytes.length + ' bytes)')
  var size = 17 + 4 * version
  var dark: boolean[][] = []
  var fixed: boolean[][] = []
  for (var y = 0; y < size; y++) {
    dark.push([])
    fixed.push([])
    for (var x = 0; x < size; x++) {
      ;(dark[y] as boolean[]).push(false)
      ;(fixed[y] as boolean[]).push(false)
    }
  }
  var setFunction = (px: number, py: number, value: boolean): void => {
    ;(dark[py] as boolean[])[px] = value
    ;(fixed[py] as boolean[])[px] = true
  }
  var darkAt = (px: number, py: number): boolean => (dark[py] as boolean[])[px] === true

  for (var i = 0; i < size; i++) {
    setFunction(6, i, i % 2 === 0)
    setFunction(i, 6, i % 2 === 0)
  }
  var finder = (cx: number, cy: number): void => {
    for (var dy = -4; dy <= 4; dy++) {
      for (var dx = -4; dx <= 4; dx++) {
        var dist = Math.max(Math.abs(dx), Math.abs(dy))
        var px = cx + dx
        var py = cy + dy
        if (px >= 0 && px < size && py >= 0 && py < size) setFunction(px, py, dist !== 2 && dist !== 4)
      }
    }
  }
  finder(3, 3)
  finder(size - 4, 3)
  finder(3, size - 4)
  var centres = ALIGNMENT[version - 1] as number[]
  for (var a = 0; a < centres.length; a++) {
    for (var b = 0; b < centres.length; b++) {
      if ((a === 0 && b === 0) || (a === 0 && b === centres.length - 1) || (a === centres.length - 1 && b === 0)) continue
      for (var ay = -2; ay <= 2; ay++) for (var ax = -2; ax <= 2; ax++) setFunction((centres[a] as number) + ax, (centres[b] as number) + ay, Math.max(Math.abs(ax), Math.abs(ay)) !== 1)
    }
  }

  var drawFormat = (mask: number): void => {
    // Level M is 00 in the format word's two level bits.
    var word = 0 << 3 | mask
    var rem = word
    for (var k = 0; k < 10; k++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537)
    var bits = ((word << 10) | rem) ^ 0x5412
    for (var n = 0; n <= 5; n++) setFunction(8, n, bitOf(bits, n))
    setFunction(8, 7, bitOf(bits, 6))
    setFunction(8, 8, bitOf(bits, 7))
    setFunction(7, 8, bitOf(bits, 8))
    for (var m = 9; m < 15; m++) setFunction(14 - m, 8, bitOf(bits, m))
    for (var p = 0; p < 8; p++) setFunction(size - 1 - p, 8, bitOf(bits, p))
    for (var q = 8; q < 15; q++) setFunction(8, size - 15 + q, bitOf(bits, q))
    setFunction(8, size - 8, true)
  }
  drawFormat(0)
  if (version >= 7) {
    var vrem = version
    for (var vk = 0; vk < 12; vk++) vrem = (vrem << 1) ^ ((vrem >>> 11) * 0x1f25)
    var vbits = (version << 12) | vrem
    for (var vi = 0; vi < 18; vi++) {
      var va = size - 11 + (vi % 3)
      var vb = Math.floor(vi / 3)
      setFunction(va, vb, bitOf(vbits, vi))
      setFunction(vb, va, bitOf(vbits, vi))
    }
  }

  var codewords = interleaved(dataCodewords(bytes, version), version)
  var total = codewords.length * 8 + (REMAINDER_BITS[version - 1] as number)
  var bitIndex = 0
  for (var right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    for (var vert = 0; vert < size; vert++) {
      for (var j = 0; j < 2; j++) {
        var px = right - j
        var upward = ((right + 1) & 2) === 0
        var py = upward ? size - 1 - vert : vert
        if (!(fixed[py] as boolean[])[px] && bitIndex < total) {
          ;(dark[py] as boolean[])[px] = bitIndex < codewords.length * 8 && bitOf(codewords[bitIndex >>> 3] as number, 7 - (bitIndex & 7))
          bitIndex++
        }
      }
    }
  }

  var applyMask = (mask: number): void => {
    for (var my = 0; my < size; my++) {
      for (var mx = 0; mx < size; mx++) {
        var invert: boolean
        switch (mask) {
          case 0: invert = (mx + my) % 2 === 0; break
          case 1: invert = my % 2 === 0; break
          case 2: invert = mx % 3 === 0; break
          case 3: invert = (mx + my) % 3 === 0; break
          case 4: invert = (Math.floor(mx / 3) + Math.floor(my / 2)) % 2 === 0; break
          case 5: invert = ((mx * my) % 2) + ((mx * my) % 3) === 0; break
          case 6: invert = ((((mx * my) % 2) + ((mx * my) % 3)) % 2) === 0; break
          default: invert = ((((mx + my) % 2) + ((mx * my) % 3)) % 2) === 0
        }
        if (!(fixed[my] as boolean[])[mx] && invert) (dark[my] as boolean[])[mx] = !darkAt(mx, my)
      }
    }
  }

  var penalty = (): number => {
    var score = 0
    var line = (get: (i: number) => boolean): void => {
      var run = 1
      for (var i = 1; i < size; i++) {
        if (get(i) === get(i - 1)) {
          run++
          if (run === 5) score += 3
          else if (run > 5) score++
        } else run = 1
      }
      // Finder-like 1:1:3:1:1 with four light modules on a side; outside the symbol counts as light.
      for (var s = 0; s + 7 <= size; s++) {
        if (get(s) && !get(s + 1) && get(s + 2) && get(s + 3) && get(s + 4) && !get(s + 5) && get(s + 6)) {
          var lightBefore = true
          var lightAfter = true
          for (var k = 1; k <= 4; k++) {
            if (s - k >= 0 && get(s - k)) lightBefore = false
            if (s + 6 + k < size && get(s + 6 + k)) lightAfter = false
          }
          if (lightBefore || lightAfter) score += 40
        }
      }
    }
    for (var r = 0; r < size; r++) {
      line((i) => darkAt(i, r))
      line((i) => darkAt(r, i))
    }
    var darkCount = 0
    for (var y2 = 0; y2 < size; y2++) {
      for (var x2 = 0; x2 < size; x2++) {
        if (darkAt(x2, y2)) darkCount++
        if (x2 + 1 < size && y2 + 1 < size && darkAt(x2, y2) === darkAt(x2 + 1, y2) && darkAt(x2, y2) === darkAt(x2, y2 + 1) && darkAt(x2, y2) === darkAt(x2 + 1, y2 + 1)) score += 3
      }
    }
    var percent = (darkCount * 100) / (size * size)
    score += Math.floor(Math.abs(percent - 50) / 5) * 10
    return score
  }

  var best = 0
  var bestScore = Infinity
  for (var mask = 0; mask < 8; mask++) {
    applyMask(mask)
    drawFormat(mask)
    var score = penalty()
    if (score < bestScore) {
      best = mask
      bestScore = score
    }
    applyMask(mask)
  }
  applyMask(best)
  drawFormat(best)
  return dark
}
