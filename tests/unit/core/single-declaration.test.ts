// docketship#1414: each domain type is declared once, in src/core/model.ts, and every other layer imports it.
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  LIVE_RUN_STATUSES,
  REVIEW_DECISIONS,
  RUN_STATUSES,
  SETTLED_RUN_STATUSES,
  SUBAGENT_DONE_STATUSES,
  ThreadFactsSchema,
  isLiveRun,
  isSettledRun,
  isSubagentDone,
  type RunStatus,
} from '../../../src/core/model.js'

const srcRoot = fileURLToPath(new URL('../../../src', import.meta.url))

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return sourceFiles(path)
    return /\.tsx?$/.test(entry.name) ? [path] : []
  })
}

function declarations(name: string): string[] {
  const pattern = new RegExp(`^\\s*export\\s+(?:type|interface)\\s+${name}\\b`, 'm')
  return sourceFiles(srcRoot)
    .filter((file) => pattern.test(readFileSync(file, 'utf8')))
    .map((file) => file.slice(srcRoot.length + 1))
}

describe('one declaration per domain type (#1414)', () => {
  for (const name of ['LaunchRecord', 'LaunchKind', 'Checks', 'Mergeable', 'OpenTool', 'ReviewItem', 'ReviewDecision']) {
    it(`${name} is declared only in core/model.ts`, () => {
      expect(declarations(name)).toEqual(['core/model.ts'])
    })
  }

  it('the launch error code union has one name, LaunchFailureCode', () => {
    expect(declarations('LaunchFailureCode')).toEqual(['core/model.ts'])
    expect(declarations('LaunchErrorCode')).toEqual([])
  })

  it('the work-graph registry policy no longer shares the name RepoPolicy with the bridge policy', () => {
    expect(declarations('RepoPolicy')).toEqual(['core/model.ts'])
  })
})

describe('RUN_STATUSES and LIVE_RUN_STATUSES (#1414)', () => {
  it('lists the ten run statuses in the order T3 writes them', () => {
    expect([...RUN_STATUSES]).toEqual(['preparing', 'queued', 'starting', 'running', 'waiting', 'completed', 'interrupted', 'failed', 'cancelled', 'rolled_back'])
  })

  it('lists the five live statuses', () => {
    expect([...LIVE_RUN_STATUSES]).toEqual(['preparing', 'queued', 'starting', 'running', 'waiting'])
  })

  it('isLiveRun is true for each live status and false for each settled one', () => {
    const live = new Set<string>(LIVE_RUN_STATUSES)
    for (const status of RUN_STATUSES) expect(isLiveRun(status)).toBe(live.has(status))
    expect(isLiveRun('not-a-status')).toBe(false)
  })

  it('the RunFacts zod enum accepts exactly RUN_STATUSES', () => {
    const run = { ordinal: 1, requestedAt: '2026-11-02T00:00:00.000Z', runId: null }
    const thread = {
      threadId: 't', createdAt: 'a', updatedAt: 'b', settledAt: null, archivedAt: null, deletedAt: null, lastVisitedAt: null,
      branch: null, relationshipToParent: null, parentThreadId: null, pullRequests: [], messages: [], openUserInput: null, subagents: [],
    }
    const parse = (status: string) => ThreadFactsSchema.safeParse({ ...thread, runs: [{ ...run, status }] }).success
    for (const status of RUN_STATUSES) expect(parse(status)).toBe(true)
    expect(parse('paused')).toBe(false)
  })

  it('no file outside core/model.ts spells the live-status list or the full status list', () => {
    const live = /'preparing',\s*'queued',\s*'starting',\s*'running',\s*'waiting'/
    const offenders = sourceFiles(srcRoot)
      .filter((file) => !file.endsWith('/core/model.ts'))
      .filter((file) => live.test(readFileSync(file, 'utf8')))
      .map((file) => file.slice(srcRoot.length + 1))
    expect(offenders).toEqual([])
  })

  it('RunStatus is the union of RUN_STATUSES', () => {
    const status: RunStatus = RUN_STATUSES[0]
    expect(status).toBe('preparing')
  })
})

describe('SETTLED_RUN_STATUSES and ReviewDecision (#1484)', () => {
  it('lists the five settled run statuses', () => {
    expect([...SETTLED_RUN_STATUSES]).toEqual(['completed', 'interrupted', 'failed', 'cancelled', 'rolled_back'])
  })

  it('isSettledRun is the complement of isLiveRun over RUN_STATUSES, and false for an unknown status', () => {
    for (const status of RUN_STATUSES) expect(isSettledRun(status)).toBe(!isLiveRun(status))
    expect(isSettledRun('not-a-status')).toBe(false)
  })

  it('isSubagentDone is true for the four finished subagent statuses only', () => {
    expect([...SUBAGENT_DONE_STATUSES]).toEqual(['completed', 'failed', 'cancelled', 'interrupted'])
    for (const status of SUBAGENT_DONE_STATUSES) expect(isSubagentDone(status)).toBe(true)
    expect(isSubagentDone('running')).toBe(false)
    expect(isSubagentDone('rolled_back')).toBe(false)
  })

  it('lists the three review decisions GitHub reports', () => {
    expect([...REVIEW_DECISIONS]).toEqual(['APPROVED', 'CHANGES_REQUESTED', 'REVIEW_REQUIRED'])
  })

  it('no file outside core/model.ts spells a settled-status list or the review decision list', () => {
    // A list that holds `failed` after `completed`. shell/runtime.ts spells a deliberate three-status policy (#1028) with no `failed`.
    const settled = /\[\s*'completed',[^\]]*'failed'/
    const decisions = /'APPROVED',\s*'CHANGES_REQUESTED'/
    const offenders = sourceFiles(srcRoot)
      .filter((file) => !file.endsWith('/core/model.ts'))
      .filter((file) => {
        const text = readFileSync(file, 'utf8')
        return settled.test(text) || decisions.test(text)
      })
      .map((file) => file.slice(srcRoot.length + 1))
    expect(offenders).toEqual([])
  })
})
