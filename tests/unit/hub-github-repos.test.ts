// docketship#2416, #2601: the setup page's Repos step offers the signed-in user's GitHub repos and the repos of each organisation the user belongs to, as `gh` on the hub machine names them.
import { describe, expect, it } from 'vitest'
import { githubReposOf } from '../../packages/hub/src/serve-live.ts'

const gh = (run: (args: string[]) => Promise<{ stdout: string; stderr: string }>) => ({ run: (args: readonly string[]) => run([...args]) }) as Parameters<typeof githubReposOf>[0]

const OWN = ['repo', 'list', '--limit', '200', '--no-archived', '--json', 'nameWithOwner', '--jq', '.[].nameWithOwner']
const ORGS = ['api', 'user/orgs', '--paginate', '--jq', '.[].login']
const orgList = (org: string): string[] => ['repo', 'list', org, '--limit', '200', '--no-archived', '--json', 'nameWithOwner', '--jq', '.[].nameWithOwner']

/** A `gh` that answers each command line from a table; a command the table lacks fails. */
const table = (answers: Record<string, string | Error>, seen: string[][] = []) => gh(async (args) => {
  seen.push(args)
  const answer = answers[args.join(' ')]
  if (answer === undefined) throw new Error(`no answer for: ${args.join(' ')}`)
  if (answer instanceof Error) throw answer
  return { stdout: answer, stderr: '' }
})

describe('githubReposOf', () => {
  it('lists each owner/repo gh prints for the user, one per line', async () => {
    const seen: string[][] = []
    const list = githubReposOf(table({ [OWN.join(' ')]: 'octo/app\nocto/lib\n\n', [ORGS.join(' ')]: '' }, seen))
    expect(await list()).toEqual({ repos: ['octo/app', 'octo/lib'], problem: null })
    expect(seen).toEqual([OWN, ORGS])
  })

  it('lists the repos of each organisation the user belongs to after the user\'s own, one gh repo list per organisation', async () => {
    const seen: string[][] = []
    const list = githubReposOf(table({
      [OWN.join(' ')]: 'octo/app\n',
      [ORGS.join(' ')]: 'acme\nglobex\n',
      [orgList('acme').join(' ')]: 'acme/api\nacme/web\n',
      [orgList('globex').join(' ')]: 'globex/core\n',
    }, seen))
    expect(await list()).toEqual({ repos: ['octo/app', 'acme/api', 'acme/web', 'globex/core'], problem: null })
    expect(seen).toEqual([OWN, ORGS, orgList('acme'), orgList('globex')])
  })

  it('lists a repo once when the user\'s own list and an organisation list both name it, ignoring case', async () => {
    const list = githubReposOf(table({
      [OWN.join(' ')]: 'acme/api\n',
      [ORGS.join(' ')]: 'acme\n',
      [orgList('acme').join(' ')]: 'Acme/API\nacme/web\n',
    }))
    expect((await list()).repos).toEqual(['acme/api', 'acme/web'])
  })

  it('keeps the user\'s repos and the other organisations, and names the failed organisation, when one gh repo list fails', async () => {
    const list = githubReposOf(table({
      [OWN.join(' ')]: 'octo/app\n',
      [ORGS.join(' ')]: 'acme\nglobex\n',
      [orgList('acme').join(' ')]: new Error('Could not resolve to an Organization with the login of acme'),
      [orgList('globex').join(' ')]: 'globex/core\n',
    }))
    const result = await list()
    expect(result.repos).toEqual(['octo/app', 'globex/core'])
    expect(result.problem).toContain('acme')
    expect(result.problem).toContain('Could not resolve to an Organization')
  })

  it('keeps the user\'s repos and names the problem when gh api user/orgs fails', async () => {
    const list = githubReposOf(table({ [OWN.join(' ')]: 'octo/app\n', [ORGS.join(' ')]: new Error('needs the read:org scope') }))
    const result = await list()
    expect(result.repos).toEqual(['octo/app'])
    expect(result.problem).toContain('needs the read:org scope')
  })

  it('answers no repos and the problem with gh\'s own text when the user\'s own list fails', async () => {
    const result = await githubReposOf(gh(async () => { throw new Error('You are not logged into any GitHub hosts') }))()
    expect(result.repos).toEqual([])
    expect(result.problem).toContain('You are not logged into any GitHub hosts')
  })
})
