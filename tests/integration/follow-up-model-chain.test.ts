// #835: the real chain behind a follow-up: the ledger's launch record, T3's own thread row read from sqlite, the selector pick, and the dispatch.
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import type { ProviderInstance } from '../../src/config/config.js'
import { threadIdFor } from '../../src/core/work.js'
import { createFollowUpModel, dispatchWithFollowUp, type ModelRef } from '../../src/launch/follow-up-model.js'
import { createLedger } from '../../src/launch/ledger.js'
import type { Selection } from '../../src/model-select/index.js'
import { DEFAULT_TABLE } from '../../src/model-select/table.js'
import { openSnapshotStore } from '../../src/producer/runtime/storage.js'
import { readFixtureThreadModel } from '../helpers/t3-thread-model.js'
import { T3Error } from '../../src/t3/errors.js'
import type { DispatchMessageInput } from '../../src/t3/rpc.js'
import { tmpDir } from '../helpers/tmp.js'
import { createThreadsTable } from '../helpers/t3-projection.js'

const THREAD = threadIdFor('story:acme/app#5', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')
const PROVIDERS: ProviderInstance[] = [
  { instanceId: 'claudeAgent', label: 'Claude', models: [{ model: 'claude-opus-5-5', label: 'Opus' }] },
  { instanceId: 'openrouter', label: 'OpenRouter', models: [{ model: 'xiaomi/mimo-v2.6-pro', label: 'MiMo' }] },
]
const LAUNCHED: ModelRef = { instanceId: 'claudeAgent', model: 'claude-opus-5-5', options: [{ id: 'effort', value: 'high' }] }
const PICK: Selection = { modelSelection: { instanceId: 'openrouter', model: 'xiaomi/mimo-v2.6-pro' }, tier: 'daily', kind: 'coding', tierSource: 'rule', lane: 'openrouter', percents: [], notes: [] }

function t3Fixture() {
  const dbPath = join(tmpDir('follow-up-chain-'), 'statev2.sqlite')
  const db = new DatabaseSync(dbPath)
  db.exec('PRAGMA journal_mode=WAL')
  createThreadsTable(db, 'payload-only')
  return {
    dbPath,
    // The thread row T3 holds: what the composer or a dispatch last set.
    setModel(model: ModelRef) {
      db.prepare('INSERT OR REPLACE INTO orchestration_v2_projection_threads VALUES (?, ?)').run(THREAD, JSON.stringify({ modelSelection: model }))
    },
  }
}

function chain(dbPath: string) {
  const ledger = createLedger(openSnapshotStore(':memory:'))
  ledger.setSentModel(THREAD, LAUNCHED)
  const warn = vi.fn<(message: string) => void>()
  const info = vi.fn<(message: string) => void>()
  const followUpModel = createFollowUpModel({
    modelSelect: async () => PICK,
    // The pick's cell is in the table, as a real selector pick always is, so the thread it moves to has a tier.
    table: () => ({ ...DEFAULT_TABLE, 'daily-coding': { ...DEFAULT_TABLE['daily-coding'], openrouter: PICK.modelSelection } }),
    providers: () => PROVIDERS,
    instanceMapOf: () => undefined,
    sentModel: (id) => ledger.sentModel(id),
    recordSentModel: (id, model) => ledger.setSentModel(id, model),
    currentModel: async (id) => readFixtureThreadModel(dbPath, id),
    warn,
    info,
  })
  const dispatch = vi.fn<(input: DispatchMessageInput) => Promise<{ sequence: number }>>(async () => ({ sequence: 1 }))
  const send = (): Promise<{ sequence: number }> => dispatchWithFollowUp({ dispatchMessage: dispatch }, followUpModel, { commandId: 'c', threadId: THREAD, messageId: 'm', text: 'go' })
  return { ledger, warn, info, dispatch, send }
}

describe('a follow-up through the ledger and the T3 thread row (#835)', () => {
  it('overrides the model while T3 still shows the one the launch sent, and records the pick after the dispatch', async () => {
    const t3 = t3Fixture()
    t3.setModel(LAUNCHED)
    const c = chain(t3.dbPath)
    await c.send()
    expect(c.dispatch.mock.calls[0]?.[0].modelSelection).toEqual(PICK.modelSelection)
    expect(c.ledger.sentModel(THREAD)).toEqual(PICK.modelSelection)
  })

  it('sends no modelSelection when the T3 row shows another model than the launch sent', async () => {
    const t3 = t3Fixture()
    t3.setModel({ instanceId: 'claudeAgent', model: 'claude-sonnet-5-5' })
    const c = chain(t3.dbPath)
    await c.send()
    expect('modelSelection' in (c.dispatch.mock.calls[0]?.[0] ?? {})).toBe(false)
    expect(c.ledger.sentModel(THREAD)).toEqual(LAUNCHED)
    expect(c.info).toHaveBeenCalledWith(expect.stringContaining('thread keeps its model'))
  })

  it('sends no modelSelection when only the effort differs on the same model', async () => {
    const t3 = t3Fixture()
    t3.setModel({ ...LAUNCHED, options: [{ id: 'effort', value: 'low' }] })
    const c = chain(t3.dbPath)
    await c.send()
    expect('modelSelection' in (c.dispatch.mock.calls[0]?.[0] ?? {})).toBe(false)
  })

  it('overrides again on the next follow-up once T3 shows the pick the bridge sent, and leaves a hand change alone', async () => {
    const t3 = t3Fixture()
    t3.setModel(LAUNCHED)
    const c = chain(t3.dbPath)
    await c.send()
    t3.setModel(PICK.modelSelection)
    await c.send()
    expect(c.dispatch.mock.calls[1]?.[0].modelSelection).toEqual(PICK.modelSelection)
    t3.setModel(LAUNCHED)
    await c.send()
    expect('modelSelection' in (c.dispatch.mock.calls[2]?.[0] ?? {})).toBe(false)
  })

  it('writes no record when the dispatch fails, so the next follow-up still overrides', async () => {
    const t3 = t3Fixture()
    t3.setModel(LAUNCHED)
    const c = chain(t3.dbPath)
    c.dispatch.mockRejectedValueOnce(new Error('T3 unreachable'))
    await expect(c.send()).rejects.toThrow('T3 unreachable')
    expect(c.ledger.sentModel(THREAD)).toEqual(LAUNCHED)
    await c.send()
    expect(c.dispatch.mock.calls[1]?.[0].modelSelection).toEqual(PICK.modelSelection)
  })

  it('warns naming the problem and sends no modelSelection when the T3 database cannot be read', async () => {
    const c = chain(join(tmpdir(), 'no-such-t3-dir', 'statev2.sqlite'))
    await c.send()
    expect('modelSelection' in (c.dispatch.mock.calls[0]?.[0] ?? {})).toBe(false)
    expect(c.warn).toHaveBeenCalledWith(expect.stringContaining('no-such-t3-dir'))
  })
})

// docketship#1004: T3 resolves a provider instance's enabled state per project, so a follow-up to a thread on a disabled instance is refused.
describe('a follow-up to a thread on a provider instance T3 disabled for the project (#1004)', () => {
  const SONNET = 'claude-sonnet-5'
  const FALLBACK_PROVIDERS: ProviderInstance[] = [
    { instanceId: 'claudeAgent_example-org', label: 'Example-org', models: [{ model: SONNET, label: 'Sonnet' }] },
    { instanceId: 'claudeAgent', label: 'Claude', models: [{ model: SONNET, label: 'Sonnet' }] },
    { instanceId: 'opencode', label: 'OpenRouter', models: [{ model: 'xiaomi/mimo-v2.6-pro', label: 'MiMo' }] },
  ]
  const ON_EXAMPLE_ORG: ModelRef = { instanceId: 'claudeAgent_example-org', model: SONNET }
  const disabled = (instance: string): T3Error =>
    new T3Error(`T3 RPC call to http://127.0.0.1:3774 failed: OrchestrationV2ThreadDispatchError: Provider instance "${instance}" is disabled for project proj-1.`, { outcome: 'rejected' })

  function fallbackChain(providers: ProviderInstance[] = FALLBACK_PROVIDERS) {
    const t3 = t3Fixture()
    t3.setModel(ON_EXAMPLE_ORG)
    const ledger = createLedger(openSnapshotStore(':memory:'))
    ledger.setSentModel(THREAD, ON_EXAMPLE_ORG)
    const warn = vi.fn<(message: string) => void>()
    const followUpModel = createFollowUpModel({
      modelSelect: async () => {
        throw new Error('selector down')
      },
      providers: () => providers,
      instanceMapOf: () => undefined,
      sentModel: (id) => ledger.sentModel(id),
      recordSentModel: (id, model) => ledger.setSentModel(id, model),
      currentModel: async (id) => readFixtureThreadModel(t3.dbPath, id),
      warn,
      info: () => undefined,
    })
    const dispatch = vi.fn<(input: DispatchMessageInput) => Promise<{ sequence: number }>>(async () => ({ sequence: 1 }))
    const send = (): Promise<{ sequence: number }> => dispatchWithFollowUp({ dispatchMessage: dispatch }, followUpModel, { commandId: 'c', threadId: THREAD, messageId: 'm', text: 'go' })
    return { ledger, warn, dispatch, send, t3 }
  }

  it('resends the same message on another instance that lists the thread model, and records the swap', async () => {
    const c = fallbackChain()
    c.dispatch.mockRejectedValueOnce(disabled('claudeAgent_example-org'))
    await c.send()
    expect(c.dispatch).toHaveBeenCalledTimes(2)
    expect('modelSelection' in (c.dispatch.mock.calls[0]?.[0] ?? {})).toBe(false)
    expect(c.dispatch.mock.calls[1]?.[0]).toMatchObject({ commandId: 'c', messageId: 'm', text: 'go', modelSelection: { instanceId: 'claudeAgent', model: SONNET } })
    expect(c.ledger.sentModel(THREAD)).toEqual({ instanceId: 'claudeAgent', model: SONNET })
    expect(c.warn).toHaveBeenCalledWith(expect.stringContaining('claudeAgent_example-org'))
  })

  it('tries the next instance when the first fallback is also disabled for the project, ending at the first model of another driver', async () => {
    const c = fallbackChain()
    c.dispatch.mockRejectedValueOnce(disabled('claudeAgent_example-org')).mockRejectedValueOnce(disabled('claudeAgent'))
    await c.send()
    expect(c.dispatch.mock.calls[2]?.[0].modelSelection).toEqual({ instanceId: 'opencode', model: 'xiaomi/mimo-v2.6-pro' })
    expect(c.ledger.sentModel(THREAD)).toEqual({ instanceId: 'opencode', model: 'xiaomi/mimo-v2.6-pro' })
  })

  it('rethrows the original refusal and records nothing when no other instance is available', async () => {
    const c = fallbackChain([FALLBACK_PROVIDERS[0]!])
    const refusal = disabled('claudeAgent_example-org')
    c.dispatch.mockRejectedValueOnce(refusal)
    await expect(c.send()).rejects.toBe(refusal)
    expect(c.dispatch).toHaveBeenCalledTimes(1)
    expect(c.ledger.sentModel(THREAD)).toEqual(ON_EXAMPLE_ORG)
  })

  it('does not retry a refusal that is not about a disabled instance', async () => {
    const c = fallbackChain()
    const other = new T3Error('T3 RPC call failed: thread not found', { outcome: 'rejected' })
    c.dispatch.mockRejectedValueOnce(other)
    await expect(c.send()).rejects.toBe(other)
    expect(c.dispatch).toHaveBeenCalledTimes(1)
  })

  it('swaps off the disabled instance even when the selector pick is the instance T3 refuses', async () => {
    const c = fallbackChain()
    const pick: Selection = { modelSelection: { instanceId: 'claudeAgent_example-org', model: SONNET }, tier: 'daily', kind: 'coding', tierSource: 'rule', lane: 'claude', percents: [], notes: [] }
    const followUpModel = createFollowUpModel({
      modelSelect: async () => pick,
      // #1247: the pick must map to a tier, so the table names the cell the thread runs, as a real one does.
      table: () => ({ ...DEFAULT_TABLE, 'daily-coding': { ...DEFAULT_TABLE['daily-coding'], claude: ON_EXAMPLE_ORG } }),
      providers: () => FALLBACK_PROVIDERS,
      instanceMapOf: () => undefined,
      sentModel: (id) => c.ledger.sentModel(id),
      recordSentModel: (id, model) => c.ledger.setSentModel(id, model),
      currentModel: async (id) => readFixtureThreadModel(c.t3.dbPath, id),
      warn: () => undefined,
      info: () => undefined,
    })
    c.dispatch.mockRejectedValueOnce(disabled('claudeAgent_example-org'))
    await dispatchWithFollowUp({ dispatchMessage: c.dispatch }, followUpModel, { commandId: 'c', threadId: THREAD, messageId: 'm', text: 'go' })
    expect(c.dispatch.mock.calls[0]?.[0].modelSelection).toEqual({ instanceId: 'claudeAgent_example-org', model: SONNET })
    expect(c.dispatch.mock.calls[1]?.[0].modelSelection).toEqual({ instanceId: 'claudeAgent', model: SONNET })
    expect(c.ledger.sentModel(THREAD)).toEqual({ instanceId: 'claudeAgent', model: SONNET })
  })
})
