// docketship#3294: a hub that boots over a SQLite file holding rows with facts kind `needs-james` rewrites them once and journals the count; a second boot journals nothing.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openHubStore } from '../../../src/adapters/hub-store.ts'
import { LOG_FROM_START } from '../../../src/state/state-store.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'
import { GLOBAL_STREAM } from '../../../packages/hub/src/journal.ts'
import { startHubServer, type RunningHub } from '../../../packages/hub/src/serve.ts'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const stored = (kind: string) => ({ kind: 'epic', state: { kind: 'idle', facts: { kind, need: 'verify', detail: 'all stories closed' } } })

describe('a hub booted over stored needs-james rows', () => {
  it('journals the rewritten count once, and a second boot journals none', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'owner-kind-3294-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const path = join(dir, 'hub.sqlite')
    const seed = openHubStore({ path })
    seed.upsert('rows', [
      { key: 'epic:o/r#1', deadlineAt: null, data: stored('needs-james') },
      { key: 'epic:o/r#2', deadlineAt: null, data: stored('needs-james') },
    ])
    seed.close()
    const raw = createMemoryStateStore()
    const events = async () => (await raw.readAfter(`hub:${GLOBAL_STREAM}`, LOG_FROM_START)).map((e) => e.entry as { kind: string; output: { rows: number } })
    const owner = async () => (await events()).filter((e) => e.kind === 'migrate.owner-kind')
    const boot = async (): Promise<RunningHub> => startHubServer({ port: 0, token: 't', version: 'test', store: raw, repos: () => [], log: () => undefined, ledgerPollMs: 20, hubStore: openHubStore({ path }), journalDir: join(dir, 'journal') })

    const first = await boot()
    expect(await owner()).toEqual([expect.objectContaining({ output: { rows: 2 } })])
    await first.stop()

    // The first stop empties the in-memory journal, so an event after this boot would be a second rewrite.
    const second = await boot()
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(await owner()).toEqual([])
    await second.stop()
  })
})
