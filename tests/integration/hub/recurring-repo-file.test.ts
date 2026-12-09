// docketship#4090: a repo file's `recurring:` entry is read with the rest of the policy. An entry whose body has no `## Done when` section makes the whole file invalid (`readRepoFile` reports
// `policy: null` and `invalid`), so the hub's sync receives no entries and files nothing. The test reads the file through the real reader over a fake `gh`.
import { describe, expect, it } from 'vitest'
import { createRecurring } from '../../../packages/hub/src/recurring.ts'
import { createRowDeadlines } from '../../../packages/hub/src/row-deadlines.ts'
import { readRepoFile } from '../../../src/policy/repo-file.ts'
import { createEffectClaims } from '../../../src/state/effect-claims.ts'
import { createMemoryStateStore } from '../../../src/state/memory-state-store.ts'

const REPO = 'acme/app'
const MONDAY_9 = Date.parse('2026-11-23T09:00:00.000Z')

const fileWith = (body: string): string => `auto_merge: false
recurring:
  - id: dep-audit
    cron: '0 9 * * 1'
    title: 'Weekly dependency audit'
    labels: [maintenance]
    body: |
${body.split('\n').map((line) => `      ${line}`).join('\n')}
`
const gh = (text: string) => ({ run: async () => ({ stdout: `HTTP/2 200 OK\r\netag: "f1"\r\n\r\n${text}`, stderr: '' }) })

function hubOver() {
  const filed: string[] = []
  const fires: Array<() => void> = []
  const deadlines = createRowDeadlines({ now: () => MONDAY_9 - 60_000, schedule: (fire) => { fires.push(fire); return () => undefined } })
  const recurring = createRecurring({
    deadlines,
    claims: createEffectClaims({ store: createMemoryStateStore(), holder: 'hub-a', warn: () => undefined, now: () => new Date(MONDAY_9) }),
    recordsOf: () => [],
    record: async () => undefined,
    openIssues: async () => [],
    file: async (_repo, input) => { filed.push(input.title); return 1 },
    now: () => MONDAY_9 - 60_000,
    newId: () => 'id',
  })
  return { recurring, filed, deadlines, fires }
}

describe('a repo file with recurring entries', () => {
  it('reads an entry whose body has a Done when section', async () => {
    const held = await readRepoFile(REPO, null, gh(fileWith('Audit direct dependencies.\n\n## Done when\n\n- cmd: `pnpm audit`\n')), 0)
    expect(held.invalid).toBeUndefined()
    expect(held.policy?.recurring).toEqual([{ id: 'dep-audit', cron: '0 9 * * 1', title: 'Weekly dependency audit', labels: ['maintenance'], body: 'Audit direct dependencies.\n\n## Done when\n\n- cmd: `pnpm audit`\n' }])
  })

  it('an entry whose body lacks ## Done when makes the file invalid, and the hub arms and files nothing', async () => {
    const held = await readRepoFile(REPO, null, gh(fileWith('Audit direct dependencies.\n')), 0)
    expect(held.policy).toBeNull()
    expect(held.invalid).toMatch(/Done when/)
    const hub = hubOver()
    hub.recurring.sync(REPO, held.policy?.recurring ?? [])
    expect(hub.deadlines.has(`recurring:${REPO}:dep-audit`)).toBe(false)
    expect(hub.fires).toEqual([])
    expect(hub.filed).toEqual([])
  })

  it.each([
    ['a cron with four fields', "cron: '0 9 * *'"],
    ['an id that is not a label-safe slug', "id: 'Dep Audit'"],
  ])('%s makes the file invalid', async (_name, replacement) => {
    const text = fileWith('x\n\n## Done when\n\n- test: y\n').replace(/(cron|id): '[^']*'/, replacement)
    const held = await readRepoFile(REPO, null, gh(text), 0)
    expect(held.policy).toBeNull()
    expect(held.invalid).toBeDefined()
  })

  it('two entries with one id make the file invalid', async () => {
    const entry = "  - id: a\n    cron: '0 9 * * 1'\n    title: t\n    body: |\n      ## Done when\n"
    const held = await readRepoFile(REPO, null, gh(`recurring:\n${entry}${entry}`), 0)
    expect(held.policy).toBeNull()
    expect(held.invalid).toMatch(/unique/)
  })
})
