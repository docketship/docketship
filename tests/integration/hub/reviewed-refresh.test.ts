// #2230: a bridge's `mark-reviewed` writes the shared `reviewed` set; the hub reloads it on its ledger refresh and the rows stamp moves, so the row reads reviewed within one refresh.
import { afterEach, describe, expect, it } from 'vitest'
import { withKeyPrefix } from '../../../packages/hub/src/prefixed-store.ts'
import { startHubServer, type RunningHub } from '../../../packages/hub/src/serve.ts'
import type { TokenBroker } from '../../../src/github-app/token-broker.js'
import { createStateStoreMirrorStore } from '../../../src/github-mirror/state-store-mirror.js'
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

const factsOf = async (hub: RunningHub): Promise<string> => {
  const res = await fetch(`${hub.url}/api/rows/${encodeURIComponent(KEY)}`, { headers: auth })
  return ((await res.json()) as { state: { facts: { kind: string } } }).state.facts.kind
}

describe('the hub reloads the shared reviewed set (#2230)', () => {
  it('a PR a bridge marks reviewed reads mergeable on the hub after the next ledger refresh', async () => {
    const raw = createMemoryStateStore()
    const mirror = createStateStoreMirrorStore({ store: withKeyPrefix(raw, 'hub:') })
    await mirror.saveIssues(REPO, [], [], [])
    await mirror.savePrs(REPO, [{ number: 32, title: 'feat: x', state: 'open', draft: false, headSha: SHA, headRef: 'story/32-x', baseRef: 'develop', updatedAt: '2026-11-05T11:00:00Z', labels: [], checks: 'unknown', ext: { url: `https://github.com/${REPO}/pull/32`, mergeable: 'MERGEABLE', closingIssues: [], body: '', reviewDecision: null, files: [], filesTruncated: false } }], [32], [])
    await mirror.saveMeta(REPO, { repo: REPO, defaultBranch: 'develop', etag: null })
    const hub = await startHubServer({ port: 0, token: TOKEN, version: 'test', store: raw, broker, gh, repos: () => [REPO], allowCommands: true, log: () => undefined, ledgerPollMs: 20 })
    cleanups.push(() => hub.stop())
    expect(await factsOf(hub)).toBe('needs-review')
    // The bridge's side: its reader over the same shared store.
    const bridge = createSharedReviewed({ store: raw, now: () => new Date('2026-11-05T12:00:00Z') })
    bridge.mark(KEY, SHA)
    await bridge.flush()
    let facts = await factsOf(hub)
    for (let attempt = 0; attempt < 100 && facts !== 'mergeable'; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20))
      facts = await factsOf(hub)
    }
    expect(facts).toBe('mergeable')
  })
})
