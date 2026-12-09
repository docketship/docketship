import { describe, expect, it } from 'vitest'
import { AgentLinkMessageSchema, type AgentLinkMessage, type AgentLinkThread } from '../../../packages/contracts/src/index.ts'

const thread: AgentLinkThread = {
  threadId: 't-1',
  title: 'Work story #2007',
  projectId: 'p-1',
  createdAt: '2026-11-05T10:00:00.000Z',
  updatedAt: '2026-11-05T10:05:00.000Z',
  settledAt: null,
  archivedAt: null,
  deletedAt: null,
  branch: 'story/2007-contracts',
  worktreePath: '/work/2007',
  parentThreadId: null,
  runs: [{ status: 'running', ordinal: 1, requestedAt: '2026-11-05T10:00:01.000Z', runId: 'r-1', error: null }],
  messages: [{ id: 'm-1', role: 'assistant', createdAt: '2026-11-05T10:01:00.000Z', text: 'hi', streaming: false, createdBy: null }],
  openUserInput: { text: 'Merge?', askedAt: '2026-11-05T10:04:00.000Z' },
  subagents: [{ status: 'running', childThreadId: 't-2' }],
  scheduledTasks: [{ id: 's-1', title: 'check', threadId: 't-1' }],
  modelSelection: { instanceId: 'claude', model: 'claude-sonnet-5-5' },
}

const examples: AgentLinkMessage[] = [
  { v: 1, kind: 'hello', machineId: 'beta', agentVersion: '0.1.0', t3EnvironmentId: 'env-1', bootId: 'boot-1', lastSeq: 0 },
  { v: 1, kind: 'hello', machineId: 'beta', agentVersion: '0.1.0', t3EnvironmentId: null, bootId: 'boot-2', lastSeq: 0, registry: ['acme/app', 'Beta/Thing'] },
  { v: 1, kind: 'registry', registry: ['acme/app'] },
  {
    v: 1, kind: 'registry', registry: ['acme/app'],
    launches: [{ threadId: 't-1', subjectKey: 'story:acme/app#1', kind: 'start', createdAt: '2026-11-05T10:00:00.000Z' }],
    adopted: { 't-2': 'story:acme/app#2' },
    snoozes: [{ subjectKey: 'story:acme/app#3', until: null, fingerprint: 'f' }],
    automation: [{ threadId: 't-1', rule: 'wake', at: '2026-11-05T10:00:00.000Z' }],
  },
  { v: 1, kind: 'snapshot', seq: 1, reason: 'connect', threads: [thread] },
  { v: 1, kind: 'changes', seq: 2, threads: [thread], removedThreadIds: ['t-9'] },
  { v: 1, kind: 'health', ok: false, t3Reachable: false, detail: 'T3 database locked' },
  { v: 1, kind: 'reply', requestId: 'q-1', ok: true, result: { threadId: 't-1' } },
  { v: 1, kind: 'reply', requestId: 'q-9', ok: true, result: {} },
  { v: 1, kind: 'reply', requestId: 'q-2', ok: false, error: { code: 'not-found', message: 'no such thread' } },
  { v: 1, kind: 'resume', afterSeq: 2 },
  {
    v: 1, kind: 'launch', requestId: 'q-3', projectId: 'p-1', title: 'Work story', brief: 'Do it.',
    modelSelection: { instanceId: 'claude', model: 'claude-sonnet-5-5' }, runtimeMode: 'full-access', interactionMode: 'default',
    worktree: { strategy: 'new', baseBranch: 'develop', branch: 'story/x' },
  },
  { v: 1, kind: 'message', requestId: 'q-4', threadId: 't-1', text: 'go on' },
  { v: 1, kind: 'settle', requestId: 'q-5', threadId: 't-1' },
  { v: 1, kind: 'interrupt', requestId: 'q-6', threadId: 't-1' },
  { v: 1, kind: 'delete', requestId: 'q-7', threadId: 't-1' },
  { v: 1, kind: 'open', requestId: 'q-8', threadId: 't-1' },
]

describe('agent link contract', () => {
  it.each(examples.map((m) => [m.kind + (m.kind === 'reply' ? `:${m.ok}` : ''), m] as const))('%s round-trips through JSON unchanged', (_name, message) => {
    expect(AgentLinkMessageSchema.parse(JSON.parse(JSON.stringify(message)))).toEqual(message)
  })

  it('rejects an unknown kind', () => {
    expect(AgentLinkMessageSchema.safeParse({ v: 1, kind: 'teleport', requestId: 'q' }).success).toBe(false)
  })

  it.each([
    ['a command with no requestId', { v: 1, kind: 'settle', threadId: 't-1' }],
    ['an empty threadId', { v: 1, kind: 'interrupt', requestId: 'q', threadId: '' }],
    ['a changes with negative seq', { v: 1, kind: 'changes', seq: -1, threads: [], removedThreadIds: [] }],
    ['a bad error code', { v: 1, kind: 'reply', requestId: 'q', ok: false, error: { code: 'boom', message: 'x' } }],
    ['a snapshot with an unknown reason', { v: 1, kind: 'snapshot', seq: 1, reason: 'because', threads: [] }],
    ['a registry message whose registry is not a list', { v: 1, kind: 'registry', registry: 'acme/app' }],
    ['a registry message with a launch that has no subjectKey', { v: 1, kind: 'registry', registry: [], launches: [{ threadId: 't-1' }] }],
    ['a hello whose registry holds a number', { v: 1, kind: 'hello', machineId: 'm', agentVersion: '1', t3EnvironmentId: null, bootId: 'b', lastSeq: 0, registry: [1] }],
    ['a hello with negative lastSeq', { v: 1, kind: 'hello', machineId: 'm', agentVersion: '1', t3EnvironmentId: null, bootId: 'b', lastSeq: -1 }],
    ['a non-ISO timestamp', { v: 1, kind: 'snapshot', seq: 1, reason: 'connect', threads: [{ ...thread, createdAt: 'yesterday' }] }],
  ])('rejects %s', (_name, message) => {
    expect(AgentLinkMessageSchema.safeParse(message).success).toBe(false)
  })

  it('rejects schema version 2', () => {
    expect(AgentLinkMessageSchema.safeParse({ v: 2, kind: 'resume', afterSeq: 1 }).success).toBe(false)
  })
})
