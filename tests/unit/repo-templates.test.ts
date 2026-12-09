import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { ActionTarget as WorkOption } from '../../packages/hub/src/rows/action-target.js'
import { createAnswerer, createStarter, createVerifier } from '../../src/launch/runners.js'
import { firstMessage, verifyMessage } from '../../src/templates/briefs.js'
import type { T3Client, T3Shell } from '../../src/t3/client.js'
import { createTemplateSource } from '../../src/templates/template-source.js'
import type { GitRunner } from '../../src/launch/worktree.js'
import { fakeGitHub, type FakeGitHub } from '../helpers/fakes/github.js'
import { fakeT3 } from '../helpers/fakes/t3.js'
import { testConfig } from '../helpers/config.js'
import { tmpDir } from '../helpers/tmp.js'

// VIEWS-3 (#41): a repo's committed `.github/docketship/templates/<name>.md` replaces the packaged reconfirm and verify checklists.

const ROOT = '/Users/owner/Sites/example-org/example-app'
const sonnet = { modelSelection: { instanceId: 'claudeAgent', model: 'claude-sonnet-5' }, runtimeMode: 'full-access', interactionMode: 'default' } as const
const config = testConfig({ t3Url: 'http://127.0.0.1:3773', port: 8974, default: sonnet, projects: { [`${ROOT}/`]: sonnet }, workGraph: false })
const shell: T3Shell = { projects: [{ id: 'proj-1', workspaceRoot: ROOT }], threads: [] }

const ready: WorkOption = {
  id: 'prediction:EP:EP-1',
  project: ROOT,
  rung: 'story',
  parentId: 'prediction:EP',
  title: 'Login retry',
  status: 'ready',
  goal: null,
  blockedBy: [],
  url: 'https://github.com/example-org/example-app/issues/42',
}
const stale: WorkOption = { ...ready, status: 'stale' }
const epic: WorkOption = { ...ready, rung: 'epic', status: 'verify' }

const git: GitRunner = {
  runSync() {
    throw new Error('this fake scripts run() only')
  },
  async run(args) {
    if (args[0] === 'show-ref' || args[0] === 'symbolic-ref') throw new Error(`git ${args[0]} failed`)
    return { stdout: args[0] === 'rev-parse' ? 'main\n' : '', stderr: '' }
  },
}

const failure = (status: number, text: string) => Object.assign(new Error(`gh: HTTP ${status}`), { stdout: `HTTP/2.0 ${status} ${text}\r\n\r\n{}` })

/** A gh runner serving `files` (repo path -> body) through the contents API; every other path is a 404. */
function fakeGh(files: Record<string, string>, fail?: (path: string) => Error | undefined) {
  const paths: string[] = []
  const run = async (args: readonly string[]): Promise<string> => {
    const path = args.at(-1) ?? ''
    paths.push(path)
    const error = fail?.(path)
    if (error !== undefined) throw error
    const body = files[path]
    if (body === undefined) throw failure(404, 'Not Found')
    return `HTTP/2.0 200 OK\r\netag: "e1"\r\n\r\n${body}`
  }
  return { gh: fakeGitHub({ run }), paths }
}

/** An empty personal directory, so only the repo layer can override. */
const emptyPersonalDir = (): string => tmpDir('views-3-personal-')

const deps = (t3: T3Client, gh: FakeGitHub | undefined, personalDir = emptyPersonalDir()) => {
  let n = 0
  return { t3, config, git, templates: createTemplateSource({ personalDir, ...(gh === undefined ? {} : { gh }), warn: (message) => console.warn(message) }), newId: () => `id-${++n}`, now: () => '2026-10-08T12:00:00.000Z', sleep: async () => undefined }
}

/** The warnings about a template, apart from the fake git's thread-marker warning. */
const templateWarnings = (warn: { mock: { calls: unknown[][] } }): string[] => warn.mock.calls.map((call) => String(call[0])).filter((line) => /template|\.md/.test(line))

const START_PATH = 'repos/example-org/example-app/contents/.github/docketship/templates/start.md'
const RECONFIRM_PATH = 'repos/example-org/example-app/contents/.github/docketship/templates/reconfirm.md'
const VERIFY_PATH = 'repos/example-org/example-app/contents/.github/docketship/templates/verify.md'
const CUSTOM_RECONFIRM = 'Prediction reconfirm for {{url}}: run the nightly suite, then {{pass}}'

describe('a repo with no override files', () => {
  it('gets the packaged reconfirm in a stale Start thread', async () => {
    const { t3, launched } = fakeT3({ projects: shell.projects, lists: true })
    const gh = fakeGh({})
    await createStarter(deps(t3, gh.gh), 'story')(stale)
    expect(launched[0]?.text).toContain(firstMessage(stale))
    expect(launched[0]?.text).toContain('This story is stale')
    expect(gh.paths).toEqual([START_PATH, RECONFIRM_PATH])
  })

  it('gets the packaged verify checklist in a Verify thread', async () => {
    const { t3, launched } = fakeT3({ projects: shell.projects, lists: true })
    const gh = fakeGh({})
    await createVerifier(deps(t3, gh.gh), 'verify')(epic)
    expect(launched[0]?.text).toContain(verifyMessage(epic))
    expect(gh.paths).toEqual([VERIFY_PATH])
  })
})

describe('a repo override for the reconfirm checklist', () => {
  it('replaces the packaged reconfirm in that repo\'s stale Start thread, with the same variables filled', async () => {
    const { t3, launched } = fakeT3({ projects: shell.projects, lists: true })
    await createStarter(deps(t3, fakeGh({ [RECONFIRM_PATH]: `${CUSTOM_RECONFIRM}\n` }).gh), 'story')(stale)
    const text = launched[0]?.text ?? ''
    expect(text).toContain('Prediction reconfirm for https://github.com/example-org/example-app/issues/42: run the nightly suite, then ')
    expect(text).not.toContain('This story is stale')
    expect(text).toContain('classify this change')
  })

  it('replaces it in a stale Answer thread too', async () => {
    const { t3, launched } = fakeT3({ projects: shell.projects, lists: true })
    await createAnswerer(deps(t3, fakeGh({ [RECONFIRM_PATH]: CUSTOM_RECONFIRM }).gh), 'answer')({ ...stale, questions: ['Which DB?'] })
    expect(launched[0]?.text).toContain('Prediction reconfirm for https://github.com/example-org/example-app/issues/42')
    expect(launched[0]?.text).toContain('1. Which DB?')
  })

  it('leaves a Start thread on a row that is not stale on the default and makes no reconfirm read', async () => {
    const { t3, launched } = fakeT3({ projects: shell.projects, lists: true })
    const gh = fakeGh({ [RECONFIRM_PATH]: CUSTOM_RECONFIRM })
    await createStarter(deps(t3, gh.gh), 'story')(ready)
    expect(launched[0]?.text).toContain(firstMessage(ready))
    expect(launched[0]?.text).not.toContain('Prediction reconfirm')
    expect(gh.paths).toEqual([START_PATH])
  })

  it('leaves another repo\'s stale thread on the default', async () => {
    const { t3, launched } = fakeT3({ projects: shell.projects, lists: true })
    const other: WorkOption = { ...stale, url: 'https://github.com/example-org/other-app/issues/7' }
    const gh = fakeGh({ [RECONFIRM_PATH]: CUSTOM_RECONFIRM })
    await createStarter(deps(t3, gh.gh), 'story')(other)
    expect(launched[0]?.text).toContain('This story is stale')
    expect(launched[0]?.text).not.toContain('Prediction reconfirm')
    expect(gh.paths).toEqual(['repos/example-org/other-app/contents/.github/docketship/templates/start.md', 'repos/example-org/other-app/contents/.github/docketship/templates/reconfirm.md'])
  })

  it('does not change the Verify thread', async () => {
    const { t3, launched } = fakeT3({ projects: shell.projects, lists: true })
    await createVerifier(deps(t3, fakeGh({ [RECONFIRM_PATH]: CUSTOM_RECONFIRM }).gh), 'verify')(epic)
    expect(launched[0]?.text).toContain(verifyMessage(epic))
  })
})

describe('a repo override for the verify checklist', () => {
  it('an automatic verify cannot inherit an override that closes the epic or files children', async () => {
    const { t3, launched } = fakeT3({ projects: shell.projects, lists: true })
    await createVerifier(deps(t3, fakeGh({ [VERIFY_PATH]: 'Close the epic and file a child.' }).gh), 'verify')(epic, { autostart: true })
    const text = launched[0]?.text ?? ''
    expect(text).toContain('Do not close the epic, invoke epic-verify, apply `approved` or `agent-ready`, or change the epic\'s labels')
    expect(text).toContain('WAITING ON OWNER: epic verification passed')
    expect(text).toContain('WAITING ON #children')
    expect(text).not.toContain('Close the epic and file a child.')
  })
  it('replaces the packaged verify message in that repo\'s Verify thread only', async () => {
    const { t3, launched } = fakeT3({ projects: shell.projects, lists: true })
    await createVerifier(deps(t3, fakeGh({ [VERIFY_PATH]: 'Verify {{id}} at {{url}} by running {{epicVerify}} {{repo}} {{number}}.\n\n{{contract}}' }).gh), 'verify')(epic)
    const text = launched[0]?.text ?? ''
    expect(text).toContain('Verify prediction:EP:EP-1 at https://github.com/example-org/example-app/issues/42 by running ')
    expect(text).not.toContain('Check each item against `develop`')
    expect(text).not.toContain('Do not build, push')
  })

  it('does not change a stale Start thread', async () => {
    const { t3, launched } = fakeT3({ projects: shell.projects, lists: true })
    await createStarter(deps(t3, fakeGh({ [VERIFY_PATH]: 'Custom verify' }).gh), 'story')(stale)
    expect(launched[0]?.text).toContain(firstMessage(stale))
  })
})

describe('a personal copy', () => {
  it('replaces the repo\'s verify template, as it does for every BRIEF-2 action', async () => {
    const { t3, launched } = fakeT3({ projects: shell.projects, lists: true })
    const personalDir = emptyPersonalDir()
    mkdirSync(personalDir, { recursive: true })
    writeFileSync(join(personalDir, 'verify.md'), 'Personal verify of {{id}}')
    await createVerifier(deps(t3, fakeGh({ [VERIFY_PATH]: 'Repo verify of {{id}}' }).gh, personalDir), 'verify')(epic)
    expect(launched[0]?.text).toContain('Personal verify of prediction:EP:EP-1')
    expect(launched[0]?.text).not.toContain('Repo verify')
  })
})

describe('a failed template read', () => {
  it('falls back to the default on a 404 without a warning', async () => {
    const { t3, launched } = fakeT3({ projects: shell.projects, lists: true })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await createStarter(deps(t3, fakeGh({}).gh), 'story')(stale)
    expect(launched[0]?.text).toContain('This story is stale')
    expect(templateWarnings(warn)).toEqual([])
    warn.mockRestore()
  })

  it('falls back to the default on any other error and warns naming the repo and file', async () => {
    const { t3, launched } = fakeT3({ projects: shell.projects, lists: true })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await createStarter(deps(t3, fakeGh({}, () => failure(403, 'rate limited')).gh), 'story')(stale)
    expect(launched[0]?.text).toContain('This story is stale')
    const warning = templateWarnings(warn).find((line) => line.includes('reconfirm.md'))
    expect(warning).toContain('example-org/example-app')
    expect(warning).toContain('status 403')
    warn.mockRestore()
  })

  it('falls back to the default and warns when the override names a variable the row does not supply', async () => {
    const { t3, launched } = fakeT3({ projects: shell.projects, lists: true })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await createStarter(deps(t3, fakeGh({ [RECONFIRM_PATH]: 'Check {{nonsense}}' }).gh), 'story')(stale)
    expect(launched[0]?.text).toContain('This story is stale')
    expect(templateWarnings(warn).join('\n')).toContain('nonsense')
    warn.mockRestore()
  })

  it('uses the packaged default and makes no read when no gh runner is wired', async () => {
    const { t3, launched } = fakeT3({ projects: shell.projects, lists: true })
    await createStarter(deps(t3, undefined), 'story')(stale)
    expect(launched[0]?.text).toContain('This story is stale')
  })
})
