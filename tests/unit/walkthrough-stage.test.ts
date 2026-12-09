// docketship#2350 (reqts/first-run-walkthrough.md): `walkthroughStage` names where the sample story stands from the rows the hub holds.
import { describe, expect, it } from 'vitest'
import { walkthroughStage, type StageRow } from '../../src/core/walkthrough-stage.js'

const REPO = 'acme/app'
const story = (section: string, label = 'Ready'): StageRow => ({ key: `story:${REPO}#7`, kind: 'story', url: `https://github.com/${REPO}/issues/7`, closes: [], presentation: { section, label } })
const pr = (label = 'CI running'): StageRow => ({ key: `pr:${REPO}#9`, kind: 'pr', url: `https://github.com/${REPO}/pull/9`, closes: [`${REPO}#7`], presentation: { section: 'running', label } })

describe('walkthroughStage', () => {
  it('reads filed while no row names the story', () => {
    expect(walkthroughStage([], REPO, 7)).toEqual({ stage: 'filed', label: 'Waiting for the hub to read GitHub', prUrl: null })
  })

  it.each(['ready', 'draft', 'waiting', 'held', 'proposed', 'needs-you', 'snoozed'])('reads ready for a story in %s', (section) => {
    expect(walkthroughStage([story(section, 'Ready to start')], REPO, 7)).toEqual({ stage: 'ready', label: 'Ready to start', prUrl: null })
  })

  it('reads running for a story whose thread runs', () => {
    expect(walkthroughStage([story('running', 'Working')], REPO, 7)).toEqual({ stage: 'running', label: 'Working', prUrl: null })
  })

  it('reads pr-open with the PR url once a PR row closes the story', () => {
    expect(walkthroughStage([story('running', 'Working'), pr('CI running')], REPO, 7)).toEqual({ stage: 'pr-open', label: 'CI running', prUrl: `https://github.com/${REPO}/pull/9` })
  })

  it('reads done for a story in the done section, and keeps the PR url', () => {
    expect(walkthroughStage([story('done', 'Done'), pr('Merged')], REPO, 7)).toEqual({ stage: 'done', label: 'Done', prUrl: `https://github.com/${REPO}/pull/9` })
  })

  it('matches the repo case-insensitively and ignores a PR that closes another story', () => {
    const other: StageRow = { ...pr(), closes: [`${REPO}#8`] }
    expect(walkthroughStage([story('ready'), other], 'Acme/App', 7).stage).toBe('ready')
    expect(walkthroughStage([story('ready'), pr()], 'Acme/App', 7).stage).toBe('pr-open')
  })
})
