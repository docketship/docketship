// FRAME-16 (#1730): the frame page's own QR encoder, decoded back with jsQR (a reference decoder) at several lengths, so every
// version the encoder can pick (1 to 9, ECC M) has a round trip behind it.
import jsqrModule from 'jsqr'
import { describe, expect, it } from 'vitest'
import { qrMatrix } from '../../src/frame/page/qr.js'

// jsqr's typings read as the module object under tsc, while Node's interop hands vitest the function itself.
const jsQR = ((jsqrModule as unknown as { default?: typeof jsqrModule.default }).default ?? jsqrModule) as typeof jsqrModule.default
const QUIET = 4
const SCALE = 4

/** Draws the matrix as an RGBA bitmap with a 4-module quiet zone, the way a phone camera sees a printed code. */
function decode(matrix: boolean[][]): string | null {
  const side = (matrix.length + 2 * QUIET) * SCALE
  const data = new Uint8ClampedArray(side * side * 4).fill(255)
  for (let y = 0; y < matrix.length; y++) {
    for (let x = 0; x < matrix.length; x++) {
      if (matrix[y]?.[x] !== true) continue
      for (let dy = 0; dy < SCALE; dy++) {
        for (let dx = 0; dx < SCALE; dx++) {
          const at = ((((y + QUIET) * SCALE + dy) * side) + (x + QUIET) * SCALE + dx) * 4
          data[at] = data[at + 1] = data[at + 2] = 0
        }
      }
    }
  }
  return jsQR(data, side, side)?.data ?? null
}

describe('qrMatrix', () => {
  it('decodes a GitHub issue URL back to the same URL', () => {
    const url = 'https://github.com/docketship/docketship/issues/1512'
    expect(decode(qrMatrix(url))).toBe(url)
  })

  it.each([1, 14, 30, 60, 90, 120, 170])('round-trips %i characters (versions 1 to 9)', (length) => {
    const text = Array.from({ length }, (_, i) => String.fromCharCode(97 + ((i * 7) % 26))).join('')
    expect(decode(qrMatrix(text))).toBe(text)
  })

  it('returns a square matrix of 17 + 4 x version modules', () => {
    const matrix = qrMatrix('x')
    expect(matrix).toHaveLength(21)
    for (const row of matrix) expect(row).toHaveLength(21)
  })

  it('throws on text longer than version 9 holds', () => {
    expect(() => qrMatrix('x'.repeat(200))).toThrow(/too long/)
  })
})
