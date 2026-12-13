import { describe, expect, it } from 'vitest'
import { fakeGitHub } from '../../helpers/fakes/github.js'
import { reconcileSharedChecks } from '../../../packages/hub/src/github-read/shared-checks.js'
import type { AutomationRecord, GithubSnapshot, RequiredCheckPr } from '../../../src/core/model.js'
import { statusCommentText, storyMarkerOf } from '../../../src/producer/common/status-comment.js'

const repo = 'acme/app'
const check = (state: 'failure' | 'success', required = true) => ({ name: 'test', state, required })

function world(risk: string | undefined = 'some', absentLabels: string[] = []) {
  const absent = new Set(absentLabels)
  const labelWrites: string[] = []
  const records: AutomationRecord[] = []
  const markers = new Map<number, string>()
  const writes: number[] = []
  const opened: Array<{ number: number; title: string; body: string }> = []
  let nextId = 0
  let creates = 0
  const labels: string[][] = []
  let closes = 0
  let allowed = true
  let checks: RequiredCheckPr[] = [1, 2].map((number) => ({ number, headSha: `head-${number}`, checks: [check('failure')] }))
  const github = { problem: null, envs: [], prs: [], issues: [] } as GithubSnapshot
  const gh = fakeGitHub({ run: async (args, opts) => {
    const tokenRepo = opts?.repo
    const path = args.find((a) => a.startsWith('repos/')) ?? ''
    if (path && (args.includes('POST') || args.includes('PATCH') || args.some((a) => a.startsWith('body='))) && tokenRepo !== undefined) throw new Error('write used the read-only app token')
    if (/\/labels\/[^/]+$/.test(path) && !args.includes('POST')) {
      if (absent.has(decodeURIComponent(path.split('/').at(-1)!))) throw new Error('gh: Not Found (HTTP 404)')
      return '{}'
    }
    if (path === `repos/${repo}/labels` && args.includes('POST')) {
      const name = args.find((a) => a.startsWith('name='))!.slice(5)
      absent.delete(name)
      labelWrites.push(name)
      return '{}'
    }
    if (path.includes('/pulls?')) return checks.map((p) => JSON.stringify({ number: p.number, sha: p.headSha })).join('\n')
    if (args[1] === 'graphql') {
      const number = Number(args.find((a) => a.startsWith('number='))?.slice(7))
      const pr = checks.find((p) => p.number === number)!
      return JSON.stringify({ data: { repository: { pullRequest: { state: 'OPEN', headRefOid: pr.headSha, commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: pr.checks.map((c) => ({ __typename: 'CheckRun', name: c.name, status: 'COMPLETED', conclusion: c.state.toUpperCase(), isRequired: c.required })), pageInfo: { hasNextPage: false, endCursor: null } } } } }] } } } } })
    }
    if (path.includes('/issues?')) return opened.map((i) => JSON.stringify(i)).join('\n')
    if (path === `repos/${repo}/issues` && args.includes('POST')) {
      if (!records.some((r) => r.rule === 'shared-check-intent')) throw new Error('issue created before recording intent')
      creates++
      labels.push(args.filter((a) => a.startsWith('labels[]=')).map((a) => a.slice(9)))
      const issue = { number: 90 + creates, title: args.find((a) => a.startsWith('title='))!.slice(6), body: args.find((a) => a.startsWith('body='))!.slice(5) }
      opened.push(issue)
      return JSON.stringify(issue)
    }
    if (args.includes('state=closed')) {
      const number = Number(path.split('/').at(-1))
      const index = opened.findIndex((issue) => issue.number === number)
      if (index < 0) throw new Error('issue already closed')
      opened.splice(index, 1)
      closes++
      return '{}'
    }
    const story = /\/issues\/(\d+)(\/comments)?$/.exec(path)
    if (story?.[1]) {
      const number = Number(story[1])
      if (!story[2]) return JSON.stringify({ body: '', state: 'open', state_reason: null })
      const text = args.find((a) => a.startsWith('body='))
      if (text) { writes.push(number); markers.set(number, text.slice(5)); return '{}' }
      return markers.has(number) ? JSON.stringify({ id: number, body: markers.get(number) }) : ''
    }
    const comment = /\/issues\/comments\/(\d+)$/.exec(path)
    if (comment?.[1]) { writes.push(Number(comment[1])); markers.set(Number(comment[1]), args.find((a) => a.startsWith('body='))!.slice(5)); return '{}' }
    throw new Error(`unexpected gh ${args.join(' ')}`)
  } })
  const deps = {
    gh, ownerOnly: async (run: () => Promise<void>) => { if (allowed) await run() },
    readLedger: () => ({ automation: records, launches: [], adopted: {}, snoozes: [] }),
    recordAutomation: (record: AutomationRecord, commandId: string) => { records.push({ ...record, commandId }) },
    newId: () => `id-${++nextId}`, now: () => new Date('2026-10-28T12:00:00Z'), warn: (s: string) => { throw new Error(s) },
    changed: () => undefined, risk: () => risk,
  }
  const snapshot = () => {
    github.prs = checks.map((p) => ({ key: `pr:${repo}#${p.number}`, repo, number: p.number, headSha: p.headSha, closes: [`story:${repo}#${p.number + 4}`] })) as GithubSnapshot['prs']
    github.issues = checks.map((p) => ({ key: `story:${repo}#${p.number + 4}`, repo, number: p.number + 4, kind: 'story', state: 'open', marker: null })) as GithubSnapshot['issues']
    return github
  }
  const tick = () => reconcileSharedChecks(deps, snapshot(), [])
  return { tick, labels, labelWrites, records, markers, writes, opened, creates: () => creates, closes: () => closes, setChecks: (v: RequiredCheckPr[]) => { checks = v }, disallow: () => { allowed = false } }
}

describe('shared check wiring (#981)', () => {
  it('records intent before filing one issue and sets each story once across ticks and restart', async () => {
    const w = world()
    await w.tick()
    await w.tick()
    expect(w.creates()).toBe(1)
    expect(w.opened[0]).toMatchObject({ title: expect.stringContaining('test'), body: expect.stringMatching(/#1[\s\S]*#2/) })
    expect(w.records.map((r) => r.rule)).toEqual(['shared-check-intent', 'shared-check-issue', 'shared-check-wait', 'shared-check-wait'])
    expect(w.writes).toEqual([5, 6])
    for (const number of [5, 6]) expect(storyMarkerOf('', [w.markers.get(number)!])).toMatchObject({ status: 'blocked', refs: [`${repo}#91`], reason: expect.stringContaining('WAITING ON #91') })
  })

  it('reuses an open issue naming the check', async () => {
    const w = world()
    w.opened.push({ number: 77, title: 'The test fails on every PR', body: '' })
    await w.tick()
    await w.tick()
    expect(w.creates()).toBe(0)
    expect(w.writes).toEqual([5, 6])
    expect(storyMarkerOf('', [w.markers.get(5)!])).toMatchObject({ refs: [`${repo}#77`] })
  })

  it('does not replace a different live wait', async () => {
    const w = world()
    const old = statusCommentText({ status: 'blocked', reason: 'WAITING ON #80 (thread another)', refs: [`${repo}#80`], confirmedAt: '2026-10-28T11:00:00Z' })
    w.markers.set(5, old)
    await w.tick()
    expect(w.markers.get(5)).toBe(old)
    expect(w.writes).toEqual([6])
  })

  it('never uses an affected story as its own blocker', async () => {
    const w = world()
    w.opened.push({ number: 5, title: 'Fix the test', body: '' })
    await w.tick()
    expect(w.creates()).toBe(1)
    expect(storyMarkerOf('', [w.markers.get(5)!])).toMatchObject({ refs: [`${repo}#91`] })
  })

  it('does not file for a single failure or optional checks, and a non-owner does not write', async () => {
    const w = world()
    w.setChecks([{ number: 1, headSha: 'head-1', checks: [check('failure')] }])
    await w.tick()
    w.setChecks([1, 2].map((number) => ({ number, headSha: `head-${number}`, checks: [check('failure', false)] })))
    await w.tick()
    w.setChecks([1, 2].map((number) => ({ number, headSha: `head-${number}`, checks: [check('failure')] })))
    w.disallow()
    await w.tick()
    expect(w.creates()).toBe(0)
    expect(w.writes).toEqual([])
  })

  it('closes only its own issue when a required check passes, never refiling it', async () => {
    const w = world()
    await w.tick()
    w.setChecks([1, 2, 3].map((number) => ({ number, headSha: `head-${number}`, checks: [check(number === 3 ? 'success' : 'failure')] })))
    await w.tick()
    await w.tick()
    expect(w.closes()).toBe(1)
    expect(w.creates()).toBe(1)
  })

  it('recovers the created issue after a crash before recording the issue number', async () => {
    const w = world()
    await w.tick()
    w.records.splice(1, 1)
    await w.tick()
    expect(w.creates()).toBe(1)
    expect(w.records.find((r) => r.rule === 'shared-check-issue')?.value).toContain('"created":true')
    expect(w.writes).toEqual([5, 6])
  })

  it('does not close a reused issue when the check passes', async () => {
    const w = world()
    w.opened.push({ number: 77, title: 'The test check fails on every PR', body: '' })
    await w.tick()
    w.setChecks([1, 2].map((number) => ({ number, headSha: `head-${number}`, checks: [check('success')] })))
    const passed = await w.tick()
    expect(w.opened.map((i) => i.number)).toEqual([77])
    expect(w.closes()).toBe(0)
    expect(passed).toEqual(new Map([[`${repo}#77`, new Set([`story:${repo}#5`, `story:${repo}#6`])]]))
  })
})

describe('shared check story labels (#1689)', () => {
  it('files the red-check story approved in a repo whose story-scope risk is low', async () => {
    const w = world('low')
    await w.tick()
    expect(w.labels).toEqual([['approved', 'mechanical/red-check']])
  })

  it('creates a listed label the repo lacks before it files the story with it (docketship#136)', async () => {
    const w = world('low', ['approved', 'mechanical/red-check'])
    await w.tick()
    expect(w.labelWrites).toEqual(['approved', 'mechanical/red-check'])
    expect(w.labels).toEqual([['approved', 'mechanical/red-check']])
  })

  it.each(['some', 'high', undefined])('files the red-check story without approved in a risk %s repo', async (risk) => {
    const w = world(risk)
    await w.tick()
    expect(w.labels).toEqual([['mechanical/red-check']])
  })
})
