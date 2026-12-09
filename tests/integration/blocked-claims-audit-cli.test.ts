// docketship#4631: `docketship blocked-claims-audit` lists the stories whose newest claimant thread ended blocked and says how many lose autoClose and how many closed with no merged PR. It changes nothing.
import { describe, expect, it } from 'vitest'
import { blockedClaimsAuditMain, type BlockedClaimsAuditIo } from '../../src/cli/commands/blocked-claims-audit-cli.js'
import type { AuditStoryState, AuditThread } from '../../src/core/blocked-claims-audit.js'
import { threadIdFor } from '../../src/core/work.js'

const REPO = 'acme/widgets'
const BANNER = '____________________\nYOU CAN SETTLE THIS ISSUE NOW.\n____________________'
const thread = (n: number, uuid: string, createdAt: string, text: string, over: Partial<AuditThread> = {}): AuditThread => ({
  threadId: threadIdFor(`story:${REPO}#${n}`, uuid),
  createdAt,
  settledAt: createdAt,
  branch: `story/${n}-x`,
  hasPullRequest: false,
  text,
  ...over,
})

const THREADS: AuditThread[] = [
  // #851: ended blocked with the banner, closed with no merged PR.
  thread(851, 'a', '2026-10-30T00:00:00.000Z', `Story #851 is still blocked, and I wrote no code.\n${BANNER}`),
  // #852: an older blocked thread, then a newer build thread with a PR. The newest claimant built it, so it is not listed.
  thread(852, 'a', '2026-11-01T00:00:00.000Z', `Story #852 is still blocked.\n${BANNER}`),
  thread(852, 'b', '2026-11-02T00:00:00.000Z', `Built it.\n${BANNER}`, { hasPullRequest: true }),
  // #853: ended blocked with no banner, still open.
  thread(853, 'a', '2026-11-03T00:00:00.000Z', 'Blocked: the story is blocked on #4.'),
  // #854: a built thread; never listed.
  thread(854, 'a', '2026-11-04T00:00:00.000Z', `Both Done-when items hold.\n${BANNER}`, { hasPullRequest: true }),
  // #855: a cleanup thread (not the story's branch) that said blocked; not a claimant.
  thread(855, 'a', '2026-11-05T00:00:00.000Z', `The story is blocked.\n${BANNER}`, { branch: 'cleanup/records' }),
]

const STATES = new Map<number, AuditStoryState>([
  [851, { state: 'closed', mergedPr: false }],
  [852, { state: 'closed', mergedPr: true }],
  [853, { state: 'open', mergedPr: false }],
  [854, { state: 'closed', mergedPr: true }],
  [855, { state: 'open', mergedPr: false }],
])

function rig(over: Partial<BlockedClaimsAuditIo> = {}) {
  const out: string[] = []
  const err: string[] = []
  const asked: string[] = []
  const io: BlockedClaimsAuditIo = {
    out: (t) => out.push(t),
    err: (t) => err.push(t),
    threads: () => THREADS,
    stories: async (repo) => {
      asked.push(repo)
      return STATES
    },
    ...over,
  }
  return { io, out, err, asked }
}

describe('blocked-claims-audit (#4631)', () => {
  it('lists each story whose newest claimant thread ended blocked, then the three counts', async () => {
    const r = rig()
    expect(await blockedClaimsAuditMain([], r.io)).toBe(0)
    expect(r.out).toHaveLength(3)
    expect(r.out[0]).toMatch(/#851\tclosed\tthread .*\tno merged PR\tbanner: loses autoClose$/)
    expect(r.out[1]).toMatch(/#853\topen\tthread .*\tno merged PR\tno banner$/)
    expect(r.out[2]).toBe('2 listed, 1 lose autoClose, 1 closed with no merged PR')
    expect(r.asked).toEqual([REPO])
  })

  it('prints a zero summary and reads no GitHub state when no thread ended blocked', async () => {
    const r = rig({ threads: () => [THREADS[4] as AuditThread] })
    expect(await blockedClaimsAuditMain([], r.io)).toBe(0)
    expect(r.out).toEqual(['0 listed, 0 lose autoClose, 0 closed with no merged PR'])
    expect(r.asked).toEqual([])
  })

  it('exits 2 with usage on an unknown flag', async () => {
    const r = rig()
    expect(await blockedClaimsAuditMain(['--nope'], r.io)).toBe(2)
    expect(r.err[0]).toContain('usage: docketship blocked-claims-audit')
  })

  it('exits 1 naming the cause when T3 cannot be read', async () => {
    const r = rig({
      threads: () => {
        throw new Error('database is locked')
      },
    })
    expect(await blockedClaimsAuditMain([], r.io)).toBe(1)
    expect(r.err[0]).toContain('database is locked')
  })
})
