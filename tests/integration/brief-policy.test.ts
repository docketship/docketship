// BRIEF-6 (#535): a launched thread's brief carries the repo's resolved policy line and the no-repeat rules,
// so a thread stops asking James what policy or Claude can settle. T3 is the fake; the starters, the
// message builders and the policy reader run for real.
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { threadMessage, type RepoPolicyLine } from '../../src/templates/context-bundle.js'
import { createPolicySource } from '../../packages/hub/src/github-read/policy-source.js'
import { createRepoPolicy } from '../../src/config/repo-policy.js'
import type { ActionTarget as WorkOption } from '../../packages/hub/src/rows/action-target.js'
import { answerMessage, defineMessage, firstMessage, reviewMessage, unblockMessage } from '../../src/templates/briefs.js'
import { createFixer, createStarter, createThreadOnThis } from '../../src/launch/runners.js'
import type { StarterDeps } from '../../src/launch/start.js'
import type { GitRunner } from '../../src/launch/worktree.js'
import { fakeGitHub } from '../helpers/fakes/github.js'
import { testConfig } from '../helpers/config.js'
import { withPointedRules, withRules } from '../helpers/rule-files.js'
import { tmpDir } from '../helpers/tmp.js'
import { fakeT3 } from '../helpers/fakes/t3.js'

const SETTINGS = { modelSelection: { instanceId: 'claudeAgent', model: 'claude-sonnet-5' }, runtimeMode: 'full-access' as const, interactionMode: 'plan' as const }

function row(repo: string, number: number): WorkOption {
  return {
    id: `${repo}#${number}`, project: '', rung: 'story', parentId: null, title: `Story ${number}`, status: 'ready',
    goal: null, blockedBy: [], url: `https://github.com/${repo}/issues/${number}`,
  }
}

function setup(repoPolicy?: StarterDeps['repoPolicy']) {
  const base = tmpDir('brief-policy-')
  const root = join(base, 'root')
  mkdirSync(root, { recursive: true })
  const { t3, launched } = fakeT3({ projects: [{ id: 'proj-1', workspaceRoot: root }], lists: true })
  const git: GitRunner = {
    runSync() { throw new Error('scripted run() only') },
    async run(args) {
      if (args[0] === 'show-ref' || args[0] === 'symbolic-ref') throw new Error('git failed')
      return { stdout: args[0] === 'rev-parse' ? 'main\n' : '', stderr: '' }
    },
  }
  const config = testConfig({
    t3Url: 'http://127.0.0.1:3773', registryPath: join(base, 'projects.json'), stateDir: join(base, 'state'),
    prefsPath: join(base, 'p.json'),
    default: SETTINGS, workGraph: false,
  })
  let n = 0
  const deps: StarterDeps = {
    t3, config, git, newId: () => `id-${++n}`, now: () => '2026-10-10T12:00:00.000Z', sleep: async () => undefined,
    threads: { record: () => undefined, history: () => [] },
    ...(repoPolicy === undefined ? {} : { repoPolicy }),
  }
  return { deps, launched, option: (repo: string, number: number): WorkOption => ({ ...row(repo, number), project: root }) }
}

const contextOf = (text: string): string => text.slice(text.indexOf('\nContext\n'))

describe('BRIEF-6: the Start brief carries the repo policy line the bridge read at launch', () => {
  it('a repo that resolves merge=true gets `Policy: merge=true risk=low decide=guess` inside its Context', async () => {
    const { deps, launched, option } = setup(() => ({ merge: true, risk: 'low', decide: 'guess' }))
    await createStarter(deps, 'story')(option('acme/widgets', 1))
    expect(contextOf(launched[0]?.text ?? '')).toContain('\nPolicy: merge=true risk=low decide=guess\n')
  })

  it('a repo that resolves merge=false gets its own line', async () => {
    const { deps, launched, option } = setup(() => ({ merge: false, risk: 'some', decide: 'guess' }))
    await createStarter(deps, 'story')(option('acme/widgets', 1))
    expect(contextOf(launched[0]?.text ?? '')).toContain('\nPolicy: merge=false risk=some decide=guess\n')
  })

  it('reads the policy for the row’s own repo at launch time', async () => {
    const asked: string[] = []
    const { deps, launched, option } = setup((repo) => {
      asked.push(repo)
      return { merge: true, risk: 'low', decide: 'guess' }
    })
    await createStarter(deps, 'story')(option('acme/widgets', 1))
    expect(asked).toEqual(['acme/widgets'])
    expect(launched).toHaveLength(1)
  })

  it('a repo with no registry entry reads merge=false and says why', async () => {
    const { deps, launched, option } = setup(() => undefined)
    await createStarter(deps, 'story')(option('acme/widgets', 1))
    expect(contextOf(launched[0]?.text ?? '')).toContain('\nPolicy: merge=false risk=some decide=guess (no registry entry for this repo)\n')
  })

  it('a bridge with no policy reader wired adds no Policy line', async () => {
    const { deps, launched, option } = setup()
    await createStarter(deps, 'story')(option('acme/widgets', 1))
    expect(launched[0]?.text).not.toContain('Policy:')
  })
})

describe('docketship#730: a story carrying a merge_hold.labels label reads merge=false in its brief', () => {
  const source = createPolicySource({
    projects: () => [{ tracker: 'github acme/widgets', risk: 'low', auto_merge: true, merge_hold: { hold: [], hold_paths: [], labels: ['risk/security'] } }],
  })

  it('names the held label and drops merge to false', async () => {
    const { deps, launched, option } = setup(createRepoPolicy(source))
    await createStarter(deps, 'story')({ ...option('acme/widgets', 1), labels: ['risk/security', 'approved'] })
    expect(contextOf(launched[0]?.text ?? '')).toContain('\nPolicy: merge=false risk=low decide=guess hold=risk/security\n')
  })

  it('a story without the label keeps merge=true', async () => {
    const { deps, launched, option } = setup(createRepoPolicy(source))
    await createStarter(deps, 'story')({ ...option('acme/widgets', 2), labels: ['approved'] })
    expect(contextOf(launched[0]?.text ?? '')).toContain('\nPolicy: merge=true risk=low decide=guess\n')
  })
})

describe('BRIEF-6: the Thread on this brief carries the policy line within its byte cap', () => {
  it('createThreadOnThis launches with the line', async () => {
    const { deps, launched, option } = setup(() => ({ merge: true, risk: 'low', decide: 'guess' }))
    await createThreadOnThis(deps, 'thread')(option('acme/widgets', 2))
    expect(launched[0]?.text).toContain('\nPolicy: merge=true risk=low decide=guess\n')
  })

})

describe('BRIEF-6: the policy reader resolves merge from the registry entry', () => {
  const read = (projects: Parameters<typeof createPolicySource>[0]['projects'], repo: string): RepoPolicyLine | undefined =>
    createRepoPolicy(createPolicySource({ projects }))(repo)

  it('risk low with auto_merge reads merge=true', () => {
    expect(read(() => [{ tracker: 'github acme/widgets', risk: 'low', auto_merge: true }], 'acme/widgets')).toEqual({ merge: true, risk: 'low', decide: 'guess' })
  })

  it('risk low without auto_merge reads merge=false', () => {
    expect(read(() => [{ tracker: 'github acme/widgets', risk: 'low' }], 'acme/widgets')).toEqual({ merge: false, risk: 'low', decide: 'guess' })
  })

  it('risk some with auto_merge reads merge=false', () => {
    expect(read(() => [{ tracker: 'github acme/widgets', risk: 'some', auto_merge: true }], 'acme/widgets')).toEqual({ merge: false, risk: 'some', decide: 'guess' })
  })

  it('scope_risk.story wins over risk', () => {
    expect(read(() => [{ tracker: 'github acme/widgets', risk: 'some', scope_risk: { story: 'low' }, auto_merge: true }], 'acme/widgets')).toEqual({ merge: true, risk: 'low', decide: 'guess' })
  })

  it('matches the repo name without regard to case', () => {
    expect(read(() => [{ tracker: 'github acme/widgets', risk: 'low', auto_merge: true }], 'Acme/Widgets')?.merge).toBe(true)
  })

  it('a repo the registry does not list reads undefined', () => {
    expect(read(() => [{ tracker: 'github acme/widgets', risk: 'low', auto_merge: true }], 'acme/gadgets')).toBeUndefined()
  })
})

describe('BRIEF-6: the briefs carry the no-repeat and do-it rules', () => {
  const SHARED: Omit<WorkOption, 'id'> = { project: '', rung: 'story', parentId: null, title: 'A story', status: 'ready', goal: null, blockedBy: [], url: 'https://github.com/acme/widgets/issues/9', prUrl: 'https://github.com/acme/widgets/pull/10' }
  const base = (id: string): WorkOption => ({ ...SHARED, id })
  const briefs: Record<string, string> = withPointedRules({
    Start: firstMessage(base('s1')),
    Answer: answerMessage({ ...base('s2'), questions: ['Which one?'] }),
    Review: reviewMessage(base('s3')),
    Unblock: unblockMessage({ ...base('s4'), blockedReason: 'after #5' }),
    Define: defineMessage(base('s5')),
    'Thread on this': threadMessage(base('s6'), []),
  })
  for (const [name, text] of Object.entries(briefs)) {
    it(`${name} tells the thread to run reversible steps itself`, () => {
      expect(text).toContain('Run every reversible step Claude can run (local config, deploy commands James authorized, test runs) instead of asking James to run it.')
    })
    it(`${name} tells the thread to read its earlier questions and never ask one twice`, () => {
      expect(text).toContain("Before any question, read this thread's earlier questions and James's answers; never ask a question twice.")
    })
    it(`${name} points at the Policy line and keeps the merge floors`, () => {
      expect(text).toContain("The Policy line in the Context below is the repo's resolved policy, read when the thread launched. Do not look it up.")
      expect(text).toContain('When it says `merge=true`, do not ask James to approve a merge, except where a floor still asks (no CI configured, a `merge_hold` match, `develop -> main`).')
    })
  }

  it('Thread on this posts the drafted Done-when and starts work, asking only when the row has open questions', () => {
    const text = briefs['Thread on this'] ?? ''
    expect(text).toContain('Post a Done-when Claude drafted from the row in a chat message and start work in the same turn.')
    expect(text).toContain('Ask James only when the row has open questions')
    expect(text).not.toContain('Yes, use this Done-when')
  })
})

describe('#538: the Start brief lists the open PRs around the story', () => {
  it('a launched Start thread gets each nearby PR with its state and base branch inside its Context, and the branching rule', async () => {
    const { deps, launched, option } = setup()
    const nearbyPrs = [{ id: 'acme/widgets#424', title: 'Superseded work', baseRef: 'develop', headRef: 'story/E1-2-x', draft: false, conflicting: true, relation: 'sibling' as const, closes: ['acme/widgets#2'] }]
    await createStarter(deps, 'story')({ ...option('acme/widgets', 1), nearbyPrs })
    const text = launched[0]?.text ?? ''
    expect(contextOf(text)).toContain('acme/widgets#424 "Superseded work": conflicting, base develop, head story/E1-2-x, closes acme/widgets#2 (epic sibling)')
    // docketship#4271: the branching rule lives in rules/merge-policy.md.
    expect(withRules(text)).toContain('Branch from `develop` unless the story\'s `blocked_by` links name the PR you build on.')
  })
})

describe('#565: the Fix brief carries the Context bundle, the Policy line and the shared rules', () => {
  const env = (root: string): WorkOption => ({ ...row('acme/widgets', 4), project: root, kind: 'env', id: 'env:acme/widgets@develop', branch: 'develop', sha: 'abcdef1234567890abcdef1234567890abcdef12' })
  const prRow = (root: string): WorkOption => ({ ...row('acme/widgets', 5), project: root, kind: 'pr', id: 'pr:acme/widgets#91', prNumber: 91, headRef: 'feature/widgets', baseRef: 'develop', prUrl: 'https://github.com/acme/widgets/pull/91' })
  const noGh = fakeGitHub({ run: () => { throw new Error('gh: offline') } })

  for (const [name, make] of [['env', env], ['pr', prRow]] as const) {
    it(`a ${name} Fix thread gets the Policy line inside a Context section`, async () => {
      const { deps, launched, option } = setup(() => ({ merge: true, risk: 'low', decide: 'guess' }))
      await createFixer({ ...deps, gh: noGh }, 'fix')(make(option('acme/widgets', 4).project))
      const text = launched[0]?.text ?? ''
      expect(contextOf(text)).toContain('\nPolicy: merge=true risk=low decide=guess\n')
    })

    it(`a ${name} Fix thread gets the do-it and no-repeat rules`, async () => {
      const { deps, launched, option } = setup(() => ({ merge: true, risk: 'low', decide: 'guess' }))
      await createFixer({ ...deps, gh: noGh }, 'fix')(make(option('acme/widgets', 4).project))
      const text = launched[0]?.text ?? ''
      expect(text).toContain('Run every reversible step Claude can run (local config, deploy commands James authorized, test runs) instead of asking James to run it.')
      expect(text).toContain("Before any question, read this thread's earlier questions and James's answers; never ask a question twice.")
      expect(withRules(text)).toContain("The Policy line in the Context below is the repo's resolved policy, read when the thread launched. Do not look it up.")
    })
  }

  describe('a Fix thread the bridge started (docketship#823)', () => {
    const closing = (root: string): WorkOption => ({ ...prRow(root), closes: [{ id: 'acme/widgets#5', title: 'Widgets' }] })
    const launch = async (overrides?: { autostart?: true }) => {
      const { deps, launched, option } = setup(() => ({ merge: true, risk: 'low', decide: 'guess' }))
      await createFixer({ ...deps, gh: noGh }, 'fix')(closing(option('acme/widgets', 4).project), overrides)
      return launched[0]?.text ?? ''
    }

    it('names the bridge as the presser and parks questions on the story the PR closes', async () => {
      const text = await launch({ autostart: true })
      expect(contextOf(text)).toContain("\nIntent: fix (the bridge's autostart tick pressed Fix on this PR; nobody is watching, so park questions instead of asking)\n")
      expect(text).toContain('This thread was started by the bridge')
      expect(text).toContain('(body-edit command)')
      expect(text).not.toContain('-X PATCH -F body=@file')
      expect(text).toContain('gh issue edit https://github.com/acme/widgets/issues/5 --add-label needs-decision')
    })

    // docketship#1910: a PR that closes no story gets an autostart Fix too, and its questions park on the PR, since no story is there to hold them.
    it('parks questions on the PR itself when the PR closes no story', async () => {
      const { deps, launched, option } = setup(() => ({ merge: true, risk: 'low', decide: 'guess' }))
      await createFixer({ ...deps, gh: noGh }, 'fix')(prRow(option('acme/widgets', 4).project), { autostart: true })
      const text = launched[0]?.text ?? ''
      expect(text).toContain('This thread was started by the bridge')
      expect(text).toContain('This PR closes no story, so its questions go on the PR.')
      expect(text).toContain('body-edit acme/widgets 91')
      expect(text).not.toContain('-X PATCH -F body=@file')
      expect(text).toContain("gh api repos/acme/widgets/issues/91/labels -X POST -f 'labels[]=needs-decision'")
      expect(text).toContain('James answers on https://github.com/acme/widgets/pull/91 and removes the label')
    })

    it('holds no instruction to end on AskUserQuestion', async () => {
      expect(await launch({ autostart: true })).not.toContain('AskUserQuestion')
    })

    it('a Fix James pressed keeps the interactive brief', async () => {
      const text = await launch()
      expect(contextOf(text)).toContain('\nIntent: fix (James pressed Fix on this row)\n')
      expect(text).not.toContain('This thread was started by the bridge')
      expect(text).toContain('AskUserQuestion')
    })
  })

  it('a bridge with no policy reader wired adds no Policy line to a Fix brief', async () => {
    const { deps, launched, option } = setup()
    await createFixer({ ...deps, gh: noGh }, 'fix')(env(option('acme/widgets', 4).project))
    expect(launched[0]?.text).not.toContain('Policy:')
  })
})
