// BRIEF-2 (#104): which file renders a started thread's first message. Personal copy, then the repo's
// committed template, then the packaged default. T3 and `gh` are the fakes; the message builders and
// the starters run for real.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ActionTarget as WorkOption } from '../../packages/hub/src/rows/action-target.js'
import { createReviewer, createStarter, createThreadOnThis } from '../../src/launch/runners.js'
import { firstMessage, reviewMessage } from '../../src/templates/briefs.js'
import type { StarterDeps } from '../../src/launch/start.js'
import { createTemplateSource, REPO_TEMPLATES_DIR, repoOf } from '../../src/templates/template-source.js'
import type { GitRunner } from '../../src/launch/worktree.js'
import { testConfig } from '../helpers/config.js'
import { fakeGitHub, type FakeGitHub } from '../helpers/fakes/github.js'
import { tmpDir } from '../helpers/tmp.js'
import { fakeT3 } from '../helpers/fakes/t3.js'

const SETTINGS = { modelSelection: { instanceId: 'claudeAgent', model: 'claude-sonnet-5' }, runtimeMode: 'full-access' as const, interactionMode: 'plan' as const }

function row(repo: string, number: number, action: 'none' | 'review' | 'answer' = 'none'): WorkOption {
  return {
    id: `${repo}#${number}`, project: '', rung: 'story', parentId: null, title: `Story ${number}`, status: 'ready',
    goal: null, blockedBy: [], url: `https://github.com/${repo}/issues/${number}`,
    ...(action === 'review' ? { prUrl: `https://github.com/${repo}/pull/9` } : {}),
  }
}

/** A `gh api -i` reply: the status line, a blank line, then the body. */
const http = (status: number, body = ''): string => `HTTP/2.0 ${status} X\r\netag: "e1"\r\n\r\n${body}`

class GhFailure extends Error {
  readonly stdout: string
  constructor(stdout: string) {
    super('gh exited 1')
    this.stdout = stdout
  }
}

interface FakeRepo {
  /** `<action>` -> committed file text; absent means 404. */
  files?: Record<string, string>
  /** Every read answers this status instead. */
  status?: number
}

function fakeGh(repos: Record<string, FakeRepo>): { gh: FakeGitHub; paths: string[] } {
  const paths: string[] = []
  const gh = fakeGitHub({ run: async (args) => {
    const path = args.at(-1) ?? ''
    paths.push(path)
    const match = /^repos\/([^/]+\/[^/]+)\/contents\/(.+)$/.exec(path)
    const repo = match === null ? undefined : repos[match[1] ?? '']
    const file = (match?.[2] ?? '').replace(`${REPO_TEMPLATES_DIR}/`, '').replace(/\.md$/, '')
    if (repo?.status !== undefined) throw new GhFailure(http(repo.status))
    const text = repo?.files?.[file]
    if (text === undefined) throw new GhFailure(http(404, '{"message":"Not Found"}'))
    return http(200, text)
  } })
  return { gh, paths }
}

function setup(repos: Record<string, FakeRepo>) {
  const base = tmpDir('brief-source-')
  const personalDir = join(base, 'templates')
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
  const { gh, paths } = fakeGh(repos)
  const warnings: string[] = []
  let n = 0
  const deps: StarterDeps = {
    t3, config, git, newId: () => `id-${++n}`, now: () => '2026-10-08T12:00:00.000Z', sleep: async () => undefined,
    templates: createTemplateSource({ personalDir, gh, warn: (message) => warnings.push(message) }),
  }
  const withRoot = (option: WorkOption): WorkOption => ({ ...option, project: root })
  const personal = (action: string, text: string): void => {
    mkdirSync(personalDir, { recursive: true })
    writeFileSync(join(personalDir, `${action}.md`), text)
  }
  return { deps, launched, warnings, paths, personalDir, personal, withRoot }
}

afterEach(() => vi.restoreAllMocks())

describe('BRIEF-2: a started thread renders from the personal copy, then the repo template, then the default', () => {
  it('a repo with no override files gets the packaged default', async () => {
    const { deps, launched, warnings, withRoot } = setup({ 'acme/widgets': {} })
    const option = withRoot(row('acme/widgets', 1))
    await createStarter(deps, 'story')(option)
    expect(launched[0]?.text).toBe(firstMessage(option))
    expect(warnings).toEqual([])
  })

  it('a repo template for Review replaces the default for that repo’s Review threads and leaves its Start threads on the default', async () => {
    const { deps, launched, withRoot } = setup({ 'acme/widgets': { files: { review: 'Review {{title}} for acme (repo template)' } } })
    const start = withRoot(row('acme/widgets', 1))
    const review = withRoot(row('acme/widgets', 2, 'review'))
    await createReviewer(deps, 'review')(review)
    await createStarter(deps, 'story')(start)
    expect(launched[0]?.text).toBe('Review Story 2 for acme (repo template)')
    expect(launched[1]?.text).toBe(firstMessage(start))
  })

  it('a repo template reaches only its own repo', async () => {
    const { deps, launched, withRoot } = setup({ 'acme/widgets': { files: { review: 'acme review' } }, 'acme/gadgets': {} })
    const gadgets = withRoot(row('acme/gadgets', 3, 'review'))
    await createReviewer(deps, 'review')(gadgets)
    expect(launched[0]?.text).toBe(reviewMessage(gadgets))
  })

  it('a personal copy of the Review template replaces both the repo template and the default, in every repo', async () => {
    const { deps, launched, personal, withRoot } = setup({ 'acme/widgets': { files: { review: 'acme review' } }, 'acme/gadgets': {} })
    personal('review', 'Personal review of {{title}}\n')
    await createReviewer(deps, 'review')(withRoot(row('acme/widgets', 2, 'review')))
    await createReviewer(deps, 'review')(withRoot(row('acme/gadgets', 3, 'review')))
    expect(launched.map((l) => l.text)).toEqual(['Personal review of Story 2', 'Personal review of Story 3'])
  })

  it('deleting the personal copy restores the repo template', async () => {
    const { deps, launched, personal, personalDir, withRoot } = setup({ 'acme/widgets': { files: { review: 'acme review' } } })
    personal('review', 'Personal review')
    await createReviewer(deps, 'review')(withRoot(row('acme/widgets', 2, 'review')))
    rmSync(join(personalDir, 'review.md'))
    await createReviewer(deps, 'review')(withRoot(row('acme/widgets', 4, 'review')))
    expect(launched.map((l) => l.text)).toEqual(['Personal review', 'acme review'])
  })

  it('a repo template read that fails with a 404 falls back to the default without a log line', async () => {
    const { deps, launched, warnings, paths, withRoot } = setup({ 'acme/widgets': {} })
    const option = withRoot(row('acme/widgets', 2, 'review'))
    await createReviewer(deps, 'review')(option)
    expect(paths).toEqual([`repos/acme/widgets/contents/${REPO_TEMPLATES_DIR}/review.md`])
    expect(launched[0]?.text).toBe(reviewMessage(option))
    expect(warnings).toEqual([])
  })

  it('a repo template read that fails with any other status logs it and falls back to the default', async () => {
    const { deps, launched, warnings, withRoot } = setup({ 'acme/widgets': { status: 500 } })
    const option = withRoot(row('acme/widgets', 2, 'review'))
    await createReviewer(deps, 'review')(option)
    expect(launched[0]?.text).toBe(reviewMessage(option))
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('acme/widgets')
    expect(warnings[0]).toContain('review.md')
    expect(warnings[0]).toContain('500')
  })

  it('a repo template for Thread on this replaces the default and receives the bundle', async () => {
    const { deps, launched, withRoot } = setup({ 'acme/widgets': { files: { thread: 'Brief for a {{type}}\n\n{{bundle}}' } } })
    await createThreadOnThis(deps, 'thread')(withRoot(row('acme/widgets', 5)))
    expect(launched[0]?.text).toMatch(/^Brief for a story\n\n[\s\S]*Story 5/)
  })

  it('an override that names a variable the row does not supply logs the variable and falls back to the next layer', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { deps, launched, personal, withRoot } = setup({ 'acme/widgets': { files: { review: 'acme review of {{title}}' } } })
    personal('review', 'Personal review for {{reviewer}}')
    await createReviewer(deps, 'review')(withRoot(row('acme/widgets', 2, 'review')))
    expect(launched[0]?.text).toBe('acme review of Story 2')
    expect(warn).toHaveBeenCalledWith('personal template review.md skipped: template review.md names {{reviewer}}, which the row does not supply')
  })
})

describe('repoOf (BRIEF-2)', () => {
  it('reads the repo from an issue URL, else a PR URL, else null', () => {
    expect(repoOf({ url: 'https://github.com/acme/widgets/issues/3' })).toBe('acme/widgets')
    expect(repoOf({ prUrl: 'https://github.com/acme/gadgets/pull/9' })).toBe('acme/gadgets')
    expect(repoOf({ url: 'https://example.com/x' })).toBeNull()
    expect(repoOf({})).toBeNull()
  })
})
