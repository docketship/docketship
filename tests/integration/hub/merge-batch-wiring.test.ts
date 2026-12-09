// docketship#4084: the hub server builds the merge batch with its deadlines and hands each finished-check delivery to it. A real hub holds the github lease over a fake `gh` that serves both tokens.
import { afterEach, describe, expect, it } from 'vitest'
import { startHubServer, type RunningHub } from '../../../packages/hub/src/serve.ts'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import { createPickerMirrorSource } from '../../../src/github-mirror/adapters/picker-source.js'
import { createHubMirrorStore } from '../../../packages/hub/src/hub-mirror-store.ts'
import type { TokenBroker } from '../../../src/github-app/token-broker.js'
import type { Delivery, DeliverySink, DeliverySource } from '../../../src/producer/runtime/deliveries.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { BATCH_POLICY, BatchGithub, greenPr, headOf } from '../../helpers/batch-github-rig.ts'
import { MIN, REPO } from '../../helpers/runtime-fixtures.ts'

const broker: TokenBroker = { kind: 'app', tokenFor: async () => 'ghs_fake', cachedTokenFor: () => null, scopedTokenFor: async () => ({ token: 'ghs_fake', expiresAt: 4_000_000_000_000, cached: false }) }

const hubs: RunningHub[] = []
afterEach(async () => {
  for (const hub of hubs.splice(0)) await hub.stop()
})

/** Polls in 20 ms steps, for at most 5 s, until `done` holds. */
async function until(done: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 250 && !done(); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 20))
}

describe('the hub server runs the merge batch (docketship#4084)', () => {
  it('builds a candidate for two due PRs and lands both when a relay delivery finishes the candidate\'s check', async () => {
    const prs = [greenPr(7), greenPr(8)]
    const github = new BatchGithub(prs)
    const raw = createMemoryStateStore()
    const hubStore = openHubStore({ path: ':memory:' })
    await createPickerMirrorSource({ store: createHubMirrorStore(hubStore, () => undefined) }).saveWork(REPO, {
      work: { repo: REPO, defaultBranch: 'develop', branches: [], prs: prs.map((p) => ({ number: p.number, title: p.title, url: p.url, isDraft: false, mergeable: 'MERGEABLE', baseRef: 'develop', headRef: p.headRef, headSha: p.headSha ?? '', labels: [], closingIssues: [], checks: 'success', createdAt: p.createdAt, body: '', reviewDecision: null, files: [], filesTruncated: false })) },
      pullsEtag: null, checkEtags: {},
    })
    let sink: DeliverySink | undefined
    const source: DeliverySource = { connect: (s) => { sink = s; s.connected([REPO]); return () => undefined } }
    const hub = await startHubServer({
      port: 0, token: 'test-token', version: 'test', store: raw, broker, source, repos: () => [REPO], allowCommands: true, log: () => undefined,
      // The hub builds the GitHub class over its row feed, which needs a hub store.
      hubStore,
      gh: { run: (args) => github.run(args) },
      automationOwner: { holds: async (cls) => cls === 'github' },
      githubInputs: { writableEpicIds: () => false, knownEpics: () => undefined, postMergeTrigger: async () => undefined, recoverStaleChecks: async () => undefined },
      // Two PRs fill the batch, so the first pass builds the candidate with no form window to wait out.
      rows: { policy: () => ({ repos: { [REPO]: { ...BATCH_POLICY, mergeBatch: { max: 2, formWindowMs: 10 * MIN, testTimeoutMs: 45 * MIN } } } }) },
    })
    hubs.push(hub)

    await until(() => github.candidateMerges().length === 2)
    expect(github.candidateMerges()).toEqual([headOf(7), headOf(8)])
    const candidate = [...github.refs.values()][0] ?? ''
    expect(github.prMerges()).toEqual([])

    github.candidateChecks = 'success'
    sink?.delivery({ id: 'd-1', repo: REPO, event: 'check_run', state: { action: 'completed', check_run: { head_sha: candidate, status: 'completed', conclusion: 'success', name: 'integration' } } } as unknown as Delivery)
    await until(() => github.prMerges().length === 2)
    expect(github.prMerges().map((c) => [c[2], c.at(-1)])).toEqual([['7', headOf(7)], ['8', headOf(8)]])
  })
})
