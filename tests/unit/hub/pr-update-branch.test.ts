import { describe, expect, it } from 'vitest'
import { prUpdateWith } from '../../../packages/hub/src/pr-update-branch.ts'

// docketship#3844: the update goes through the hub's gh runner with the head sha the hub read.
describe('prUpdateWith', () => {
  it('puts update-branch with expected_head_sha', async () => {
    const calls: string[][] = []
    await prUpdateWith({ run: async (args) => (calls.push([...args]), { stdout: '', stderr: '' }) }).updateBranch('o/r', 7, 'abc123')
    expect(calls).toEqual([['api', '-X', 'PUT', 'repos/o/r/pulls/7/update-branch', '-f', 'expected_head_sha=abc123']])
  })
})
