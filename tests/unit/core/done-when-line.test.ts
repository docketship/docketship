// docketship#3488: the first output line of the newest done-check comment's first item that did not pass.
import { describe, expect, it } from 'vitest'
import { commentBody, type ItemResult } from '../../../src/done-check/done-check.js'
import { composeDoneCheckComment, DONE_CHECK_COMMENT_MARKER, DONE_CHECK_HISTORY_LIMIT, DONE_WHEN_CONTEXT, doneWhenLineOf, doneWhenUnrunnableOnly, planDoneCheckWrite } from '../../../src/core/done-when-line.js'

const SHA = 'abcdef0123456789abcdef0123456789abcdef01'
const item = (text: string): ItemResult['item'] => ({ tag: 'cmd', text, command: 'x', expectExit: 0, joined: [], skipped: [], knownBad: null, journeyRef: null, postDeploy: false, atMergeSha: false })

describe('doneWhenLineOf', () => {
  it('names the check the same as done-check posts it', () => {
    expect(DONE_WHEN_CONTEXT).toBe('docketship/done-when')
  })

  it('reads the first output line of the first item that did not pass, without the sha stamp', () => {
    const comment = commentBody(SHA, 'node 24', [
      { item: item('- `cmd:` `pnpm typecheck`'), status: 'pass', reason: null, lines: [`[abcdef0] ok`] },
      { item: item('- `cmd:` `GET /api/x`'), status: 'unrunnable', reason: 'command not found: GET', lines: [`[abcdef0] sh: GET: command not found`, `[abcdef0] second`] },
    ])
    expect(doneWhenLineOf(['chatter', comment])).toBe('sh: GET: command not found')
  })

  it('reads the reason when the failing item printed nothing', () => {
    const comment = commentBody(SHA, 'node 24', [{ item: item('- `cmd:` `GET /api/x`'), status: 'unrunnable', reason: 'a write to GitHub', lines: [] }])
    expect(doneWhenLineOf([comment])).toBe('a write to GitHub')
  })

  it('skips the cut marker and blank output lines', () => {
    const lines = Array.from({ length: 45 }, (_, i) => `[abcdef0] line ${i + 1}`)
    const comment = commentBody(SHA, 'node 24', [{ item: item('- `cmd:` `x`'), status: 'fail', reason: 'exited 1, expected 0', lines }])
    expect(doneWhenLineOf([comment])).toBe('line 6')
    const blank = commentBody(SHA, 'node 24', [{ item: item('- `cmd:` `x`'), status: 'fail', reason: 'exited 1, expected 0', lines: ['[abcdef0] ', '[abcdef0] boom'] }])
    expect(doneWhenLineOf([blank])).toBe('boom')
  })

  it('reads the first failing test line when the item\'s cut output held one', () => {
    const lines = Array.from({ length: 45 }, (_, i) => `[abcdef0]   ok    self-test case ${i + 1}`)
    const failingLines = ['FAILED tests/test_loop.py::test_ends - subprocess.TimeoutExpired']
    const comment = commentBody(SHA, 'node 24', [{ item: item('- `cmd:` `scripts/test.sh guards`'), status: 'fail', reason: 'exited 1, expected 0', lines, failingLines }])
    expect(doneWhenLineOf([comment])).toBe('FAILED tests/test_loop.py::test_ends - subprocess.TimeoutExpired')
  })

  it('reads a later item after an earlier item that printed more lines than the comment keeps', () => {
    const many = Array.from({ length: 45 }, (_, i) => `[abcdef0] pass ${i + 1}`)
    const comment = commentBody(SHA, 'node 24', [
      { item: item('- `cmd:` `pnpm a`'), status: 'pass', reason: null, lines: many },
      { item: item('- `cmd:` `pnpm b`'), status: 'fail', reason: 'exited 1, expected 0', lines: ['[abcdef0] second item broke'] },
    ])
    expect(doneWhenLineOf([comment])).toBe('second item broke')
  })

  it('reads the newest done-check comment, and null when none exists or every item passed', () => {
    const old = commentBody(SHA, 'node 24', [{ item: item('- `cmd:` `x`'), status: 'fail', reason: 'exited 1, expected 0', lines: ['[abcdef0] old failure'] }])
    const fresh = commentBody(SHA, 'node 24', [{ item: item('- `cmd:` `x`'), status: 'fail', reason: 'exited 1, expected 0', lines: ['[abcdef0] new failure'] }])
    expect(doneWhenLineOf([old, 'chatter', fresh])).toBe('new failure')
    expect(doneWhenLineOf(['chatter'])).toBeNull()
    expect(doneWhenLineOf([])).toBeNull()
    expect(doneWhenLineOf([commentBody(SHA, 'node 24', [{ item: item('- `cmd:` `x`'), status: 'pass', reason: null, lines: ['[abcdef0] ok'] }])])).toBeNull()
  })
})

// docketship#4328: a head whose done-check counts 0 failed and 1 or more unrunnable has nothing a Fix thread can repair.
describe('doneWhenUnrunnableOnly', () => {
  const run = (sha: string, ...statuses: Array<'pass' | 'fail' | 'unrunnable'>): string =>
    commentBody(sha, 'node 24', statuses.map((status) => ({ item: item('- `cmd:` `x`'), status, reason: status === 'pass' ? null : 'why', lines: [] })))

  it('is true when the newest comment, written at the head sha, counts 0 failed and an unrunnable item', () => {
    expect(doneWhenUnrunnableOnly([run(SHA, 'unrunnable')], SHA)).toBe(true)
    expect(doneWhenUnrunnableOnly([run(SHA, 'pass', 'unrunnable', 'unrunnable')], SHA)).toBe(true)
  })

  it('is false when any item failed, none is unrunnable, or the comment is for another head', () => {
    expect(doneWhenUnrunnableOnly([run(SHA, 'fail', 'unrunnable')], SHA)).toBe(false)
    expect(doneWhenUnrunnableOnly([run(SHA, 'pass')], SHA)).toBe(false)
    expect(doneWhenUnrunnableOnly([run('0'.repeat(40), 'unrunnable')], SHA)).toBe(false)
    expect(doneWhenUnrunnableOnly([run(SHA, 'unrunnable')], null)).toBe(false)
  })

  it('reads only the newest done-check comment, and is false with none', () => {
    expect(doneWhenUnrunnableOnly([run(SHA, 'unrunnable'), 'chatter', run(SHA, 'fail')], SHA)).toBe(false)
    expect(doneWhenUnrunnableOnly([run(SHA, 'fail'), run(SHA, 'unrunnable')], SHA)).toBe(true)
    expect(doneWhenUnrunnableOnly(['chatter'], SHA)).toBe(false)
    expect(doneWhenUnrunnableOnly([], SHA)).toBe(false)
  })
})

describe('composeDoneCheckComment (#5402)', () => {
  const head = (n: number): string => `docketship done-check at \`${SHA}\` (node 24): ${n} passed, 0 failed, 0 unrunnable of 1\n\n- [x] **pass**\n  item\n`

  it('keeps at most DONE_CHECK_HISTORY_LIMIT earlier first lines, newest first', () => {
    let comment: string | null = null
    for (let n = 1; n <= DONE_CHECK_HISTORY_LIMIT + 5; n++) comment = composeDoneCheckComment(head(n), comment)
    const entries = (comment ?? '').split('\n').filter((l) => l.startsWith('- docketship done-check at '))
    expect(entries).toHaveLength(DONE_CHECK_HISTORY_LIMIT)
    expect(entries[0]).toContain(`${DONE_CHECK_HISTORY_LIMIT + 4} passed`)
    expect((comment ?? '').split('\n')[0]).toContain(`${DONE_CHECK_HISTORY_LIMIT + 5} passed`)
  })

  it('drops the history when the comment would pass GitHub\'s size cap', () => {
    const first = composeDoneCheckComment(head(1), null)
    const big = `${head(2)}${'x'.repeat(61_000)}`
    const composed = composeDoneCheckComment(big, first)
    expect(composed).not.toContain('<details>')
    expect(composed.trimEnd().endsWith(DONE_CHECK_COMMENT_MARKER)).toBe(true)
  })
})

describe('planDoneCheckWrite (#5402)', () => {
  it('ignores a marked comment whose author is not a Bot', () => {
    const marked = { id: 1, type: 'User', body: `x\n\n${DONE_CHECK_COMMENT_MARKER}\n` }
    expect(planDoneCheckWrite([marked], 'new')).toMatchObject({ kind: 'create' })
    expect(planDoneCheckWrite([{ ...marked, type: 'Bot' }], 'new')).toMatchObject({ kind: 'update', id: 1 })
  })
})
