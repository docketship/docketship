// docketship#2148: the hub decides a story's parked state from its mirror with the bridge's own rule (parkedDecision over parkedQuestions).
import { describe, expect, it } from 'vitest'
import { createParkedReader } from '../../packages/hub/src/parked.ts'
import { threadIdFor } from '../../src/core/work.js'
import type { MirrorIssue } from '../../src/github-mirror/types.js'

const REPO = 'acme/app'
const thread = (n: number): string => threadIdFor(`story:${REPO}#${n}`, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')
const issue = (over: Partial<MirrorIssue>): MirrorIssue => ({ number: 5, title: 's', state: 'open', stateReason: null, body: '', url: 'u', updatedAt: 't', labels: [], comments: [], ...over })
const reader = (issues: MirrorIssue[]) => createParkedReader({ meta: async () => ({ repo: REPO, defaultBranch: 'develop', etag: null }), issue: async (_repo, number) => issues.find((held) => held.number === number) ?? null })

describe('createParkedReader', () => {
  it('is true for a needs-decision issue with an unanswered Parked bullet', async () => {
    expect(await reader([issue({ labels: [{ name: 'needs-decision' }], body: '## Parked\n- Which branch?' })])(thread(5))).toBe(true)
  })
  it('is false for an issue with no parked question', async () => {
    expect(await reader([issue({ body: 'plain' })])(thread(5))).toBe(false)
  })
  it('is false for a Parked bullet without the needs-decision label', async () => {
    expect(await reader([issue({ body: '## Parked\n- Which branch?' })])(thread(5))).toBe(false)
  })
  it('is undefined when the mirror does not hold the issue', async () => {
    expect(await reader([issue({ number: 9 })])(thread(5))).toBeUndefined()
  })
  it('is undefined for a thread that belongs to no story', async () => {
    expect(await reader([issue({})])('hand-thread')).toBeUndefined()
  })
  // docketship#2744: the settle runner asks once per settled thread on every pass, and converting the whole repo for each ask allocated 4.4 GB in about two minutes on a replica of the live hub.
  it('converts only the thread\'s own issue, so another issue the mirror holds is never read past its number', async () => {
    const other = new Proxy(issue({ number: 6 }), {
      get: (target, key) => {
        if (key === 'number') return target.number
        throw new Error(`issue 6 read for ${String(key)}`)
      },
    })
    expect(await reader([other, issue({ labels: [{ name: 'needs-decision' }], body: '## Parked\n- Which branch?' })])(thread(5))).toBe(true)
  })
  // docketship#2744: the hub's store keeps no decoded copy of a repo's issues, so a whole-set read per ask would decode every issue of the repo.
  it('reads its story\'s issue by number and never the repo\'s issue set', async () => {
    const asked: Array<[string, number]> = []
    const mirror = {
      meta: async () => ({ repo: REPO, defaultBranch: 'develop', etag: null }),
      issues: async (): Promise<MirrorIssue[]> => { throw new Error('the whole issue set was read') },
      issue: async (repo: string, number: number) => { asked.push([repo, number]); return issue({ labels: [{ name: 'needs-decision' }], body: '## Parked\n- Which branch?' }) },
    }
    expect(await createParkedReader(mirror)(thread(5))).toBe(true)
    expect(asked).toEqual([[REPO, 5]])
  })
  it('is undefined when the mirror read throws', async () => {
    const throwing = createParkedReader({ meta: async () => { throw new Error('store down') }, issue: async () => null })
    expect(await throwing(thread(5))).toBeUndefined()
  })
})
