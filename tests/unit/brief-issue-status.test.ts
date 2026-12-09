import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import { exitContractLines } from '../../src/templates/context-bundle.js'
import { runIssueStatus } from '../../src/cli/commands/issue-status-cli.js'
import { answerMessage, firstMessage, reviewMessage, unblockMessage } from '../../src/templates/briefs.js'
import { DEFAULT_TEMPLATE_DIR, issueStatusCommand, retargetNode, verifyLiveCommand } from '../../src/templates/templates.js'
import { ROWS } from '../fixtures/brief/rows.js'
import { fakeGitHub } from '../helpers/fakes/github.js'

// BRIEF-5 (#107): every status command a default names is a `docketship issue-status` line
// the docketship CLI accepts.

const PLACEHOLDERS: Record<string, string> = { '<YYYY-MM-DD>': '2026-12-01', '<M>': '9', '<ref>': '#31', 'owner/repo#N': 'o/r#7' }

/** The argv after `issue-status` on one line: quoted words stay whole, a word opening `(` or closing `,` or `.` ends it. */
function commandArgs(line: string): string[] | null {
  const at = line.indexOf(' issue-status ')
  if (at === -1) return null
  const words = line.slice(at + ' issue-status '.length).match(/"[^"]*"|\S+/g) ?? []
  const args: string[] = []
  for (const word of words) {
    if (word.startsWith('(')) break
    const bare = word.replace(/[,.]$/, '').replace(/^"(.*)"$/, '$1')
    args.push(PLACEHOLDERS[bare] ?? bare)
    if (/[,.]$/.test(word)) break
  }
  return args
}

// #897: the body read answers `body`; the comments read (`--paginate`) answers none.
function dryRun(args: string[]): { code: number; err: string } {
  let err = ''
  const code = runIssueStatus(['--dry-run', ...args], { gh: fakeGitHub({ run: (args) => (args.includes('--paginate') ? '' : 'body\n') }), out: () => {}, err: (text) => (err += text) })
  return { code, err }
}

const MESSAGES = {
  start: firstMessage(ROWS['start-issue']),
  'start (stale)': firstMessage({ ...ROWS['start-issue'], status: 'stale' }),
  'start-goal': firstMessage(ROWS['start-goal-issue']),
  answer: answerMessage(ROWS['answer-issue']),
  review: reviewMessage(ROWS['review-issue']),
  unblock: unblockMessage(ROWS['unblock-issue']),
  'exit contract': exitContractLines(ROWS['start-issue']).join('\n'),
}

describe('BRIEF-5: defaults set story status through docketship issue-status', () => {
  it('no default template file names a conductor command or issue-loop', () => {
    for (const file of readdirSync(DEFAULT_TEMPLATE_DIR).filter((name) => name.endsWith('.md'))) {
      const text = readFileSync(join(DEFAULT_TEMPLATE_DIR, file), 'utf8')
      expect(text, file).not.toMatch(/conductor-issue|(?<!docketship-)issue-loop/)
    }
  })

  for (const [name, text] of Object.entries(MESSAGES)) {
    it(`the ${name} message names no status outside STATUSES and every issue-status line dry-runs with exit 0`, () => {
      expect(text).not.toMatch(/conductor-issue|needs-review/)
      const lines = text.split('\n').filter((line) => line.includes(' issue-status '))
      expect(lines.length).toBeGreaterThan(0)
      for (const line of lines) {
        const args = commandArgs(line)
        expect(args, line).not.toBeNull()
        expect(dryRun(args ?? []), line).toEqual({ code: 0, err: '' })
      }
    })
  }

  it("the Review default's deferred option passes --until <YYYY-MM-DD>", () => {
    const deferred = MESSAGES.review.split('\n').find((line) => line.startsWith('- deferred'))
    expect(deferred).toContain('issue-status --until <YYYY-MM-DD> example-owner/docketship')
    expect(deferred).toMatch(/ deferred$/)
  })

  it('the default command names this node binary and the bundle cli.js by absolute path', () => {
    const base = pathToFileURL('/opt/picker-live/dist/cli.js')
    expect(issueStatusCommand({}, base)).toBe(`${process.execPath} /opt/picker-live/dist/cli.js issue-status`)
  })

  it('ignores T3_WORK_PICKER_ISSUE_STATUS (#1490)', () => {
    const base = pathToFileURL('/opt/picker-live/dist/cli.js')
    expect(issueStatusCommand({ T3_WORK_PICKER_ISSUE_STATUS: 'old issue-status' }, base)).toBe(`${process.execPath} /opt/picker-live/dist/cli.js issue-status`)
  })

  it('DOCKETSHIP_ISSUE_STATUS replaces the default command', () => {
    expect(issueStatusCommand({ DOCKETSHIP_ISSUE_STATUS: 'docketship issue-status' })).toBe('docketship issue-status')
  })

  it('a path holding a space is single-quoted', () => {
    const base = pathToFileURL('/opt/picker live/dist/cli.js')
    expect(issueStatusCommand({}, base)).toContain(`'/opt/picker live/dist/cli.js' issue-status`)
  })
})

describe('PICKER-93: defaults run the merge commit check through docketship verify-live', () => {
  it('the default command names this node binary and the bundle cli.js by absolute path', () => {
    const base = pathToFileURL('/opt/picker-live/dist/cli.js')
    expect(verifyLiveCommand({}, base)).toBe(`${process.execPath} /opt/picker-live/dist/cli.js verify-live`)
  })

  it('DOCKETSHIP_VERIFY_LIVE replaces the default command', () => {
    expect(verifyLiveCommand({ DOCKETSHIP_VERIFY_LIVE: 'docketship verify-live' })).toBe('docketship verify-live')
  })

  it('DOCKETSHIP_ISSUE_STATUS leaves the verify-live command alone', () => {
    const base = pathToFileURL('/opt/picker-live/dist/cli.js')
    expect(verifyLiveCommand({ DOCKETSHIP_ISSUE_STATUS: 'x' }, base)).toBe(`${process.execPath} /opt/picker-live/dist/cli.js verify-live`)
  })
})

describe('docketship#2937: a brief for a thread on another machine names a Node that machine resolves', () => {
  const base = pathToFileURL('/opt/picker-live/dist/cli.js')
  const alphaNode = '/Users/owner/.nvm/versions/node/v22.23.3/bin/node'

  it('replaces the hub host execPath with `node` in every picker command, and keeps the cli.js path', () => {
    const brief = [`run ${issueStatusCommand({}, base).replace(process.execPath, alphaNode)} a/b 1 active`, `or ${alphaNode} /opt/picker-live/dist/cli.js policy a/b`].join('\n')
    const out = retargetNode(brief, { execPath: alphaNode, base })
    expect(out).toBe('run node /opt/picker-live/dist/cli.js issue-status a/b 1 active\nor node /opt/picker-live/dist/cli.js policy a/b')
    expect(out).not.toContain(alphaNode)
  })

  it('leaves a DOCKETSHIP_* override and any other text alone', () => {
    const brief = 'run docketship issue-status a/b 1 active; see /usr/bin/node notes'
    expect(retargetNode(brief, { execPath: alphaNode, base })).toBe(brief)
  })

  it('docketship#3686: names the machine\'s own cli.js after `node` when the host gives one', () => {
    const brief = [`run ${alphaNode} /opt/picker-live/dist/cli.js issue-status a/b 1 active`, `or ${alphaNode} /opt/picker-live/dist/cli.js policy a/b`].join('\n')
    const out = retargetNode(brief, { execPath: alphaNode, base, cliPath: '/Users/other/live/dist/cli.js' })
    expect(out).toBe('run node /Users/other/live/dist/cli.js issue-status a/b 1 active\nor node /Users/other/live/dist/cli.js policy a/b')
  })

  it('docketship#3686: quotes a machine cli.js path that holds a space', () => {
    const out = retargetNode(`${alphaNode} /opt/picker-live/dist/cli.js policy`, { execPath: alphaNode, base, cliPath: '/Users/other/my live/dist/cli.js' })
    expect(out).toBe("node '/Users/other/my live/dist/cli.js' policy")
  })

  it('quotes a cli.js path that holds a space', () => {
    const spaced = pathToFileURL('/opt/picker live/dist/cli.js')
    const brief = `${alphaNode} '/opt/picker live/dist/cli.js' policy`
    expect(retargetNode(brief, { execPath: alphaNode, base: spaced })).toBe(`node '/opt/picker live/dist/cli.js' policy`)
  })
})
