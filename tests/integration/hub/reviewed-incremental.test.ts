// #3710: with `incrementalDerive` on, a PR held by `touches infra/**` whose head is marked in the shared `reviewed` set derives `mergeable`, and moves there within one pass after the mark.
import { afterEach, describe, expect, it } from 'vitest'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import { DEFAULT_REPO_POLICY } from '../../../src/core/model.ts'
import { createHubMirrorStore } from '../../../packages/hub/src/hub-mirror-store.ts'
import { startHubServer, type RunningHub } from '../../../packages/hub/src/serve.ts'
import type { TokenBroker } from '../../../src/github-app/token-broker.js'
import type { GitHubPort } from '../../../src/ports/types.js'
import { createSharedReviewed } from '../../../src/state/shared-reviewed.js'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'

const TOKEN = 'test-hub-token'
const REPO = 'acme/app'
const SHA = 'b'.repeat(40)
const KEY = `pr:${REPO}#32`
const auth = { Authorization: `Bearer ${TOKEN}` }
const broker: TokenBroker = { kind: 'app', tokenFor: async () => 'ghs_fake', cachedTokenFor: () => null, scopedTokenFor: async () => ({ token: 'ghs_fake', expiresAt: 4_000_000_000_000, cached: false }) }
const gh: Pick<GitHubPort, 'run'> = { run: async () => ({ stdout: '', stderr: '' }) }

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const factsOf = async (hub: RunningHub): Promise<{ kind: string; holds: string[] }> => {
  const res = await fetch(`${hub.url}/api/rows/${encodeURIComponent(KEY)}`, { headers: auth })
  return ((await res.json()) as { state: { facts: { kind: string; holds: string[] } } }).state.facts
}

describe('the incremental derive reads the shared reviewed set (#3710)', () => {
  it('a PR held by touches infra/** reads mergeable after a bridge marks its head reviewed', async () => {
    const raw = createMemoryStateStore()
    const hubStore = openHubStore({ path: ':memory:' })
    const mirror = createHubMirrorStore(hubStore, () => undefined)
    await mirror.saveIssues(REPO, [], [], [])
    await mirror.savePrs(REPO, [{ number: 32, title: 'feat: x', state: 'open', draft: false, headSha: SHA, headRef: 'story/32-x', baseRef: 'develop', updatedAt: '2026-11-05T11:00:00Z', labels: [], checks: 'success', ext: { url: `https://github.com/${REPO}/pull/32`, mergeable: 'MERGEABLE', closingIssues: [], body: '', reviewDecision: null, files: ['infra/x.ts'], filesTruncated: false } }], [32], [])
    await mirror.saveMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: null })
    const policy = { repos: { [REPO]: { ...DEFAULT_REPO_POLICY, risk: 'low' as const, mergeHold: { hold: [], holdPaths: ['infra/**'], labels: [] } } } }
    const hub = await startHubServer({ port: 0, token: TOKEN, version: 'test', store: raw, broker, gh, repos: () => [REPO], allowCommands: true, log: () => undefined, ledgerPollMs: 20, hubStore, incrementalDerive: true, policyFor: () => () => policy })
    cleanups.push(() => hub.stop())
    const before = await factsOf(hub)
    expect(before.kind).toBe('needs-review')
    expect(before.holds).toEqual(['touches infra/**'])
    const bridge = createSharedReviewed({ store: raw, now: () => new Date('2026-11-05T12:00:00Z') })
    bridge.mark(KEY, SHA)
    await bridge.flush()
    let facts = await factsOf(hub)
    for (let attempt = 0; attempt < 100 && facts.kind !== 'mergeable'; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20))
      facts = await factsOf(hub)
    }
    expect(facts.kind).toBe('mergeable')
  })
})
