// docketship#3291: an install with no relay says GitHub updates every 15 minutes and points at docs/relay.md.
import { describe, expect, it } from 'vitest'
import { detectAll, repoEvents } from '../../src/onboard/steps.js'
import { setupV2Model } from '../../src/page/v2/setup-v2-model.js'
import { onboardFixture, writeRegistry } from '../helpers/onboard-fixture.js'
import { hubView, PROVIDERS, stepsData } from '../fixtures/v2-setup.js'

const NOTICE = 'GitHub updates every 15 minutes; a relay makes them instant (docs/relay.md)'

describe('setup with no relay (#3291)', () => {
  it('gives each tracked repo the 15-minute notice as its reason', () => {
    const fx = onboardFixture()
    writeRegistry(fx, ['octo/alpha'])
    expect(repoEvents(fx.ctx)).toEqual([{ repo: 'octo/alpha', tier: 3, reason: NOTICE }])
  })

  it('blocks the Events step with the 15-minute notice', async () => {
    const fx = onboardFixture({ withConfig: true, repos: { 'octo/alpha': { label: true, epics: 1, openIssues: 1 } } })
    writeRegistry(fx, ['octo/alpha'])
    const events = (await detectAll(fx.ctx)).find((step) => step.id === 'events')
    expect(events?.detection).toEqual({ status: 'blocked', reason: NOTICE })
  })

  // docketship#5279: Events blocked on the no-relay notice kept `firstView.missing` at ['events'], so /v2/setup never enabled Open Needs me.
  it('enables Open Needs me on /v2/setup when Events is blocked on the missing relay and sections 1 to 6 are done', async () => {
    const fx = onboardFixture({ withConfig: true, repos: { 'octo/alpha': { label: true, epics: 1, openIssues: 1 } } })
    writeRegistry(fx, ['octo/alpha'])
    const reports = await detectAll(fx.ctx)
    expect(reports.map((r) => [r.id, r.detection.status])).toEqual([
      ['who', 'done'], ['machine', 'done'], ['repos', 'done'], ['repo-setup', 'done'], ['events', 'blocked'], ['first-view', 'gap'],
    ])
    const steps = { ...stepsData(), steps: reports.map((r) => ({ id: r.id, title: r.title, runsIn: r.runsIn, detection: r.detection })) } as ReturnType<typeof stepsData>
    const model = setupV2Model({
      hub: hubView(),
      steps,
      limits: { hubMachine: 'Studio', saved: true, values: { threads: 4, perHour: 20, launches: 8, turns: 50, hours: 72 } },
      models: { threshold: 70, overridden: true, providers: PROVIDERS },
    })
    expect(model.sections.find((s) => s.id === 'events')?.tag).toBe('BLOCKED')
    expect(model.firstView).toEqual({ kind: 'ready', missing: [] })
    expect(model.status.ready).toBe(true)
  })
})
