// #432: `editBody` takes a `rewrite` change: a function of the body it just read. The hub's whole-body writers use it, so an edit made between their read and their write survives.
import { describe, expect, it } from 'vitest'
import { editBody } from '../../src/github-writes/body-edit.js'
import { fakeGitHub } from '../helpers/fakes/github.js'
import { concurrentIssue } from '../helpers/fakes/concurrent-issue.js'

const ghOver = (issue: ReturnType<typeof concurrentIssue>) => fakeGitHub({ run: (args) => issue.serve(args)?.stdout ?? '' })

describe('#432: editBody rewrite', () => {
  it('writes what the function answers for the body it read', async () => {
    const issue = concurrentIssue('a\n')
    const result = await editBody(ghOver(issue), { repo: 'o/r', number: 1, change: { kind: 'rewrite', apply: (body) => `${body}b\n` } })
    expect(result).toMatchObject({ wrote: true, tries: 1 })
    expect(issue.body).toBe('a\nb\n')
  })

  it('writes nothing when the function answers null', async () => {
    const issue = concurrentIssue('a\n')
    const result = await editBody(ghOver(issue), { repo: 'o/r', number: 1, change: { kind: 'rewrite', apply: () => null } })
    expect(result.wrote).toBe(false)
    expect(issue.writes).toEqual([])
  })

  it('runs the function again on the fresh body when another writer edited after the first read', async () => {
    const issue = concurrentIssue('Wrong sentence.\n', { afterRead: (read, held) => (read === 1 ? held.edit('Wrong', 'Right') : undefined) })
    const seen: string[] = []
    const result = await editBody(ghOver(issue), { repo: 'o/r', number: 1, change: { kind: 'rewrite', apply: (body) => (seen.push(body), `${body}tail\n`) } })
    expect(result).toMatchObject({ wrote: true, tries: 2 })
    expect(seen).toEqual(['Wrong sentence.\n', 'Right sentence.\n'])
    expect(issue.body).toBe('Right sentence.\ntail\n')
  })

  it('hands the issue state of the read to the function and passes the run options to every gh call', async () => {
    const issue = concurrentIssue('a\n', { state: 'closed' })
    const opts: unknown[] = []
    const gh = fakeGitHub({ run: (args, o) => (opts.push(o), issue.serve(args)?.stdout ?? '') })
    const states: Array<string | null> = []
    await editBody(gh, { repo: 'o/r', number: 1, opts: { repo: 'o/r' }, change: { kind: 'rewrite', apply: (body, info) => (states.push(info.state), body + 'x') } })
    expect(states).toEqual(['closed'])
    expect(opts).toHaveLength(3)
    expect(opts.every((o) => (o as { repo?: string }).repo === 'o/r')).toBe(true)
  })
})
