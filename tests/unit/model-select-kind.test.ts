import { describe, expect, it } from 'vitest'
import { categoryOf, tierOfCategory } from '../../src/model-select/kind.js'
import { selectModel, selectionLine } from '../../src/model-select/select.js'
import { tableFor } from '../../src/model-select/table.js'
import { kindOf } from '../../src/model-select/kind.js'

// docketship#5100: a story's model comes from a row that names both its tier and its kind. `daily` splits in two;
// menial and deep keep one row each, so a kind never adds a lookup that changes nothing.
describe('categoryOf', () => {
  it('splits daily by kind', () => {
    expect(categoryOf('daily', 'coding')).toBe('daily-coding')
    expect(categoryOf('daily', 'general')).toBe('daily-general')
  })
  it('keeps one row for menial and deep whatever the kind', () => {
    expect(categoryOf('menial', 'general')).toBe('menial')
    expect(categoryOf('deep', 'general')).toBe('deep')
  })
  it('maps each row back to its tier', () => {
    expect(tierOfCategory('daily-coding')).toBe('daily')
    expect(tierOfCategory('daily-general')).toBe('daily')
    expect(tierOfCategory('menial')).toBe('menial')
    expect(tierOfCategory('deep')).toBe('deep')
  })
})

describe('kindOf', () => {
  it('reads a kind label', () => {
    expect(kindOf({ repo: 'o/r', labels: ['bug', 'kind:general'] })).toBe('general')
    expect(kindOf({ repo: 'o/r', labels: ['kind:coding'] })).toBe('coding')
  })
  it('lets the label beat the repo entry', () => {
    expect(kindOf({ repo: 'o/r', labels: ['kind:coding'], kinds: { 'o/r': 'general' } })).toBe('coding')
  })
  it('reads the repo entry, matching its case', () => {
    expect(kindOf({ repo: 'O/R', kinds: { 'o/r': 'general' } })).toBe('general')
  })
  it('defaults to coding', () => {
    expect(kindOf({ repo: 'o/r' })).toBe('coding')
    expect(kindOf({ repo: 'o/r', labels: [], kinds: { 'other/repo': 'general' } })).toBe('coding')
  })
})

describe('the table carries both daily rows', () => {
  it('applies a stored `daily` cell to both rows', () => {
    const table = tableFor({ table: { daily: { claude: { instanceId: 'claudeAgent', model: 'legacy' } } } })
    expect(table['daily-coding'].claude.model).toBe('legacy')
    expect(table['daily-general'].claude.model).toBe('legacy')
  })
  it('lets a row-specific cell beat the stored `daily` cell', () => {
    const table = tableFor({
      table: {
        daily: { claude: { instanceId: 'claudeAgent', model: 'legacy' } },
        'daily-general': { claude: { instanceId: 'claudeAgent', model: 'prose' } },
      },
    })
    expect(table['daily-coding'].claude.model).toBe('legacy')
    expect(table['daily-general'].claude.model).toBe('prose')
  })
  it('runs DeepSeek on the OpenRouter daily-general row and GLM on daily-coding', () => {
    const table = tableFor(undefined)
    expect(table['daily-general'].openrouter.model).toBe('openrouter/~deepseek/deepseek-v4-flash-latest')
    expect(table['daily-coding'].openrouter.model).toBe('openrouter/~z-ai/glm-flash-latest')
  })
})

describe('selectModel kind (#5100)', () => {
  const deps = (issue: { body: string; labels?: string[] }, config?: Record<string, unknown>) => ({
    env: {},
    fetch: (async () => new Response('', { status: 500 })) as unknown as typeof fetch,
    runSwap: async () => 'Accounts:\n  1: a@x [Org] (active)\n     └ 7d:   10%\n',
    issueText: async () => ({ title: 't', body: issue.body, ...(issue.labels === undefined ? {} : { labels: issue.labels }) }),
    ...(config === undefined ? {} : { config }),
  })
  const TABLE = {
    table: {
      'daily-coding': { claude: { instanceId: 'claudeAgent', model: 'coding-model' } },
      'daily-general': { claude: { instanceId: 'claudeAgent', model: 'prose-model' } },
    },
  }

  it('runs the daily-general cell for a general repo', async () => {
    const sel = await selectModel(deps({ body: 'Triage: Standard' }, { ...TABLE, kinds: { 'o/r': 'general' } }), { repo: 'o/r', number: 1, title: 't' })
    expect(sel.tier).toBe('daily')
    expect(sel.kind).toBe('general')
    expect(sel.modelSelection.model).toBe('prose-model')
    expect(selectionLine('o/r#1', sel)).toContain('kind=general')
  })

  it('runs the daily-coding cell for a coding repo', async () => {
    const sel = await selectModel(deps({ body: 'Triage: Standard' }, TABLE), { repo: 'o/r', number: 1, title: 't' })
    expect(sel.kind).toBe('coding')
    expect(sel.modelSelection.model).toBe('coding-model')
  })

  it('lets a kind label beat the repo entry', async () => {
    const sel = await selectModel(deps({ body: 'Triage: Standard', labels: ['kind:general'] }, { ...TABLE, kinds: { 'o/r': 'coding' } }), { repo: 'o/r', number: 1, title: 't' })
    expect(sel.kind).toBe('general')
    expect(sel.modelSelection.model).toBe('prose-model')
  })

  it('keeps a menial pick on the menial row whatever the kind', async () => {
    const sel = await selectModel(deps({ body: 'Triage: Trivial' }, { kinds: { 'o/r': 'general' } }), { repo: 'o/r', number: 1, title: 't' })
    expect(sel.tier).toBe('menial')
    expect(sel.kind).toBe('general')
    expect(sel.modelSelection.model).toBe('claude-sonnet-5-5')
    expect(sel.modelSelection.options).toEqual([{ id: 'effort', value: 'low' }])
  })
})
