import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { defaultAuditLoader } from '../../src/cli/commands/audit-cli.js'
import { computeMeasures } from '../../src/audit/measures.js'
import type { AuditPr } from '../../src/audit/types.js'
import { testConfig } from '../helpers/config.js'
import { tmpDir } from '../helpers/tmp.js'

// docketship#4341: `docketship audit` (and `audit-daily`) load a repo's policy through `defaultAuditLoader`; the repo file's `merge_freeze` windows must reach
// `green-unmerged`, which lists no PR of a repo whose merge lane is frozen. The T3, ledger, hub and PR readers are stubbed; the repo file comes through a fake `gh`.

const green: AuditPr = {
  number: 7, url: 'u', title: 't', isDraft: false, checks: 'success', mergeable: 'MERGEABLE', reviewDecision: null, headRef: 'story/x', baseRef: 'develop', headSha: 'a',
  labels: [], createdAt: '2026-10-24T00:00:00.000Z', body: '', files: ['src/a.ts'], filesTruncated: false, lastPushAt: '2026-10-24T00:00:00.000Z',
}

vi.mock('../../src/audit/t3-source.js', () => ({ readRepoThreads: () => [] }))
vi.mock('../../src/audit/ledger-source.js', () => ({ defaultLedgerPath: () => '/nonexistent/ledger.db', readLedgerFailures: async () => [] }))
vi.mock('../../src/audit/merge-lane-source.js', () => ({ readMergeLaneRecords: async () => [] }))
vi.mock('../../src/audit/github-source.js', () => ({ readOpenPrs: async () => [green], readLabelledIssues: async () => [], readMergedPrs: async () => [] }))

const window = { since: '2026-10-23T00:00:00.000Z', until: '2026-10-25T00:00:00.000Z' }
const now = new Date('2026-10-25T00:00:00.000Z')
const REPO_FILE = ['auto_merge: true', 'risk: low', 'merge_freeze:', '  - from: 2026-10-24T00:00:00Z', '    to: 2026-10-26T00:00:00Z', '    reason: release freeze', ''].join('\n')

let configPath: string
beforeEach(() => {
  configPath = join(tmpDir('audit-loader-freeze-'), 'config.json')
  writeFileSync(configPath, JSON.stringify(testConfig()))
})

const ghServing = (file: string | null) => ({
  run: async (args: string[]) => {
    if (!args.some((a) => a.endsWith('/contents/.github/docketship.yml'))) throw new Error(`unexpected gh call: ${args.join(' ')}`)
    if (file === null) throw Object.assign(new Error('gh: Not Found (HTTP 404)'), { stdout: 'HTTP/2.0 404 Not Found\n\n{}' })
    return { stdout: `HTTP/2.0 200 OK\nEtag: "e1"\n\n${file}`, stderr: '', exitCode: 0 }
  },
})

const greenUnmerged = async (file: string | null, at: Date) => {
  const load = defaultAuditLoader({ configPath, t3Db: '/nonexistent/t3.db', ledgerDb: '/nonexistent/ledger.db', gh: ghServing(file) as never, now: at, err: () => undefined })
  const data = await load('o/r', window)
  return { data, measure: computeMeasures(data, window, at).find((m) => m.id === 'green-unmerged') }
}

describe('audit loader merge_freeze (docketship#4341)', () => {
  it('lists none of the repo\'s green PRs while a merge_freeze window is open', async () => {
    const { data, measure } = await greenUnmerged(REPO_FILE, now)
    expect(data.policy.mergeFreeze).toEqual([{ from: '2026-10-24T00:00:00Z', to: '2026-10-26T00:00:00Z', reason: 'release freeze' }])
    expect(measure).toMatchObject({ value: '0', over: false })
  })

  it('lists the green PR again once the window has closed', async () => {
    expect((await greenUnmerged(REPO_FILE, new Date('2026-10-26T00:00:00.000Z'))).measure).toMatchObject({ value: '1 (#7)', over: true })
  })

  it('reads no window for a repo with no repo file', async () => {
    expect((await greenUnmerged(null, now)).data.policy.mergeFreeze ?? []).toEqual([])
  })
})
