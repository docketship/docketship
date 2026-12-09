// #1078: the contract test records every T3Client call as a fixture the shared FakeT3 serves. The recorder wraps a
// client, writes one entry per (method, input) with the last output, and normalizes volatile values (uuids, dates,
// temp paths) so two runs of the same scenario produce the same file — the nightly diff then only fires on a real
// protocol change.
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { T3Client } from '../../src/t3/client.js'
import { fakeT3 } from '../helpers/fakes/t3.js'
import { loadFixtures, normalizeFixture, recordT3 } from '../helpers/fakes/t3-fixtures.js'
import { tmpDir } from '../helpers/tmp.js'

const base: T3Client = fakeT3({
  environment: async () => ({ serverVersion: '0.9.0', orchestrationProtocolVersion: 2, environmentId: randomUUID() }),
  shell: async () => ({ projects: [{ id: randomUUID(), workspaceRoot: tmpdir() }], threads: [{ id: randomUUID(), projectId: randomUUID(), worktreePath: join(tmpdir(), 'wt'), branch: 'story/E:E-1', archivedAt: null, settledAt: null, lineage: null }] }),
  createProject: async (input) => ({ id: input.projectId, workspaceRoot: input.workspaceRoot }),
}).t3

function recordFile(): string {
  return join(tmpDir('t3-contract-record-'), 'responses.json')
}

describe('the contract recorder (#1078)', () => {
  it('records one entry per (method, input) with the last output, and normalizes volatile values', async () => {
    const path = recordFile()
    const t3 = recordT3(base, path)
    await t3.environment()
    await t3.shell()
    await t3.shell()
    await t3.launchThread({ commandId: randomUUID(), threadId: randomUUID(), projectId: randomUUID(), title: 'Contract thread', modelSelection: { instanceId: 'claudeAgent', model: 'claude-haiku-4-5-20251001' }, runtimeMode: 'approval-required', interactionMode: 'plan', messageId: randomUUID(), text: 'the contract test thread exists', worktreePath: join(tmpdir(), 'wt'), branch: 'story/E:E-1' })
    await t3.deleteThread({ commandId: randomUUID(), threadId: randomUUID() })
    await t3.flush()

    const file = JSON.parse(readFileSync(path, 'utf8'))
    expect(file.calls.map((call: { method: string }) => call.method)).toEqual(['environment', 'shell', 'launchThread', 'deleteThread'])
    expect(file.calls[0].output).toEqual({ serverVersion: '0.9.0', orchestrationProtocolVersion: 2, environmentId: '<uuid>' })
    expect(file.calls[1].output).toEqual({ projects: [{ id: '<uuid>', workspaceRoot: '<tmp>' }], threads: [{ id: '<uuid>', projectId: '<uuid>', worktreePath: '<tmp>', branch: 'story/E:E-1', archivedAt: null, settledAt: null, lineage: null }] })
    expect(JSON.stringify(file.calls[2].input)).toMatch(/"<uuid>"/)
    expect(file.calls[2].input.worktreePath).toBe('<tmp>')
    expect(file.calls[2].output).toEqual({ threadId: '<uuid>' })
  })

  it('writes the same file for the same calls, so the nightly diff only fires on a real change', async () => {
    const first = recordFile()
    const second = recordFile()
    const t3a = recordT3(base, first)
    const t3b = recordT3(base, second)
    await Promise.all([t3a.environment().then(() => t3a.shell()), t3b.environment().then(() => t3b.shell())])
    await Promise.all([t3a.flush(), t3b.flush()])
    expect(JSON.parse(readFileSync(first, 'utf8'))).toEqual(JSON.parse(readFileSync(second, 'utf8')))
  })

  // #1098: docketship thread ids read `dk.<base64 story>.<uuid>`. The recorder matched only a string that was a whole
  // uuid, so every nightly run wrote a new thread id and `git diff --exit-code` failed on a protocol that had not changed.
  it('normalizes a uuid inside a longer string, such as a dk. thread id', async () => {
    const launch = (threadId: string) => ({ commandId: randomUUID(), threadId, projectId: randomUUID(), title: 'Contract thread', modelSelection: { instanceId: 'claudeAgent', model: 'claude-haiku-4-5-20251001' }, runtimeMode: 'approval-required' as const, interactionMode: 'plan' as const, messageId: randomUUID(), text: 'the contract test thread exists', worktreePath: join(tmpdir(), 'wt'), branch: 'story/E:E-1' })
    const echo: T3Client = fakeT3({ launchThread: async (input) => ({ threadId: input.threadId }) }).t3
    const files = [recordFile(), recordFile()]
    for (const path of files) {
      const t3 = recordT3(echo, path)
      await t3.launchThread(launch(`dk.c3Rvcnk6Y29udHJhY3Q6RTpFLTE.${randomUUID()}`))
      await t3.flush()
    }
    const [first, second] = files.map((path) => JSON.parse(readFileSync(path, 'utf8')))
    expect(first.calls[0].input.threadId).toBe('dk.c3Rvcnk6Y29udHJhY3Q6RTpFLTE.<uuid>')
    expect(first.calls[0].output).toEqual({ threadId: 'dk.c3Rvcnk6Y29udHJhY3Q6RTpFLTE.<uuid>' })
    expect(first).toEqual(second)
  })

  // #2208: the launch text names docketship's own `src/cli.js` and its pinned node by absolute path. The committed
  // fixture held a local worktree's path and the nightly runs under `/home/runner/_work/docketship/docketship`, so
  // `git diff --exit-code` failed on every scheduled run (42472276214 and the four before it) with no protocol change.
  it("normalizes the docketship checkout's absolute path, which differs between a developer's worktree and the CI runner", async () => {
    const repoRoot = fileURLToPath(new URL('../../', import.meta.url)).replace(/\/$/, '')
    const echo: T3Client = fakeT3({ launchThread: async (input) => ({ threadId: input.threadId }) }).t3
    const path = recordFile()
    const t3 = recordT3(echo, path)
    await t3.launchThread({ commandId: randomUUID(), threadId: randomUUID(), projectId: randomUUID(), title: 'Contract thread', modelSelection: { instanceId: 'claudeAgent', model: 'claude-haiku-4-5-20251001' }, runtimeMode: 'approval-required', interactionMode: 'plan', messageId: randomUUID(), text: `${repoRoot}/node_modules/.pnpm/node@runtime+24.22.2/node_modules/node/bin/node ${repoRoot}/src/cli.js issue-status`, worktreePath: join(tmpdir(), 'wt'), branch: 'story/E:E-1' })
    await t3.flush()
    expect(JSON.parse(readFileSync(path, 'utf8')).calls[0].input.text).toBe('<repo>/node_modules/.pnpm/node@runtime+24.22.2/node_modules/node/bin/node <repo>/src/cli.js issue-status')
  })

  // #2208: the launch text is a `/goal` brief built from `src/templates/`. The recorded copy changed whenever a template
  // changed ("Retired code and docs" was added after the last recording), so the nightly diff failed with no protocol change.
  it('records a /goal launch text as <brief>, so a template edit leaves the fixture unchanged', async () => {
    const echo: T3Client = fakeT3({ launchThread: async (input) => ({ threadId: input.threadId }) }).t3
    const files = [recordFile(), recordFile()]
    for (const [index, path] of files.entries()) {
      const t3 = recordT3(echo, path)
      await t3.launchThread({ commandId: randomUUID(), threadId: randomUUID(), projectId: randomUUID(), title: 'Contract thread', modelSelection: { instanceId: 'claudeAgent', model: 'claude-haiku-4-5-20251001' }, runtimeMode: 'approval-required', interactionMode: 'plan', messageId: randomUUID(), text: `/goal brief version ${index}`, worktreePath: join(tmpdir(), 'wt'), branch: 'story/E:E-1' })
      await t3.flush()
    }
    const [first, second] = files.map((path) => JSON.parse(readFileSync(path, 'utf8')))
    expect(first.calls[0].input.text).toBe('<brief>')
    expect(first).toEqual(second)
  })

  // #1098: `deleteThread` answers `{ sequence }`, T3's global event counter. Two fresh T3 servers running one scenario
  // answered 20 and 27, so the counter's value is not part of the protocol; its being a number is.
  it("normalizes T3's event sequence number, which differs between two fresh servers", async () => {
    const files = [recordFile(), recordFile()]
    for (const [index, path] of files.entries()) {
      const t3 = recordT3(fakeT3({ deleteThread: async () => ({ sequence: 20 + index * 7 }) }).t3, path)
      await t3.deleteThread({ commandId: randomUUID(), threadId: randomUUID() })
      await t3.flush()
    }
    const [first, second] = files.map((path) => JSON.parse(readFileSync(path, 'utf8')))
    expect(first.calls[0].output).toEqual({ sequence: '<n>' })
    expect(first).toEqual(second)
  })

  it('round-trips: the shared FakeT3 replays the recorded fixture back', async () => {
    const path = recordFile()
    const t3 = recordT3(base, path)
    await t3.environment()
    await t3.shell()
    await t3.flush()
    const fake = JSON.parse(readFileSync(path, 'utf8'))
    const { replayT3FromFixtures } = await import('../helpers/fakes/fake-t3.js')
    const replay = replayT3FromFixtures({ fixtures: normalizeFixture(fake), tmpRoot: tmpdir() })
    expect(await replay.t3.environment()).toEqual({ serverVersion: '0.9.0', orchestrationProtocolVersion: 2, environmentId: expect.any(String) })
    const shell = await replay.t3.shell()
    expect(shell.projects).toHaveLength(1)
    expect(shell.projects[0]?.workspaceRoot).toBe(tmpdir())
    expect(shell.threads).toHaveLength(1)
  })
})

describe('the committed fixture file (#1078)', () => {
  it('exists and records the protocol version T3 answered', () => {
    const fixtures = loadFixtures()
    expect(fixtures.t3code).toEqual(expect.any(String))
    const environment = fixtures.calls.find((call) => call.method === 'environment')
    expect(environment?.output ?? null).toMatchObject({ orchestrationProtocolVersion: 2 })
  })
})
