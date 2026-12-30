import fs from 'node:fs'
import { beforeEach, describe, expect, it } from 'vitest'
import { runDoneCheck, type DoneCheckIo } from '../../src/done-check/done-check.js'
import { PolicySchema } from '../../src/policy/keys.js'
import { sourceReply } from '../helpers/done-check-source.js'
import { fakeGitHub } from '../helpers/fakes/github.js'
import { tmpDir } from '../helpers/tmp.js'

// A repo whose suite runs past the 10-minute item default (a downstream guards suite took 767 s on the hub's machine) sets
// `done_check.item_limit` in its default-branch `.github/docketship.yml`, so every PR's done-check gets that limit without a body line.

const SHA = 'a'.repeat(39) + '1'
const REPO = 'policy-org/slow-suite'
let dir: string
beforeEach(() => {
  dir = tmpDir('done-check-item-limit-policy-')
})

const issueBody = `intro\n\n## Done when\n\n- \`cmd:\` \`scripts/test.sh guards\` exits 0.\n\n## Won't\n\n- nothing\n`

/** The `gh api -i` answer for the repo file: 200 with `yaml`, or 404 when `yaml` is null. */
const repoFileReply = (yaml: string | null): string => (yaml === null ? 'HTTP/2 404\n\n{"message":"Not Found"}' : `HTTP/2 200\netag: "e1"\n\n${yaml}`)

/** Runs the done-check with `repoFile` as the default-branch policy file and `prBody` as the PR body; returns each item's limit and the PR comment. */
async function run(repoFile: string | null, prBody = 'Closes #7', argv: string[] = []) {
  const calls: string[][] = []
  const limits: number[] = []
  const io: DoneCheckIo = {
    gh: fakeGitHub({
      run: (args) => {
        calls.push([...args])
        if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ headRefOid: SHA, body: prBody, closingIssuesReferences: [{ number: 7 }] })
        const source = sourceReply(args, { 7: issueBody })
        if (source !== null) return source
        if (args[0] === 'api' && args.at(-1) === `repos/${REPO}/contents/.github/docketship.yml`) return repoFileReply(repoFile)
        return ''
      },
    }),
    checkout: async () => ({ dir, cleanup: async () => {} }),
    exec: async (_command, opts) => {
      limits.push(opts.timeoutMs)
      return { code: 0, output: 'guards ok' }
    },
    nodeBinDir: () => '/usr/bin',
    pathExists: fs.existsSync,
    out: () => {},
    err: () => {},
  }
  const code = await runDoneCheck([REPO, '9', ...argv], io)
  const posted = calls.find((c) => c[0] === 'pr' && c[1] === 'comment')
  return { code, limits, comment: posted?.[posted.indexOf('--body') + 1] ?? '' }
}

describe('done-check reads done_check.item_limit from the repo file', () => {
  it('gives each item the limit the default-branch policy file sets', async () => {
    const { code, limits } = await run('done_check:\n  item_limit: 20m\n')
    expect(code).toBe(0)
    expect(limits).toEqual([20 * 60_000])
  })

  it('keeps the 10-minute default when the repo has no policy file, or the file sets no item_limit', async () => {
    expect((await run(null)).limits).toEqual([10 * 60_000])
    expect((await run('risk: low\n')).limits).toEqual([10 * 60_000])
  })

  it('lets the PR body line and --item-timeout win over the repo key', async () => {
    expect((await run('done_check:\n  item_limit: 20m\n', 'Closes #7\n\nDone-check item limit: 3 minutes\n')).limits).toEqual([3 * 60_000])
    expect((await run('done_check:\n  item_limit: 20m\n', 'Closes #7', ['--item-timeout', '5'])).limits).toEqual([5 * 60_000])
  })

  it('holds a repo limit above the 25-minute run limit to 25 minutes, and the PR comment names the repo file', async () => {
    const { limits, comment } = await run('done_check:\n  item_limit: 40m\n')
    expect(limits).toEqual([25 * 60_000])
    expect(comment).toContain('.github/docketship.yml')
    expect(comment).toContain('25-minute run limit')
  })
})

describe('PolicySchema done_check', () => {
  it('accepts an item_limit of <n>m and rejects any other form', () => {
    expect(PolicySchema.safeParse({ done_check: { item_limit: '25m' } }).success).toBe(true)
    for (const item_limit of ['25', '0m', '1h', 'soon']) expect(PolicySchema.safeParse({ done_check: { item_limit } }).success).toBe(false)
    expect(PolicySchema.safeParse({ done_check: { other: '1m' } }).success).toBe(false)
  })
})
