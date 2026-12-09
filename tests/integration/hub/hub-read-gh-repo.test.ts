// docketship#3587: the hub's merge-time, release and CI run-time reads run on `github.readGh`, the installation-token runner, which throws "A GitHub read needs a repo to pick its installation token"
// for a call that names no `opts.repo`. This test builds the hub's github over a fake installation broker and a recording `gh`, runs each read through `readGh`, and checks every call carried its repo.
import { describe, expect, it } from 'vitest'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.js'
import { createHubGithub } from '../../../packages/hub/src/github.ts'
import { createEnvFeeds } from '../../../packages/hub/src/env-feeds.ts'
import { createReleaseSources } from '../../../packages/hub/src/release-sources.ts'
import { ghMergedPrs } from '../../../packages/hub/src/bug-service.ts'
import type { TokenBroker } from '../../../src/github-app/token-broker.ts'

const REPO = 'acme/app'
const TOKEN = 'ghs_fake_installation_token'
const NEEDS_A_REPO = 'A GitHub read needs a repo'

interface Call {
  args: string[]
  token: string | undefined
}

function rig() {
  const calls: Call[] = []
  const warnings: string[] = []
  const out = (stdout: string) => ({ stdout, stderr: '', code: 0 }) as never
  const gh = {
    run: async (args: readonly string[], opts?: { env?: NodeJS.ProcessEnv }) => {
      calls.push({ args: [...args], token: opts?.env?.GH_TOKEN })
      const [first, second = ''] = args
      if (first === 'pr') return out('[]')
      if (first === 'run') return out('[]')
      if (second.endsWith('/contents/.pipecraftrc')) return out(Buffer.from('finalBranch: main\n').toString('base64'))
      if (second.includes('/compare/')) return out(JSON.stringify({ aheadBy: 0, titles: [], lastMergeAt: null }))
      return out('')
    },
  }
  const broker: TokenBroker = {
    kind: 'app',
    tokenFor: async () => TOKEN,
    cachedTokenFor: () => TOKEN,
    mintScoped: async () => null,
  } as unknown as TokenBroker
  const github = createHubGithub({ store: createMemoryStateStore(), repos: [REPO], gh, broker, log: (message) => void warnings.push(message) })
  const readGh = github.readGh
  if (readGh === undefined) throw new Error('the hub github has no readGh')
  return { calls, warnings, readGh, github }
}

describe('hub reads on the installation-token runner', () => {
  it('reads the merge-time and CI run-time feeds of a repo with its installation token and warns about no repo', async () => {
    const { calls, warnings, readGh } = rig()
    const feeds = createEnvFeeds({ gh: readGh, repos: () => [REPO], defaultBranch: async () => 'develop', now: () => new Date('2026-11-14T00:00:00Z'), windowMs: 60_000, warn: (m) => void warnings.push(m) })
    await feeds.mergedAt(new Date('2026-11-14T00:00:00Z'))
    await feeds.ciRuns(new Date('2026-11-14T00:00:00Z'))
    expect(warnings.filter((m) => m.includes(NEEDS_A_REPO))).toEqual([])
    expect(calls.map((c) => c.args.slice(0, 2).join(' '))).toEqual(['pr list', 'run list'])
    expect(calls.every((c) => c.token === TOKEN)).toBe(true)
  })

  it('reads the release facts of a repo with its installation token and warns about no repo', async () => {
    const { calls, warnings, readGh } = rig()
    const sources = createReleaseSources({ gh: readGh, repos: () => [REPO], bugs: async () => [], now: () => new Date('2026-11-14T00:00:00Z'), windowMs: 60_000, warn: (m) => void warnings.push(m) })
    await sources.facts()
    expect(warnings.filter((m) => m.includes(NEEDS_A_REPO))).toEqual([])
    expect(calls.length).toBeGreaterThan(0)
    expect(calls.every((c) => c.token === TOKEN)).toBe(true)
  })

  it('opens a release by running the pipeline workflow with the installation token of its repo', async () => {
    const { calls, readGh } = rig()
    const sources = createReleaseSources({ gh: readGh, repos: () => [REPO], bugs: async () => [], now: () => new Date('2026-11-14T00:00:00Z'), windowMs: 60_000, warn: () => undefined })
    await sources.open(REPO)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.token).toBe(TOKEN)
  })

  it('reads the merged PRs a bug fix counts with its installation token', async () => {
    const { calls, readGh } = rig()
    await ghMergedPrs(readGh)(REPO)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.token).toBe(TOKEN)
  })
})
