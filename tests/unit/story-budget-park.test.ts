// docketship#4318: a budget park writes its question under `## Parked` before it labels the story, and a budget grant answers that question.
import { describe, expect, it } from 'vitest'
import { createStoryBudget, issueParker } from '../../src/budget/story-budget.js'
import { budgetParkReason } from '../../src/core/red-card.js'
import { parkedBullets } from '../../src/core/parked-bullets.js'
import { parkedQuestions } from '../../src/producer/issue-graph/classify.js'
import { createMemoryStateStore } from '../../src/state/memory-state-store.js'
import { FakeIssuesGithub } from '../helpers/fake-issues-gh.js'

const REPO = 'acme/app'
const STORY = 'story:acme/app#7'
const NOW = new Date('2026-11-07T00:00:00.000Z')

function rig() {
  const github = new FakeIssuesGithub()
  const issue = github.add({ repo: REPO, number: 7, state: 'open', stateReason: null, body: 'Story body.\n\n## Done when\n\n- test: it works.\n' })
  const warnings: string[] = []
  /** Set to refuse every body write with this message; comments and labels still land. */
  const refuse: { body: string | null } = { body: null }
  /** Set to hold every `gh` call until it resolves. */
  const hold: { until: Promise<void> | null } = { until: null }
  const gh = { run: async (...call: Parameters<typeof github.gh.run>) => {
    if (hold.until !== null) await hold.until
    if (refuse.body !== null && call[0].includes('PATCH')) throw new Error(refuse.body)
    return github.gh.run(...call)
  } }
  const budget = createStoryBudget({
    store: createMemoryStateStore(),
    limits: { launches: 1, turns: 50, hours: 72 },
    now: () => NOW,
    ...issueParker(gh, () => NOW, (line) => void warnings.push(line)),
    holder: 'hub-a',
    warn: (line) => void warnings.push(line),
  })
  const bullets = () => parkedBullets(issue.body) ?? []
  /** Spends the one launch, so the next launch check parks the story. */
  const park = async () => {
    await budget.recordLaunch(STORY, 't1')
    return budget.check(STORY, 'launch')
  }
  const writtenTo = (suffix: string) => github.calls.findIndex((c) => c.some((a) => a === `repos/${REPO}/issues/7${suffix}`) && (c.includes('PATCH') || c.includes('POST') || c.includes('-f')))
  return { github, issue, budget, bullets, park, writtenTo, warnings, refuse, hold }
}

describe('a budget park (docketship#4318)', () => {
  it('writes an owner-only spend question with the spend as its reason, then the comment, then the label', async () => {
    const r = rig()
    await r.park()
    expect(r.bullets()).toHaveLength(1)
    const { text, answered } = r.bullets()[0]!
    expect(answered).toBe(false)
    expect(text.startsWith('Owner-only: spend. docketship stopped spending on this story: its launch budget ran out (1 of 1 launches).')).toBe(true)
    expect(text).toContain('Grant it a new budget window?')
    expect(text).toContain('Claude has no basis to prefer either answer')
    expect(budgetParkReason(text)).toBe('its launch budget ran out (1 of 1 launches)')
    expect(r.writtenTo('')).toBeGreaterThanOrEqual(0)
    expect(r.writtenTo('/comments')).toBeGreaterThan(r.writtenTo(''))
    expect(r.writtenTo('/labels')).toBeGreaterThan(r.writtenTo('/comments'))
    expect(r.issue.comments?.map((c) => c.body)).toEqual([expect.stringMatching(/^\*\*Parked:\*\* docketship stopped spending/)])
  })

  it('writes one question for one window, however often the limit is checked', async () => {
    const r = rig()
    await r.park()
    await r.budget.check(STORY, 'launch')
    expect(r.bullets()).toHaveLength(1)
  })

  // A body at GitHub's size limit fails every write, so a park that waited for it would never comment or label.
  it('still comments, labels and records the park when the question cannot be written, and warns', async () => {
    const r = rig()
    r.refuse.body = 'gh: HTTP 422 body is too long'
    await r.park()
    expect(r.issue.comments).toHaveLength(1)
    expect(r.writtenTo('/labels')).toBeGreaterThan(r.writtenTo('/comments'))
    expect(r.warnings.join('\n')).toContain('body is too long')
    expect((await r.budget.spend(STORY)).parked).not.toBeNull()
  })

  /** A press on the story's row: the grant, then the launch it started. */
  const press = async (r: ReturnType<typeof rig>, threadId: string) => {
    await r.budget.grant(STORY)
    await r.budget.recordLaunch(STORY, threadId)
  }
  const openBudget = (r: ReturnType<typeof rig>) => r.bullets().filter((b) => !b.answered && b.text.startsWith('Owner-only: spend.'))

  it('marks the open budget question answered once the granted thread launches, and leaves another open question alone', async () => {
    const r = rig()
    r.issue.body += '\n## Parked\n\n- Which fixture colour?\n'
    await r.park()
    await press(r, 't2')
    expect(r.bullets().map((b) => [b.text.startsWith('Owner-only: spend.'), b.answered])).toEqual([[false, false], [true, true]])
    expect(r.issue.body).toContain('  - Answer: a new budget window was granted on 2026-11-07.')
  })

  // A press the hub queues grants first; an answered question would drop `needs-decision` and the row would refuse the queued press.
  it('leaves the question open after a grant whose thread has not launched yet', async () => {
    const r = rig()
    await r.park()
    await r.budget.grant(STORY)
    expect(openBudget(r)).toHaveLength(1)
  })

  it('answers the question of a park whose comment failed, so no park entry was recorded', async () => {
    const r = rig()
    r.github.beforeWrite = () => {
      if (r.github.calls.at(-1)?.some((a) => a.endsWith('/comments'))) throw new Error('gh: HTTP 502')
    }
    await r.park()
    expect((await r.budget.spend(STORY)).parked).toBeNull()
    expect(openBudget(r)).toHaveLength(1)
    r.github.beforeWrite = null
    await press(r, 't2')
    expect(openBudget(r)).toEqual([])
  })

  it('keeps the launch when the answer cannot be written, warns, and answers on the next launch', async () => {
    const r = rig()
    await r.park()
    r.refuse.body = 'gh: HTTP 502'
    await press(r, 't2')
    expect((await r.budget.spend(STORY)).launches).toBe(1)
    expect(r.warnings.join('\n')).toContain('HTTP 502')
    expect(openBudget(r)).toHaveLength(1)
    r.refuse.body = null
    await r.budget.recordLaunch(STORY, 't3')
    expect(openBudget(r)).toEqual([])
  })

  const reads = (r: ReturnType<typeof rig>) => parkedQuestions({ body: r.issue.body, comments: (r.issue.comments ?? []).map((c) => c.body) })

  // docketship#4421: the park's comment asked the same question as the bullet, and only the bullet was answered.
  it('reads not parked after the grant and its launch, with no later comment', async () => {
    const r = rig()
    await r.park()
    await press(r, 't2')
    expect(reads(r)).toBeNull()
    expect(r.issue.comments?.map((c) => c.body)).toEqual([expect.stringMatching(/^\*\*Log:\*\* docketship stopped spending on this story: its launch budget ran out \(1 of 1 launches\)\.[\s\S]*A new budget window was granted on 2026-11-07\.$/)])
  })

  it("leaves a thread's own parked comment from before the budget park counting, text and all", async () => {
    const r = rig()
    r.issue.comments!.push({ id: 1, body: '**Parked:** which region?' })
    await r.park()
    await press(r, 't2')
    expect(reads(r)).toEqual(['which region?'])
    expect(r.issue.comments![0]!.body).toBe('**Parked:** which region?')
  })

  it('reads not parked after the grant when the park could write only its comment', async () => {
    const r = rig()
    r.refuse.body = 'gh: HTTP 422 body is too long'
    await r.park()
    expect(reads(r)).not.toBeNull()
    r.refuse.body = null
    await press(r, 't2')
    expect(reads(r)).toBeNull()
  })

  it('keeps the launch when the park comment cannot be edited, warns, and edits it on the next launch', async () => {
    const r = rig()
    await r.park()
    r.github.failPatch.set(7, 'gh: HTTP 502')
    await press(r, 't2')
    expect((await r.budget.spend(STORY)).launches).toBe(1)
    expect(r.warnings.join('\n')).toContain('HTTP 502')
    expect(reads(r)).not.toBeNull()
    r.github.failPatch.clear()
    await r.budget.recordLaunch(STORY, 't3')
    expect(reads(r)).toBeNull()
  })

  it('reads and writes nothing for a launch in a window no grant opened', async () => {
    const r = rig()
    await r.budget.recordLaunch(STORY, 't1')
    expect(r.github.calls).toEqual([])
  })

  it('answers the turn that hits the budget before the park\'s GitHub writes finish, and `settled` waits for them (docketship#4422)', async () => {
    const r = rig()
    let release: () => void = () => {}
    r.hold.until = new Promise<void>((resolve) => { release = resolve })
    for (let n = 1; n < 50; n++) await r.budget.recordTurn(STORY)
    const answer = await r.budget.recordTurn(STORY)
    expect(answer.hit).toMatchObject({ limit: 'turns', spent: 50, budget: 50 })
    expect(r.github.calls).toEqual([])
    release()
    await r.budget.settled()
    expect(r.bullets()).toHaveLength(1)
    expect(r.issue.comments).toHaveLength(1)
    expect((await r.budget.spend(STORY)).parked).toMatchObject({ limit: 'turns' })
  })

  it('warns and answers the turn when the background park throws, then parks again on a later turn', async () => {
    const r = rig()
    for (let n = 1; n < 50; n++) await r.budget.recordTurn(STORY)
    r.github.beforeWrite = () => { throw new Error('gh: HTTP 502') }
    expect((await r.budget.recordTurn(STORY)).hit).toMatchObject({ limit: 'turns' })
    await r.budget.settled()
    expect(r.warnings.join('\n')).toContain('HTTP 502')
    expect((await r.budget.spend(STORY)).parked).toBeNull()
  })
})
