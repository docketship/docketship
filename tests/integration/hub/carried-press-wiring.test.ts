// docketship#5139: the booted hub runs the pass that merges a carried press. The press is already in the shared `merge-pressed` set, as the `merge` verb left it
// (tests/integration/hub/row-github-verbs.test.ts), and GitHub reads the head its update made with green checks. A fake `gh` serves both tokens.
import { afterEach, describe, expect, it } from 'vitest'
import { startHubServer, type RunningHub } from '../../../packages/hub/src/serve.ts'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import type { TokenBroker } from '../../../src/github-app/token-broker.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { isMergeChecksRead, mergeChecksResponse } from '../../helpers/merge-checks-gh.js'

const REPO = 'acme/widgets'
const HEAD = 'a'.repeat(40)
const UPDATED = 'b'.repeat(40)
const BASE_TIP = 'c'.repeat(40)
const broker: TokenBroker = { kind: 'app', tokenFor: async () => 'ghs_fake', cachedTokenFor: () => null, scopedTokenFor: async () => ({ token: 'ghs_fake', expiresAt: 4_000_000_000_000, cached: false }) }

const hubs: RunningHub[] = []
afterEach(async () => {
  for (const hub of hubs.splice(0)) await hub.stop()
})

/** Polls in 20 ms steps, for at most 5 s, until `done` holds. */
async function until(done: () => boolean | Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 250 && !(await done()); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 20))
}

describe('the hub server finishes a carried press (docketship#5139)', () => {
  it('merges the updated head on its own pass, marks it reviewed and empties the set', async () => {
    const calls: string[][] = []
    let state = 'OPEN'
    const run = async (args: readonly string[]): Promise<{ stdout: string; stderr: string }> => {
      calls.push([...args])
      const line = args.join(' ')
      const answer = ((): unknown => {
        if (args[0] === 'pr' && args[1] === 'view') return { state, isDraft: false, mergeable: 'MERGEABLE', labels: [], headRefOid: UPDATED, baseRefName: 'develop', closingIssuesReferences: [] }
        if (args[0] === 'repo' && args[1] === 'view') return { defaultBranchRef: { name: 'develop' } }
        if (args[0] === 'pr' && args[1] === 'merge') {
          state = 'MERGED'
          return {}
        }
        if (line === `api repos/${REPO}/commits/${UPDATED}`) return { parents: [{ sha: HEAD }, { sha: BASE_TIP }], committer: { login: 'web-flow' }, commit: { verification: { verified: true } } }
        if (line === `api repos/${REPO}/compare/develop...${BASE_TIP}?per_page=1`) return { status: 'behind' }
        if (line === `api repos/${REPO}/rules/branches/develop?per_page=100`) return []
        return undefined
      })()
      if (isMergeChecksRead([...args])) return { stdout: mergeChecksResponse(UPDATED, [{ __typename: 'CheckRun', name: 'gate', status: 'COMPLETED', conclusion: 'SUCCESS' }]), stderr: '' }
      if (answer === undefined) throw new Error(`unexpected gh ${line}`)
      return { stdout: JSON.stringify(answer), stderr: '' }
    }
    const store = createMemoryStateStore()
    await store.putRecords('merge-pressed', { [`pr:${REPO}#91`]: { head: HEAD, updated: null, base: 'develop', checks: ['gate'], at: new Date().toISOString() } })
    const hub = await startHubServer({ port: 0, token: 'test-token', version: 'test', store, broker, repos: () => [], allowCommands: true, log: () => undefined, hubStore: openHubStore({ path: ':memory:' }), gh: { run }, pressPassMs: 20 })
    hubs.push(hub)

    await until(async () => Object.keys(await store.getAllRecords('merge-pressed')).length === 0)
    expect(calls.filter((c) => c[0] === 'pr' && c[1] === 'merge')).toEqual([['pr', 'merge', '91', '--repo', REPO, '--squash', '--match-head-commit', UPDATED]])
    expect(await store.getAllRecords('merge-pressed')).toEqual({})
    await until(async () => Object.keys(await store.getAllRecords('reviewed')).length > 0)
    expect(await store.getAllRecords('reviewed')).toMatchObject({ [`pr:${REPO}#91`]: { headSha: UPDATED } })
  })
})
