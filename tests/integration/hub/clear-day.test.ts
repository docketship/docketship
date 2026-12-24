// docketship#370: the hub records the result of epic #80's clear-day check itself. On a UTC day with 20 or more `develop` merges it reads the Fix rows the way `docketship fix-clear` does
// and posts one comment on the configured epic: `fix-clear: clear on a N-merge day` with the date and the hub's build id, or `fix-clear: not clear` naming each PR a Fix thread can clear.
// A result is posted once per day and kind. No test reaches `gh`, git or T3: the hub's `gh` is a recorder that answers the merge list and the epic's comments.
import { describe, expect, it } from 'vitest'
import { createClearDay } from '../../../packages/hub/src/clear-day.ts'

const REPO = 'acme/app'
const EPIC = 80
const NOW = new Date('2026-12-24T09:30:00.000Z')
const BUILD = '4eebf15'

/** A needs-you Fix row for a red PR, in the shape `GET /api/rows` serves. */
const redRow = (pr: number, over: { why?: string[]; fixNote?: string; stackedOn?: string } = {}): unknown => ({
  kind: 'pr',
  key: `pr:${REPO}#${pr}`,
  presentation: { section: 'needs-you', need: 'fix' },
  state: { facts: { kind: 'red', why: over.why ?? ['checks'], ...(over.stackedOn === undefined ? {} : { stackedOn: over.stackedOn }) } },
  ...(over.fixNote === undefined ? {} : { fixNote: over.fixNote }),
})

interface Rig {
  check: ReturnType<typeof createClearDay>
  /** Every `gh` call, in order. */
  calls: string[][]
  /** The bodies posted to the epic's comments route. */
  posted: string[]
  setNow(at: Date): void
}

function rig(over: { merges: number; rows?: unknown[]; holds?: boolean; mergeListFails?: boolean; existing?: string[]; buildId?: string | null }): Rig {
  const calls: string[][] = []
  const posted: string[] = [...(over.existing ?? [])]
  let now = NOW
  const gh = {
    run: async (args: string[]) => {
      calls.push([...args])
      if (args[0] === 'pr' && args[1] === 'list') {
        if (over.mergeListFails === true) throw new Error('gh: HTTP 502')
        return { stdout: JSON.stringify(Array.from({ length: over.merges }, (_, i) => ({ number: 100 + i }))), stderr: '' }
      }
      if (args[0] === 'api' && args[1] === `repos/${REPO}/issues/${EPIC}/comments` && args.length === 5) {
        // `--paginate --jq '.[].body | @json'`: one JSON string per line.
        return { stdout: posted.map((body) => JSON.stringify(body)).join('\n'), stderr: '' }
      }
      if (args[0] === 'api' && args[1] === `repos/${REPO}/issues/${EPIC}/comments`) {
        const body = args.find((a) => a.startsWith('body='))
        if (body !== undefined) posted.push(body.slice('body='.length))
        return { stdout: '', stderr: '' }
      }
      throw new Error(`unexpected gh call: ${args.join(' ')}`)
    },
  }
  const check = createClearDay({
    repo: REPO,
    epic: EPIC,
    gh,
    rows: async () => over.rows ?? [],
    now: () => now,
    ...(over.buildId === null ? {} : { buildId: over.buildId ?? BUILD }),
    ...(over.holds === undefined ? {} : { holds: async () => over.holds as boolean }),
    warn: () => undefined,
  })
  return { check, calls, posted, setNow: (at) => void (now = at) }
}

describe('hub clear-day record (docketship#370)', () => {
  it('posts one comment on the epic on a 20-merge day with no clearable Fix row: the result line, the date and the build id', async () => {
    const r = rig({ merges: 20, rows: [] })
    expect(await r.check.run()).toBe('posted-clear')
    expect(r.posted).toHaveLength(1)
    expect(r.posted[0]).toContain('fix-clear: clear on a 20-merge day')
    expect(r.posted[0]).toContain('2026-12-24')
    expect(r.posted[0]).toContain(BUILD)
  })

  it('counts a row gated on a person or a stacked PR as no blocker, as `docketship fix-clear` does', async () => {
    const r = rig({
      merges: 23,
      rows: [redRow(41, { fixNote: 'merge hold (touches db/**): the escalated Fix goes out once the hold lifts' }), redRow(42, { stackedOn: 'story/x' }), redRow(43, { why: ['review'] })],
    })
    expect(await r.check.run()).toBe('posted-clear')
    expect(r.posted[0]).toContain('fix-clear: clear on a 23-merge day')
  })

  it('posts no comment on a 19-merge day, and reads no rows', async () => {
    let rowReads = 0
    const calls: string[][] = []
    const check = createClearDay({
      repo: REPO,
      epic: EPIC,
      gh: { run: async (args) => (calls.push([...args]), { stdout: JSON.stringify(Array.from({ length: 19 }, (_, i) => ({ number: i }))), stderr: '' }) },
      rows: async () => (rowReads++, []),
      now: () => NOW,
      buildId: BUILD,
      warn: () => undefined,
    })
    expect(await check.run()).toBe('quiet')
    expect(calls.every((c) => c[0] === 'pr')).toBe(true)
    expect(rowReads).toBe(0)
  })

  it('posts no second comment on a second pass over a recorded day, and a restarted hub reads the epic and posts none', async () => {
    const r = rig({ merges: 21, rows: [] })
    expect(await r.check.run()).toBe('posted-clear')
    expect(await r.check.run()).toBe('recorded')
    expect(r.posted).toHaveLength(1)
    // A new instance has no memory of the first one; the epic's own comment is the record.
    const restarted = createClearDay({ repo: REPO, epic: EPIC, gh: { run: async (args) => (r.calls.push([...args]), args[1] === 'list' ? { stdout: JSON.stringify(Array.from({ length: 21 }, (_, i) => ({ number: i }))), stderr: '' } : args.length === 5 ? { stdout: r.posted.map((b) => JSON.stringify(b)).join('\n'), stderr: '' } : { stdout: '', stderr: '' }) }, rows: async () => [], now: () => NOW, buildId: BUILD, warn: () => undefined })
    expect(await restarted.run()).toBe('recorded')
    expect(r.posted).toHaveLength(1)
  })

  it('posts the result again on the next UTC day', async () => {
    const r = rig({ merges: 20, rows: [] })
    await r.check.run()
    r.setNow(new Date('2026-12-25T00:10:00.000Z'))
    expect(await r.check.run()).toBe('posted-clear')
    expect(r.posted).toHaveLength(2)
    expect(r.posted[1]).toContain('2026-12-25')
  })

  it('posts `fix-clear: not clear` with the PR it names on a 20-merge day with a clearable Fix row, once', async () => {
    const r = rig({ merges: 20, rows: [redRow(40, { why: ['checks', 'conflict'] }), redRow(41)] })
    expect(await r.check.run()).toBe('posted-not-clear')
    expect(await r.check.run()).toBe('recorded')
    expect(r.posted).toHaveLength(1)
    expect(r.posted[0]).toContain('fix-clear: not clear')
    expect(r.posted[0]).toContain(`${REPO}#40`)
    expect(r.posted[0]).toContain('checks, conflict')
    expect(r.posted[0]).toContain(`${REPO}#41`)
    expect(r.posted[0]).toContain('2026-12-24')
    expect(r.posted[0]).toContain(BUILD)
  })

  it('posts `clear` later on a day it first posted `not clear`', async () => {
    const rows: unknown[] = [redRow(40)]
    const r = rig({ merges: 20, rows })
    expect(await r.check.run()).toBe('posted-not-clear')
    rows.length = 0
    expect(await r.check.run()).toBe('posted-clear')
    expect(r.posted).toHaveLength(2)
    expect(r.posted[1]).toContain('fix-clear: clear on a 20-merge day')
  })

  it('writes nothing while this hub does not hold the github class, and nothing when the merge list fails', async () => {
    const notHeld = rig({ merges: 25, holds: false })
    expect(await notHeld.check.run()).toBe('not-held')
    expect(notHeld.calls).toEqual([])
    const failing = rig({ merges: 25, mergeListFails: true })
    await expect(failing.check.run()).resolves.toBe('failed')
    expect(failing.posted).toEqual([])
  })

  it('reads the merges of `develop` since 00:00 UTC of the run day', async () => {
    const r = rig({ merges: 1 })
    await r.check.run()
    expect(r.calls[0]).toEqual(['pr', 'list', '--repo', REPO, '--state', 'merged', '--base', 'develop', '--search', 'merged:>=2026-12-24', '--json', 'number', '--limit', '500'])
  })

  it('names the build as unknown when the hub carries no build id', async () => {
    const r = rig({ merges: 20, buildId: null })
    await r.check.run()
    expect(r.posted[0]).toContain('build unknown')
  })
})
