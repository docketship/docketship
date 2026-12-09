// docketship#2347: the setup page's GitHub step asks `gh api user` on the hub machine; the check answers the login, or the problem when `gh` fails or names no one.
import { describe, expect, it } from 'vitest'
import { githubCheckOf } from '../../packages/hub/src/serve-live.ts'

const gh = (run: (args: string[]) => Promise<{ stdout: string; stderr: string }>) => ({ run: (args: readonly string[]) => run([...args]) }) as Parameters<typeof githubCheckOf>[0]

describe('githubCheckOf', () => {
  it('answers the login gh prints', async () => {
    const seen: string[][] = []
    const check = githubCheckOf(gh(async (args) => { seen.push(args); return { stdout: 'octo\n', stderr: '' } }))
    expect(await check()).toEqual({ login: 'octo', problem: null })
    expect(seen).toEqual([['api', 'user', '--jq', '.login']])
  })

  it('answers a problem naming gh auth login when gh prints no login', async () => {
    const result = await githubCheckOf(gh(async () => ({ stdout: '\n', stderr: '' })))()
    expect(result.login).toBeNull()
    expect(result.problem).toContain('gh auth login')
  })

  it('answers a problem with gh\'s own text when gh fails', async () => {
    const result = await githubCheckOf(gh(async () => { throw new Error('You are not logged into any GitHub hosts') }))()
    expect(result.login).toBeNull()
    expect(result.problem).toContain('You are not logged into any GitHub hosts')
    expect(result.problem).toContain('gh auth login')
  })
})
