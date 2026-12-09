import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as model from '../../../src/core/model.js';
import { AutomationRecordSchema, LaunchRecordSchema, RULE_NAMES, ThreadFactsSchema, type LaunchRecord } from '../../../src/core/model.js';

const launch: LaunchRecord = {
  threadId: 'dk.abc.u1',
  subjectKey: 'story:acme/app#1',
  kind: 'start',
  commandId: 'c1',
  attempts: 1,
  branch: null,
  createdAt: '2026-10-09T11:40:00.000Z',
  attemptedAt: '2026-10-09T11:40:00.000Z',
  sentAt: null,
  step: 'worktree',
  errorCode: null,
  errorText: null,
  dismissedAt: null,
};

describe('core/model zod schemas', () => {
  it('accepts a well-formed launch record', () => {
    expect(LaunchRecordSchema.safeParse(launch).success).toBe(true);
  });

  it('fails a malformed launch record and names the field', () => {
    const result = LaunchRecordSchema.safeParse({ ...launch, attempts: 'one' });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.issues.map((i) => i.path.join('.'))).toContain('attempts');
  });

  it('fails a launch record with an unknown kind and names the field', () => {
    const result = LaunchRecordSchema.safeParse({ ...launch, kind: 'launch-the-missiles' });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.issues[0]?.path).toEqual(['kind']);
  });

  it('fails an automation record with a missing field and names it', () => {
    const result = AutomationRecordSchema.safeParse({ threadId: 't', rule: 'nudge', key: null, value: null });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.issues[0]?.path).toEqual(['at']);
  });

  it('names a bad field in a thread message', () => {
    const thread = {
      threadId: 't',
      createdAt: 'a',
      updatedAt: 'a',
      settledAt: null,
      archivedAt: null,
      deletedAt: null,
      lastVisitedAt: null,
      branch: null,
      relationshipToParent: null,
      parentThreadId: null,
      pullRequests: [],
      runs: [],
      messages: [{ id: 'm', role: 'robot', createdAt: 'a', text: '', streaming: false, createdBy: null }],
      openUserInput: null,
      subagents: [],
    };
    const result = ThreadFactsSchema.safeParse(thread);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.issues[0]?.path).toEqual(['messages', 0, 'role']);
  });

  // #1032: the rule list lives once; the ledger schema and the record type derive from it.
  it('the automation record schema accepts every rule name in RULE_NAMES', () => {
    expect(RULE_NAMES.length).toBeGreaterThan(20)
    expect(new Set(RULE_NAMES).size).toBe(RULE_NAMES.length)
    for (const rule of RULE_NAMES) {
      const parsed = AutomationRecordSchema.safeParse({ threadId: 't', rule, key: null, value: null, at: '2026-10-09T12:00:00.000Z' })
      expect(parsed.success, rule).toBe(true)
    }
    expect(AutomationRecordSchema.safeParse({ threadId: 't', rule: 'not-a-rule', key: null, value: null, at: '2026-10-09T12:00:00.000Z' }).success).toBe(false)
  })

  // #1419: a schema nothing in src or packages/*/src imports is dead weight; the schema it was checked against drifts unseen.
  it('every schema model.ts exports is imported by a file in src or packages/*/src', () => {
    const repoRoot = join(import.meta.dirname, '../../..');
    const roots = ['src', ...readdirSync(join(repoRoot, 'packages')).map((pkg) => join('packages', pkg, 'src'))].filter((root) => existsSync(join(repoRoot, root)));
    const files = roots.flatMap((root) =>
      (readdirSync(join(repoRoot, root), { recursive: true }) as string[])
        .filter((f) => /\.tsx?$/.test(f) && join(root, f) !== join('src', 'core', 'model.ts'))
        .map((f) => readFileSync(join(repoRoot, root, f), 'utf8')),
    );
    const unused = Object.keys(model)
      .filter((name) => name.endsWith('Schema'))
      .filter((name) => !files.some((text) => new RegExp(`\\b${name}\\b`).test(text)));
    expect(unused).toEqual([]);
  });

  // #1485: the six optional fields the record type carries are in the schema, so z.infer gives the same type and a parse keeps them.
  it('the automation record schema keeps status, payload and the other optional ledger fields', () => {
    const record = {
      threadId: 't',
      rule: 'wake',
      key: 'abc',
      value: 'green',
      at: '2026-10-09T12:00:00.000Z',
      messageId: 'm1',
      status: 'pending',
      attempts: 2,
      attemptedAt: '2026-10-09T12:01:00.000Z',
      commandId: 'c1',
      payload: { action: { rule: 'settle-on-done', threadId: 't', subject: 'story:acme/app#1' }, event: 'checks-green' },
    }
    const parsed = AutomationRecordSchema.safeParse(record)
    expect(parsed.success).toBe(true)
    if (parsed.success) expect(parsed.data).toEqual(record)
    expect(AutomationRecordSchema.safeParse({ ...record, status: 'stuck' }).success).toBe(false)
  })
});
