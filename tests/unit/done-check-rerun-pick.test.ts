// docketship#3877: a done-check that judged a body untrusted reruns at the same head sha once a trusted login edits that body.
import { describe, expect, it } from 'vitest'
import { doneCheckDigest } from '../../src/core/done-when-items.js'
import { DEFAULT_REPO_POLICY, type AutomationRecord, type IssueFacts, type PrSnapshot } from '../../src/core/model.js'
import { doneCheckCollaboratorLookups, pickDoneChecks } from '../../src/launch/autostart.js'
import { issueFacts, prSnapshot } from '../helpers/row-feed.js'

const REPO = 'acme/widgets'
const SHA = '49297a60c'
const RECORD_AT = '2026-11-15T03:19:34Z'
const POLICY = { ...DEFAULT_REPO_POLICY, autostart: { max: 4, labels: [] } }
const policyOf = (): typeof POLICY => POLICY

const record = (value: string | null, at = RECORD_AT, key = SHA): AutomationRecord => ({ threadId: `pr:${REPO}#7`, rule: 'done-check', key, value, at })
const pr = (over: Partial<PrSnapshot> = {}): PrSnapshot => prSnapshot(REPO, 7, { headSha: SHA, author: 'dana-dev', checks: 'pending', pendingStatus: { name: 'docketship/done-when', since: RECORD_AT }, ...over })
const pick = (prs: PrSnapshot[], automation: AutomationRecord[], collaborators?: ReadonlySet<string>, issues: IssueFacts[] = []): string[] => pickDoneChecks({ prs, issues, automation, policyOf, now: new Date(RECORD_AT), ...(collaborators === undefined ? {} : { collaborators }) }).map((p) => `${p.number}@${p.headSha}${p.rerunAfter === undefined ? '' : `+${p.rerunAfter}`}`)

describe('pickDoneChecks after an untrusted body (docketship#3877)', () => {
  it('picks the head again when the PR author edited the body after the untrusted record', () => {
    const edited = pr({ bodyEdit: { at: '2026-11-15T03:34:28Z', editor: { login: 'dana-dev', isBot: false } } })
    expect(pick([edited], [record(null, '2026-11-15T03:19:00Z'), record('untrusted body')])).toEqual([`7@${SHA}+2026-11-15T03:34:28Z`])
  })

  it('does not pick it with no edit newer than the record', () => {
    const none = pr()
    expect(pick([none], [record('untrusted body')])).toEqual([])
    const older = pr({ bodyEdit: { at: '2026-11-05T17:22:45Z', editor: { login: 'dana-dev', isBot: false } } })
    expect(pick([older], [record('untrusted body')])).toEqual([])
  })

  it('does not pick it when the newer edit came from a bot, a deleted account or an outside login', () => {
    const at = '2026-11-15T03:34:28Z'
    for (const editor of [{ login: 'blacksmith-sh', isBot: true }, null, { login: 'mallory', isBot: false }]) {
      expect(pick([pr({ bodyEdit: { at, editor } })], [record('untrusted body')])).toEqual([])
    }
  })

  it('picks it for an edit by the repo owner on a PR another login wrote', () => {
    const edited = pr({ author: 'mallory', bodyEdit: { at: '2026-11-15T03:34:28Z', editor: { login: 'Acme', isBot: false } } })
    expect(pick([edited], [record('untrusted body')])).toEqual([`7@${SHA}+2026-11-15T03:34:28Z`])
  })

  it('does not pick a head whose done-check ended any other way, or one that is not pending only on done-when', () => {
    const edit = { bodyEdit: { at: '2026-11-15T03:34:28Z', editor: { login: 'dana-dev', isBot: false } } }
    expect(pick([pr(edit)], [record('failed')])).toEqual([])
    expect(pick([pr({ ...edit, checks: 'failure' })], [record('untrusted body')])).toEqual([])
    expect(pick([pr({ ...edit, pendingStatus: { name: 'ci/build', since: RECORD_AT } })], [record('untrusted body')])).toEqual([])
  })

  it('stops after the rerun starts, and again after a rerun that judged the body untrusted a second time', () => {
    const edit = { bodyEdit: { at: '2026-11-15T03:34:28Z', editor: { login: 'dana-dev', isBot: false } } }
    const first = [record('untrusted body')]
    const running = [...first, record(null, '2026-11-15T03:40:00Z')]
    expect(pick([pr(edit)], running)).toEqual([])
    const again = [...running, record('untrusted body', '2026-11-15T03:40:30Z')]
    expect(pick([pr(edit)], again)).toEqual([])
  })

  it('still picks a green head with no record, and still skips a green head that has one', () => {
    const green = prSnapshot(REPO, 8, { headSha: 'abc', checks: 'success' })
    expect(pick([green], [])).toEqual(['8@abc'])
    expect(pick([green], [record(null, RECORD_AT, 'abc')].map((r) => ({ ...r, threadId: green.key })))).toEqual([])
  })
})

describe('pickDoneChecks after the docketship App writes the body (docketship#4244)', () => {
  const at = '2026-11-15T03:34:28Z'

  it('picks the head again when the docketship App edited the body after the untrusted record, under either login form', () => {
    for (const login of ['docketship', 'docketship[bot]', 'Docketship']) {
      const edited = pr({ bodyEdit: { at, editor: { login, isBot: true } } })
      expect(pick([edited], [record('untrusted body')])).toEqual([`7@${SHA}+${at}`])
    }
  })

  it('picks it for a null start record once the App edit is newer than the pending status', () => {
    const edited = pr({ bodyEdit: { at, editor: { login: 'docketship', isBot: true } } })
    expect(pick([edited], [record(null)])).toEqual([`7@${SHA}+${at}`])
  })

  it('does not pick it when another bot edited the body, or when a user named docketship did', () => {
    for (const editor of [{ login: 'blacksmith-sh', isBot: true }, { login: 'docketship-evil[bot]', isBot: true }, { login: 'docketship', isBot: false }]) {
      expect(pick([pr({ bodyEdit: { at, editor } })], [record('untrusted body')])).toEqual([])
    }
  })

  it('does not pick it with an App edit older than the record, or after the rerun started', () => {
    const app = { login: 'docketship', isBot: true }
    expect(pick([pr({ bodyEdit: { at: '2026-11-05T17:22:45Z', editor: app } })], [record('untrusted body')])).toEqual([])
    expect(pick([pr({ bodyEdit: { at, editor: app } })], [record('untrusted body'), record(null, '2026-11-15T03:40:00Z')])).toEqual([])
  })

  it('asks GitHub about no collaborator for an App edit', () => {
    const edited = pr({ bodyEdit: { at, editor: { login: 'docketship', isBot: true } } })
    expect(doneCheckCollaboratorLookups({ prs: [edited], issues: [], automation: [record('untrusted body')], policyOf, now: new Date(RECORD_AT) })).toEqual([])
  })
})

describe('pickDoneChecks after a refusal that left no untrusted body record (docketship#3992)', () => {
  const EDIT_AT = '2026-11-15T03:34:28Z'
  const edit = (login = 'dana-dev') => ({ bodyEdit: { at: EDIT_AT, editor: { login, isBot: false } } })

  it('picks a head with only a null start record and a pending done-when once a trusted login edits the body after that status', () => {
    expect(pick([pr(edit())], [record(null)])).toEqual([`7@${SHA}+${EDIT_AT}`])
    expect(pick([pr(edit('Acme'))], [record(null)])).toEqual([`7@${SHA}+${EDIT_AT}`])
  })

  it('does not pick it for an edit older than the pending status, or from an outside login, a bot or a deleted account', () => {
    expect(pick([pr({ bodyEdit: { at: '2026-11-05T17:22:45Z', editor: { login: 'dana-dev', isBot: false } } })], [record(null)])).toEqual([])
    expect(pick([pr(edit('mallory'))], [record(null)])).toEqual([])
    expect(pick([pr({ bodyEdit: { at: EDIT_AT, editor: { login: 'blacksmith-sh', isBot: true } } })], [record(null)])).toEqual([])
    expect(pick([pr({ bodyEdit: { at: EDIT_AT, editor: null } })], [record(null)])).toEqual([])
  })

  it('does not pick it while the rerun it earned runs, and does not pick a head that is not pending only on done-when', () => {
    expect(pick([pr(edit())], [record(null), record(null, '2026-11-15T03:40:00Z')])).toEqual([])
    expect(pick([pr({ ...edit(), checks: 'failure' })], [record(null)])).toEqual([])
    expect(pick([pr({ ...edit(), pendingStatus: { name: 'ci/build', since: RECORD_AT } })], [record(null)])).toEqual([])
    expect(pick([pr(edit())], [])).toEqual([])
  })
})

describe('pickDoneChecks after a collaborator edits the body (docketship#3992)', () => {
  const EDIT_AT = '2026-11-15T03:34:28Z'
  const collab = pr({ bodyEdit: { at: EDIT_AT, editor: { login: 'Casey-Collab', isBot: false } } })
  const confirmed = new Set([`${REPO}/casey-collab`])

  it('picks the head when the hub confirmed the editor as a collaborator, for a null start record and for an untrusted body record', () => {
    expect(pick([collab], [record('untrusted body')], confirmed)).toEqual([`7@${SHA}+${EDIT_AT}`])
    expect(pick([collab], [record(null)], confirmed)).toEqual([`7@${SHA}+${EDIT_AT}`])
  })

  it('does not pick it with no confirmation, or when the confirmation names another login or repo', () => {
    expect(pick([collab], [record('untrusted body')])).toEqual([])
    expect(pick([collab], [record('untrusted body')], new Set())).toEqual([])
    expect(pick([collab], [record('untrusted body')], new Set([`${REPO}/someone-else`, 'other/repo/casey-collab']))).toEqual([])
  })

  it('does not pick a confirmed collaborator once a record newer than the edit exists', () => {
    expect(pick([collab], [record('untrusted body'), record(null, '2026-11-15T03:40:00Z')], confirmed)).toEqual([])
  })

  it('lists the logins to ask GitHub about: edits that would earn a rerun if the editor is a collaborator, and no login the trust rule already covers', () => {
    const asked = (prs: PrSnapshot[], automation: AutomationRecord[]): string[] => doneCheckCollaboratorLookups({ prs, issues: [], automation, policyOf, now: new Date(RECORD_AT) }).map((l) => `${l.repo}/${l.login}`)
    expect(asked([collab], [record('untrusted body')])).toEqual([`${REPO}/Casey-Collab`])
    expect(asked([collab], [record(null)])).toEqual([`${REPO}/Casey-Collab`])
    expect(asked([pr({ bodyEdit: { at: EDIT_AT, editor: { login: 'dana-dev', isBot: false } } })], [record(null)])).toEqual([])
    expect(asked([pr({ bodyEdit: { at: EDIT_AT, editor: { login: 'bot', isBot: true } } })], [record(null)])).toEqual([])
    expect(asked([collab], [record('untrusted body'), record(null, '2026-11-15T03:40:00Z')])).toEqual([])
    expect(asked([prSnapshot(REPO, 9, { headSha: 'abc', checks: 'success' })], [])).toEqual([])
  })
})


describe('pickDoneChecks after a body edit unlinks a story PR (docketship#4701)', () => {
  const EDITED_AT = '2026-11-15T03:34:28Z'
  const edited = (body: string, over: Partial<PrSnapshot> = {}): PrSnapshot =>
    pr({ checks: 'success', headRef: 'story/WIDGETS-9-widgets', body, bodyEdit: { at: EDITED_AT, editor: { login: 'docketship', isBot: true } }, ...over })
  const rerun = [`7@${SHA}+${EDITED_AT}`]

  it('picks it whoever edited the body, as done-check applies the trust rule itself', () => {
    for (const editor of [{ login: 'docketship', isBot: true }, { login: 'dana-dev', isBot: false }, { login: 'mallory', isBot: false }, null]) {
      expect(pick([edited('Summary only.', { bodyEdit: { at: EDITED_AT, editor } })], [record(null)])).toEqual(rerun)
    }
  })

  it('picks it when the issue number is left only in prose or in code', () => {
    for (const body of ['', 'This builds on #9.', 'Write `Closes #9` in the body.', '```\nRefs #9\n```', 'The body refs #9 in passing.']) {
      expect(pick([edited(body)], [record(null)])).toEqual(rerun)
    }
  })

  it('does not pick a body with a closing keyword, or with a Refs or Part of line', () => {
    for (const body of ['Closes #9', 'Summary.\r\n\r\nfixes: #9', 'This resolves other/repo#4.', 'Refs #9', '- Ref: acme/widgets#9', 'Part of #9 on purpose.', 'Summary.\n**Part of** #9', '> refs #9, #10']) {
      expect(pick([edited(body)], [record(null)])).toEqual([])
    }
  })

  it('does not pick a PR whose branch is not a story branch', () => {
    expect(pick([edited('Summary only.', { headRef: 'feature/widgets' })], [record(null)])).toEqual([])
  })

  it('does not pick it with no edit newer than the record', () => {
    expect(pick([edited('Summary only.', { bodyEdit: undefined })], [record(null)])).toEqual([])
    expect(pick([edited('Summary only.')], [record(null, '2026-11-15T03:40:00Z')])).toEqual([])
  })

  it('does not pick a head whose newest record is not a start record', () => {
    expect(pick([edited('Summary only.')], [record(null, '2026-11-15T03:19:00Z'), record('failed')])).toEqual([])
  })

  it('stops after the rerun writes its own start record', () => {
    expect(pick([edited('Summary only.')], [record(null), record(null, '2026-11-15T03:40:00Z')])).toEqual([])
  })
})

// docketship#4739: a thread's App token cannot post a status, so a thread that fixes a red `docketship/done-when` asks for the rerun by editing the PR body and the bridge runs it.
describe('pickDoneChecks after a body edit at a head whose done-when is red (docketship#4739)', () => {
  const EDIT_AT = '2026-11-28T20:10:00Z'
  const RED: Partial<PrSnapshot> = { checks: 'failure', failingChecks: [{ name: 'docketship/done-when', signature: 'failure' }] }
  const red = (over: Partial<PrSnapshot> = {}): PrSnapshot => prSnapshot(REPO, 7, { headSha: SHA, author: 'dana-dev', ...RED, ...over })
  const edit = (login: string, isBot = false) => ({ bodyEdit: { at: EDIT_AT, editor: { login, isBot } } })
  const ran = [record(null)]

  it('picks the head once for an edit by the PR author, the repo owner or the docketship App, newer than the last run', () => {
    expect(pick([red(edit('dana-dev'))], ran)).toEqual([`7@${SHA}+${EDIT_AT}`])
    expect(pick([red(edit('Acme'))], ran)).toEqual([`7@${SHA}+${EDIT_AT}`])
    expect(pick([red(edit('docketship', true))], ran)).toEqual([`7@${SHA}+${EDIT_AT}`])
    expect(pick([red(edit('docketship[bot]', true))], ran)).toEqual([`7@${SHA}+${EDIT_AT}`])
  })

  it('does not pick it again once the rerun has written its own record, or for an edit older than the last run', () => {
    expect(pick([red(edit('dana-dev'))], [...ran, record(null, '2026-11-28T20:11:00Z')])).toEqual([])
    expect(pick([red({ bodyEdit: { at: '2026-11-15T03:00:00Z', editor: { login: 'dana-dev', isBot: false } } })], ran)).toEqual([])
    expect(pick([red()], ran)).toEqual([])
  })

  it('does not pick it for an outside login, another bot or a deleted account', () => {
    expect(pick([red(edit('mallory'))], ran)).toEqual([])
    expect(pick([red(edit('blacksmith-sh', true))], ran)).toEqual([])
    expect(pick([red({ bodyEdit: { at: EDIT_AT, editor: null } })], ran)).toEqual([])
  })

  it('does not pick a head where another check is red too, a head with no run on record, or a head whose rollup names no failing check', () => {
    const two = [{ name: 'docketship/done-when', signature: 'failure' }, { name: 'ci/build', signature: 'failure' }]
    expect(pick([red({ ...edit('dana-dev'), failingChecks: two })], ran)).toEqual([])
    expect(pick([red(edit('dana-dev'))], [])).toEqual([])
    const unnamed = prSnapshot(REPO, 7, { headSha: SHA, author: 'dana-dev', checks: 'failure', ...edit('dana-dev') })
    expect(pick([unnamed], ran)).toEqual([])
  })

  it('picks a confirmed collaborator, and lists the login to ask about', () => {
    const collab = red(edit('Casey-Collab'))
    expect(pick([collab], ran)).toEqual([])
    expect(pick([collab], ran, new Set([`${REPO}/casey-collab`]))).toEqual([`7@${SHA}+${EDIT_AT}`])
    expect(doneCheckCollaboratorLookups({ prs: [collab], issues: [], automation: ran, policyOf, now: new Date(RECORD_AT) }).map((l) => l.login)).toEqual(['Casey-Collab'])
  })

  it('picks it in a repo whose ready checks leave docketship/done-when out, so the head reads green there', () => {
    const tiered = () => ({ ...POLICY, checks: { ready: ['gate'] } })
    const checkContexts = [{ name: 'gate', conclusion: 'SUCCESS', state: null }, { name: 'docketship/done-when', conclusion: null, state: 'FAILURE' }]
    const prs = [red({ ...edit('dana-dev'), checkContexts })]
    const finished: AutomationRecord = { ...record(null, '2026-11-15T03:25:00Z'), rule: 'done-check-finished' }
    expect(pickDoneChecks({ prs, issues: [], automation: [...ran, finished], policyOf: tiered, now: new Date(EDIT_AT) }).map((p) => p.rerunAfter)).toEqual([EDIT_AT])
  })
})

// docketship#4768: a Fix that only rewrites the story's Done-when edits the closing issue, not the PR, and pushes nothing.
describe('pickDoneChecks after an edit to the closing issue changes its Done-when (docketship#4768)', () => {
  const EDIT_AT = '2026-11-28T20:10:00Z'
  const KEY = `story:${REPO}#9`
  const body = (cmd: string, rest = ''): string => `Widgets spin.\n\n## Done when\n\n- \`cmd:\` \`${cmd}\`\n- \`owner:\` press the button\n${rest}`
  const BEFORE = body('pnpm exec vitest run a.test.ts')
  const AFTER = body('pnpm test:full')
  const story = (text: string, login = 'Acme', isBot = false, over: Partial<IssueFacts> = {}): IssueFacts =>
    issueFacts(REPO, 9, { author: { login: 'acme', isBot: false, association: 'OWNER' }, doneCheckDigest: doneCheckDigest(text), bodyEdit: { at: EDIT_AT, editor: { login, isBot } }, ...over })
  const red = (over: Partial<PrSnapshot> = {}): PrSnapshot =>
    prSnapshot(REPO, 7, { headSha: SHA, author: 'dana-dev', closes: [KEY], checks: 'failure', failingChecks: [{ name: 'docketship/done-when', signature: 'failure' }], ...over })
  const judged = (text: string, at = RECORD_AT): AutomationRecord => ({ ...record(null, at), doneWhen: { [KEY]: doneCheckDigest(text) } })
  const finished: AutomationRecord = { ...record(null, '2026-11-15T03:25:00Z'), rule: 'done-check-finished' }
  const picked = (prs: PrSnapshot[], automation: AutomationRecord[], issues: IssueFacts[], collaborators?: ReadonlySet<string>): string[] => pick(prs, automation, collaborators, issues)

  it('picks the red head once when a trusted login or the docketship App edited the Done-when after the run', () => {
    for (const [login, isBot] of [['Acme', false], ['docketship', true], ['docketship[bot]', true]] as const) {
      expect(picked([red()], [judged(BEFORE), finished], [story(AFTER, login, isBot)])).toEqual([`7@${SHA}+${EDIT_AT}`])
    }
    expect(picked([red()], [judged(BEFORE), finished, judged(AFTER, '2026-11-28T20:11:00Z')], [story(AFTER)])).toEqual([])
  })

  it('picks nothing for a body edit that leaves the Done-when items unchanged', () => {
    const handoff = body('pnpm exec vitest run a.test.ts', '- `test:` a new case\n\n## Handoff\n\n- [x] `cmd:` `pnpm exec vitest run a.test.ts`\n').replace('press the button', 'press the other button')
    expect(handoff).not.toBe(BEFORE)
    expect(picked([red()], [judged(BEFORE), finished], [story(handoff, 'docketship', true)])).toEqual([])
  })

  it('picks nothing for an edit older than the run, or when the run recorded no Done-when', () => {
    expect(picked([red()], [judged(BEFORE, '2026-11-28T20:11:00Z')], [story(AFTER)])).toEqual([])
    expect(picked([red()], [record(null), finished], [story(AFTER)])).toEqual([])
    expect(picked([red()], [judged(BEFORE)], [story(AFTER, 'Acme', false, { bodyEdit: undefined })])).toEqual([])
    expect(picked([red()], [judged(BEFORE)], [])).toEqual([])
  })

  it('picks nothing for an outside login, another bot or a deleted account, the PR author and an untrusted issue author included', () => {
    for (const [login, isBot] of [['mallory', false], ['blacksmith-sh', true], ['dana-dev', false]] as const) {
      expect(picked([red()], [judged(BEFORE)], [story(AFTER, login, isBot)])).toEqual([])
    }
    expect(picked([red()], [judged(BEFORE)], [story(AFTER, 'mallory', false, { author: { login: 'mallory', isBot: false, association: 'NONE' } })])).toEqual([])
    expect(picked([red()], [judged(BEFORE)], [story(AFTER, 'Acme', false, { bodyEdit: { at: EDIT_AT, editor: null } })])).toEqual([])
  })

  it('picks it for an issue author GitHub reads as a member, and for a confirmed collaborator, whose login it lists to ask about', () => {
    const member = story(AFTER, 'Mel-Member', false, { author: { login: 'mel-member', isBot: false, association: 'MEMBER' } })
    expect(picked([red()], [judged(BEFORE)], [member])).toEqual([`7@${SHA}+${EDIT_AT}`])
    const collab = story(AFTER, 'Casey-Collab')
    expect(picked([red()], [judged(BEFORE)], [collab])).toEqual([])
    expect(picked([red()], [judged(BEFORE)], [collab], new Set([`${REPO}/casey-collab`]))).toEqual([`7@${SHA}+${EDIT_AT}`])
    const asked = (issue: IssueFacts): string[] => doneCheckCollaboratorLookups({ prs: [red()], issues: [issue], automation: [judged(BEFORE)], policyOf, now: new Date(RECORD_AT) }).map((l) => l.login)
    expect(asked(collab)).toEqual(['Casey-Collab'])
    expect(asked(story(BEFORE, 'Casey-Collab'))).toEqual([])
  })

  it('picks nothing while another check is red too, and picks a head whose ready checks leave docketship/done-when out', () => {
    const two = [{ name: 'docketship/done-when', signature: 'failure' }, { name: 'ci/build', signature: 'failure' }]
    expect(picked([red({ failingChecks: two })], [judged(BEFORE)], [story(AFTER)])).toEqual([])
    const tiered = () => ({ ...POLICY, checks: { ready: ['gate'] } })
    const checkContexts = [{ name: 'gate', conclusion: 'SUCCESS', state: null }, { name: 'docketship/done-when', conclusion: null, state: 'FAILURE' }]
    expect(pickDoneChecks({ prs: [red({ checkContexts })], issues: [story(AFTER)], automation: [judged(BEFORE), finished], policyOf: tiered, now: new Date(EDIT_AT) }).map((p) => p.rerunAfter)).toEqual([EDIT_AT])
  })

  it('carries on each pick the Done-when of every closing issue in the PR\'s own repo, so the run records what it judged', () => {
    const other = issueFacts('acme/gears', 3, { doneCheckDigest: 'other' })
    const green = prSnapshot(REPO, 8, { headSha: 'abc', checks: 'success', closes: [KEY, other.key] })
    expect(pickDoneChecks({ prs: [green], issues: [story(BEFORE), other], automation: [], policyOf, now: new Date(RECORD_AT) }).map((p) => p.doneWhen)).toEqual([{ [KEY]: doneCheckDigest(BEFORE) }])
  })
})

// docketship#4790: a refusal usually names the closing issue, so the edit that clears it lands there.
describe('pickDoneChecks after an edit to the closing issue of an untrusted body (docketship#4790)', () => {
  const EDIT_AT = '2026-11-15T03:34:28Z'
  const KEY = `story:${REPO}#9`
  const story = (login = 'Acme', isBot = false, over: Partial<IssueFacts> = {}): IssueFacts =>
    issueFacts(REPO, 9, { author: { login: 'mallory', isBot: false, association: 'NONE' }, bodyEdit: { at: EDIT_AT, editor: { login, isBot } }, ...over })
  const held = (over: Partial<PrSnapshot> = {}): PrSnapshot => pr({ closes: [KEY], ...over })
  const refused = [record(null, '2026-11-15T03:19:00Z'), record('untrusted body')]
  const asked = (issue: IssueFacts, automation = refused): string[] => doneCheckCollaboratorLookups({ prs: [held()], issues: [issue], automation, policyOf, now: new Date(RECORD_AT) }).map((l) => l.login)

  it('picks the head once when a trusted login or the docketship App edited the issue after the untrusted record', () => {
    for (const [login, isBot] of [['Acme', false], ['docketship', true], ['docketship[bot]', true]] as const) {
      expect(pick([held()], refused, undefined, [story(login, isBot)])).toEqual([`7@${SHA}+${EDIT_AT}`])
    }
    const running = [...refused, record(null, '2026-11-15T03:40:00Z')]
    expect(pick([held()], running, undefined, [story()])).toEqual([])
    expect(pick([held()], [...running, record('untrusted body', '2026-11-15T03:40:30Z')], undefined, [story()])).toEqual([])
  })

  it('picks nothing for an issue edit by an outside login, another bot or a deleted account, the PR author and an untrusted issue author included', () => {
    for (const [login, isBot] of [['mallory', false], ['dana-dev', false], ['blacksmith-sh', true]] as const) {
      expect(pick([held()], refused, undefined, [story(login, isBot)])).toEqual([])
    }
    expect(pick([held()], refused, undefined, [story('Acme', false, { bodyEdit: { at: EDIT_AT, editor: null } })])).toEqual([])
  })

  it('picks nothing for an edit older than the record, an issue the PR does not close, or a record that is no refusal', () => {
    expect(pick([held()], refused, undefined, [story('Acme', false, { bodyEdit: { at: '2026-11-05T17:22:45Z', editor: { login: 'Acme', isBot: false } } })])).toEqual([])
    expect(pick([held()], refused, undefined, [story('Acme', false, { bodyEdit: undefined })])).toEqual([])
    expect(pick([pr()], refused, undefined, [story()])).toEqual([])
    expect(pick([held()], [record(null)], undefined, [story()])).toEqual([])
    expect(pick([held()], [record('failed')], undefined, [story()])).toEqual([])
    expect(pick([held({ pendingStatus: { name: 'ci/build', since: RECORD_AT } })], refused, undefined, [story()])).toEqual([])
  })

  it('picks it for an issue author GitHub reads as a member, and for a confirmed collaborator, whose login it lists to ask about', () => {
    const member = story('Mel-Member', false, { author: { login: 'mel-member', isBot: false, association: 'MEMBER' } })
    expect(pick([held()], refused, undefined, [member])).toEqual([`7@${SHA}+${EDIT_AT}`])
    const collab = story('Casey-Collab')
    expect(pick([held()], refused, undefined, [collab])).toEqual([])
    expect(pick([held()], refused, new Set([`${REPO}/casey-collab`]), [collab])).toEqual([`7@${SHA}+${EDIT_AT}`])
    expect(asked(collab)).toEqual(['Casey-Collab'])
    expect(asked(collab, [record(null)])).toEqual([])
  })

  it('picks it in a repo whose ready checks leave docketship/done-when out, so the held head reads green there, for an issue edit and for a PR body edit', () => {
    const tiered = () => ({ ...POLICY, checks: { ready: ['gate'] } })
    const checkContexts = [{ name: 'gate', conclusion: 'SUCCESS', state: null }, { name: 'docketship/done-when', conclusion: null, state: 'PENDING' }]
    const rerunsOf = (prs: PrSnapshot[], issues: IssueFacts[]): Array<string | undefined> => pickDoneChecks({ prs, issues, automation: refused, policyOf: tiered, now: new Date(EDIT_AT) }).map((p) => p.rerunAfter)
    expect(rerunsOf([held({ checkContexts })], [story()])).toEqual([EDIT_AT])
    expect(rerunsOf([held({ checkContexts, bodyEdit: { at: EDIT_AT, editor: { login: 'dana-dev', isBot: false } } })], [])).toEqual([EDIT_AT])
    expect(rerunsOf([held({ checkContexts })], [story('mallory')])).toEqual([])
  })
})

// docketship#4815: a flux head with a red journey carries two statuses of done-check, and only a done-check run replaces either.
describe('pickDoneChecks at a head whose docketship/journeys is red (docketship#4815)', () => {
  const EDIT_AT = '2026-11-28T20:10:00Z'
  const KEY = `story:${REPO}#9`
  const DONE_WHEN = { name: 'docketship/done-when', signature: 'failure' }
  const JOURNEYS = { name: 'docketship/journeys', signature: 'failure' }
  const BEFORE = '## Done when\n\n- `cmd:` `pnpm lint`\n- `journey:` `templates/sections`\n'
  const AFTER = '## Done when\n\n- `cmd:` `pnpm lint`\n'
  const red = (failingChecks: Array<{ name: string; signature: string }>, over: Partial<PrSnapshot> = {}): PrSnapshot =>
    prSnapshot(REPO, 7, { headSha: SHA, author: 'dana-dev', closes: [KEY], checks: 'failure', failingChecks, ...over })
  const story = (text: string): IssueFacts => issueFacts(REPO, 9, { doneCheckDigest: doneCheckDigest(text), bodyEdit: { at: EDIT_AT, editor: { login: 'Acme', isBot: false } } })
  const judged: AutomationRecord = { ...record(null), doneWhen: { [KEY]: doneCheckDigest(BEFORE) } }
  const prEdit = (login: string) => ({ bodyEdit: { at: EDIT_AT, editor: { login, isBot: false } } })
  const rerun = [`7@${SHA}+${EDIT_AT}`]

  it.each([
    ['docketship/done-when and docketship/journeys', [DONE_WHEN, JOURNEYS]],
    ['docketship/journeys alone', [JOURNEYS]],
  ])('picks a head red on %s after a trusted edit of the closing issue removes the last journey: line', (_name, failing) => {
    expect(pick([red(failing)], [judged], undefined, [story(AFTER)])).toEqual(rerun)
    expect(pick([red(failing)], [judged, { ...record(null, '2026-11-28T20:11:00Z'), doneWhen: { [KEY]: doneCheckDigest(AFTER) } }], undefined, [story(AFTER)])).toEqual([])
  })

  it.each([
    ['docketship/done-when and docketship/journeys', [DONE_WHEN, JOURNEYS]],
    ['docketship/journeys alone', [JOURNEYS]],
  ])('picks a head red on %s after a trusted edit of the PR body', (_name, failing) => {
    expect(pick([red(failing, prEdit('dana-dev'))], [record(null)])).toEqual(rerun)
    expect(pick([red(failing, prEdit('mallory'))], [record(null)])).toEqual([])
  })

  it('picks nothing while a check done-check does not post is red too', () => {
    const failing = [JOURNEYS, { name: 'ci/build', signature: 'failure' }]
    expect(pick([red(failing, prEdit('dana-dev'))], [judged], undefined, [story(AFTER)])).toEqual([])
  })
})

describe('doneCheckDigest (docketship#4768)', () => {
  const items = '- `cmd:` `pnpm lint`\n- `journey:` widgets/spin\n'
  const of = (list: string, rest = ''): string => doneCheckDigest(`## Done when\n\n${list}${rest}`)

  it('holds one value across CRLF line ends, a new item order, and text outside the cmd: and journey: items', () => {
    expect(doneCheckDigest(`## Done when\r\n\r\n${items.replace(/\n/g, '\r\n')}`)).toBe(of(items))
    expect(of('- `journey:` widgets/spin\n- `cmd:` `pnpm lint`\n')).toBe(of(items))
    expect(of(items, '- `test:` a case\n- `owner:` a restart\n\n## RESUME\n\n- `cmd:` `false`\n')).toBe(of(items))
  })

  it('changes when a command, its expected exit, or the set of items changes', () => {
    for (const changed of [items.replace('pnpm lint', 'pnpm typecheck'), items.replace('pnpm lint', 'pnpm lint exits 1'), '- `cmd:` `pnpm lint`\n', '']) {
      expect(of(changed)).not.toBe(of(items))
    }
  })
})

describe('pickDoneChecks after the hub starts on a build with another trust rule (docketship#4331)', () => {
  const stamped = (build: string, at = RECORD_AT): AutomationRecord => record(`untrusted body@${build}`, at)
  const byBuild = (prs: PrSnapshot[], automation: AutomationRecord[], buildId?: string): string[] =>
    pickDoneChecks({ prs, issues: [], automation, policyOf, now: new Date(RECORD_AT), ...(buildId === undefined ? {} : { buildId }) }).map((p) => `${p.number}@${p.headSha}${p.rerunBuild === undefined ? '' : `#${p.rerunBuild}`}`)

  it('picks a head once when its refusal came from another build, and when it came from a build before refusals carried one', () => {
    expect(byBuild([pr()], [stamped('build-a')], 'build-b')).toEqual([`7@${SHA}#build-b`])
    expect(byBuild([pr()], [record('untrusted body')], 'build-b')).toEqual([`7@${SHA}#build-b`])
  })

  it('does not pick a head whose refusal the running build wrote, as the body is judged once per build', () => {
    expect(byBuild([pr()], [stamped('build-b')], 'build-b')).toEqual([])
    // A rerun's start record and a second refusal by the same build end the wait.
    expect(byBuild([pr()], [stamped('build-a'), record(null, '2026-11-27T06:00:00Z'), stamped('build-b', '2026-11-27T06:00:30Z')], 'build-b')).toEqual([])
  })

  it('does not pick when the hub reports no build, or the head is not pending only on done-when, or its newest record is not a refusal', () => {
    expect(byBuild([pr()], [stamped('build-a')])).toEqual([])
    expect(byBuild([pr({ checks: 'failure' })], [stamped('build-a')], 'build-b')).toEqual([])
    expect(byBuild([pr({ pendingStatus: { name: 'ci/build', since: RECORD_AT } })], [stamped('build-a')], 'build-b')).toEqual([])
    expect(byBuild([pr()], [stamped('build-a'), record('failed', '2026-11-27T06:00:00Z')], 'build-b')).toEqual([])
    expect(byBuild([pr()], [stamped('build-a'), record(null, '2026-11-27T06:00:00Z')], 'build-b')).toEqual([])
  })

  it('leaves a body edit by a trusted login to its own rerun, which runs the same check', () => {
    const edited = pr({ bodyEdit: { at: '2026-11-27T05:00:00Z', editor: { login: 'dana-dev', isBot: false } } })
    expect(pickDoneChecks({ prs: [edited], issues: [], automation: [stamped('build-a')], policyOf, now: new Date(RECORD_AT), buildId: 'build-b' }).map((p) => [p.rerunAfter, p.rerunBuild])).toEqual([['2026-11-27T05:00:00Z', undefined]])
  })
})
