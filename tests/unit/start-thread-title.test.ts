import { describe, expect, it } from 'vitest'
import { answerer, firstLaunch, option, reviewer, starter, t3Of } from '../helpers/start-fixtures.js'

// The owner, 2026-11-26: T3 held many threads and the owner could not tell which ones wait on an answer from the owner.
// Every launch used the story's title as the thread title, so an Answer thread, a Review thread and the story's own thread read the same.
describe('the T3 title of a launched thread', () => {
  it('keeps the story title on a Start thread', async () => {
    const { t3, launched } = t3Of()
    await starter(t3)(option)
    expect(firstLaunch(launched).title).toBe(option.title)
  })

  it('starts an Answer thread with "Answer needed: " before the story title', async () => {
    const { t3, launched } = t3Of()
    await answerer(t3)({ ...option, questions: ['q1'] })
    expect(firstLaunch(launched).title).toBe(`Answer needed: ${option.title}`)
  })

  it('starts a Review thread with "Review needed: " before the story title', async () => {
    const { t3, launched } = t3Of()
    await reviewer(t3)({ ...option, prUrl: 'https://github.com/x/y/pull/9' })
    expect(firstLaunch(launched).title).toBe(`Review needed: ${option.title}`)
  })
})
