import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'
import type { ActionTarget as WorkOption } from '../../packages/hub/src/rows/action-target.js'
import { subjectKey } from '../../src/templates/context-bundle.js'
import { createLedger } from '../../src/launch/ledger.js'
import { openSnapshotStore } from '../../src/producer/runtime/storage.js'
import { defineMessage, firstMessage, reproMessage, verifyMessage } from '../../src/templates/briefs.js'
import { createDefiner, createReproducer } from '../../src/launch/runners.js'
import { createDefaultLauncher } from '../../src/launch/default-launcher.js'
import type { GitRunner } from '../../src/launch/worktree.js'
import { FLUX_JOURNEY_REPOS } from '../../src/verify/feature-entry.js'
import { tmpDir } from '../helpers/tmp.js'
import { config, t3Of, fakeGit, LAUNCH_NOW, firstLaunch, issueOption, blockedOption } from '../helpers/start-fixtures.js'

// `FLUX_JOURNEY_REPOS` is empty by default (reqts/portable-loop.md O15), so this file names its flux repo and removes it afterwards (`isolate: false` shares modules between files).
beforeAll(() => void FLUX_JOURNEY_REPOS.add('acme/widgets'))
afterAll(() => void FLUX_JOURNEY_REPOS.delete('acme/widgets'))

describe('verifyMessage (INBOX-9)', () => {
  const epicOption: WorkOption = { ...blockedOption, rung: 'epic', status: 'verify', blockedReason: 'every story closed' }
  const text = verifyMessage(epicOption)

  it("names the epic's issue and tells the thread to check each Done-when item against develop", () => {
    expect(text).toContain('https://github.com/example-org/example-app/issues/42')
    expect(text).toContain('## Done when')
    expect(text).toContain('develop')
  })

  it('tells the thread the evidence line format, to file a story per unchecked line first, then to run epic-verify by absolute path', () => {
    expect(text).toContain('- [x] <item>: <evidence>')
    expect(text).toContain('- [ ] <item>: <gap>')
    expect(text.indexOf('file a story')).toBeLessThan(text.indexOf('epic-verify'))
    expect(text).toMatch(/\/\S*cli\.js epic-verify example-org\/example-app 42 --evidence/)
  })

  it('ticks an `owner:` item only when a comment or `## Answers` line records James doing it, quoted with its date (#687)', () => {
    expect(text).toContain('`owner:`')
    expect(text).toMatch(/`- \[x\]` only when a comment or `## Answers` line records James doing it, quoted with its date/)
    expect(text).toMatch(/`- \[ \]` otherwise/)
  })
})

describe('defineMessage (docketship#313)', () => {
  const text = defineMessage(issueOption)

  it("names the story's issue and tells the thread to draft Done when and Won't from the repo's story skeleton", () => {
    expect(text).toContain('https://github.com/example-org/example-app/issues/42')
    expect(text).toContain('"## Done when"')
    expect(text).toContain('"## Won\'t"')
    expect(text).toMatch(/body-template example-org\/example-app story/)
  })

  it('names the three Done-when tags and the body-edit command that appends the draft to the issue', () => {
    for (const tag of ['`test:`', '`cmd:`', '`owner:`']) expect(text).toContain(tag)
    expect(text).toContain('body-edit example-org/example-app 42 --append-file <file>')
    expect(text).not.toContain('-X PATCH -F body=@file')
  })

  it('ends with the contract, so the thread ends in one of the three endings', () => {
    expect(text).toContain('End every turn in exactly one of three ways:')
    expect(text).toContain('YOU CAN SETTLE THIS ISSUE NOW.')
  })

  it('refuses a row with no GitHub issue', () => {
    expect(() => defineMessage({ ...issueOption, url: undefined })).toThrow('has no GitHub issue to define')
  })
})

describe('createDefiner (docketship#313)', () => {
  it('starts a thread on a define/ branch whose first turn is the define message, recorded in the ledger as kind define', async () => {
    const { t3, launched } = t3Of()
    const calls: string[][] = []
    const base = fakeGit()
    const git: GitRunner = {
      runSync() { throw new Error('this fake scripts run() only') },
      async run(args, ...rest) {
        calls.push(args)
        return base.run(args, ...rest)
      },
    }
    let n = 0
    const newId = () => `id-${++n}`
    const ledger = createLedger(openSnapshotStore(':memory:'))
    const launcher = createDefaultLauncher({ t3, now: () => LAUNCH_NOW, newId, ledger })
    const run = createDefiner({ t3, config, git, newId, now: () => LAUNCH_NOW, sleep: async () => undefined, launcher, timing: () => undefined }, 'define')
    const result = await run(issueOption)
    const launch = firstLaunch(launched)
    expect(launch.threadId).toMatch(/^dk\./)
    expect(result).toEqual({ threadId: launch.threadId })
    expect(launch.text).toBe(defineMessage(issueOption))
    expect(calls.find((c) => c[0] === 'worktree' && c[1] === 'add')?.[3]).toMatch(/^define\//)
    expect(ledger.launches()).toHaveLength(1)
    expect(ledger.launches()[0]).toMatchObject({ subjectKey: subjectKey(issueOption), kind: 'define', errorCode: null })
  })
})

describe('firstMessage for a defect whose Repro comment is posted (docketship#1515)', () => {
  const defect: WorkOption = { ...issueOption, labels: ['defect'], reproPosted: true }

  it('tells the thread to copy the check from the **Repro:** comment and make it pass', () => {
    const text = firstMessage(defect)
    expect(text).toContain('**Repro:**')
    expect(text).toMatch(/copy the check/i)
    expect(text).toMatch(/make it pass/i)
    expect(text).toContain('https://github.com/example-org/example-app/issues/42')
  })

  it('renders the same text as before for an issue with no defect label, even one whose Repro comment is posted', () => {
    const plain = firstMessage(issueOption)
    expect(firstMessage({ ...issueOption, labels: ['bug'], reproPosted: true })).toBe(plain)
    expect(plain).not.toContain('**Repro:**')
  })

  it('adds no Repro step for a defect whose Repro comment is not posted', () => {
    expect(firstMessage({ ...issueOption, labels: ['defect'] })).toBe(firstMessage(issueOption))
  })

  it('carries the Repro step into an autostarted thread too', () => {
    expect(firstMessage(defect, [], [], { autostart: true })).toMatch(/copy the check/i)
  })
})

describe('reproMessage (docketship#952)', () => {
  const text = reproMessage(issueOption)

  it("names the defect's issue and tells the thread its only deliverable is a failing test or journey, posted as a **Repro:** comment", () => {
    expect(text).toContain('https://github.com/example-org/example-app/issues/42')
    expect(text).toContain('failing `journey:` or `test:`')
    expect(text).toContain('**Repro:**')
    expect(text).toContain('gh issue comment 42 --repo example-org/example-app')
  })

  it('tells the thread to stop after posting the failing output and to write no fix', () => {
    expect(text).toMatch(/Stop after you post the failing output/)
    expect(text).toMatch(/Write no fix/)
    expect(text).toMatch(/do not change the code under test/i)
  })

  it('tells the thread where a defect it cannot reproduce goes: a needs-decision park with the attempted drive', () => {
    expect(text).toMatch(/cannot reproduce/i)
    expect(text).toContain('needs-input')
  })

  it("names the feature file whose Covers line matches the defect's title", () => {
    const project = tmpDir('repro-project-')
    mkdirSync(join(project, 'verify', 'features'), { recursive: true })
    writeFileSync(join(project, 'verify', 'features', 'triage-rows.md'), '# Triage rows\n\n## Covers\n\n- actions: snooze, close\n')
    writeFileSync(join(project, 'verify', 'features', 'work-graph.md'), '# Work graph\n\n## Covers\n\n- subcommands: doctor\n')
    const named = reproMessage({ ...issueOption, project, title: 'Snooze does nothing on a ready row' })
    expect(named).toContain('verify/features/triage-rows.md')
    expect(named).not.toContain('verify/features/work-graph.md')
  })

  it('tells the thread to name the closest feature file itself when no Covers line matches', () => {
    const project = tmpDir('repro-project-')
    mkdirSync(join(project, 'verify', 'features'), { recursive: true })
    writeFileSync(join(project, 'verify', 'features', 'triage-rows.md'), '## Covers\n\n- actions: snooze\n')
    const named = reproMessage({ ...issueOption, project, title: 'The page crashes' })
    expect(named).toContain('No feature file under verify/features/ covers this defect by name')
    expect(named).toContain('verify/features/README.md')
  })

  it("points a flux defect's thread at flux's feature map and flux-ctl, and at neither docketship's sandbox nor its map (docketship#4453)", () => {
    const flux = reproMessage({ ...issueOption, url: 'https://github.com/acme/widgets/issues/7', title: 'The sign in page is blank' })
    expect(flux).toContain('.ai/skills/verify-flux/features/')
    expect(flux).toContain('scripts/flux-ctl journey <feature>/<name>')
    expect(flux).not.toContain('docketship sandbox up')
    expect(flux).not.toContain('verify/features/README.md')
    for (const pickerOnly of ['verify/features/', 'docketship verify-live', 'docketship drive']) expect(flux).not.toContain(pickerOnly)
  })

  it("has a flux defect's thread stop the stack it started, and read a journey that did not run as no repro (docketship#4453)", () => {
    const flux = reproMessage({ ...issueOption, url: 'https://github.com/acme/widgets/issues/7' })
    expect(flux).toContain('scripts/flux-ctl up')
    expect(flux).toContain('scripts/flux-ctl down')
    expect(flux).toContain('read any `evidence` file you need first, because `down` deletes them')
    expect(flux).toContain('`"result":"error"`')
  })

  it("keeps steps 2 and 3 of a docketship defect's brief as bc6675d7f rendered them (docketship#4453)", () => {
    const project = tmpDir('repro-project-')
    mkdirSync(join(project, 'verify', 'features'), { recursive: true })
    writeFileSync(join(project, 'verify', 'features', 'triage-rows.md'), '## Covers\n\n- actions: snooze\n')
    // docketship#4485 resolves step 3's two commands at render time, so the overrides give them the text bc6675d7f held as literals.
    vi.stubEnv('DOCKETSHIP_VERIFY_LIVE', 'docketship verify-live')
    vi.stubEnv('DOCKETSHIP_SANDBOX_UP', 'docketship sandbox up --json')
    onTestFinished(() => { vi.unstubAllEnvs() })
    const step = (title: string, n: 2 | 3): string | undefined => reproMessage({ ...issueOption, url: 'https://github.com/docketship/docketship/issues/7', project, title })
      .split('\n')
      .find((line) => line.startsWith(`${n}. `))
    expect(step('Snooze does nothing on a ready row', 2)).toBe('2. Drive the feature that covers this defect: `verify/features/triage-rows.md` (its "Driving it with `docketship drive`" section lists the commands). Name this entry in your comment.')
    expect(step('The page crashes', 2)).toBe('2. No feature file under verify/features/ covers this defect by name. Read verify/features/README.md, pick the closest feature file, and name it in your comment; if none fits, say so there.')
    expect(step('The page crashes', 3)).toBe("3. Write the smallest check that fails because of the defect: a `journey:` item (`docketship verify-live`, against `docketship sandbox up --json`) or a `test:` at the HTTP or CLI boundary. Run it against develop's code in this worktree and watch it fail for the reason the issue gives. A check that fails for another reason is not the repro.")
  })

  it('ends with the contract, so the thread ends in one of the three endings', () => {
    expect(text).toContain('End every turn in exactly one of three ways:')
    expect(text).toContain('YOU CAN SETTLE THIS ISSUE NOW.')
  })

  it('refuses a row with no GitHub issue', () => {
    expect(() => reproMessage({ ...issueOption, url: undefined })).toThrow('has no GitHub issue to reproduce')
  })
})

describe('createReproducer (docketship#952)', () => {
  it('starts a thread on a repro/ branch whose first turn is the repro message, recorded in the ledger as kind repro', async () => {
    const { t3, launched } = t3Of()
    const calls: string[][] = []
    const base = fakeGit()
    const git: GitRunner = {
      runSync() { throw new Error('this fake scripts run() only') },
      async run(args, ...rest) {
        calls.push(args)
        return base.run(args, ...rest)
      },
    }
    let n = 0
    const newId = () => `id-${++n}`
    const ledger = createLedger(openSnapshotStore(':memory:'))
    const launcher = createDefaultLauncher({ t3, now: () => LAUNCH_NOW, newId, ledger })
    const run = createReproducer({ t3, config, git, newId, now: () => LAUNCH_NOW, sleep: async () => undefined, launcher, timing: () => undefined }, 'repro')
    const result = await run(issueOption)
    const launch = firstLaunch(launched)
    expect(result).toEqual({ threadId: launch.threadId })
    expect(launch.text).toBe(reproMessage(issueOption))
    expect(calls.find((c) => c[0] === 'worktree' && c[1] === 'add')?.[3]).toMatch(/^repro\//)
    expect(ledger.launches()[0]).toMatchObject({ subjectKey: subjectKey(issueOption), kind: 'repro', errorCode: null })
  })
})

