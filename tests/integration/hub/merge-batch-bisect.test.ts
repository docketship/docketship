// docketship#4085 (reqts/merge-batch.md § A red batch is bisected and the first red PR gets the Fix thread): a failed batch runs probes of the first k PRs until the first red PR is found, lands the PRs
// before it, writes `heal:batch-failed` at the guilty PR's head sha and re-forms the PRs after it. The fake GitHub reads each candidate's check from the PR heads merged into it, so a batch breaks
// only where the bad PR (or pair) is.
import { describe, expect, it } from 'vitest'
import { createEffectClaims } from '../../../src/state/effect-claims.ts'
import { batchRig, greenPr, headOf, prKey } from '../../helpers/batch-github-rig.ts'
import { MIN, REPO } from '../../helpers/runtime-fixtures.ts'

const squash = (n: number, head = headOf(n)): string[] => ['pr', 'merge', String(n), '--repo', REPO, '--squash', '--match-head-commit', head]
const four = () => [7, 8, 9, 10].map((n) => greenPr(n))
/** A candidate fails when every listed PR head is in it. */
const breaksWith = (...numbers: number[]) => (tree: readonly string[]): 'success' | 'failure' => (numbers.every((n) => tree.includes(headOf(n))) ? 'failure' : 'success')
/** One batch by id: `batches()` lists them by the time of their newest record, so a batch that re-forms in the same instant may sort first. */
const batchOf = async (r: Awaited<ReturnType<typeof batchRig>>, id: string | undefined) => (await r.batches()).find((b) => b.id === id)
const heals = async (r: Awaited<ReturnType<typeof batchRig>>) => (await r.stored()).filter((record) => record.rule === 'heal:batch-failed')

/** A batch of 4 PRs (7 to 10, the max) tested in one pass; `checkOf` decides which candidates fail. */
async function testingFour(checkOf: (tree: readonly string[]) => 'success' | 'failure') {
  const r = await batchRig({ prs: four() })
  r.github.checkOf = checkOf
  await r.pass()
  expect((await r.batches())[0]?.state).toMatchObject({ kind: 'testing', probe: { prefix: 4 } })
  return Object.assign(r, { batchId: (await r.batches())[0]?.id })
}

describe('a red batch is bisected (docketship#4085)', () => {
  it('a batch of 4 where PR 3 breaks it runs probes of prefix 2 (green) then 3 (red), lands PRs 1 and 2, writes heal:batch-failed on PR 3, and re-forms PR 4: 3 rounds', async () => {
    const r = await testingFour(breaksWith(9))
    const batchId = r.batchId

    // Round 1: the whole batch is red, so the hub builds the probe of the first 2 PRs.
    await r.checked(r.candidate())
    expect((await batchOf(r, r.batchId))?.state).toMatchObject({ kind: 'bisecting', greenPrefix: 0, redPrefix: 4, probe: { prefix: 2 } })
    expect(r.github.candidateMerges()).toEqual([headOf(7), headOf(8), headOf(9), headOf(10), headOf(7), headOf(8)])
    expect(r.github.prMerges()).toEqual([])

    // A delivery for another sha, and a pass with no delivery, read nothing.
    const reads = r.github.checkReads().length
    await r.checked('some-other-sha')
    await r.pass()
    expect(r.github.checkReads()).toHaveLength(reads)

    // Round 2: prefix 2 is green, so the next probe is prefix 3.
    await r.checked(r.candidate())
    expect((await batchOf(r, r.batchId))?.state).toMatchObject({ kind: 'bisecting', greenPrefix: 2, redPrefix: 4, probe: { prefix: 3 } })
    expect(r.github.prMerges()).toEqual([])

    // Round 3: prefix 3 is red, so PR 9 is the first red PR; PRs 7 and 8 land.
    await r.checked(r.candidate())
    expect(r.github.checkReads()).toHaveLength(3)
    expect(r.github.refCreates()).toHaveLength(3)
    expect(r.github.prMerges()).toEqual([squash(7), squash(8)])
    const batches = await r.batches()
    expect(batches.find((b) => b.id === batchId)).toMatchObject({ id: batchId, state: { kind: 'landed', prs: [{ number: 7 }, { number: 8 }], guilty: { number: 9, headSha: headOf(9) } } })
    expect(await heals(r)).toEqual([expect.objectContaining({ threadId: prKey(9), key: headOf(9) })])
    // Every ref the batch made is gone, the probes' included.
    expect(r.github.refs.size).toBe(0)

    // PR 4 re-forms alone; PR 3 does not rejoin at the head the batch blamed.
    expect(batches.filter((b) => b.id !== batchId).map((b) => b.state)).toEqual([expect.objectContaining({ kind: 'forming', prs: [{ number: 10, headSha: headOf(10) }] })])
  })

  it('blames the later PR when a PR fails only together with an earlier one (prefix semantics)', async () => {
    // PR 8 alone is fine, and so is every prefix up to PR 9; the batch breaks once PR 10 joins PR 8.
    const r = await testingFour(breaksWith(8, 10))
    await r.checked(r.candidate())
    await r.checked(r.candidate())
    await r.checked(r.candidate())
    // Rounds: the batch of 4 (red), prefix 2 (green), prefix 3 (green); PR 10 is the only one left in the range.
    expect(r.github.checkReads()).toHaveLength(3)
    expect(r.github.prMerges()).toEqual([squash(7), squash(8), squash(9)])
    expect((await batchOf(r, r.batchId))?.state).toMatchObject({ kind: 'landed', guilty: { number: 10 } })
    expect((await heals(r)).map((h) => h.threadId)).toEqual([prKey(10)])
  })

  it('lands nothing and blames PR 1 when the probe of prefix 1 is red and the base alone is green', async () => {
    const r = await testingFour(breaksWith(7))
    await r.checked(r.candidate())
    expect((await batchOf(r, r.batchId))?.state).toMatchObject({ kind: 'bisecting', probe: { prefix: 2 } })
    await r.checked(r.candidate())
    expect((await batchOf(r, r.batchId))?.state).toMatchObject({ kind: 'bisecting', greenPrefix: 0, redPrefix: 2, probe: { prefix: 1 } })
    await r.checked(r.candidate())
    // docketship#5244: no probe has shown the base green yet, so the base alone is the next probe.
    expect((await batchOf(r, r.batchId))?.state).toMatchObject({ kind: 'bisecting', greenPrefix: 0, redPrefix: 1, probe: { prefix: 0 } })
    expect(await heals(r)).toEqual([])
    await r.checked(r.candidate())
    expect(r.github.prMerges()).toEqual([])
    expect((await batchOf(r, r.batchId))?.state).toEqual({ kind: 'landed', prs: [], guilty: { number: 7, headSha: headOf(7) } })
    expect((await heals(r)).map((h) => h.threadId)).toEqual([prKey(7)])
    expect(r.github.refs.size).toBe(0)
    // PRs 8 to 10 form the next batch without PR 7.
    expect((await r.batches()).find((b) => b.id !== r.batchId)?.state).toMatchObject({ kind: 'forming', prs: [{ number: 8 }, { number: 9 }, { number: 10 }] })
  })

  // docketship#5151: the Fix brief names the candidate sha whose local batch check log holds the failure, so the hub keeps it beside the blame.
  it('writes a batch-candidate record with the sha of the red candidate beside heal:batch-failed, whether the red probe ended the bisect or a green one did', async () => {
    const red = await testingFour(breaksWith(9))
    await red.checked(red.candidate())
    await red.checked(red.candidate())
    const redProbe = red.candidate()
    await red.checked(redProbe)
    const stored = (await red.stored()).filter((record) => record.rule === 'batch-candidate')
    expect(stored).toEqual([expect.objectContaining({ threadId: prKey(9), key: headOf(9), value: redProbe })])

    // PR 10 breaks the batch: prefix 4 is red, prefixes 2 and 3 are green, so the green probe of 3 ends the bisect and the red candidate is the whole batch's.
    const green = await testingFour(breaksWith(10))
    const whole = green.candidate()
    await green.checked(whole)
    await green.checked(green.candidate())
    await green.checked(green.candidate())
    expect((await green.stored()).filter((record) => record.rule === 'batch-candidate')).toEqual([expect.objectContaining({ threadId: prKey(10), key: headOf(10), value: whole })])
  })

  it('writes heal:batch-failed once and lands nothing when a batch of 2 is red at the first PR alone', async () => {
    const r = await batchRig({ prs: [greenPr(7), greenPr(8)] })
    r.github.checkOf = breaksWith(7)
    await r.pass()
    await r.advance(10 * MIN)
    await r.checked(r.candidate())
    await r.checked(r.candidate())
    // docketship#5244: the base alone, then the blame.
    await r.checked(r.candidate())
    expect(r.github.prMerges()).toEqual([])
    expect((await heals(r)).map((h) => h.threadId)).toEqual([prKey(7)])
    expect((await r.batches()).map((b) => b.state)).toContainEqual(expect.objectContaining({ kind: 'landed', prs: [], guilty: expect.objectContaining({ number: 7 }) }))
  })

  it('does not merge the guilty PR on the direct path, and takes it again after a push', async () => {
    const r = await testingFour(breaksWith(9))
    await r.checked(r.candidate())
    await r.checked(r.candidate())
    await r.checked(r.candidate())
    r.github.checkOf = null
    r.github.candidateChecks = 'success'
    await r.advance(10 * MIN)
    await r.pass()
    // PR 10 waited alone and took the direct path; PR 9 at the blamed head merged nowhere.
    expect(r.github.prMerges().map((c) => c[2])).toEqual(['7', '8', '10'])

    r.github.push(9, headOf(9, 2))
    await r.pass()
    await r.advance(10 * MIN)
    expect(r.github.prMerges().map((c) => c[2])).toContain('9')
  })

  it('after a restart, reads the probe the first hub built once and goes on', async () => {
    const r = await testingFour(breaksWith(9))
    await r.checked(r.candidate())
    expect((await batchOf(r, r.batchId))?.state).toMatchObject({ kind: 'bisecting', probe: { prefix: 2 } })
    const refs = r.github.refCreates().length
    const reads = r.github.checkReads().length

    const restarted = r.makeRunner()
    await restarted.pass()
    await restarted.settled()
    await r.refresh()
    // The restarted hub finds the first hub's probe branch instead of building it again, reads its checks once (prefix 2 is green), and builds the next probe.
    expect(r.github.checkReads()).toHaveLength(reads + 1)
    expect(r.github.refCreates().slice(refs)).toEqual([expect.arrayContaining([expect.stringMatching(/^ref=refs\/heads\/docketship\/batch\/.*-p3$/)])])
    expect((await batchOf(r, r.batchId))?.state).toMatchObject({ kind: 'bisecting', greenPrefix: 2, probe: { prefix: 3 } })
  })

  it('takes one claim per probe, as batch:<id>:probe-<prefix>', async () => {
    const r = await testingFour(breaksWith(9))
    await r.checked(r.candidate())
    const id = r.batchId
    const claims = createEffectClaims({ store: r.state, holder: 'reader', warn: () => undefined, now: () => new Date(r.clock.at) })
    const subject = `batch:${REPO}:develop:${id}`
    expect(await claims.inspect({ subject: subject as never, kind: 'merge', instance: `batch:${id}:probe-2` })).toMatchObject({ confirmed: true })
  })
})

// docketship#5244: develop 06784a10a failed `batch/test` on its own, so every prefix of batch b-0ecd3b1fa2 read red and the bisect blamed PR 1 (#5241) for the base's failure.
describe('a base that fails the batch checks alone (docketship#5244)', () => {
  it('probes the base alone before blaming PR 1; a red base ends the batch base-red, lands nothing and writes no heal:batch-failed', async () => {
    const r = await testingFour(() => 'failure')
    const base = r.github.base
    await r.checked(r.candidate())
    await r.checked(r.candidate())
    await r.checked(r.candidate())
    expect((await batchOf(r, r.batchId))?.state).toMatchObject({ kind: 'bisecting', greenPrefix: 0, redPrefix: 1, probe: { prefix: 0 } })

    // The probe of the base alone is a new commit on the base's tree, so its batch statuses never land on the base head.
    const probe = r.candidate()
    expect(probe).not.toBe(base)
    expect(r.github.trees.get(probe)).toEqual(r.github.trees.get(base))
    expect(r.github.refCreates().at(-1)).toEqual(expect.arrayContaining([expect.stringMatching(/^ref=refs\/heads\/docketship\/batch\/.*-p0$/), `sha=${probe}`]))

    await r.checked(probe)
    expect((await batchOf(r, r.batchId))?.state).toEqual({ kind: 'abandoned', prs: four().map((p) => ({ number: p.number, headSha: p.headSha })), reason: 'base-red' })
    expect(await heals(r)).toEqual([])
    // Nothing lands as a batch; the same pass already sends PR 7 down the direct path.
    expect(r.github.prMerges()).toEqual([squash(7)])
    expect(r.github.refs.size).toBe(0)
  })

  it('merges the PRs of a base-red batch on the direct path at their heads, and forms no new batch with them', async () => {
    const r = await testingFour(() => 'failure')
    for (let round = 0; round < 4; round += 1) await r.checked(r.candidate())
    for (let tick = 0; tick < 4; tick += 1) {
      await r.advance(10 * MIN)
      await r.pass()
    }
    expect(r.github.prMerges()).toEqual([squash(7), squash(8), squash(9), squash(10)])
    expect((await r.batches()).filter((b) => b.id !== r.batchId)).toEqual([])
    expect(await heals(r)).toEqual([])
  })
})
