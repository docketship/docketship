import { describe, expect, it } from 'vitest'
import { resolvePublicGuard } from '../../src/cli/commands/story-file-cli.js'

const gh = (answer: string | Error) => ({
  run: async (): Promise<{ stdout: string; stderr: string }> => {
    if (answer instanceof Error) throw answer
    return { stdout: answer, stderr: '' }
  },
})

describe('resolvePublicGuard', () => {
  it('reads a repo whose `.private` is false as public', async () => {
    expect((await resolvePublicGuard('other-org/open', gh('false\n'))).isPublic).toBe(true)
  })

  it('reads a repo whose `.private` is true as private', async () => {
    expect((await resolvePublicGuard('other-org/closed', gh('true\n'))).isPublic).toBe(false)
  })

  it('treats a repo as public when the visibility read fails, so the leak rules still apply', async () => {
    expect((await resolvePublicGuard('other-org/open', gh(new Error('HTTP 403: rate limit exceeded')))).isPublic).toBe(true)
  })

  it('treats a repo as public when the visibility read prints neither true nor false', async () => {
    expect((await resolvePublicGuard('other-org/open', gh(''))).isPublic).toBe(true)
  })
})
