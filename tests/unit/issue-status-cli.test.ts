import { describe, expect, it } from 'vitest'
import { runIssueStatus, runIssueStatusReporting, type IssueStatusIo } from '../../src/cli/commands/issue-status-cli.js'
import { vi } from 'vitest'
import { FakeIssuesGithub } from '../helpers/fake-issues-gh.js'
import { fakeGitHub } from '../helpers/fakes/github.js'

// INBOX-5: the clock stamp, the duplicate and done exits, and the writable-status list.

const NOW = new Date('2026-10-08T12:00:00.000Z')

// #897: an issue is a FakeIssuesGithub issue (o/r#5); `written` holds the text of every status comment the CLI posted or edited, and the body is never PATCHed.
function fakeIo(body: string) {
  const github = new FakeIssuesGithub()
  const issue = github.add({ repo: 'o/r', number: 5, state: 'open', stateReason: null, body })
  const errors: string[] = []
  const io: IssueStatusIo = {
    gh: github.gh,
    out: () => {},
    err: (text) => void errors.push(text),
    now: () => NOW,
  }
  const written = (): string[] => github.calls.flatMap((args) => (args.some((a) => a.startsWith('body=<!-- docketship:status')) ? [args.find((a) => a.startsWith('body='))!.slice('body='.length)] : []))
  return { io, github, issue, calls: github.calls, errors, get written() { return written() }, get patched() { return github.patches } }
}

const line = (text: string | undefined): string | undefined => text?.split('\n')[0]

describe('issue-status --confirm', () => {
  it('stamps confirmedAt with the current time', () => {
    const gh = fakeIo('## Done when\n- x\n')
    expect(runIssueStatus(['o/r', '5', 'ready', '--confirm'], gh.io)).toBe(0)
    expect(gh.patched).toEqual([])
    expect(line(gh.written[0])).toBe('<!-- docketship:status {"status":"ready","confirmedAt":"2026-10-08T12:00:00Z"} -->')
  })

  it('replaces an older confirmedAt', () => {
    const gh = fakeIo('b\n<!-- conductor: {"status":"ready","confirmedAt":"2026-09-01T00:00:00Z"} -->\n')
    runIssueStatus(['o/r', '5', 'ready', '--confirm'], gh.io)
    expect(gh.written[0]).toContain('"confirmedAt":"2026-10-08T12:00:00Z"')
    expect(gh.written[0]).not.toContain('2026-09-01')
  })
})

describe('issue-status without --confirm', () => {
  it('keeps the existing confirmedAt in the PATCHed body', () => {
    const gh = fakeIo('b\n<!-- conductor: {"status":"ready","confirmedAt":"2026-10-01T09:30:00Z"} -->\n')
    expect(runIssueStatus(['o/r', '5', 'needs-input', 'which DB?'], gh.io)).toBe(0)
    expect(line(gh.written[0])).toBe('<!-- docketship:status {"status":"needs-input","reason":"which DB?","confirmedAt":"2026-10-01T09:30:00Z"} -->')
  })

  it('writes no confirmedAt when the body had none', () => {
    const gh = fakeIo('b\n')
    runIssueStatus(['o/r', '5', 'active'], gh.io)
    expect(gh.written[0]).not.toContain('confirmedAt')
  })
})

describe('issue-status dropped --duplicate-of', () => {
  it('closes the issue as a duplicate of M and writes a dropped marker naming #M', () => {
    const gh = fakeIo('b\n')
    expect(runIssueStatus(['o/r', '5', 'dropped', '--duplicate-of', '9'], gh.io)).toBe(0)
    expect(gh.calls).toContainEqual(['issue', 'close', '5', '--repo', 'o/r', '--duplicate-of', '9'])
    expect(line(gh.written[0])).toBe('<!-- docketship:status {"status":"dropped","reason":"duplicate of #9"} -->')
  })

  it('--dry-run closes nothing and writes nothing', () => {
    const gh = fakeIo('b\n')
    expect(runIssueStatus(['--dry-run', 'o/r', '5', 'dropped', '--duplicate-of', '9'], gh.io)).toBe(0)
    expect(gh.calls.filter((args) => args[0] !== 'api')).toEqual([])
    expect(gh.written).toEqual([])
  })

  it('exits 2 for --duplicate-of on another status or with a non-numeric target, and touches nothing', () => {
    for (const argv of [
      ['o/r', '5', 'ready', '--duplicate-of', '9'],
      ['o/r', '5', 'dropped', '--duplicate-of', 'abc'],
      ['o/r', '5', 'dropped', '--duplicate-of'],
    ]) {
      const gh = fakeIo('b\n')
      expect(runIssueStatus(argv, gh.io), argv.join(' ')).toBe(2)
      expect(gh.calls).toEqual([])
    }
  })
})

describe('issue-status done --done-by', () => {
  it('comments the link, closes the issue as completed and writes a done marker', () => {
    const gh = fakeIo('b\n')
    expect(runIssueStatus(['o/r', '5', 'done', '--done-by', '#31'], gh.io)).toBe(0)
    const comment = gh.calls.find((args) => args[0] === 'issue' && args[1] === 'comment')
    expect(comment?.slice(0, 5)).toEqual(['issue', 'comment', '5', '--repo', 'o/r'])
    expect(comment?.join(' ')).toContain('#31')
    expect(gh.calls).toContainEqual(['issue', 'close', '5', '--repo', 'o/r', '--reason', 'completed'])
    expect(gh.written[0]).toContain('"status":"done"')
  })

  it('exits 2 for --done-by on another status', () => {
    const gh = fakeIo('b\n')
    expect(runIssueStatus(['o/r', '5', 'ready', '--done-by', '#31'], gh.io)).toBe(2)
    expect(gh.calls).toEqual([])
  })
})

describe('issue-status stale', () => {
  it('rejects stale as a marker status, writing nothing', () => {
    const gh = fakeIo('b\n')
    expect(runIssueStatus(['o/r', '5', 'stale'], gh.io)).toBe(2)
    expect(gh.errors.join('')).toContain('stale')
    expect(gh.calls).toEqual([])
  })
})

describe('issue-status exits that close the issue (INBOX-5)', () => {
  it('leaves no marker write when gh issue close throws on --duplicate-of', () => {
    const gh = fakeIo('b\n')
    const io: IssueStatusIo = {
      ...gh.io,
      gh: fakeGitHub({
        run: (args) => {
          if (args[0] === 'issue' && args[1] === 'close') throw new Error('gh: could not close')
          return gh.io.gh.runSync(args).stdout
        },
      }),
    }
    expect(() => runIssueStatus(['o/r', '5', 'dropped', '--duplicate-of', '9'], io)).toThrow('could not close')
    expect(gh.written).toEqual([])
  })

  it('leaves no marker write when gh issue close throws on --done-by', () => {
    const gh = fakeIo('b\n')
    const io: IssueStatusIo = {
      ...gh.io,
      gh: fakeGitHub({
        run: (args) => {
          if (args[0] === 'issue' && args[1] === 'close') throw new Error('gh: could not close')
          return gh.io.gh.runSync(args).stdout
        },
      }),
    }
    expect(() => runIssueStatus(['o/r', '5', 'done', '--done-by', '#31'], io)).toThrow('could not close')
    expect(gh.written).toEqual([])
  })
})

describe('issue-status --confirm on the reconfirm exits', () => {
  it('stamps confirmedAt on a needs-input exit and a blocked exit, keeping the reason', () => {
    for (const [status, reason] of [['needs-input', 'Which DB?'], ['blocked', 'waiting on legal']] as const) {
      const gh = fakeIo('b\n')
      expect(runIssueStatus(['o/r', '5', status, reason, '--confirm'], gh.io), status).toBe(0)
      expect(gh.written[0], status).toContain(`"status":"${status}","reason":"${reason}","confirmedAt":"2026-10-08T12:00:00Z"`)
    }
  })
})

describe('issue-status blocked --ref', () => {
  it('stores each ref in the marker, a bare #N as the issue\'s own repo, deduplicated in order', () => {
    const gh = fakeIo('b\n')
    expect(runIssueStatus(['o/r', '5', 'blocked', 'waiting on the schema', '--ref', '#7', '--ref', 'x/y#3', '--ref', 'o/r#7', '--ref', 'X/Y#3'], gh.io)).toBe(0)
    expect(line(gh.written[0])).toBe('<!-- docketship:status {"status":"blocked","reason":"waiting on the schema","refs":["o/r#7","x/y#3"]} -->')
  })

  it('accepts --ref with no reason', () => {
    const gh = fakeIo('b\n')
    expect(runIssueStatus(['o/r', '5', 'blocked', '--ref', '#7'], gh.io)).toBe(0)
    expect(line(gh.written[0])).toBe('<!-- docketship:status {"status":"blocked","refs":["o/r#7"]} -->')
  })

  it('(#686) exits 2 naming --ref when a blocked reason names an issue and no --ref is given, and touches nothing', () => {
    for (const reason of ['waiting on #138', 'the #138 relay fixed', 'after x/y#3', 'see #7/#8']) {
      const gh = fakeIo('b\n')
      expect(runIssueStatus(['o/r', '5', 'blocked', reason], gh.io), reason).toBe(2)
      expect(gh.errors.join(''), reason).toContain('--ref <owner/repo#N | #N>')
      expect(gh.calls, reason).toEqual([])
    }
  })

  it('(#686) writes a blocked reason that names an issue when --ref is given, and one that names none without --ref', () => {
    const withRef = fakeIo('b\n')
    expect(runIssueStatus(['o/r', '5', 'blocked', 'waiting on #138', '--ref', '#138'], withRef.io)).toBe(0)
    expect(withRef.written[0]).toContain('"refs":["o/r#138"]')
    const noIssue = fakeIo('b\n')
    expect(runIssueStatus(['o/r', '5', 'blocked', 'James re-sets the client secret'], noIssue.io)).toBe(0)
    expect(noIssue.written[0]).not.toContain('refs')
  })

  it('(#686) leaves a reason that names an issue alone for every other status', () => {
    for (const status of ['needs-input', 'ready', 'active']) {
      const gh = fakeIo('b\n')
      expect(runIssueStatus(['o/r', '5', status, 'see #138'], gh.io), status).toBe(0)
    }
  })

  it('exits 2 for --ref on any status other than blocked, and touches nothing', () => {
    for (const status of ['ready', 'needs-input', 'active', 'deferred', 'done', 'dropped']) {
      const gh = fakeIo('b\n')
      const argv = status === 'deferred' ? ['o/r', '5', status, '--until', '2026-12-01', '--ref', '#7'] : ['o/r', '5', status, '--ref', '#7']
      expect(runIssueStatus(argv, gh.io), status).toBe(2)
      expect(gh.errors.join(''), status).toContain('--ref')
      expect(gh.calls, status).toEqual([])
    }
  })

  it('exits 2 for a malformed ref or a --ref with no value, and touches nothing', () => {
    for (const bad of ['7', '#', '#x', 'o/r', 'o/r#', 'o/r#7x', 'a b#7', 'o/r/z#7', '']) {
      const gh = fakeIo('b\n')
      expect(runIssueStatus(['o/r', '5', 'blocked', '--ref', bad], gh.io), JSON.stringify(bad)).toBe(2)
      expect(gh.calls, JSON.stringify(bad)).toEqual([])
    }
    const gh = fakeIo('b\n')
    expect(runIssueStatus(['o/r', '5', 'blocked', '--ref'], gh.io)).toBe(2)
    expect(gh.calls).toEqual([])
  })

  it('--dry-run prints the body with the refs and writes nothing', () => {
    const outs: string[] = []
    const gh = fakeIo('b\n')
    const io: IssueStatusIo = { ...gh.io, out: (text) => void outs.push(text) }
    expect(runIssueStatus(['--dry-run', 'o/r', '5', 'blocked', '--ref', '#7'], io)).toBe(0)
    expect(outs.join('')).toContain('"refs":["o/r#7"]')
    expect(gh.written).toEqual([])
    expect(gh.github.writes).toEqual([])
  })

  it('--confirm on a blocked marker keeps the refs the body already carries', () => {
    const gh = fakeIo('b\n<!-- conductor: {"status":"blocked","reason":"waiting","refs":["o/r#7"]} -->\n')
    expect(runIssueStatus(['o/r', '5', 'blocked', 'waiting', '--confirm'], gh.io)).toBe(0)
    expect(gh.written[0]).toContain('"refs":["o/r#7"],"confirmedAt":"2026-10-08T12:00:00Z"')
  })

  it('replaces the refs when new ones are given', () => {
    const gh = fakeIo('b\n<!-- conductor: {"status":"blocked","refs":["o/r#7"]} -->\n')
    runIssueStatus(['o/r', '5', 'blocked', '--ref', '#8'], gh.io)
    expect(gh.written[0]).toContain('"refs":["o/r#8"]')
    expect(gh.written[0]).not.toContain('o/r#7')
  })

  it('drops the refs when the status changes away from blocked', () => {
    const gh = fakeIo('b\n<!-- conductor: {"status":"blocked","refs":["o/r#7"]} -->\n')
    runIssueStatus(['o/r', '5', 'ready', '--confirm'], gh.io)
    expect(gh.written[0]).not.toContain('refs')
  })
})

// #422, #2233: a marker write is reported to the hub so the row's log holds it as an attempt.
describe('issue-status reports its marker write to the hub', () => {
  const HUB = 'https://hub.example.test:8975'
  const reported = (gh: ReturnType<typeof fakeIo>, fetchFn: unknown, argv: string[]) =>
    runIssueStatusReporting(argv, gh.io, { fetch: fetchFn as typeof fetch, hub: { url: HUB, token: 'hub-token' } })

  it('posts the status, reason and an accepted outcome to the hub row log, with the bearer token', async () => {
    const gh = fakeIo('b\n')
    const fetchFn = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => Response.json({}, { status: 200 }))
    expect(await reported(gh, fetchFn, ['o/r', '5', 'needs-input', 'which DB?'])).toBe(0)
    expect(fetchFn).toHaveBeenCalledTimes(1)
    const [url, init] = fetchFn.mock.calls[0] ?? []
    expect(url).toBe(`${HUB}/api/rows/${encodeURIComponent('story:o/r#5')}/log`)
    expect(init?.method).toBe('POST')
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer hub-token')
    expect(JSON.parse(String(init?.body))).toEqual({ status: 'needs-input', reason: 'which DB?', outcome: 'accepted' })
  })

  it('carries --until and --ref in the report', async () => {
    const gh = fakeIo('b\n')
    const fetchFn = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => Response.json({}))
    await reported(gh, fetchFn, ['o/r', '5', 'blocked', '--ref', 'o/r#3', 'waits on 3'])
    expect(JSON.parse(String(fetchFn.mock.calls[0]?.[1]?.body))).toEqual({ status: 'blocked', reason: 'waits on 3', refs: ['o/r#3'], outcome: 'accepted' })
    await reported(gh, fetchFn, ['o/r', '5', 'deferred', '--until', '2026-11-01'])
    expect(JSON.parse(String(fetchFn.mock.calls[1]?.[1]?.body))).toEqual({ status: 'deferred', until: '2026-11-01', outcome: 'accepted' })
  })

  it('reports a failed outcome with the gh error and still throws that error', async () => {
    const gh = fakeIo('b\n')
    gh.io.gh = fakeGitHub({
      run: (args) => {
        if (args.at(-1) === '.body') return 'b\n'
        if (args.includes('--paginate')) return ''
        throw new Error('gh: HTTP 403')
      },
    })
    const fetchFn = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => Response.json({}))
    await expect(reported(gh, fetchFn, ['o/r', '5', 'ready'])).rejects.toThrow('gh: HTTP 403')
    expect(JSON.parse(String(fetchFn.mock.calls[0]?.[1]?.body))).toEqual({ status: 'ready', outcome: 'failed', text: 'gh: HTTP 403' })
  })

  it('exits 0 with the hub down, and when it answers 404 or 403', async () => {
    const down = fakeIo('b\n')
    expect(await reported(down, vi.fn(async () => { throw new TypeError('fetch failed') }), ['o/r', '5', 'ready'])).toBe(0)
    const missing = fakeIo('b\n')
    expect(await reported(missing, vi.fn(async () => Response.json({ error: 'no row' }, { status: 404 })), ['o/r', '5', 'ready'])).toBe(0)
    const refused = fakeIo('b\n')
    expect(await reported(refused, vi.fn(async () => Response.json({ message: 'commands are off' }, { status: 403 })), ['o/r', '5', 'ready'])).toBe(0)
  })

  it('posts nothing for --dry-run, a usage error, or a status the CLI refuses', async () => {
    const fetchFn = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => Response.json({}))
    expect(await reported(fakeIo('b\n'), fetchFn, ['--dry-run', 'o/r', '5', 'ready'])).toBe(0)
    expect(await reported(fakeIo('b\n'), fetchFn, ['o/r'])).toBe(2)
    expect(await reported(fakeIo('b\n'), fetchFn, ['o/r', '5', 'deferred'])).toBe(2)
    expect(fetchFn).not.toHaveBeenCalled()
  })
})

describe('issue-status with no hub configured', () => {
  it('posts nothing and exits 0 when the env names no hub', async () => {
    const fetchFn = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => Response.json({}))
    expect(await runIssueStatusReporting(['o/r', '5', 'ready'], fakeIo('b\n').io, { fetch: fetchFn as typeof fetch, env: {}, envFile: '/nonexistent/docketship-env' })).toBe(0)
    expect(fetchFn).not.toHaveBeenCalled()
  })
})

describe('issue-status needs-input question limits (docketship#3252)', () => {
  const long = `Should Claude ${'really '.repeat(20)}merge the guard PR?`

  it('refuses a question whose first sentence is over 100 characters, naming the sentence and its length, and writes nothing', () => {
    const gh = fakeIo('b\n')
    expect(runIssueStatus(['o/r', '5', 'needs-input', `${long} Facts follow.`], gh.io)).toBe(2)
    expect(gh.errors.join('')).toContain(`${long.length} characters`)
    expect(gh.errors.join('')).toContain(long)
    expect(gh.written).toEqual([])
    expect(gh.calls).toEqual([])
  })

  it('refuses a question with a URL in its first sentence, also under --dry-run', () => {
    const gh = fakeIo('b\n')
    expect(runIssueStatus(['--dry-run', 'o/r', '5', 'needs-input', 'Merge https://github.com/o/r/pull/5?'], gh.io)).toBe(2)
    expect(gh.errors.join('')).toContain('URL')
    expect(gh.calls).toEqual([])
  })

  it('writes a short question and does not check the reason of any other status', () => {
    const gh = fakeIo('b\n')
    expect(runIssueStatus(['o/r', '5', 'needs-input', 'Which DB? Facts: see https://x.test/a'], gh.io)).toBe(0)
    expect(runIssueStatus(['o/r', '5', 'blocked', long], gh.io)).toBe(0)
    expect(gh.written).toHaveLength(2)
  })
})
