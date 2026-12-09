import { afterEach, describe, expect, it, vi } from 'vitest'
import { threadIdFor } from '../../src/core/work.js'
import type { ProviderInstance } from '../../src/config/config.js'
import { createFollowUpModel, dispatchWithFollowUp, type FollowUpModel } from '../../src/launch/follow-up-model.js'
import type { DispatchMessageInput } from '../../src/t3/rpc.js'
import type { Selection } from '../../src/model-select/index.js'
import { DEFAULT_TABLE } from '../../src/model-select/table.js'
import type { ModelTable } from '../../src/model-select/types.js'

const PROVIDERS: ProviderInstance[] = [
  { instanceId: 'claudeAgent', label: 'Claude', models: [{ model: 'claude-sonnet-5-5', label: 'Sonnet' }] },
  { instanceId: 'openrouter', label: 'OpenRouter', models: [{ model: 'xiaomi/mimo-v2.6-pro', label: 'MiMo' }] },
]
const STORY_THREAD = threadIdFor('story:acme/app#5', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')

const selection = (instanceId: string, model: string): Selection => ({
  modelSelection: { instanceId, model },
  tier: 'daily',
  kind: 'coding',
  tierSource: 'rule',
  lane: 'openrouter',
  percents: [],
  notes: [],
})

interface ModelRef {
  instanceId: string
  model: string
  options?: { id: string; value: string | boolean }[]
}
const LAUNCH_MODEL: ModelRef = { instanceId: 'claudeAgent', model: 'claude-sonnet-5-5' }

/** `sent` is what the bridge last sent the thread, `current` what T3 says it runs on; both default to the launch model, so the thread is still on the model the bridge set. */
function setup(pick: Selection | Error, extra: { instanceMap?: Record<string, string>; sent?: ModelRef | undefined; current?: ModelRef | undefined; table?: ModelTable } = {}) {
  const modelSelect = vi.fn(async (_input: { repo: string; number: number; title: string }) => {
    if (pick instanceof Error) throw pick
    return pick
  })
  const warn = vi.fn<(message: string) => void>()
  const info = vi.fn<(message: string) => void>()
  const sent = 'sent' in extra ? extra.sent : LAUNCH_MODEL
  const current = 'current' in extra ? extra.current : LAUNCH_MODEL
  const recordSentModel = vi.fn<(threadId: string, model: ModelRef) => void>()
  const followUpModel = createFollowUpModel({
    modelSelect,
    providers: () => PROVIDERS,
    instanceMapOf: () => extra.instanceMap,
    ...(extra.table === undefined ? {} : { table: () => extra.table! }),
    sentModel: () => sent,
    recordSentModel,
    currentModel: async () => current,
    warn,
    info,
  })
  return { followUpModel, modelSelect, warn, info, recordSentModel }
}

describe('createFollowUpModel (#813)', () => {
  it('returns the selector pick for a story thread and logs it', async () => {
    const s = setup(selection('openrouter', 'xiaomi/mimo-v2.6-pro'))
    expect((await s.followUpModel(STORY_THREAD))?.modelSelection).toEqual({ instanceId: 'openrouter', model: 'xiaomi/mimo-v2.6-pro' })
    expect(s.modelSelect).toHaveBeenCalledWith(expect.objectContaining({ repo: 'acme/app', number: 5 }))
    expect(s.info).toHaveBeenCalledWith(expect.stringContaining(`model-select ${STORY_THREAD}:`))
    expect(s.warn).not.toHaveBeenCalled()
  })

  it('reads a pr: subject the same way', async () => {
    const s = setup(selection('openrouter', 'xiaomi/mimo-v2.6-pro'))
    const thread = threadIdFor('pr:acme/app#9', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb')
    expect((await s.followUpModel(thread))?.modelSelection).toEqual({ instanceId: 'openrouter', model: 'xiaomi/mimo-v2.6-pro' })
    expect(s.modelSelect).toHaveBeenCalledWith(expect.objectContaining({ repo: 'acme/app', number: 9 }))
  })

  it('returns undefined without calling the selector for a thread id that names no story or PR', async () => {
    const s = setup(selection('openrouter', 'xiaomi/mimo-v2.6-pro'))
    expect(await s.followUpModel('thread-1')).toBeUndefined()
    expect(await s.followUpModel(threadIdFor('epic:acme/app#2', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'))).toBeUndefined()
    expect(s.modelSelect).not.toHaveBeenCalled()
  })

  describe('tier ceiling (#1247)', () => {
    const DAILY: ModelRef = { instanceId: 'claudeAgent', model: 'claude-sonnet-5-5', options: [{ id: 'effort', value: 'high' }] }
    const withTier = (tier: Selection['tier']): Selection => ({ ...selection('openrouter', 'xiaomi/mimo-v2.6-pro'), tier })

    it('keeps the model of a daily thread when the selector picks deep', async () => {
      const s = setup(withTier('deep'), { sent: DAILY, current: DAILY })
      expect(await s.followUpModel(STORY_THREAD)).toBeUndefined()
      expect(s.modelSelect).toHaveBeenCalled()
      expect(s.info).toHaveBeenCalledWith(expect.stringContaining('deep'))
    })

    it('applies a menial pick on a daily thread', async () => {
      const s = setup(withTier('menial'), { sent: DAILY, current: DAILY })
      expect((await s.followUpModel(STORY_THREAD))?.modelSelection).toEqual({ instanceId: 'openrouter', model: 'xiaomi/mimo-v2.6-pro' })
    })

    it('applies a daily pick on a daily thread', async () => {
      const s = setup(withTier('daily'), { sent: DAILY, current: DAILY })
      expect((await s.followUpModel(STORY_THREAD))?.modelSelection).toBeDefined()
    })

    it('keeps the model of a thread whose current model maps to no tier', async () => {
      const odd: ModelRef = { instanceId: 'claudeAgent', model: 'some-unlisted-model' }
      const s = setup(withTier('menial'), { sent: odd, current: odd })
      expect(await s.followUpModel(STORY_THREAD)).toBeUndefined()
    })
  })

  it('returns undefined and warns with the reason when the provider catalog does not list the pick', async () => {
    const s = setup(selection('openrouter', 'nobody/unlisted'))
    expect(await s.followUpModel(STORY_THREAD)).toBeUndefined()
    expect(s.warn).toHaveBeenCalledTimes(1)
    expect(s.warn.mock.calls[0]?.[0]).toContain(STORY_THREAD)
    expect(s.warn.mock.calls[0]?.[0]).toContain('unknown model "nobody/unlisted"')
  })

  it('returns undefined and warns when the selector throws', async () => {
    const s = setup(new Error('no key'))
    expect(await s.followUpModel(STORY_THREAD)).toBeUndefined()
    expect(s.warn).toHaveBeenCalledTimes(1)
    expect(s.warn.mock.calls[0]?.[0]).toContain('no key')
  })

  it('maps the instance id through the remote environment instanceMap after validating the bridge id', async () => {
    const s = setup(selection('openrouter', 'xiaomi/mimo-v2.6-pro'), { instanceMap: { openrouter: 'remoteRouter' } })
    expect((await s.followUpModel(STORY_THREAD))?.modelSelection).toEqual({ instanceId: 'remoteRouter', model: 'xiaomi/mimo-v2.6-pro' })
  })

  describe('a model set by hand survives (#835)', () => {
    const PICK = selection('openrouter', 'xiaomi/mimo-v2.6-pro')
    const BY_HAND: ModelRef = { instanceId: 'claudeAgent', model: 'claude-opus-5-5' }

    it('dispatches no modelSelection and logs that the thread keeps its model when its current model differs from the one the bridge last sent', async () => {
      const s = setup(PICK, { current: BY_HAND })
      expect(await s.followUpModel(STORY_THREAD)).toBeUndefined()
      expect(s.modelSelect).not.toHaveBeenCalled()
      expect(s.recordSentModel).not.toHaveBeenCalled()
      expect(s.info).toHaveBeenCalledWith(`follow-up model ${STORY_THREAD}: thread runs claude-opus-5-5 on claudeAgent, the bridge last sent claude-sonnet-5-5 on claudeAgent, thread keeps its model`)
      expect(s.warn).not.toHaveBeenCalled()
    })

    it('dispatches the selector pick and records it when the thread is still on the model the bridge last sent', async () => {
      const s = setup(PICK)
      const pick = await s.followUpModel(STORY_THREAD)
      expect(pick?.modelSelection).toEqual({ instanceId: 'openrouter', model: 'xiaomi/mimo-v2.6-pro' })
      expect(s.recordSentModel).not.toHaveBeenCalled()
      pick?.sent()
      expect(s.recordSentModel).toHaveBeenCalledWith(STORY_THREAD, { instanceId: 'openrouter', model: 'xiaomi/mimo-v2.6-pro' })
    })

    it('keeps the thread model and logs it when the bridge has no record of a model it sent', async () => {
      const s = setup(PICK, { sent: undefined })
      expect(await s.followUpModel(STORY_THREAD)).toBeUndefined()
      expect(s.modelSelect).not.toHaveBeenCalled()
      expect(s.info).toHaveBeenCalledWith(`follow-up model ${STORY_THREAD}: the bridge has no record of a model it sent, thread keeps its model`)
    })

    it('keeps the thread model and logs it when T3 does not report the thread model', async () => {
      const s = setup(PICK, { current: undefined })
      expect(await s.followUpModel(STORY_THREAD)).toBeUndefined()
      expect(s.modelSelect).not.toHaveBeenCalled()
      expect(s.info).toHaveBeenCalledWith(`follow-up model ${STORY_THREAD}: T3 reports no model for the thread, thread keeps its model`)
    })

    it('compares and records in the remote environment instance id space', async () => {
      const remote: ModelRef = { instanceId: 'remoteRouter', model: 'xiaomi/mimo-v2.6-pro' }
      // The table names bridge instance ids; the remote thread's model maps back through the instanceMap to find its tier.
      const table: ModelTable = { ...DEFAULT_TABLE, 'daily-coding': { ...DEFAULT_TABLE['daily-coding'], openrouter: { instanceId: 'openrouter', model: 'xiaomi/mimo-v2.6-pro' } } }
      const s = setup(PICK, { instanceMap: { openrouter: 'remoteRouter' }, sent: remote, current: remote, table })
      const pick = await s.followUpModel(STORY_THREAD)
      expect(pick?.modelSelection).toEqual(remote)
      pick?.sent()
      expect(s.recordSentModel).toHaveBeenCalledWith(STORY_THREAD, remote)
    })

    it('records nothing when the pick is not sent', async () => {
      const s = setup(selection('openrouter', 'nobody/unlisted'))
      expect(await s.followUpModel(STORY_THREAD)).toBeUndefined()
      expect(s.recordSentModel).not.toHaveBeenCalled()
    })
  })

  describe('options and send failures (#835 harden)', () => {
    const PICK = selection('openrouter', 'xiaomi/mimo-v2.6-pro')
    const OPUS_HIGH: ModelRef = { instanceId: 'claudeAgent', model: 'claude-opus-5-5', options: [{ id: 'effort', value: 'high' }] }

    it('dispatches no modelSelection and logs it when the model is the same and an option differs from the one the bridge last sent', async () => {
      const s = setup(PICK, { sent: OPUS_HIGH, current: { ...OPUS_HIGH, options: [{ id: 'effort', value: 'low' }] } })
      expect(await s.followUpModel(STORY_THREAD)).toBeUndefined()
      expect(s.modelSelect).not.toHaveBeenCalled()
      expect(s.info).toHaveBeenCalledWith(expect.stringContaining('thread keeps its model'))
    })

    it('treats the same options in another order, and a missing options list as an empty one, as unchanged', async () => {
      const two: ModelRef = { instanceId: 'claudeAgent', model: 'claude-opus-5-5', options: [{ id: 'effort', value: 'high' }, { id: 'fast', value: true }] }
      const reordered = setup(PICK, { sent: two, current: { ...two, options: [{ id: 'fast', value: true }, { id: 'effort', value: 'high' }] } })
      expect(await reordered.followUpModel(STORY_THREAD)).toBeDefined()
      const bare = setup(PICK, { sent: LAUNCH_MODEL, current: { ...LAUNCH_MODEL, options: [] } })
      expect(await bare.followUpModel(STORY_THREAD)).toBeDefined()
    })

    it('records the pick with its options once sent() is called', async () => {
      const withOptions = selection('openrouter', 'xiaomi/mimo-v2.6-pro')
      withOptions.modelSelection = { instanceId: 'openrouter', model: 'xiaomi/mimo-v2.6-pro', options: [{ id: 'variant', value: 'high' }] }
      const s = setup(withOptions, { instanceMap: undefined })
      ;(await s.followUpModel(STORY_THREAD))?.sent()
      expect(s.recordSentModel).toHaveBeenCalledWith(STORY_THREAD, { instanceId: 'openrouter', model: 'xiaomi/mimo-v2.6-pro', options: [{ id: 'variant', value: 'high' }] })
    })

    it('writes no record when the dispatch throws, so the next follow-up still overrides', async () => {
      const s = setup(PICK)
      const dispatch = vi.fn<(input: DispatchMessageInput) => Promise<{ sequence: number }>>()
      dispatch.mockRejectedValueOnce(new Error('T3 unreachable'))
      const input = { commandId: 'c1', threadId: STORY_THREAD, messageId: 'm1', text: 'hi' }
      await expect(dispatchWithFollowUp({ dispatchMessage: dispatch }, s.followUpModel, input)).rejects.toThrow('T3 unreachable')
      expect(dispatch.mock.calls[0]?.[0].modelSelection).toEqual({ instanceId: 'openrouter', model: 'xiaomi/mimo-v2.6-pro' })
      expect(s.recordSentModel).not.toHaveBeenCalled()
      dispatch.mockResolvedValueOnce({ sequence: 2 })
      await dispatchWithFollowUp({ dispatchMessage: dispatch }, s.followUpModel, input)
      expect(dispatch.mock.calls[1]?.[0].modelSelection).toEqual({ instanceId: 'openrouter', model: 'xiaomi/mimo-v2.6-pro' })
      expect(s.recordSentModel).toHaveBeenCalledTimes(1)
    })

    it('sends no modelSelection key and records nothing when the follow-up model is absent or undefined', async () => {
      const dispatch = vi.fn<(input: DispatchMessageInput) => Promise<{ sequence: number }>>(async () => ({ sequence: 1 }))
      const input = { commandId: 'c1', threadId: STORY_THREAD, messageId: 'm1', text: 'hi' }
      await dispatchWithFollowUp({ dispatchMessage: dispatch }, undefined, input)
      const none: FollowUpModel = async () => undefined
      await dispatchWithFollowUp({ dispatchMessage: dispatch }, none, input)
      expect(dispatch.mock.calls.map(([sent]) => 'modelSelection' in sent)).toEqual([false, false])
    })

    it('warns naming the problem and keeps the thread model when T3 cannot be read', async () => {
      const warn = vi.fn<(message: string) => void>()
      const info = vi.fn<(message: string) => void>()
      const modelSelect = vi.fn(async () => PICK)
      const followUpModel = createFollowUpModel({
        modelSelect,
        providers: () => PROVIDERS,
        instanceMapOf: () => undefined,
        sentModel: () => LAUNCH_MODEL,
        recordSentModel: vi.fn(),
        currentModel: async () => {
          throw new Error('database is locked')
        },
        warn,
        info,
      })
      expect(await followUpModel(STORY_THREAD)).toBeUndefined()
      expect(modelSelect).not.toHaveBeenCalled()
      expect(warn).toHaveBeenCalledWith(`follow-up model ${STORY_THREAD}: could not read the thread model, thread keeps its model: database is locked`)
      expect(info).not.toHaveBeenCalledWith(expect.stringContaining('T3 reports no model'))
    })

    it('warns and still sends the turn when writing the record fails', async () => {
      const s = setup(PICK)
      s.recordSentModel.mockImplementation(() => {
        throw new Error('disk full')
      })
      const pick = await s.followUpModel(STORY_THREAD)
      expect(() => pick?.sent()).not.toThrow()
      expect(s.warn).toHaveBeenCalledWith(expect.stringContaining('disk full'))
    })
  })

  describe('deadline', () => {
    afterEach(() => {
      vi.useRealTimers()
    })

    const hanging = () => {
      const warn = vi.fn<(message: string) => void>()
      const modelSelect = vi.fn((_input: { repo: string; number: number; title: string }) => new Promise<Selection>(() => undefined))
      const followUpModel = createFollowUpModel({ modelSelect, providers: () => PROVIDERS, instanceMapOf: () => undefined, sentModel: () => LAUNCH_MODEL, recordSentModel: vi.fn(), currentModel: async () => LAUNCH_MODEL, warn, info: vi.fn() })
      return { followUpModel, warn }
    }

    it('returns undefined and warns after 8 s when the selector never resolves', async () => {
      vi.useFakeTimers()
      const h = hanging()
      const result = h.followUpModel(STORY_THREAD)
      await vi.advanceTimersByTimeAsync(7_999)
      expect(h.warn).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(await result).toBeUndefined()
      expect(h.warn).toHaveBeenCalledTimes(1)
      expect(h.warn).toHaveBeenCalledWith(`follow-up model ${STORY_THREAD}: selector took over 8 s, thread keeps its model`)
    })

    it('honours deadlineMs and clears the timer when the selector wins', async () => {
      vi.useFakeTimers()
      const warn = vi.fn<(message: string) => void>()
      const followUpModel = createFollowUpModel({ modelSelect: async () => selection('openrouter', 'xiaomi/mimo-v2.6-pro'), providers: () => PROVIDERS, instanceMapOf: () => undefined, sentModel: () => LAUNCH_MODEL, recordSentModel: vi.fn(), currentModel: async () => LAUNCH_MODEL, warn, info: vi.fn(), deadlineMs: 2_000 })
      expect((await followUpModel(STORY_THREAD))?.modelSelection).toEqual({ instanceId: 'openrouter', model: 'xiaomi/mimo-v2.6-pro' })
      expect(vi.getTimerCount()).toBe(0)
      await vi.advanceTimersByTimeAsync(10_000)
      expect(warn).not.toHaveBeenCalled()
    })
  })
})
