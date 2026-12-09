// reqts/queue-merge-landing.md: a PR docketship added to a merge queue gets the post-merge steps once, when its merged delivery arrives.
// The merger, the landing module, the effect claims and the record writer are the real ones; `gh` and the ledger are fakes.
import { describe, expect, it } from 'vitest'
import { createHubGithub } from '../../../packages/hub/src/github.ts'
import { createPostMergeTrigger } from '../../../packages/hub/src/github-inputs-live.ts'
import { createMergeLanding } from '../../../packages/hub/src/merge-landing.ts'
import { MergeRefusedError, createMerger } from '../../../src/github-writes/merge-pr.js'
import type { AutomationAction, AutomationRecord } from '../../../src/core/model.js'
import { createEffectClaims } from '../../../src/state/effect-claims.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { fakeGitHub } from '../../helpers/fakes/github.js'
import { isMergeChecksRead, mergeChecksResponse } from '../../helpers/merge-checks-gh.js'
import { blockerReadAnswer } from '../../helpers/merge-blockers-gh.js'

const REPO = 'Acme/Widgets'
const HEAD = 'headsha1'
const RULES = `repos/${REPO}/rules/branches/develop?per_page=100`
const QUEUE = JSON.stringify([{ type: 'merge_queue' }])
const PLAIN = JSON.stringify([{ type: 'pull_request' }])
const SUBJECT = `pr:${REPO}#91`
const T0 = Date.parse('2026-11-20T12:00:00Z')

const MERGE_SHA = 'mergesha1'

function world(options: { holds?: () => boolean; defaultBranch?: string; realTrigger?: boolean } = {}) {
  const records: AutomationRecord[] = []
  const state = createMemoryStateStore()
  const gh = { rules: QUEUE, prState: 'OPEN', failCloses: false, noMergeCommit: false, closes: [] as string[], merges: [] as string[][], landReads: 0 }
  const fake = fakeGitHub({
    run: (args) => {
      if (args[0] === 'pr' && args[1] === 'view') {
        gh.landReads += 1
        return JSON.stringify({ state: gh.prState, isDraft: false, mergeable: 'MERGEABLE', labels: [], headRefOid: HEAD, baseRefName: 'develop', mergeCommit: gh.noMergeCommit ? null : { oid: MERGE_SHA }, closingIssuesReferences: [{ number: 30, url: `https://github.com/${REPO}/issues/30` }] })
      }
      if (isMergeChecksRead([...args])) return mergeChecksResponse(HEAD, [{ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' }])
      const blockerRead = blockerReadAnswer([...args])
      if (blockerRead !== undefined) return blockerRead
      if (args[0] === 'repo' && args[1] === 'view') return JSON.stringify({ defaultBranchRef: { name: options.defaultBranch ?? 'main' } })
      if (args[0] === 'api' && args[1] === RULES) return gh.rules
      if (args[0] === 'pr' && args[1] === 'merge') {
        gh.merges.push([...args])
        return ''
      }
      if (args.join(' ').includes('state=closed')) {
        if (gh.failCloses) throw new Error('HTTP 500')
        gh.closes.push(args[1] ?? '')
      }
      return ''
    },
  })
  const triggers: Array<Extract<AutomationAction, { rule: 'auto-merge' }>> = []
  const warns: string[] = []
  const plainMerger = createMerger({ gh: fake, reviewed: { get: () => undefined, has: () => false, mark: () => undefined } })
  const build = (): { landing: ReturnType<typeof createMergeLanding>; merger: ReturnType<typeof createMerger> } => {
    const landing = createMergeLanding({
      records: () => records,
      automation: { record: async (_id, record) => void records.push(record) },
      claims: createEffectClaims({ store: state, holder: 'hub', warn: () => undefined, now: () => new Date(T0) }),
      land: (pr) => plainMerger.landMerged(pr),
      postMergeTrigger: options.realTrigger === true
        ? createPostMergeTrigger({ gh: fake, automation: { record: async (_id, record) => void records.push(record) }, repoDirOf: () => '/repos/widgets', now: () => new Date(T0), newId: () => `intent-${records.length}` })
        : async (action) => void triggers.push(action),
      holds: async () => options.holds?.() ?? true,
      now: () => new Date(T0),
      newId: () => `id-${records.length}`,
      warn: (m) => void warns.push(m),
    })
    return { landing, merger: createMerger({ gh: fake, reviewed: { get: () => undefined, has: () => false, mark: () => undefined }, landing: landing.hooks }) }
  }
  return { records, gh, triggers, warns, build }
}

const kinds = (records: readonly AutomationRecord[]) => records.map((r) => r.rule)
const press = { project: REPO, id: SUBJECT, kind: 'pr', url: `https://github.com/${REPO}/pull/91` } as const

describe('the merge queue merges a PR docketship queued', () => {
  it('a lane merge that queued runs closeLinked and the post-merge trigger once, on the merged delivery', async () => {
    const w = world()
    const { landing, merger } = w.build()
    await merger.mergeAtHead({ repo: REPO, number: 91 }, HEAD)
    expect(w.records.map((r) => [r.rule, r.threadId, r.key, JSON.parse(r.value ?? 'null')])).toEqual([['merge-queued', SUBJECT, 'acme/widgets#91', { headSha: HEAD, via: 'lane' }]])
    expect(w.gh.closes).toEqual([])

    w.gh.prState = 'MERGED'
    await landing.onMerged({ repo: 'acme/widgets', number: 91 })
    expect(w.gh.closes).toHaveLength(1)
    expect(w.triggers).toMatchObject([{ rule: 'auto-merge', subject: SUBJECT, pr: { repo: REPO, number: 91 }, headSha: HEAD }])
    expect(kinds(w.records)).toEqual(['merge-queued', 'merge-landed'])

    // A second webhook for the same merge does nothing.
    await landing.onMerged({ repo: 'acme/widgets', number: 91 })
    expect(w.gh.closes).toHaveLength(1)
    expect(w.triggers).toHaveLength(1)
    expect(kinds(w.records)).toEqual(['merge-queued', 'merge-landed'])
  })

  it('a hub restarted after the landing, over the same ledger and claims, repeats nothing', async () => {
    const w = world()
    const first = w.build()
    await first.merger.mergeAtHead({ repo: REPO, number: 91 }, HEAD)
    w.gh.prState = 'MERGED'
    await first.landing.onMerged({ repo: REPO, number: 91 })
    const second = w.build()
    await second.landing.onMerged({ repo: REPO, number: 91 })
    expect(w.gh.closes).toHaveLength(1)
    expect(w.triggers).toHaveLength(1)
  })

  it('a press that queued closes linked issues and runs the post-merge trigger once, on the merged delivery', async () => {
    const w = world()
    const { landing, merger } = w.build()
    await merger.mergeOption(press as Parameters<typeof merger.mergeOption>[0], HEAD)
    expect(w.records.map((r) => JSON.parse(r.value ?? 'null'))).toEqual([{ headSha: HEAD, via: 'press' }])
    w.gh.prState = 'MERGED'
    await landing.onMerged({ repo: REPO, number: 91 })
    expect(w.gh.closes).toHaveLength(1)
    expect(w.triggers).toMatchObject([{ rule: 'auto-merge', subject: SUBJECT, pr: { repo: 'Acme/Widgets', number: 91 }, headSha: HEAD }])
    expect(kinds(w.records)).toEqual(['merge-queued', 'merge-landed'])
  })

  it('a queue merge into the default branch runs the trigger and closes no issue (GitHub closes them)', async () => {
    const w = world({ defaultBranch: 'develop' })
    const { landing, merger } = w.build()
    await merger.mergeAtHead({ repo: REPO, number: 91 }, HEAD)
    w.gh.prState = 'MERGED'
    await landing.onMerged({ repo: REPO, number: 91 })
    expect(w.gh.closes).toEqual([])
    expect(w.triggers).toHaveLength(1)
  })
})

describe('a held PR merged by a Merge press on a base with no merge queue (#4414)', () => {
  it('writes one post-merge-intent record naming the merge commit, and the merged delivery that follows adds none', async () => {
    const w = world({ realTrigger: true })
    const { landing, merger } = w.build()
    w.gh.rules = PLAIN
    await merger.mergeOption(press as Parameters<typeof merger.mergeOption>[0], HEAD)
    const intents = w.records.filter((r) => r.rule === 'post-merge-intent')
    expect(intents.map((r) => [r.threadId, r.key, JSON.parse(r.value ?? 'null')])).toEqual([[SUBJECT, MERGE_SHA, { repo: REPO, pr: 91, repoDir: '/repos/widgets' }]])

    w.gh.prState = 'MERGED'
    await landing.onMerged({ repo: REPO, number: 91 })
    expect(w.records.filter((r) => r.rule === 'post-merge-intent')).toHaveLength(1)
  })

  it('a lane merge on that base leaves the trigger to the auto-merge effect', async () => {
    const w = world()
    const { merger } = w.build()
    w.gh.rules = PLAIN
    await merger.mergeAtHead({ repo: REPO, number: 91 }, HEAD)
    expect(w.triggers).toEqual([])
  })

  it('a refused press writes no intent', async () => {
    const w = world({ realTrigger: true })
    const { merger } = w.build()
    w.gh.rules = PLAIN
    w.gh.merges.push = () => {
      throw new MergeRefusedError('refused')
    }
    await expect(merger.mergeOption(press as Parameters<typeof merger.mergeOption>[0], HEAD)).rejects.toThrow()
    expect(w.records).toEqual([])
  })

  it('a trigger that fails warns, and the press still answers merged', async () => {
    const w = world({ realTrigger: true })
    const { merger } = w.build()
    w.gh.rules = PLAIN
    w.gh.noMergeCommit = true
    await expect(merger.mergeOption(press as Parameters<typeof merger.mergeOption>[0], HEAD)).resolves.toMatchObject({ ok: true })
    expect(w.warns.join('\n')).toContain('reports no merge commit yet')
  })
})

describe('a merged delivery for a PR docketship did not queue', () => {
  it('reads no PR and writes nothing', async () => {
    const w = world()
    const { landing } = w.build()
    await landing.onMerged({ repo: REPO, number: 55 })
    expect(w.gh.landReads).toBe(0)
    expect(w.records).toEqual([])
    expect(w.triggers).toEqual([])
  })
})

describe('a queued PR the queue drops, which a person then merges with the Merge press', () => {
  it('runs closeLinked and the trigger once (the press), and the merged delivery that follows repeats nothing', async () => {
    const w = world()
    const { landing, merger } = w.build()
    await merger.mergeAtHead({ repo: REPO, number: 91 }, HEAD)
    // The queue dropped it and the repo's queue rule is off for the press.
    w.gh.rules = PLAIN
    await merger.mergeOption(press as Parameters<typeof merger.mergeOption>[0], HEAD)
    expect(w.gh.closes).toHaveLength(1)
    expect(kinds(w.records)).toEqual(['merge-queued', 'merge-landed'])
    expect(w.records[1]?.value).toBe('direct')

    w.gh.prState = 'MERGED'
    await landing.onMerged({ repo: REPO, number: 91 })
    expect(w.gh.closes).toHaveLength(1)
    expect(w.triggers).toHaveLength(1)
    expect(kinds(w.records)).toEqual(['merge-queued', 'merge-landed'])
  })

  it('a merged delivery that arrives while the press still holds the merge adds no second trigger', async () => {
    const w = world()
    const { landing, merger } = w.build()
    await merger.mergeAtHead({ repo: REPO, number: 91 }, HEAD)
    w.gh.rules = PLAIN
    w.gh.prState = 'OPEN'
    const during: string[] = []
    // The webhook of the merge arrives before the press's own closeLinked and record.
    const original = w.gh.merges.push.bind(w.gh.merges)
    w.gh.merges.push = (...items: string[][]) => {
      w.gh.prState = 'MERGED'
      void landing.onMerged({ repo: REPO, number: 91 }).then(() => during.push('delivery done'))
      return original(...items)
    }
    await merger.mergeOption(press as Parameters<typeof merger.mergeOption>[0], HEAD)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(during).toEqual(['delivery done'])
    expect(w.gh.closes).toHaveLength(1)
    expect(w.triggers).toHaveLength(1)
    expect(kinds(w.records)).toEqual(['merge-queued', 'merge-landed'])
  })

  it('a refused direct merge frees the hold, so the merged delivery of a later queue merge still lands', async () => {
    const w = world()
    const { landing, merger } = w.build()
    await merger.mergeAtHead({ repo: REPO, number: 91 }, HEAD)
    w.gh.rules = PLAIN
    w.gh.merges.push = () => {
      throw new MergeRefusedError('refused')
    }
    await expect(merger.mergeOption(press as Parameters<typeof merger.mergeOption>[0], HEAD)).rejects.toThrow()
    w.gh.prState = 'MERGED'
    await landing.onMerged({ repo: REPO, number: 91 })
    expect(kinds(w.records)).toEqual(['merge-queued', 'merge-landed'])
    expect(w.triggers).toHaveLength(1)
  })
})

describe('guards', () => {
  it('a PR that does not read MERGED yet lands nothing and keeps the steps owed for the next delivery', async () => {
    const w = world()
    const { landing, merger } = w.build()
    await merger.mergeAtHead({ repo: REPO, number: 91 }, HEAD)
    await landing.onMerged({ repo: REPO, number: 91 })
    expect(kinds(w.records)).toEqual(['merge-queued'])
    w.gh.prState = 'MERGED'
    await landing.onMerged({ repo: REPO, number: 91 })
    expect(kinds(w.records)).toEqual(['merge-queued', 'merge-landed'])
    expect(w.triggers).toHaveLength(1)
  })

  it('a hub that does not hold the github lease lands nothing and takes no claim', async () => {
    const holds = { value: false }
    const w = world({ holds: () => holds.value })
    const { landing, merger } = w.build()
    await merger.mergeAtHead({ repo: REPO, number: 91 }, HEAD)
    w.gh.prState = 'MERGED'
    await landing.onMerged({ repo: REPO, number: 91 })
    expect(kinds(w.records)).toEqual(['merge-queued'])
    expect(w.gh.closes).toEqual([])
    holds.value = true
    await landing.onMerged({ repo: REPO, number: 91 })
    expect(kinds(w.records)).toEqual(['merge-queued', 'merge-landed'])
  })

  it('a failed close frees the claim, writes no record and skips the trigger, so a second delivery tries again', async () => {
    const w = world()
    const { landing, merger } = w.build()
    await merger.mergeAtHead({ repo: REPO, number: 91 }, HEAD)
    w.gh.prState = 'MERGED'
    w.gh.failCloses = true
    await landing.onMerged({ repo: REPO, number: 91 })
    expect(kinds(w.records)).toEqual(['merge-queued'])
    expect(w.triggers).toEqual([])
    expect(w.warns.join('\n')).toMatch(/could not close/)
    w.gh.failCloses = false
    await landing.onMerged({ repo: REPO, number: 91 })
    expect(kinds(w.records)).toEqual(['merge-queued', 'merge-landed'])
    expect(w.triggers).toHaveLength(1)
  })
})

describe('the hub github mirror hands a merged delivery to the landing module', () => {
  const delivery = (id: string): unknown => ({
    type: 'delivery', id, repo: 'acme/widgets', event: 'pull_request', pr: 91, updatedAt: '2026-11-20T12:00:00Z',
    state: { action: 'closed', pull_request: { number: 91, title: 'Queued', state: 'closed', draft: false, merged: true, head: { sha: HEAD, ref: 'story/91' }, base: { ref: 'develop' }, updated_at: '2026-11-20T12:00:00Z', labels: [], body: '' } },
  })

  it('two pull_request closed+merged deliveries of one queue merge run the steps once', async () => {
    const w = world()
    const { landing, merger } = w.build()
    await merger.mergeAtHead({ repo: REPO, number: 91 }, HEAD)
    w.gh.prState = 'MERGED'
    const github = createHubGithub({ store: createMemoryStateStore(), repos: ['acme/widgets'], onMerged: (pr) => landing.onMerged(pr) })
    await github.applyDelivery(delivery('d-1'))
    await github.applyDelivery(delivery('d-2'))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(w.gh.closes).toHaveLength(1)
    expect(w.triggers).toHaveLength(1)
    expect(kinds(w.records)).toEqual(['merge-queued', 'merge-landed'])
  })
})
