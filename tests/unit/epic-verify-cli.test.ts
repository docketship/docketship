import fs from 'node:fs'
import path from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { runEpicVerify, type EpicVerifyIo } from '../../src/cli/commands/epic-verify-cli.js'
import { runIssueStatus } from '../../src/cli/commands/issue-status-cli.js'
import { FakeIssuesGithub } from '../helpers/fake-issues-gh.js'
import { tmpDir } from '../helpers/tmp.js'

// INBOX-9 (reqts/inbox-9-epic-states.md, "Verify"): the evidence file settles the epic.

const NOW = new Date('2026-10-20T12:00:00.000Z')
let dir: string
beforeEach(() => void (dir = tmpDir('epic-verify-')))
function evidence(text: string): string {
  const file = path.join(dir, 'evidence.md')
  fs.writeFileSync(file, text)
  return file
}

// #897: the epic is a FakeIssuesGithub issue (o/r#7); `written` holds the text of every status comment posted or edited, and the body is never PATCHed.
function fakeIo(body = '## Done when\n- x\n') {
  const github = new FakeIssuesGithub()
  github.add({ repo: 'o/r', number: 7, state: 'open', stateReason: null, body })
  const errors: string[] = []
  const io: EpicVerifyIo = {
    gh: github.gh,
    out: () => {},
    err: (text) => void errors.push(text),
    now: () => NOW,
  }
  const written = (): string[] => github.calls.flatMap((args) => args.filter((a) => a.startsWith('body=<!-- docketship:status')).map((a) => a.slice('body='.length)))
  return { io, calls: github.calls, github, errors, get written() { return written() } }
}

describe('epic-verify', () => {
  it('all lines checked: posts the evidence, closes as completed, writes the done marker', () => {
    const text = '- [x] a: PR #1\n- [x] b: PR #2\n'
    const gh = fakeIo()
    expect(runEpicVerify(['o/r', '7', '--evidence', evidence(text)], gh.io)).toBe(0)
    expect(gh.calls[0]).toEqual(['issue', 'comment', '7', '--repo', 'o/r', '--body', text])
    expect(gh.calls[1]).toEqual(['issue', 'close', '7', '--repo', 'o/r', '--reason', 'completed'])
    expect(gh.written).toHaveLength(1)
    expect(gh.written[0]).toContain('"status":"done"')
    expect(gh.github.patches).toEqual([])
  })

  it('any unchecked line: posts the evidence, writes active with a fresh confirmedAt, leaves the issue open', () => {
    const text = '- [x] a: PR #1\n- [ ] b: no test\n'
    const gh = fakeIo()
    expect(runEpicVerify(['o/r', '7', '--evidence', evidence(text)], gh.io)).toBe(0)
    expect(gh.calls[0]).toEqual(['issue', 'comment', '7', '--repo', 'o/r', '--body', text])
    expect(gh.calls.some((c) => c[1] === 'close')).toBe(false)
    expect(gh.written.map((text) => text.split('\n')[0])).toEqual(['<!-- docketship:status {"status":"active","confirmedAt":"2026-10-20T12:00:00Z"} -->'])
  })

  it('only `James:` items unchecked: posts the evidence, writes needs-input naming the first one, leaves the issue open (#687)', () => {
    const text = '- [x] a: PR #1\n- [ ] `James:` open the picker after a day of use: no James record\n- [ ] James: read the findings: no James record\n'
    const gh = fakeIo()
    expect(runEpicVerify(['o/r', '7', '--evidence', evidence(text)], gh.io)).toBe(0)
    expect(gh.calls[0]).toEqual(['issue', 'comment', '7', '--repo', 'o/r', '--body', text])
    expect(gh.calls.some((c) => c[1] === 'close')).toBe(false)
    expect(gh.written).toHaveLength(1)
    expect(gh.written[0]).toContain('"status":"needs-input"')
    expect(gh.written[0]).toContain('open the picker after a day of use')
    expect(gh.written[0]).not.toContain('read the findings')
  })

  it('#3294: only `owner:` items unchecked reads the same as `James:` items: needs-input naming the first one', () => {
    const text = '- [x] a: PR #1\n- [ ] `owner:` open the picker after a day of use: no owner record\n- [ ] owner: read the findings: no owner record\n'
    const gh = fakeIo()
    expect(runEpicVerify(['o/r', '7', '--evidence', evidence(text)], gh.io)).toBe(0)
    expect(gh.written).toHaveLength(1)
    expect(gh.written[0]).toContain('"status":"needs-input"')
    expect(gh.written[0]).toContain('open the picker after a day of use')
    expect(gh.written[0]).not.toContain('read the findings')
  })

  it('a non-James item also unchecked: writes active, not needs-input (#687)', () => {
    const text = '- [ ] a: no test\n- [ ] `James:` open the picker: no James record\n'
    const gh = fakeIo()
    expect(runEpicVerify(['o/r', '7', '--evidence', evidence(text)], gh.io)).toBe(0)
    expect(gh.written[0]).toContain('"status":"active"')
  })

  it('a checked `James:` item does not hold the epic back (#687)', () => {
    const text = '- [x] `James:` open the picker: James, 2026-10-17, "looks right"\n- [x] b: PR #2\n'
    const gh = fakeIo()
    expect(runEpicVerify(['o/r', '7', '--evidence', evidence(text)], gh.io)).toBe(0)
    expect(gh.calls[1]).toEqual(['issue', 'close', '7', '--repo', 'o/r', '--reason', 'completed'])
  })

  it('no checklist lines: writes active and leaves the issue open', () => {
    const gh = fakeIo()
    expect(runEpicVerify(['o/r', '7', '--evidence', evidence('looks fine\n')], gh.io)).toBe(0)
    expect(gh.calls.some((c) => c[1] === 'close')).toBe(false)
    expect(gh.written[0]).toContain('"status":"active"')
  })

  it('an unreadable evidence file exits 1 and posts nothing', () => {
    const gh = fakeIo()
    expect(runEpicVerify(['o/r', '7', '--evidence', path.join(dir, 'missing.md')], gh.io)).toBe(1)
    expect(gh.calls).toEqual([])
    expect(gh.errors.join('')).toContain('missing.md')
  })

  it('a missing --evidence exits 2', () => {
    const gh = fakeIo()
    expect(runEpicVerify(['o/r', '7'], gh.io)).toBe(2)
    expect(gh.calls).toEqual([])
  })

  it('issue-status still rejects proposed-as-row and verify as marker values', () => {
    const gh = fakeIo()
    expect(runIssueStatus(['o/r', '7', 'verify'], gh.io)).toBe(2)
    expect(gh.errors.join('')).toContain('unknown status "verify"')
    expect(runIssueStatus(['o/r', '7', 'stale'], gh.io)).toBe(2)
  })
})
