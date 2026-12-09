import { describe, expect, it } from 'vitest'
import { antigravityKeyOf } from '../../src/tokens/account-key.js'
import { createAntigravityUsageProvider, parseAgyUsageJson } from '../../src/usage/antigravity-provider.js'

const REAL_AGY_USAGE_JSON = JSON.stringify({
  conversation_id: '',
  status: 'SUCCESS',
  response: 'Gemini Models\tWeekly Limit Remaining\t99%\t2026-12-11T19:43:54Z\n',
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          description: 'Models within this group: Gemini 4 Neon, Gemini 4 Carbon',
          buckets: [
            { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.989983320236206, reset_time: '2026-12-11T19:43:54Z' },
            { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.9811066389083862, reset_time: '2026-12-05T00:43:54Z' },
          ],
        },
        {
          name: 'Claude and GPT models',
          description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
          buckets: [
            { id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
            { id: '3p-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
          ],
        },
      ],
    },
  },
})

describe('parseAgyUsageJson', () => {
  it('extracts Gemini and 3P groups with 7d and 5h used percent, dropping epoch-0 resets', () => {
    expect(parseAgyUsageJson(REAL_AGY_USAGE_JSON)).toEqual([
      {
        groupId: 'gemini',
        label: 'Agy Gemini',
        windows: [
          { name: '7d', usedPct: 1, resetAt: '2026-12-11T19:43:54Z' },
          { name: '5h', usedPct: 1.9, resetAt: '2026-12-05T00:43:54Z' },
        ],
      },
      {
        groupId: '3p',
        label: 'Agy 3P',
        windows: [
          { name: '7d', usedPct: 0, resetAt: null },
          { name: '5h', usedPct: 0, resetAt: null },
        ],
      },
    ])
  })

  it('clamps out-of-range fractions and ignores groups with no known windows', () => {
    const raw = JSON.stringify({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            { name: 'Gemini Models', buckets: [{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: -0.2, reset_time: '2026-12-11T19:43:54Z' }] },
            { name: 'Empty Group', buckets: [{ id: 'other', window: 'monthly', remaining_fraction: 0.5, reset_time: '2026-12-11T19:43:54Z' }] },
          ],
        },
      },
    })
    expect(parseAgyUsageJson(raw)).toEqual([
      { groupId: 'gemini', label: 'Agy Gemini', windows: [{ name: '7d', usedPct: 100, resetAt: '2026-12-11T19:43:54Z' }] },
    ])
  })

  it('returns empty when command data has no groups', () => {
    expect(parseAgyUsageJson(JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: {} } }))).toEqual([])
  })
})

describe('createAntigravityUsageProvider', () => {
  it('merges reports across machines by accountKey, keeps the newest reading, records sources, and applies aliases', async () => {
    const geminiKey = antigravityKeyOf('gemini', 'salt')
    const thirdPartyKey = antigravityKeyOf('3p', 'salt')
    const provider = createAntigravityUsageProvider({
      reports: () => new Map([
        ['machine-a', {
          at: '2026-12-04T19:45:00.000Z',
          machineId: 'machine-a',
          groups: [
            { accountKey: geminiKey, groupId: 'gemini', label: 'Agy Gemini', windows: [{ name: '7d', usedPct: 12, resetAt: '2026-12-11T19:43:54Z' }] },
            { accountKey: thirdPartyKey, groupId: '3p', label: 'Agy 3P', windows: [{ name: '7d', usedPct: 0, resetAt: null }] },
          ],
        }],
        ['machine-b', {
          at: '2026-12-04T19:40:00.000Z',
          machineId: 'machine-b',
          groups: [
            { accountKey: geminiKey, groupId: 'gemini', label: 'Agy Gemini', windows: [{ name: '7d', usedPct: 10, resetAt: '2026-12-11T19:43:54Z' }] },
          ],
        }],
      ]),
      aliases: { [thirdPartyKey]: 'Agy Pro 3P' },
    })

    const accounts = await provider.sample()
    expect(accounts).toEqual([
      {
        key: thirdPartyKey,
        label: 'Agy Pro 3P',
        kind: 'antigravity',
        windows: [{ name: '7d', usedPct: 0, resetAt: null }],
        sources: [{ machineId: 'machine-a', instanceId: 'antigravity' }],
      },
      {
        key: geminiKey,
        label: 'Agy Gemini',
        kind: 'antigravity',
        windows: [{ name: '7d', usedPct: 12, resetAt: '2026-12-11T19:43:54Z' }],
        sources: [{ machineId: 'machine-a', instanceId: 'antigravity' }, { machineId: 'machine-b', instanceId: 'antigravity' }],
      },
    ].sort((a, b) => a.key.localeCompare(b.key)))
  })
})
