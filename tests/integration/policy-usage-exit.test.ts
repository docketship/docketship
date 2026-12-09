import { describe, expect, it } from 'vitest'
import { runPolicy } from '../../src/cli/commands/policy-cli.js'
import { fakeGitHub } from '../helpers/fakes/github.js'

// docketship#5164: `policy` with no repo exits 1; brief, issue-status, body-template and run exit 2 on the same mistake.
describe('docketship policy usage error', () => {
  it('prints the usage text to stderr and exits 2 when no repo is given', async () => {
    let out = ''
    let err = ''
    const code = await runPolicy([], { out: (t) => (out += t), err: (t) => (err += t), gh: fakeGitHub({}) })
    expect(err).toMatch(/usage/i)
    expect(out).toBe('')
    expect(code).toBe(2)
  })
})
