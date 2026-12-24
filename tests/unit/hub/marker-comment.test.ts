// STL-11: every kind of comment docketship writes opens with a marker, and the hub's `isMarkerComment` must read each as docketship's own.
// A new writer joins `MARKER_COMMENT_KINDS`; the scan below fails when a `<!-- docketship:NAME` literal in the source has no kind.
import { execFileSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { briefCommentText, questionsCommentText } from '../../../src/core/brief.js'
import { composeDoneCheckComment } from '../../../src/core/done-when-line.js'
import { REVIEW_BLOCK_MARKER } from '../../../src/core/review-standard.js'
import { RUN_OUTPUT_COMMENT, runCommentText } from '../../../src/core/run-step.js'
import { notACommandMarker, skippedCmdLineMarker } from '../../../src/done-check/done-check.js'
import { statusCommentText } from '../../../src/producer/common/status-comment.js'
import { unsetVariableComment } from '../../../src/github-writes/post-merge.js'
import { clearDayBody } from '../../../packages/hub/src/clear-day.js'
import { MARKER_COMMENT_KINDS, commentBodyOf, isMarkerComment } from '../../../packages/hub/src/marker-comment.js'

// One real writer call per kind; the key is the kind's name.
const WRITTEN: Record<string, string> = {
  status: statusCommentText({ status: 'deferred', reason: 'later', until: '2026-12-01' }),
  brief: briefCommentText('abc1234', '## For the owner\nWhat: x'),
  run: runCommentText({ when: { kind: 'now', sha: 'abc1234def' }, where: { machine: 'Beta', repo: 'o/r', ref: 'abc1234def', dir: '.' }, command: 'pulumi preview', changes: 'read-only' }),
  'run-output': RUN_OUTPUT_COMMENT,
  questions: `${briefCommentText('abc1234', 'x')}\n${questionsCommentText([])}`,
  review: `Fixed both.\n\n<!-- ${REVIEW_BLOCK_MARKER} {"procedure":"moscow","sha":"abc","findings":[]} -->`,
  'cmd-not-a-command': `${notACommandMarker('abc1234')}\nDone-when cmd item 1 runs \`GET\`, which is not a command`,
  'cmd-line-skipped': `${skippedCmdLineMarker('abc1234')}\ndocketship done-check at \`abc1234\` skipped this Done-when line`,
  'done-check': composeDoneCheckComment('docketship done-check at `abc1234` (node 24): 1 passed, 0 failed, 0 unrunnable of 1\n', null),
  'cmd-lint-backfill': `<!-- docketship:cmd-lint-backfill -->\ndocketship#3484: done-check would run these lines`,
  'clear-day': clearDayBody('2026-12-24', 'clear', 20, [], 'abc1234'),
  'marked-reviewed': 'Marked reviewed by alice in docketship at abc1234.',
  'post-merge-unset': unsetVariableComment({ subject: 'pr:o/r#9', repo: 'o/r', pr: 9, mergeSha: 'abc1234', repoDir: '/x' }, [{ item: 'cmd: post-deploy `psql "$DATABASE_URL"` exits 0', reason: 'the command reads $DATABASE_URL' }]).body,
}

describe('isMarkerComment', () => {
  it('has one written sample for every kind in the list, and no sample without a kind', () => {
    expect(Object.keys(WRITTEN).sort()).toEqual(MARKER_COMMENT_KINDS.map((kind) => kind.name).sort())
  })

  it.each(Object.entries(WRITTEN))('reads the %s comment its writer produces as docketship\'s own', (name, body) => {
    expect(isMarkerComment(body)).toBe(true)
    expect(MARKER_COMMENT_KINDS.find((kind) => kind.name === name)?.matches(body)).toBe(true)
  })

  it('reads a person\'s comment, a quoted marker and an empty body as not docketship\'s', () => {
    expect(isMarkerComment('looks good to me')).toBe(false)
    expect(isMarkerComment('')).toBe(false)
    expect(isMarkerComment(`> ${WRITTEN.status}`)).toBe(false)
  })

  it('names every `<!-- docketship:NAME` marker the source writes, except one that is not a comment', () => {
    const files = execFileSync('/usr/bin/grep', ['-rlE', '<!-- ?docketship:[a-z-]+', 'src', 'packages', '--include=*.ts', '--include=*.md', '--exclude=*.test.ts'], { encoding: 'utf8' }).split('\n').filter((file) => file !== '')
    const found = new Set<string>()
    for (const file of files) {
      const text = execFileSync('/bin/cat', [file], { encoding: 'utf8' })
      // A line that only documents a marker (`//`, `/**`, ` *`) writes none.
      const code = text.split('\n').filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line)).join('\n')
      for (const match of code.matchAll(/<!-- ?docketship:([a-z-]+)/g)) found.add(match[1] ?? '')
    }
    // `shared-check` opens an issue body (`packages/hub/src/github-read/shared-checks.ts`) and `park` sits under its `## Parked` (`src/core/park-question.ts`); neither is a comment.
    // `start` and `end` fence the docketship block in a user's `~/.claude/CLAUDE.md` (`src/skills/claude-instructions.ts`); a GitHub comment never carries them.
    const names = new Set(MARKER_COMMENT_KINDS.map((kind) => kind.name))
    // `waiting-on` ends a thread's final message (`src/templates/_contract.md`, `packages/contracts/src/waiting-on.ts`); the thread never posts it as a GitHub comment.
    const notComments = new Set(['shared-check', 'park', 'start', 'end', 'waiting-on'])
    expect([...found].filter((name) => !notComments.has(name) && !names.has(name))).toEqual([])
  })
})

describe('commentBodyOf', () => {
  it('reads the body from an issue_comment, a pull_request_review_comment and a pull_request_review patch', () => {
    expect(commentBodyOf({ event: 'issue_comment', state: { comment: { body: 'a' } } })).toBe('a')
    expect(commentBodyOf({ event: 'pull_request_review_comment', state: { comment: { body: 'b' } } })).toBe('b')
    expect(commentBodyOf({ event: 'pull_request_review', state: { review: { body: 'c' } } })).toBe('c')
  })

  it('reads an empty body from any other event, a missing state, or a non-string body', () => {
    expect(commentBodyOf({ event: 'push', state: { comment: { body: 'x' } } })).toBe('')
    expect(commentBodyOf({ event: 'issue_comment' })).toBe('')
    expect(commentBodyOf({ event: 'pull_request_review', state: { review: { body: null } } })).toBe('')
  })
})
