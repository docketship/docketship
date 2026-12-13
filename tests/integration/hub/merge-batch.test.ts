// docketship#4084 (reqts/merge-batch.md): the hub merges the due PRs of an opted-in repo onto one candidate branch, runs the batch checks there once and lands the PRs in order.
import { describe, expect, it } from 'vitest'
import { createHubGithub } from '../../../packages/hub/src/github.ts'
import { createEffectClaims } from '../../../src/state/effect-claims.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'
import { BATCH_POLICY, batchRig, greenPr, headOf, prKey } from '../../helpers/batch-github-rig.ts'
import { MIN, REPO } from '../../helpers/runtime-fixtures.ts'

const squash = (n: number, head = headOf(n)): string[] => ['pr', 'merge', String(n), '--repo', REPO, '--squash', '--match-head-commit', head]

/** A batch of the three default PRs, built and waiting for its checks. */
async function testingBatch() {
  const r = await batchRig()
  await r.pass()
  await r.advance(10 * MIN)
  return r
}

describe('a batch of due PRs (docketship#4084)', () => {
  it('creates one batch ref, merges the 3 heads into it, reads the batch checks once, and calls no gh pr merge before they pass', async () => {
    const r = await batchRig()
    await r.pass()
    // The batch waits `form_window` for company: 3 PRs are under the max of 4.
    expect(r.github.refCreates()).toEqual([])
    expect(r.github.prMerges()).toEqual([])

    await r.advance(10 * MIN)
    const [batch] = await r.batches()
    expect(r.github.refCreates()).toHaveLength(1)
    expect(r.github.refCreates()[0]).toContain(`ref=refs/heads/docketship/batch/${batch?.id}`)
    expect(r.github.refCreates()[0]).toContain('sha=base-0')
    expect(r.github.candidateMerges()).toEqual([headOf(7), headOf(8), headOf(9)])
    expect(batch?.state).toMatchObject({ kind: 'testing', candidateSha: r.candidate(), baseSha: 'base-0' })

    // No timer polls the candidate: a pass reads nothing, and a delivery for another sha reads nothing.
    await r.pass()
    await r.checked('some-other-sha')
    expect(r.github.checkReads()).toEqual([])
    expect(r.github.prMerges()).toEqual([])

    r.github.candidateChecks = 'success'
    await r.checked(r.candidate())
    expect(r.github.checkReads()).toHaveLength(1)
    const read = r.github.calls.indexOf(r.github.checkReads()[0] as string[])
    const firstMerge = r.github.calls.indexOf(r.github.prMerges()[0] as string[])
    expect(firstMerge).toBeGreaterThan(read)
  })

  it('notes each read of the candidate checks for the lane card, and forgets them when the batch ends (docketship#4086)', async () => {
    const r = await testingBatch()
    const [batch] = await r.batches()
    const candidate = r.candidate()
    expect(r.progress.get(batch?.id ?? '', candidate)).toBeUndefined()

    await r.checked(candidate)
    expect(r.progress.get(batch?.id ?? '', candidate)).toEqual([{ name: 'integration', status: 'IN_PROGRESS', conclusion: null, state: null, completedAt: null }])
    // A read at another sha is not this candidate's.
    expect(r.progress.get(batch?.id ?? '', 'some-other-sha')).toBeUndefined()

    r.github.candidateChecks = 'success'
    await r.checked(candidate)
    await r.advance(MIN)
    expect((await r.batches())[0]?.state.kind).not.toBe('testing')
    expect(r.progress.get(batch?.id ?? '', candidate)).toBeUndefined()
  })

  it('waits while a batch check still runs', async () => {
    const r = await testingBatch()
    await r.checked(r.candidate())
    expect(r.github.checkReads()).toHaveLength(1)
    expect(r.github.prMerges()).toEqual([])
    expect((await r.batches())[0]?.state.kind).toBe('testing')
  })

  it('on green, squash-merges the 3 PRs in batch order at their tested heads, each under its own claim, and a second hub over the same store merges none', async () => {
    const r = await testingBatch()
    const whileTesting = await r.stored()
    const candidate = r.candidate()
    r.github.candidateChecks = 'success'
    await r.checked(candidate)

    expect(r.github.prMerges()).toEqual([squash(7), squash(8), squash(9)])
    const claims = createEffectClaims({ store: r.state, holder: 'reader', warn: () => undefined, now: () => new Date(r.clock.at) })
    for (const n of [7, 8, 9]) {
      expect(await claims.inspect({ subject: prKey(n), kind: 'merge', instance: `${REPO}#${n}:${headOf(n)}` }), `claim of #${n}`).toMatchObject({ confirmed: true })
    }
    expect((await r.batches())[0]?.state).toMatchObject({ kind: 'landed', prs: [{ number: 7 }, { number: 8 }, { number: 9 }] })
    expect(r.github.refDeletes()).toHaveLength(1)
    expect((await r.stored()).filter((record) => record.rule === 'merge-pause')).toEqual([])

    // The second hub's ledger and GitHub reads are stale: it still sees the batch testing and every PR open.
    const stale: string[][] = []
    const open = [greenPr(7), greenPr(8), greenPr(9)]
    const second = r.makeRunner({
      ledger: () => whileTesting,
      gh: {
        run: async (args) => {
          stale.push([...args])
          if (args[0] === 'pr' && args[1] === 'view') return { stdout: JSON.stringify({ state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', labels: [], headRefOid: headOf(Number(args[2])), baseRefName: 'develop', closingIssuesReferences: [] }), stderr: '' }
          if (args[1] === `repos/${REPO}/git/ref/heads/develop`) return { stdout: JSON.stringify({ object: { sha: 'base-0' } }), stderr: '' }
          return r.github.run(args)
        },
      },
    })
    r.github.prs = open
    await second.pass()
    second.commitChecked(REPO, candidate)
    await second.settled()
    await second.pass()
    await second.settled()
    expect(stale.filter((c) => c[0] === 'pr' && c[1] === 'merge')).toEqual([])
    expect(r.github.prMerges()).toHaveLength(3)
  })

  it('forms no batch on a base with a merge queue, which enqueues as before', async () => {
    const r = await batchRig()
    r.github.rules = [{ type: 'merge_queue' }]
    await r.pass()
    expect(await r.batches()).toEqual([])
    expect(r.github.refCreates()).toEqual([])
    expect(r.github.prMerges()).toEqual([['pr', 'merge', '7', '--repo', REPO, '--auto', '--match-head-commit', headOf(7)]])
  })

  it('abandons a testing batch as base-moved when a PR head is pushed, merges nothing, and forms the next batch with the PR at its new head', async () => {
    const r = await testingBatch()
    const first = (await r.batches())[0]
    const oldCandidate = r.candidate()
    r.github.push(8, headOf(8, 2))
    await r.pass()

    const after = await r.batches()
    expect(after.find((b) => b.id === first?.id)?.state).toMatchObject({ kind: 'abandoned', reason: 'base-moved' })
    expect(r.github.refDeletes()).toHaveLength(1)
    const next = after.find((b) => b.id !== first?.id)?.state
    expect(next).toMatchObject({ kind: 'forming' })
    expect(next?.prs).toContainEqual({ number: 8, headSha: headOf(8, 2) })
    expect(next?.prs.map((p) => p.number).sort()).toEqual([7, 8, 9])

    // The old candidate going green later lands nothing.
    r.github.candidateChecks = 'success'
    await r.checked(oldCandidate)
    expect(r.github.prMerges()).toEqual([])
  })

  it('sends a lone due PR down the direct path with no ref created', async () => {
    const r = await batchRig({ prs: [greenPr(7)] })
    await r.pass()
    expect(r.github.prMerges()).toEqual([])
    await r.advance(10 * MIN)
    expect(r.github.prMerges()).toEqual([squash(7)])
    expect(r.github.refCreates()).toEqual([])
    expect(r.github.refDeletes()).toEqual([])
    expect((await r.batches()).map((b) => b.state)).toEqual([expect.objectContaining({ kind: 'abandoned', reason: 'single' })])
  })

  it('merges one PR per pass, as before, on a repo with merge_batch and no checks.batch', async () => {
    const { checks: _checks, ...noBatchChecks } = BATCH_POLICY
    const r = await batchRig({ policy: noBatchChecks })
    await r.pass()
    expect(r.github.prMerges()).toEqual([squash(7)])
    expect(await r.batches()).toEqual([])
  })

  it('starts testing in the same pass once max PRs are due', async () => {
    const r = await batchRig({ policy: { ...BATCH_POLICY, mergeBatch: { max: 2, formWindowMs: 10 * MIN, testTimeoutMs: 45 * MIN } } })
    await r.pass()
    expect(r.github.candidateMerges()).toEqual([headOf(7), headOf(8)])
    // #9 waits for this batch to end: merging it now would move the base under the candidate.
    expect(r.github.prMerges()).toEqual([])
  })

  it('forms the next batch without the PRs the pass has just merged', async () => {
    const r = await batchRig({ policy: { ...BATCH_POLICY, mergeBatch: { max: 2, formWindowMs: 10 * MIN, testTimeoutMs: 45 * MIN } } })
    await r.pass()
    r.github.candidateChecks = 'success'
    await r.checked(r.candidate())
    expect(r.github.prMerges()).toEqual([squash(7), squash(8)])
    const open = (await r.batches()).find((b) => b.state.kind === 'forming')?.state
    expect(open?.prs).toEqual([{ number: 9, headSha: headOf(9) }])
  })

  it('abandons a testing batch when one of its PRs is retargeted, so nothing merges into a base the batch did not test', async () => {
    const r = await testingBatch()
    r.github.prs = r.github.prs.map((p) => (p.number === 8 ? { ...p, baseRef: 'main' } : p))
    r.github.candidateChecks = 'success'
    await r.checked(r.candidate())
    expect(r.github.prMerges()).toEqual([])
    expect((await r.batches()).map((b) => b.state)).toContainEqual(expect.objectContaining({ kind: 'abandoned', reason: 'base-moved' }))
  })

  it('merges nothing when GitHub shows a PR retargeted before the mirror does', async () => {
    const r = await testingBatch()
    r.github.liveBase.set(9, 'main')
    r.github.candidateChecks = 'success'
    await r.checked(r.candidate())
    expect(r.github.prMerges()).toEqual([])
    expect((await r.batches()).map((b) => b.state)).toContainEqual(expect.objectContaining({ kind: 'abandoned', reason: 'base-moved' }))
  })

  it('leaves a PR whose merge conflicts out of the next batch and lets the others re-form', async () => {
    const r = await batchRig()
    r.github.conflictHead = headOf(8)
    await r.pass()
    await r.advance(10 * MIN)
    const [first, next] = await r.batches()
    expect(first?.state).toMatchObject({ kind: 'abandoned', reason: 'conflict', culprit: { number: 8 } })
    expect(r.github.refs.size).toBe(0)
    expect(next?.state).toMatchObject({ kind: 'forming', prs: [{ number: 7 }, { number: 9 }] })
    expect(r.github.prMerges()).toEqual([])
  })

  // docketship#5409: a bisect that runs out of time blames no PR, so its PRs re-form once at the same heads; #5270 and #5272 sat unmerged a day when they did not.
  it('re-forms the PRs of a batch whose bisect ran out of time, never merges them after a second timeout at those heads, and takes one again after a push', async () => {
    const r = await testingBatch()
    const heads = (await r.batches())[0]?.state.prs
    r.github.candidateChecks = 'failure'
    await r.checked(r.candidate())
    expect((await r.batches())[0]?.state.kind).toBe('bisecting')

    // The probe's checks never finish (docketship#4085): the bisect ends at testBy, and the next pass forms a new batch with the same heads.
    r.github.candidateChecks = 'pending'
    await r.advance(45 * MIN)
    await r.pass()
    expect(r.github.prMerges()).toEqual([])
    const [first, retry] = await r.batches()
    expect(first?.state).toMatchObject({ kind: 'abandoned', reason: 'ci-timeout', red: true })
    expect(retry?.state).toMatchObject({ kind: 'forming', prs: heads })

    // The retry fails and its bisect runs out of time too: the PRs stay held at these heads.
    await r.advance(10 * MIN)
    r.github.candidateChecks = 'failure'
    await r.checked(r.candidate())
    r.github.candidateChecks = 'pending'
    await r.advance(45 * MIN)
    await r.pass()
    await r.advance(60 * MIN)
    await r.pass()
    expect(r.github.prMerges()).toEqual([])
    expect((await r.batches()).map((b) => b.state)).toEqual([
      expect.objectContaining({ kind: 'abandoned', reason: 'ci-timeout', red: true }),
      expect.objectContaining({ kind: 'abandoned', reason: 'ci-timeout', red: true, prs: heads }),
    ])

    r.github.push(8, headOf(8, 2))
    await r.pass()
    expect((await r.batches()).at(-1)?.state).toMatchObject({ kind: 'forming', prs: [{ number: 8, headSha: headOf(8, 2) }] })
  })

  it('reads the checks once more at testBy, then re-forms a batch whose checks never finished', async () => {
    const r = await testingBatch()
    await r.advance(45 * MIN)
    expect(r.github.checkReads()).toHaveLength(1)
    const states = (await r.batches()).map((b) => b.state)
    expect(states[0]).toMatchObject({ kind: 'abandoned', reason: 'ci-timeout' })
    expect(states[0]).not.toHaveProperty('red')
    expect(states[1]).toMatchObject({ kind: 'forming' })
  })

  it('lands a batch whose finished-check delivery was lost, from the read at testBy', async () => {
    const r = await testingBatch()
    r.github.candidateChecks = 'success'
    await r.advance(45 * MIN)
    expect(r.github.prMerges()).toEqual([squash(7), squash(8), squash(9)])
  })

  it('after a restart, reads a testing batch once and lands it', async () => {
    const r = await testingBatch()
    r.github.candidateChecks = 'success'
    const restarted = r.makeRunner()
    await restarted.pass()
    await restarted.settled()
    expect(r.github.checkReads()).toHaveLength(1)
    expect(r.github.prMerges()).toEqual([squash(7), squash(8), squash(9)])
  })

  it('holds a green batch while the lane is paused and lands it after the resume', async () => {
    const r = await testingBatch()
    await pauseLane(r, 'merge-pause', 'registry outage')
    r.github.candidateChecks = 'success'
    await r.checked(r.candidate())
    await r.pass()
    expect(r.github.prMerges()).toEqual([])
    expect((await r.batches())[0]?.state.kind).toBe('green')

    r.clock.at += MIN
    await pauseLane(r, 'merge-resume', '')
    await r.pass()
    expect(r.github.prMerges()).toEqual([squash(7), squash(8), squash(9)])
  })

  it('abandons a green batch that stays paused past 6 hours', async () => {
    const r = await testingBatch()
    await pauseLane(r, 'merge-pause', 'registry outage')
    r.github.candidateChecks = 'success'
    await r.checked(r.candidate())
    r.clock.at += 6 * 60 * MIN + 1
    await r.pass()
    expect((await r.batches())[0]?.state).toMatchObject({ kind: 'abandoned', reason: 'paused-too-long' })
    expect(r.github.prMerges()).toEqual([])
  })

  it('abandons a green batch as base-moved when the base head moved during testing', async () => {
    const r = await testingBatch()
    r.github.base = 'base-by-hand'
    r.github.candidateChecks = 'success'
    await r.checked(r.candidate())
    expect((await r.batches())[0]?.state).toMatchObject({ kind: 'abandoned', reason: 'base-moved' })
    expect(r.github.prMerges()).toEqual([])
  })

  it('merges nothing of a green batch when one PR is no longer ready at the tested head', async () => {
    const r = await testingBatch()
    r.github.prs = r.github.prs.map((p) => (p.number === 9 ? { ...p, reviewDecision: 'CHANGES_REQUESTED' } : p))
    r.github.candidateChecks = 'success'
    await r.checked(r.candidate())
    expect(r.github.prMerges()).toEqual([])
    const states = (await r.batches()).map((b) => b.state)
    expect(states).toContainEqual(expect.objectContaining({ kind: 'abandoned', reason: 'base-moved' }))
    // The two PRs still ready form the next batch without the held one.
    expect(states).toContainEqual(expect.objectContaining({ kind: 'forming', prs: [{ number: 7, headSha: headOf(7) }, { number: 8, headSha: headOf(8) }] }))
  })

  it('abandons a batch as queue-appeared when the base gains a queue before landing', async () => {
    const r = await testingBatch()
    r.github.rules = [{ type: 'merge_queue' }]
    r.github.candidateChecks = 'success'
    await r.checked(r.candidate())
    expect((await r.batches())[0]?.state).toMatchObject({ kind: 'abandoned', reason: 'queue-appeared' })
    expect(r.github.prMerges().filter((c) => c.includes('--squash'))).toEqual([])
  })

  it('merges nothing and forms no batch while the rules on the base cannot be read', async () => {
    const r = await batchRig()
    r.github.rulesFail = true
    await r.pass()
    expect(await r.batches()).toEqual([])
    expect(r.github.prMerges()).toEqual([])
  })

  it('tries a landing step again after a retryable refusal, and keeps the batch order', async () => {
    const r = await testingBatch()
    r.github.candidateChecks = 'success'
    r.github.runningOnce.add(8)
    await r.checked(r.candidate())
    expect(r.github.merged.has(8)).toBe(false)
    expect((await r.batches())[0]?.state).toMatchObject({ kind: 'landing', landed: [7] })
    await r.advance(30_000)
    expect((await r.batches())[0]?.state.kind).toBe('landed')
    expect(r.github.prMerges().map((c) => c[2])).toEqual(['7', '8', '9'])
  })

  it('pauses the repo lane and writes heal:batch-tree-mismatch when the landed base tree differs from the tested tree', async () => {
    const r = await testingBatch()
    r.github.candidateChecks = 'success'
    r.github.strayPush = true
    const candidate = r.candidate()
    await r.checked(candidate)
    const written = await r.stored()
    expect(written).toContainEqual(expect.objectContaining({ rule: 'heal:batch-tree-mismatch', threadId: `lane:${REPO}`, key: candidate }))
    expect(written).toContainEqual(expect.objectContaining({ rule: 'merge-pause', threadId: `lane:${REPO}` }))
  })

  // #4657: the App reader refuses a call that names no repo, and it may not write.
  it('reads the candidate on the App token, naming the repo, and writes the batch branch on the login', async () => {
    const r = await batchRig()
    const app: string[] = []
    const login: string[][] = []
    const runner = r.makeRunner({
      gh: { run: async (args) => { login.push([...args]); return r.github.run(args) } },
      readGh: {
        run: async (args, opts) => {
          if (opts?.repo === undefined) throw new Error('A GitHub read needs a repo to pick its installation token')
          if (args.some((a) => a === '-X' || a.startsWith('ref=') || a.startsWith('commit_message=')) || args[1] === 'merge') throw new Error(`the App reader was sent a write: ${args.join(' ')}`)
          app.push(args[1] === 'graphql' ? 'graphql' : args.slice(0, 2).join(' '))
          return r.github.run(args)
        },
      },
    })
    await runner.pass()
    r.clock.at += 10 * MIN
    await runner.pass()
    r.github.candidateChecks = 'success'
    runner.commitChecked(REPO, r.candidate() === 'no candidate ref' ? '' : r.candidate())
    await runner.settled()

    expect(r.warnings).toEqual([])
    expect(r.github.prMerges()).toEqual([squash(7), squash(8), squash(9)])
    expect(app).toEqual(expect.arrayContaining(['graphql', `api repos/${REPO}/git/ref/heads/develop`]))
    const writes = login.filter((c) => c.some((a) => a === '-X' || a.startsWith('ref=') || a.startsWith('commit_message=')))
    // One ref, three merges into it, one delete.
    expect(writes).toHaveLength(5)
  })

  it('does nothing while the hub does not hold the github lease', async () => {
    const r = await batchRig({ lease: false })
    await r.pass()
    await r.advance(10 * MIN)
    expect(r.github.calls).toEqual([])
    expect(await r.batches()).toEqual([])
  })
})

/** The owner's pause switch for the repo, written as the pause service writes it. */
async function pauseLane(r: Awaited<ReturnType<typeof batchRig>>, rule: 'merge-pause' | 'merge-resume', reason: string): Promise<void> {
  const { createAutomationWriter, writableAutomationStore } = await import('../../../packages/hub/src/index.ts')
  await createAutomationWriter(writableAutomationStore(r.state)).record(`${rule}-${r.clock.at}`, { threadId: `lane:${REPO}`, rule, key: null, value: reason, at: new Date(r.clock.at).toISOString(), messageId: null })
  await r.refresh()
}

describe('the hub GitHub module names each finished check by its commit (docketship#4084)', () => {
  const frame = (id: string, event: string, state: unknown): unknown => ({ type: 'delivery', id, repo: REPO, event, state })

  it('reports a completed check run, a completed check suite and a settled status, and nothing that is still running', async () => {
    const seen: string[] = []
    const github = createHubGithub({ store: createMemoryStateStore(), repos: [REPO], onCommitChecked: (commit) => void seen.push(`${commit.repo}@${commit.sha}`) })
    await github.applyDelivery(frame('d-1', 'check_run', { action: 'completed', check_run: { head_sha: 'cand-run', status: 'completed', conclusion: 'success', name: 'integration' } }))
    await github.applyDelivery(frame('d-2', 'check_suite', { action: 'completed', check_suite: { head_sha: 'cand-suite', conclusion: 'success', pull_requests: [] } }))
    await github.applyDelivery(frame('d-3', 'status', { sha: 'cand-status', context: 'integration', state: 'failure', branches: [] }))
    await github.applyDelivery(frame('d-4', 'check_run', { action: 'created', check_run: { head_sha: 'running', status: 'in_progress', conclusion: null, name: 'integration' } }))
    await github.applyDelivery(frame('d-5', 'check_suite', { action: 'requested', check_suite: { head_sha: 'queued', conclusion: null } }))
    await github.applyDelivery(frame('d-6', 'status', { sha: 'waiting', context: 'integration', state: 'pending', branches: [] }))
    expect(seen).toEqual([`${REPO}@cand-run`, `${REPO}@cand-suite`, `${REPO}@cand-status`])
  })
})
