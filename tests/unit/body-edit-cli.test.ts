// #427: `docketship body-edit <owner/repo> <number> ...` edits a PR or issue body by a named change. It re-reads the body right before it writes,
// writes only when `updated_at` still equals the value the change was computed from, and otherwise re-applies the change to the fresh body.
import { describe, expect, it } from 'vitest'
import { runBodyEdit } from '../../src/cli/commands/body-edit-cli.js'
import { fakeGitHub } from '../helpers/fakes/github.js'

/** One GitHub issue (a PR answers the same `issues/<n>` path): a body and an `updated_at` that moves with every write. */
function fakeIssue(initial: string, hooks: { beforeRead?: (read: number, issue: { body: string; bump(): void }) => void } = {}) {
  const issue = {
    body: initial,
    clock: 0,
    bump() {
      issue.clock += 1
    },
  }
  let reads = 0
  const writes: string[] = []
  const gh = fakeGitHub({
    run: (args) => {
      const isPatch = args.includes('PATCH')
      if (!isPatch) {
        reads += 1
        hooks.beforeRead?.(reads, issue)
        return JSON.stringify({ body: issue.body, updated_at: `2026-12-31T00:00:${String(issue.clock).padStart(2, '0')}Z`, html_url: 'https://github.com/o/r/pull/7' })
      }
      const field = args.find((arg) => arg.startsWith('body='))
      if (field === undefined) throw new Error(`PATCH without a body= field: ${args.join(' ')}`)
      issue.body = field.slice('body='.length)
      writes.push(issue.body)
      issue.bump()
      return JSON.stringify({ body: issue.body })
    },
  })
  return { issue, gh, writes, reads: () => reads }
}

function run(argv: string[], fake: ReturnType<typeof fakeIssue>, files: Record<string, string> = {}) {
  let out = ''
  let err = ''
  return runBodyEdit(argv, { gh: fake.gh, readFile: (path) => files[path] ?? '', out: (t) => void (out += t), err: (t) => void (err += t) }).then((code) => ({ code, out, err }))
}

describe('#427: body-edit appends a block', () => {
  it('writes the block after the existing body when nothing else changed', async () => {
    const fake = fakeIssue('Closes #1\n\nWrong sentence.\n')
    const result = await run(['o/r', '7', '--append-file', 'block.md'], fake, { 'block.md': '## Test summary\n\nscripts/test.sh: 12 passed' })
    expect(result.code).toBe(0)
    expect(fake.issue.body).toBe('Closes #1\n\nWrong sentence.\n\n## Test summary\n\nscripts/test.sh: 12 passed\n')
    expect(fake.writes).toHaveLength(1)
  })

  it('keeps an edit another writer made between the first read and the write', async () => {
    // The incident: the thread read the body, another session corrected a sentence, the thread wrote the whole body back.
    const fake = fakeIssue('Closes #1\n\nWrong sentence.\n', {
      beforeRead: (read, issue) => {
        if (read === 2) {
          issue.body = issue.body.replace('Wrong sentence.', 'Right sentence.')
          issue.bump()
        }
      },
    })
    const result = await run(['o/r', '7', '--append-file', 'block.md'], fake, { 'block.md': '## Test summary' })
    expect(result.code).toBe(0)
    expect(fake.issue.body).toContain('Right sentence.')
    expect(fake.issue.body).not.toContain('Wrong sentence.')
    expect(fake.issue.body).toContain('## Test summary')
    expect(fake.writes).toHaveLength(1)
  })

  it('writes nothing while updated_at differs from the value it read', async () => {
    const fake = fakeIssue('a\n', { beforeRead: (read, issue) => (read % 2 === 0 ? issue.bump() : undefined) })
    const result = await run(['o/r', '7', '--append-file', 'block.md'], fake, { 'block.md': 'b' })
    expect(result.code).toBe(1)
    expect(fake.writes).toHaveLength(0)
  })

  it('stops after 3 tries and names the repo and number', async () => {
    const fake = fakeIssue('a\n', { beforeRead: (read, issue) => (read % 2 === 0 ? issue.bump() : undefined) })
    const result = await run(['o/r', '7', '--append-file', 'block.md'], fake, { 'block.md': 'b' })
    expect(result.code).toBe(1)
    expect(result.err).toContain('o/r#7')
    expect(result.err).toContain('3')
    expect(fake.reads()).toBe(6)
  })

  it('succeeds on the third try when the body settles', async () => {
    const fake = fakeIssue('a\n', { beforeRead: (read, issue) => (read === 2 || read === 4 ? issue.bump() : undefined) })
    const result = await run(['o/r', '7', '--append-file', 'block.md'], fake, { 'block.md': 'b' })
    expect(result.code).toBe(0)
    expect(fake.writes).toHaveLength(1)
    expect(fake.issue.body).toBe('a\n\nb\n')
  })
})

describe('#427: body-edit replaces one exact string', () => {
  it('replaces the string and keeps an edit made after the first read', async () => {
    const fake = fakeIssue('Closes #1\n\nStatus: draft\nNote: wrong\n', {
      beforeRead: (read, issue) => {
        if (read === 2) {
          issue.body = issue.body.replace('Note: wrong', 'Note: right')
          issue.bump()
        }
      },
    })
    const result = await run(['o/r', '7', '--replace', 'Status: draft', '--with', 'Status: ready'], fake)
    expect(result.code).toBe(0)
    expect(fake.issue.body).toBe('Closes #1\n\nStatus: ready\nNote: right\n')
  })

  it('fails and writes nothing when the string is absent', async () => {
    const fake = fakeIssue('Closes #1\n')
    const result = await run(['o/r', '7', '--replace', 'Status: draft', '--with', 'x'], fake)
    expect(result.code).toBe(1)
    expect(result.err).toContain('o/r#7')
    expect(fake.writes).toHaveLength(0)
  })

  it('fails and writes nothing when the string appears twice', async () => {
    const fake = fakeIssue('x\nx\n')
    const result = await run(['o/r', '7', '--replace', 'x', '--with', 'y'], fake)
    expect(result.code).toBe(1)
    expect(fake.writes).toHaveLength(0)
  })

  it('fails when another writer removed the string between the reads', async () => {
    const fake = fakeIssue('Status: draft\n', {
      beforeRead: (read, issue) => {
        if (read === 2) {
          issue.body = 'Status: ready\n'
          issue.bump()
        }
      },
    })
    const result = await run(['o/r', '7', '--replace', 'Status: draft', '--with', 'Status: shipped'], fake)
    expect(result.code).toBe(1)
    expect(fake.issue.body).toBe('Status: ready\n')
  })
})

describe('#427: body-edit usage', () => {
  it.each([
    [['o/r']],
    [['o/r', '7']],
    [['o/r', 'seven', '--append-file', 'f']],
    [['o/r', '7', '--replace', 'a']],
    [['o/r', '7', '--append-file', 'f', '--replace', 'a', '--with', 'b']],
    [['o/r', '7', '--nope']],
  ])('exits 2 and writes nothing for %j', async (argv) => {
    const fake = fakeIssue('a\n')
    const result = await run(argv, fake, { f: 'b' })
    expect(result.code).toBe(2)
    expect(result.err).toContain('usage: docketship body-edit')
    expect(fake.reads()).toBe(0)
  })
})
