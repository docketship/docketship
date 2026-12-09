import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { generateAsyncApi } from '../../../packages/contracts/scripts/gen-asyncapi.ts'

describe('asyncapi.yaml', () => {
  it('matches the output of generateAsyncApi byte for byte (run `pnpm --filter @docketship/contracts gen:asyncapi` to refresh)', () => {
    const committed = readFileSync(new URL('../../../packages/contracts/asyncapi.yaml', import.meta.url), 'utf8')
    expect(committed).toBe(generateAsyncApi())
  })
})
