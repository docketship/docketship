// A hub filer (flag, heal, touchpoint, recurring, verify-daily) writes text it did not author into docketship's own public repo. On 2026-12-11 a flagged card
// filed an issue whose title named the owner and a private repo. With the outbound guard installed, `fileStory` and `ensureEpic` mask private terms in
// automated text before the create, and a secret still refuses the filing.
import { afterEach, describe, expect, it } from 'vitest'
import { fileFlagIssue } from '../../packages/hub/src/flag-card.ts'
import { FLAGGED_CARDS_EPIC } from '../../src/github-writes/story-epics.ts'
import { ensureEpic, fileStory, setOutboundGuard, StoryFileError } from '../../src/github-writes/story-file.ts'
import { redactOutbound } from '../../src/core/outbound-leak.js'
import { FakeFilingGh } from '../helpers/fake-filing-gh.js'

const REPO = 'o/r'
const NOW = new Date('2026-12-13T12:00:00Z')
const guard = { isPublic: true, denylist: ['secretco', 'alice'] }
// Built from parts so this file passes the repo's own leak scan of tests/.
const HOME = ['', 'Users', 'alice', ''].join('/')
const TAILNET = ['box', 'tail1', 'ts', 'net'].join('.')
const MAIL = ['a', 'b.io'].join('@')

afterEach(() => setOutboundGuard(() => null))

describe('redactOutbound', () => {
  it('masks denylist terms, user paths, tailnet hosts and personal emails, and keeps the rest', () => {
    const out = redactOutbound(`Alice asked SecretCo/app#12 at ${HOME}x on ${TAILNET}:8977 via ${MAIL}`, guard)
    expect(out).toBe('[redacted] asked [redacted]/app#12 at ~/x on [tailnet host] via [email]')
  })

  it('changes nothing for a private repo', () => {
    expect(redactOutbound(`Alice at ${HOME}x`, { isPublic: false, denylist: ['alice'] })).toBe(`Alice at ${HOME}x`)
  })
})

describe('fileStory with the outbound guard installed', () => {
  it('files a flagged card with private terms masked in the title and body', async () => {
    setOutboundGuard(() => guard)
    const gh = new FakeFilingGh(REPO)
    gh.seedEpic(FLAGGED_CARDS_EPIC.title, 10)
    const row = { key: 'story:secretco/app#5', repo: 'secretco/app', number: 5, kind: 'story', title: 'Alice posts it', state: { kind: 'idle' }, presentation: { decision: { question: 'Will Alice post the review?' } } } as unknown as Parameters<typeof fileFlagIssue>[1]
    const { number } = await fileFlagIssue(gh.port, row, { note: `see ${HOME}notes`, cardText: 'Alice, SecretCo', buildId: undefined, at: NOW.toISOString() })
    const filed = gh.issues.find((i) => i.number === number)!
    expect(`${filed.title}\n${filed.body}`.toLowerCase()).not.toMatch(/alice|secretco/)
    expect(filed.title).toContain('[redacted]')
  })

  it('still refuses a secret', async () => {
    setOutboundGuard(() => guard)
    const gh = new FakeFilingGh(REPO)
    await expect(fileStory(gh.port, { repo: REPO, parent: 10, title: 't', body: `key ghp_${'a'.repeat(36)}\n\n## Done when\n\n- test: x\n` }, NOW)).rejects.toBeInstanceOf(StoryFileError)
  })

  it('masks a new epic body', async () => {
    setOutboundGuard(() => guard)
    const gh = new FakeFilingGh(REPO)
    await ensureEpic(gh.port, REPO, { title: 'EPIC: X: Alice gets y', outcome: 'SecretCo gets y', doneWhen: '- owner: Alice checks' })
    expect(JSON.stringify(gh.epics).toLowerCase()).not.toMatch(/alice|secretco/)
  })

  it('files text unchanged when no guard applies to the repo', async () => {
    const gh = new FakeFilingGh(REPO)
    gh.seedEpic('EPIC: Y: z', 10)
    const { number } = await fileStory(gh.port, { repo: REPO, parent: 10, title: 'Alice t', body: 'Alice\n\n## Done when\n\n- test: x\n' }, NOW)
    expect(gh.issues.find((i) => i.number === number)?.title).toBe('Alice t')
  })
})
