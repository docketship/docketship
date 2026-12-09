// reqts/self-healing.md "promotion-cap" (James, 2026-11-09: "we should keep the last 3 release-to-main options only"). When a Pipecraft promotion PR opens, the hub closes the repo's open
// promotion PRs beyond the newest three, one comment each, through its `gh`, while it holds the github lease. No test reaches real `gh`, git or T3.
import { describe, expect, it, vi } from 'vitest'
import { createHubGithub } from '../../../packages/hub/src/github.ts'
import { PROMOTION_PR_CAP, createPromotionCap } from '../../../packages/hub/src/promotion-cap.ts'
import { createEffectClaims } from '../../../src/state/effect-claims.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'

const REPO = 'docketship/docketship'
const promo = (number: number, base = 'main') => ({ number, headRefName: `pipecraft-promote/develop-to-${base}-1.${number}.0`, baseRefName: base })
const comment = (newest: number): string => `Closed: superseded by the newer promotion PR #${newest}. Only the newest three promotion PRs stay open.`

function rig(open: Array<{ number: number; headRefName: string; baseRefName: string }>, over: { holds?: () => Promise<boolean>; withClaims?: boolean } = {}) {
  const calls: string[][] = []
  const warns: string[] = []
  const gh = {
    run: async (args: string[]) => {
      calls.push([...args])
      if (args[0] === 'pr' && args[1] === 'list') return { stdout: JSON.stringify(open), stderr: '' }
      return { stdout: '', stderr: '' }
    },
  }
  const store = createMemoryStateStore()
  const claims = over.withClaims === true ? createEffectClaims({ store, holder: 'hub-a', warn: () => undefined, now: () => new Date('2026-11-09T12:00:00Z') }) : null
  const cap = createPromotionCap({ gh, holds: over.holds ?? (async () => true), claims, warn: (m) => void warns.push(m) })
  const closes = (): string[][] => calls.filter((c) => c[0] === 'pr' && c[1] === 'close')
  return { cap, calls, closes, warns, claims }
}

const opened = (number: number, headRef = promo(number).headRefName, baseRef = 'main') => ({ repo: REPO, number, headRef, baseRef })

describe('promotion-cap: the hub keeps the newest three open promotion PRs', () => {
  it('keeps a cap of three', () => expect(PROMOTION_PR_CAP).toBe(3))

  it('closes every open promotion PR beyond the newest three, with the superseded comment and without deleting a branch', async () => {
    const r = rig([promo(10), promo(14), promo(11), promo(13), promo(12)])
    await r.cap.onOpened(opened(14))
    expect(r.calls[0]).toEqual(expect.arrayContaining(['pr', 'list', '--repo', REPO, '--state', 'open']))
    expect(r.closes().map((c) => c.slice(0, 3))).toEqual([['pr', 'close', '11'], ['pr', 'close', '10']])
    for (const c of r.closes()) {
      expect(c).toEqual(expect.arrayContaining(['--repo', REPO, '--comment', comment(14)]))
      expect(c).not.toContain('--delete-branch')
    }
  })

  it('closes nothing while three or fewer promotion PRs are open', async () => {
    const r = rig([promo(12), promo(13), promo(14)])
    await r.cap.onOpened(opened(14))
    expect(r.closes()).toEqual([])
  })

  it('leaves a plain develop to main PR and a feature PR alone, and counts only promotion heads', async () => {
    const r = rig([promo(20), promo(21), promo(22), promo(23), { number: 99, headRefName: 'develop', baseRefName: 'main' }, { number: 5, headRefName: 'feature/x', baseRefName: 'develop' }])
    await r.cap.onOpened(opened(23))
    expect(r.closes().map((c) => c[2])).toEqual(['20'])
  })

  it('works for the prod base used in Example-Org/example-app', async () => {
    const r = rig([promo(1, 'prod'), promo(2, 'prod'), promo(3, 'prod'), promo(4, 'prod')])
    await r.cap.onOpened({ repo: 'Example-Org/example-app', number: 4, headRef: promo(4, 'prod').headRefName, baseRef: 'prod' })
    expect(r.closes().map((c) => c[2])).toEqual(['1'])
  })

  it('makes no gh call at all for an opened PR that is not a promotion PR', async () => {
    const r = rig([])
    await r.cap.onOpened(opened(7, 'feature/x', 'develop'))
    await r.cap.onOpened(opened(8, 'develop', 'main'))
    expect(r.calls).toEqual([])
  })

  it('writes nothing while this hub does not hold the github lease', async () => {
    const r = rig([promo(1), promo(2), promo(3), promo(4)], { holds: async () => false })
    await r.cap.onOpened(opened(4))
    expect(r.calls).toEqual([])
  })

  it('stops closing when the lease lapses between two closes', async () => {
    let n = 0
    const r = rig([promo(1), promo(2), promo(3), promo(4), promo(5)], { holds: async () => ++n <= 2 })
    await r.cap.onOpened(opened(5))
    expect(r.closes().map((c) => c[2])).toEqual(['2'])
  })

  it('does not close a PR whose effect claim another hub holds, and closes it once when claimed', async () => {
    const r = rig([promo(1), promo(2), promo(3), promo(4)], { withClaims: true })
    await r.cap.onOpened(opened(4))
    await r.cap.onOpened(opened(4))
    expect(r.closes().map((c) => c[2])).toEqual(['1'])
  })

  it('logs a failed close and still tries the next PR', async () => {
    const closed: string[] = []
    const warns: string[] = []
    const gh = {
      run: async (args: string[]) => {
        if (args[1] === 'list') return { stdout: JSON.stringify([promo(1), promo(2), promo(3), promo(4), promo(5)]), stderr: '' }
        if (args[1] === 'close' && args[2] === '2') throw new Error('boom')
        closed.push(args[2] ?? '')
        return { stdout: '', stderr: '' }
      },
    }
    await createPromotionCap({ gh, holds: async () => true, claims: null, warn: (m) => void warns.push(m) }).onOpened(opened(5))
    expect(closed).toEqual(['1'])
    expect(warns.join('\n')).toContain('#2')
  })

  describe('the hub github webhook', () => {
    const frame = (action: string, headRef: string, over: Record<string, unknown> = {}): unknown => ({
      type: 'delivery', id: `d-${action}-${headRef}`, repo: REPO, event: 'pull_request', updatedAt: '2026-11-09T12:00:00Z',
      state: { action, number: 14, pull_request: { number: 14, title: 'promote', state: 'open', draft: false, merged: false, head: { ref: headRef, sha: 'a'.repeat(40) }, base: { ref: 'main' }, ...over } },
    })
    const build = (seen: unknown[]) => createHubGithub({ store: createMemoryStateStore(), repos: [REPO], onPrOpened: (pr) => void seen.push(pr) })

    it('calls onPrOpened with repo, number, head and base for an opened delivery', async () => {
      const seen: unknown[] = []
      await build(seen).applyDelivery(frame('opened', promo(14).headRefName))
      expect(seen).toEqual([{ repo: REPO, number: 14, headRef: promo(14).headRefName, baseRef: 'main', body: '' }])
    })

    it('does not call it for another action', async () => {
      const seen: unknown[] = []
      await build(seen).applyDelivery(frame('synchronize', promo(14).headRefName))
      expect(seen).toEqual([])
    })

    it('closes the old promotion PRs through the check', async () => {
      const r = rig([promo(10), promo(11), promo(12), promo(13), promo(14)])
      const github = createHubGithub({ store: createMemoryStateStore(), repos: [REPO], onPrOpened: (pr) => r.cap.onOpened(pr) })
      await github.applyDelivery(frame('opened', promo(14).headRefName))
      await vi.waitFor(() => expect(r.closes().map((c) => c[2])).toEqual(['11', '10']))
    })
  })
})
