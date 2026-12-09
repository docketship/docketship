import { describe, expect, it } from 'vitest'
import { exportedSymbols } from '../../src/raptor/exports.js'

// reqts/raptor-review.md, `candidate-finder`: the exported names of a TypeScript file, in source order.

describe('exportedSymbols', () => {
  it('lists every declaration form', () => {
    const source = [
      'export function a() {}',
      'export async function b() {}',
      'export const c = 1',
      'export class D {}',
      'export interface E {}',
      'export type F = string',
      'export enum G { X }',
    ].join('\n')
    expect(exportedSymbols(source)).toEqual(['a', 'b', 'c', 'D', 'E', 'F', 'G'])
  })

  it('lists an export list and uses the alias name', () => {
    expect(exportedSymbols('const x = 1\nconst y = 2\nexport { x, y as z }')).toEqual(['x', 'z'])
  })

  it('drops the type keyword from an export list entry', () => {
    expect(exportedSymbols('export { type X, y as z }')).toEqual(['X', 'z'])
  })

  it('names a const enum by its name', () => {
    expect(exportedSymbols('export const enum Color { Red }')).toEqual(['Color'])
  })

  it('skips a default export', () => {
    expect(exportedSymbols('export default function main() {}')).toEqual([])
  })

  it('skips a commented-out export', () => {
    expect(exportedSymbols('// export const fake = 1')).toEqual([])
  })
})
