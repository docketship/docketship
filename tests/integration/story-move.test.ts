// #168: `docketship story move <from-repo> <to-repo> <N>...` moves open stories between trackers. Each story's done-check runs against the target repo's `develop`
// first; a story that looks done is listed and not filed, and the rest are filed through `fileStory` (the `story file` path).
import { afterEach, describe, expect, it } from 'vitest'
import { bodyForTarget, judgeDoneOn, runStoryMove, type DoneOnBranch } from '../../src/cli/commands/story-move-cli.js'
import { setOutboundGuard } from '../../src/github-writes/story-file.js'
import { FakeFilingGh } from '../helpers/fake-filing-gh.js'

const NOW = new Date('2026-12-13T12:00:00Z')
const FROM = 'old/tracker'
const TO = 'new/tracker'
const EPIC_TITLE = 'EPIC: Sample: a sample outcome'
const DONE_BODY = 'Already on develop.\n\n## Done when\n\n- `cmd:` `test -f README.md`\n\n## Won\'t\n\n- nothing\n'
const OPEN_BODY = 'Touches `src/cli.ts`.\n\n## Done when\n\n- `test:` it works\n\n## Won\'t\n\n- nothing\n'

afterEach(() => setOutboundGuard(() => null))

interface Seed {
  number: number
  title: string
  body: string
  labels?: string[]
  state?: 'open' | 'closed'
}

async function move(seed: Seed[], argv: string[] = [FROM, TO, ...seed.map((s) => String(s.number))], options: { toLabels?: string[]; doneOn?: (body: string) => DoneOnBranch; targetEpic?: boolean } = {}) {
  const from = new FakeFilingGh(FROM, 5000)
  from.seedEpic(EPIC_TITLE, 7).body = 'A sample outcome.\n\n## Done when\n\n- `owner:` the owner sees it\n'
  for (const s of seed) from.issues.push({ number: s.number, title: s.title, body: s.body, labels: s.labels ?? [], state: s.state ?? 'open', parent: 7, comments: [] })
  const to = new FakeFilingGh(TO, 1)
  if (options.targetEpic === true) to.seedEpic(EPIC_TITLE, 50)
  to.labelNames = options.toLabels ?? []
  const out: string[] = []
  const err: string[] = []
  const bodies = new Map(seed.map((s) => [s.number, s.body]))
  const asked: string[] = []
  const code = await runStoryMove(argv, {
    gh: from.port,
    writeGh: async () => to.port,
    now: NOW,
    doneOn: async (_from, number, target, branch) => {
      asked.push(`${number} ${target} ${branch}`)
      return options.doneOn?.(bodies.get(number) ?? '') ?? { done: false, note: 'not checked' }
    },
    out: (t) => out.push(t),
    err: (t) => err.push(t),
  })
  return { from, to, code, out: out.join(''), err: err.join(''), asked }
}

const doneIfCmd = (body: string): DoneOnBranch => (body.includes('`cmd:`') ? { done: true, passed: ['`cmd:` `test -f README.md`'] } : { done: false, note: 'no cmd: item passes' })

describe('docketship story move', () => {
  it('runs each story\'s done-check against the target repo\'s develop, lists a done story and files no issue for it', async () => {
    const r = await move([{ number: 10, title: 'feat: done one', body: DONE_BODY }, { number: 11, title: 'feat: open one', body: OPEN_BODY }], undefined, { doneOn: doneIfCmd })
    expect(r.code).toBe(0)
    expect(r.asked).toEqual([`10 ${TO} develop`, `11 ${TO} develop`])
    expect(r.out).toContain(`#10 looks done on develop`)
    expect(r.out).toContain('not filed')
    expect(r.out).toContain('`cmd:` `test -f README.md`')
    expect(r.to.issues.map((i) => i.title)).toEqual(['feat: open one'])
    expect(r.out).toContain(`#11 filed: https://github.com/${TO}/issues/`)
  })

  it('files a story through fileStory: under the target epic with a ## Related list for the target repo, the source ## Related dropped and its ## Overlap lines kept', async () => {
    const body = `${OPEN_BODY}\n## Overlap\n\n- distinct from #12: a different file\n\n## Related\n\n- #99: a story in the old tracker. unjudged\n`
    const r = await move([{ number: 11, title: 'feat: open one', body }], undefined, { targetEpic: true })
    expect(r.code).toBe(0)
    const filed = r.to.issues[0]!
    expect(filed.parent).toBe(50)
    expect(filed.body).toContain('## Overlap\n\n- distinct from #12: a different file')
    expect(filed.body).not.toContain('#99')
    expect(filed.body).toMatch(/\n## Related\n/)
    expect(r.to.creates()).toHaveLength(1)
  })

  it('creates the target epic from the source story\'s parent when the target has none', async () => {
    const r = await move([{ number: 11, title: 'feat: open one', body: OPEN_BODY }])
    expect(r.code).toBe(0)
    expect(r.to.epics).toHaveLength(1)
    expect(r.to.epics[0]?.title).toBe(EPIC_TITLE)
    expect(r.to.epics[0]?.body).toContain('A sample outcome.')
    expect(r.to.issues[0]?.parent).toBe(r.to.epics[0]?.number)
  })

  it('masks private terms in the filed title and body under the installed public-repo guard', async () => {
    setOutboundGuard(() => ({ isPublic: true, denylist: ['secretco'] }))
    const r = await move([{ number: 11, title: 'feat: SecretCo thing', body: `SecretCo asked.\n\n${OPEN_BODY}` }], undefined, { targetEpic: true })
    expect(r.code).toBe(0)
    const filed = r.to.issues[0]!
    expect(`${filed.title}\n${filed.body}`.toLowerCase()).not.toContain('secretco')
    expect(filed.title).toContain('[redacted]')
  })

  it('copies the on-hold label and creates it in the target repo when the repo lacks it', async () => {
    const r = await move([{ number: 11, title: 'feat: held', body: OPEN_BODY, labels: ['on-hold', 'bug'] }], undefined, { targetEpic: true })
    expect(r.code).toBe(0)
    expect(r.to.calls.some((c) => c[0] === 'label' && c[1] === 'create' && c[2] === 'on-hold' && c.includes(`${TO}`))).toBe(true)
    expect(r.to.issues[0]?.labels).toEqual(['on-hold'])
  })

  it('copies on-hold without creating it when the target repo already has it', async () => {
    const r = await move([{ number: 11, title: 'feat: held', body: OPEN_BODY, labels: ['on-hold'] }], undefined, { targetEpic: true, toLabels: ['on-hold'] })
    expect(r.code).toBe(0)
    expect(r.to.calls.some((c) => c[0] === 'label' && c[1] === 'create' && c[2] === 'on-hold')).toBe(false)
    expect(r.to.issues[0]?.labels).toEqual(['on-hold'])
  })

  it('files a story with no hold label without a label', async () => {
    const r = await move([{ number: 11, title: 'feat: plain', body: OPEN_BODY, labels: ['bug'] }], undefined, { targetEpic: true })
    expect(r.to.issues[0]?.labels).toEqual([])
    expect(r.to.calls.some((c) => c[0] === 'label' && c[1] === 'create' && c[2] === 'on-hold')).toBe(false)
  })

  it('skips a closed story, naming it, and does not run its done-check', async () => {
    const r = await move([{ number: 11, title: 'feat: shut', body: OPEN_BODY, state: 'closed' }], undefined, { targetEpic: true })
    expect(r.code).toBe(0)
    expect(r.out).toContain('#11 is closed: not moved')
    expect(r.to.issues).toHaveLength(0)
    expect(r.asked).toEqual([])
  })

  it('reports a story that cannot be filed, files the others, and exits 1', async () => {
    const r = await move([{ number: 10, title: 'feat: no done-when', body: 'No sections here.\n' }, { number: 11, title: 'feat: ok', body: OPEN_BODY }], undefined, { targetEpic: true })
    expect(r.code).toBe(1)
    expect(r.err).toContain('#10')
    expect(r.err).toContain('## Done when')
    expect(r.to.issues.map((i) => i.title)).toEqual(['feat: ok'])
  })

  it('takes --parent and --branch from the command line', async () => {
    const r = await move([{ number: 11, title: 'feat: open one', body: OPEN_BODY }], [FROM, TO, '11', '--parent', '50', '--branch', 'main'], { targetEpic: true })
    expect(r.code).toBe(0)
    expect(r.asked).toEqual([`11 ${TO} main`])
    expect(r.to.issues[0]?.parent).toBe(50)
  })

  it('exits 2 with usage when the repos or numbers are missing', async () => {
    const r = await move([], [FROM, TO])
    expect(r.code).toBe(2)
    expect(r.err).toContain('usage: docketship story move')
    expect(r.to.creates()).toHaveLength(0)
  })
})

describe('judgeDoneOn', () => {
  const pass = { item: { text: 'cmd: `true`' }, status: 'pass', reason: null, lines: [] }
  const fail = { item: { text: 'cmd: `false`' }, status: 'fail', reason: 'exit 1', lines: [] }
  const ran = (over: Record<string, unknown>) => ({ kind: 'ran', results: [pass], ownerOpen: [], bodies: ['## Done when\n\n- `cmd:` `true`\n'], journeys: 0, ...over }) as unknown as Parameters<typeof judgeDoneOn>[0]

  it('reads done when every Done-when line is a cmd: item and each passes', () => {
    expect(judgeDoneOn(ran({}))).toEqual({ done: true, passed: ['cmd: `true`'] })
  })

  it('reads not done when a cmd: item fails, naming the count', () => {
    expect(judgeDoneOn(ran({ results: [pass, fail] }))).toEqual({ done: false, note: '1 of 2 cmd: items pass' })
  })

  it('reads not done when a test: or owner: line remains, or the story has no cmd: item', () => {
    expect(judgeDoneOn(ran({ bodies: ['## Done when\n\n- `cmd:` `true`\n- `test:` it works\n'] })).done).toBe(false)
    expect(judgeDoneOn(ran({ ownerOpen: ['owner: sees it'] })).done).toBe(false)
    expect(judgeDoneOn(ran({ results: [] }))).toEqual({ done: false, note: '' })
  })

  it('reads not done, and names why, for an untrusted body', () => {
    expect(judgeDoneOn({ kind: 'untrusted', refs: ['#10'] })).toEqual({ done: false, note: 'the story body is not from a trusted author (#10), so no command ran' })
  })
})

describe('bodyForTarget', () => {
  it('drops the ## Related list up to the next heading and points the Epic: line at the target epic', () => {
    const body = 'Intro.\n\nEpic: old/tracker#7\n\n## Related\n\n- #99: old. unjudged\n\n## Overlap\n\n- supersedes #12\n'
    expect(bodyForTarget(body, TO, 50)).toBe(`Intro.\n\nEpic: ${TO}#50\n\n## Overlap\n\n- supersedes #12\n`)
  })
})
