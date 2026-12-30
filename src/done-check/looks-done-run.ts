// docketship#167: the agent's dry run of one open story's Done-when at a merge commit, for the hub's "looks done" card. It reads the story through `done-check`'s own trust check (a body an outside login
// wrote or last edited runs nothing), runs the `cmd:` items and the `test:` items that name a test file in a scratch checkout of the merge commit, and writes nothing to GitHub: no status, no comment,
// no `## Handoff` edit. `journey:` items, `post-deploy` items and a `test:` item with no test file are left unrun and named (the story's `## Won't`). Closing the story is the owner's answer to the card.
import type { LooksDoneReport } from '../core/looks-done.js'
import { looksDonePlan } from '../core/looks-done.js'
import { ITEM_TIMEOUT_MS, fluxRepoReader, repoItemLimitMs, parseDoneCheckItems, readItems, runItemsInCheckout, type DoneCheckIo, type DoneCheckItem } from './done-check.js'

export type LooksDoneRun =
  | { kind: 'ran'; report: LooksDoneReport; sha: string }
  | { kind: 'untrusted' }
  | { kind: 'node-missing'; why: string }

/** A `test:` item as a `cmd:` item: install, then run the named test file. The runner does not install on its own (`outputHasClaim` `command-missing`), so each item says how. */
function testItem(text: string, testPath: string): DoneCheckItem {
  return {
    tag: 'cmd',
    text,
    command: 'pnpm install --frozen-lockfile --ignore-scripts',
    postDeploy: false,
    atMergeSha: false,
    expectExit: 0,
    joined: [{ command: `pnpm exec vitest run --maxWorkers=2 ${testPath}`, expectExit: 0 }],
    skipped: [],
    knownBad: null,
    journeyRef: null,
  }
}

export async function runLooksDone(io: DoneCheckIo, input: { repo: string; story: number; pr: number; sha: string }, opts: { signal?: AbortSignal } = {}): Promise<LooksDoneRun> {
  const { repo, story, pr, sha } = input
  const read = await readItems(io, repo, pr, [story], opts.signal)
  if ('untrusted' in read) return { kind: 'untrusted' }
  const body = read.bodies[0] ?? ''
  const plan = looksDonePlan(body)
  const cmdItems = parseDoneCheckItems(body)
  const items: DoneCheckItem[] = []
  for (const planned of plan.run) {
    const item = planned.tag === 'test' ? testItem(planned.text, planned.testPath ?? '') : cmdItems.find((candidate) => candidate.text === planned.text)
    if (item !== undefined) items.push(item)
  }
  const notRun = plan.notRun.map((n) => `${n.text} (${n.reason})`)
  const report: LooksDoneReport = { passing: [], failing: [], notRun, ownerOpen: read.ownerOpen }
  if (items.length === 0 || io.checkoutAt === undefined) return { kind: 'ran', report, sha }
  opts.signal?.throwIfAborted()
  const checkout = await io.checkoutAt(sha, opts.signal)
  try {
    const ran = await runItemsInCheckout(items, { repo, pr, sha, isFlux: fluxRepoReader(io, repo, opts.signal) }, checkout, io, sha, async () => true, (await repoItemLimitMs(io, repo, opts.signal)) ?? ITEM_TIMEOUT_MS, opts.signal)
    if ('nodeMissing' in ran) return { kind: 'node-missing', why: ran.nodeMissing }
    for (const result of ran.results) {
      // An item that could not run (a path the machine lacks, a missing program) proves nothing either way: it is left unrun, as a journey is.
      if (result.status === 'pass') report.passing.push(result.item.text)
      else if (result.status === 'fail') report.failing.push(result.item.text)
      else report.notRun.push(`${result.item.text} (${result.reason ?? result.status})`)
    }
    return { kind: 'ran', report, sha }
  } finally {
    await checkout.cleanup()
  }
}
