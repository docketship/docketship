import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { runPolicy } from '../../src/cli/commands/policy-cli.js'
import { GhError } from '../../src/producer/issue-graph/fetch.js'
import { readRegistry } from '../../src/config/registry.js'
import { loadDefaultConfig } from '../../src/policy/default-config.js'
import { fakeGitHub, type FakeGitHub } from '../helpers/fakes/github.js'
import { tmpDir } from '../helpers/tmp.js'

// CONFIG-1 (#148): policy resolves package defaults, then the workspace default config, then the repo override
// (a projects.json entry). CONFIG-2 (#37): then the repo's committed override file, read through the GitHub API.

let dir: string
beforeEach(() => {
  dir = tmpDir('policy-cli-')
})
function setup(opts: { defaults?: unknown; registry: unknown[]; localConfig?: unknown }): string {
  const registryPath = join(dir, 'projects.json')
  writeFileSync(registryPath, JSON.stringify(opts.registry))
  const config: Record<string, unknown> = {
    t3Url: 'http://127.0.0.1:3773',
    registryPath,
    default: { modelSelection: { instanceId: 'claudeAgent', model: 'm' }, runtimeMode: 'full-access', interactionMode: 'default' },
  }
  if (opts.defaults !== undefined) {
    const defaultConfigPath = join(dir, 'default-config.json')
    writeFileSync(defaultConfigPath, JSON.stringify(opts.defaults))
    config.defaultConfigPath = defaultConfigPath
  }
  // Point at a file under the test dir so a test never reads this machine's local.json.
  const localConfigPath = join(dir, 'local.json')
  if (opts.localConfig !== undefined) writeFileSync(localConfigPath, JSON.stringify(opts.localConfig))
  config.localConfigPath = localConfigPath
  const configPath = join(dir, 'config.json')
  writeFileSync(configPath, JSON.stringify(config))
  return configPath
}

const noFile = fakeGitHub({
  run: async () => {
    throw new GhError('gh: Not Found (HTTP 404)', 'HTTP/2.0 404 Not Found\r\n\r\n{"message":"Not Found"}')
  },
})

/** A GitHub that serves `yaml` as the repo's override file. */
const serving =
  (yaml: string): FakeGitHub =>
  fakeGitHub({ run: async () => `HTTP/2.0 200 OK\r\nEtag: "v1"\r\n\r\n${yaml}` })

async function run(argv: string[], gh: FakeGitHub = noFile): Promise<{ code: number; out: string; err: string }> {
  let out = ''
  let err = ''
  const code = await runPolicy(argv, { out: (t) => (out += t), err: (t) => (err += t), gh })
  return { code, out, err }
}

describe('docketship policy <repo>', () => {
  it('returns each key with the layer that set it', async () => {
    const configPath = setup({
      defaults: { policy: { risk: 'some', stale_after: '5d', epic_stale_after: '21d' } },
      registry: [{ name: 'app', dir: '/tmp/app', risk: 'low', auto_merge: true }],
    })
    const { code, out } = await run(['--config', configPath, 'app'])
    expect(code).toBe(0)
    const keys = JSON.parse(out).keys
    expect(keys.risk).toEqual({ value: 'low', layer: 'repo-override' })
    expect(keys.auto_merge).toEqual({ value: true, layer: 'repo-override' })
    expect(keys.stale_after).toEqual({ value: '5d', layer: 'default-config' })
    expect(keys.epic_stale_after).toEqual({ value: '21d', layer: 'default-config' })
    expect(keys.stall_limit).toEqual({ value: '30m', layer: 'package' })
    expect(keys.merge_hold).toEqual({ value: { hold: [], hold_paths: [], labels: [] }, layer: 'package' })
    expect(keys.tracker.layer).toBe('unset')
  })

  it('resolves every key from the default config for a repo with no projects.json entry', async () => {
    const everyKey = {
      risk: 'high',
      auto_merge: false,
      scope_risk: { story: 'some' },
      merge_hold: { hold: ['migrations'], hold_paths: ['db/'], labels: [] },
      story_default: 'proposed',
      tracker: 'github o/r',
      stale_after: '2d',
      epic_stale_after: '10d',
      stall_limit: '45m',
      merge_window: '2h',
      autostart: { max: 3, labels: ['approved'] },
      approval_labels: ['risk/data'],
      answer_pass: { owner_only: ['secret', 'spend'] },
      trusted_authors: ['alice'],
      holds: [{ labels: ['domain/data'], unless: 'domain-reviewed', waiting_on: 'MechE sign-off' }],
      after_pr: 'ai-review',
      review_standard: { procedure: 'adversarial', required: ['critical', 'high'] },
      promotion_branch: 'main',
      fix: { skip_checks: ['moscow-review'] },
      reviewer_nudge: false,
      verify: { cmd: 'pnpm typecheck', timeout: '5m' },
      merge_freeze: [{ from: '2026-12-24T00:00:00Z', to: '2026-12-27T00:00:00Z', reason: 'holiday' }],
      checks: { ready: ['typecheck', 'unit'], batch: ['e2e'] },
      merge_batch: { max: 3, form_window: '5m', test_timeout: '30m' },
      sandbox: 'container',
      lesson_promote_after: { helped: 2, stories: 2 },
      approvals: [{ id: 'design', when: { stage: 'pr', labels: ['needs-design'] }, cleared_by: 'approval' }],
      journeys: { features_dir: 'verify/features', runner: 'sandbox' },
    }
    const configPath = setup({ defaults: { policy: everyKey }, registry: [{ name: 'other', dir: '/tmp/other' }] })
    const { code, out } = await run(['--config', configPath, 'unlisted'])
    expect(code).toBe(0)
    const keys = JSON.parse(out).keys as Record<string, { value: unknown; layer: string }>
    expect(Object.keys(keys).sort()).toEqual(Object.keys(everyKey).sort())
    for (const [key, value] of Object.entries(everyKey)) expect(keys[key], key).toEqual({ value, layer: 'default-config' })
  })

  it('exits 1 naming the file and key when the default config holds an unknown policy key', async () => {
    const configPath = setup({ defaults: { policy: { stale_aftr: '5d' } }, registry: [] })
    const { code, err } = await run(['--config', configPath, 'app'])
    expect(code).toBe(1)
    expect(err).toContain('default-config.json')
    expect(err).toContain('stale_aftr')
  })

  it('lays the repo override file over the projects.json entry and adds its merge_hold to the default floor', async () => {
    const configPath = setup({
      defaults: { policy: { risk: 'some', merge_hold: { hold: ['migrations'], hold_paths: [], labels: [] } } },
      registry: [{ name: 'app', dir: '/tmp/app', tracker: 'github acme/app', risk: 'low', auto_merge: false }],
    })
    const { code, out } = await run(['--config', configPath, 'app'], serving('risk: high\nauto_merge: true\nmerge_hold:\n  hold_paths: [db/*]\n'))
    expect(code).toBe(0)
    const keys = JSON.parse(out).keys
    expect(keys.risk).toEqual({ value: 'high', layer: 'repo-file' })
    expect(keys.auto_merge).toEqual({ value: true, layer: 'repo-file' })
    expect(keys.merge_hold).toEqual({ value: { hold: ['migrations'], hold_paths: ['db/*'], labels: [] }, layer: 'repo-file' })
  })

  it('a repo file with answer_pass.james_only and one with answer_pass.owner_only resolve to the same list (#3361)', async () => {
    const configPath = setup({ registry: [{ name: 'app', dir: '/tmp/app', tracker: 'github acme/app' }] })
    const owner = await run(['--config', configPath, 'app'], serving('answer_pass:\n  owner_only: [secret, owner-done-when]\n'))
    const old = await run(['--config', configPath, 'app'], serving('answer_pass:\n  james_only: [secret, james-done-when]\n'))
    expect(owner.code).toBe(0)
    expect(old.code).toBe(0)
    const want = { value: { owner_only: ['secret', 'owner-done-when'] }, layer: 'repo-file' }
    expect(JSON.parse(owner.out).keys.answer_pass).toEqual(want)
    expect(JSON.parse(old.out).keys.answer_pass).toEqual(want)
  })

  it('a default config and a projects.json entry that still carry answer_pass.james_only resolve to owner_only (#3361)', async () => {
    const configPath = setup({ defaults: { policy: { answer_pass: { james_only: ['spend'] } } }, registry: [{ name: 'app', dir: '/tmp/app', answer_pass: { james_only: ['secret', 'james-done-when'] } }] })
    const { code, out } = await run(['--config', configPath, 'app'])
    expect(code).toBe(0)
    expect(JSON.parse(out).keys.answer_pass).toEqual({ value: { owner_only: ['secret', 'owner-done-when'] }, layer: 'repo-override' })
  })

  it('a repo file that sets both answer_pass.owner_only and answer_pass.james_only is invalid (#3361)', async () => {
    const configPath = setup({ registry: [{ name: 'app', dir: '/tmp/app', tracker: 'github acme/app' }] })
    const { code, err } = await run(['--config', configPath, 'app'], serving('answer_pass:\n  owner_only: [secret]\n  james_only: [spend]\n'))
    expect(code).toBe(1)
    expect(err).toContain('answer_pass')
  })

  it('exits 1 naming the repo and key when the override file is not valid policy', async () => {
    const configPath = setup({ registry: [{ name: 'app', dir: '/tmp/app', tracker: 'github acme/app' }] })
    const { code, err } = await run(['--config', configPath, 'app'], serving('risk: reckless\n'))
    expect(code).toBe(1)
    expect(err).toContain('acme/app')
    expect(err).toContain('risk')
  })

  // #655: a thread outside the brief reads the merge policy from this command, not from conductor's `master-policy show`.
  it('--scope story prints the resolved merge fields master-policy show prints: risk, ship, merge, decide, merge_hold, story_default', async () => {
    const configPath = setup({ registry: [{ name: 'app', dir: '/tmp/app', risk: 'some', scope_risk: { story: 'low' }, auto_merge: true, merge_hold: { hold: ['migrations'], hold_paths: ['db/*'], labels: [] } }] })
    const { code, out } = await run(['--config', configPath, 'app', '--scope', 'story'])
    expect(code).toBe(0)
    expect(JSON.parse(out).resolved).toEqual({
      scope: 'story',
      risk: 'low',
      ship: 'ready',
      merge: true,
      decide: 'guess',
      merge_hold: { hold: ['migrations'], hold_paths: ['db/*'], labels: [] },
      story_default: 'active',
      approval_labels: ['risk/security', 'risk/irreversible', 'compliance/*', 'needs-decision'],
      autostart: null,
      holds: [],
    })
  })

  // docketship flux-gates (Gap 2): story_default follows the scoped risk, as the merge field does.
  it('--scope story prints story_default active for risk high with scope_risk.story low', async () => {
    const configPath = setup({ registry: [{ name: 'app', dir: '/tmp/app', risk: 'high', scope_risk: { story: 'low' } }] })
    const { out } = await run(['--config', configPath, 'app', '--scope', 'story'])
    expect(JSON.parse(out).resolved).toMatchObject({ risk: 'low', story_default: 'active' })
  })

  it('--scope story prints story_default proposed for risk high with no scope_risk', async () => {
    const configPath = setup({ registry: [{ name: 'app', dir: '/tmp/app', risk: 'high' }] })
    const { out } = await run(['--config', configPath, 'app', '--scope', 'story'])
    expect(JSON.parse(out).resolved).toMatchObject({ risk: 'high', story_default: 'proposed' })
  })

  it('--scope story keeps an explicit story_default over the scoped risk', async () => {
    const configPath = setup({ registry: [{ name: 'app', dir: '/tmp/app', risk: 'high', scope_risk: { story: 'low' }, story_default: 'proposed' }] })
    const { out } = await run(['--config', configPath, 'app', '--scope', 'story'])
    expect(JSON.parse(out).resolved.story_default).toBe('proposed')
  })

  it('--scope story prints approval_labels: the package list, then a repo-file list that replaces it', async () => {
    const configPath = setup({ registry: [{ name: 'app', dir: '/tmp/app', tracker: 'github acme/app', risk: 'low' }] })
    const { out } = await run(['--config', configPath, 'app', '--scope', 'story'])
    expect(JSON.parse(out).resolved.approval_labels).toEqual(['risk/security', 'risk/irreversible', 'compliance/*', 'needs-decision'])
    const filed = await run(['--config', configPath, 'app', '--scope', 'story'], serving('approval_labels: []\n'))
    expect(JSON.parse(filed.out).resolved.approval_labels).toEqual([])
  })

  it('--scope story shows merge_hold.labels (docketship#730)', async () => {
    const configPath = setup({ registry: [{ name: 'app', dir: '/tmp/app', risk: 'low', merge_hold: { labels: ['risk/security'] } }] })
    const { code, out } = await run(['--config', configPath, 'app', '--scope', 'story'])
    expect(code).toBe(0)
    expect(JSON.parse(out).resolved.merge_hold).toEqual({ hold: [], hold_paths: [], labels: ['risk/security'] })
  })

  it('--scope story shows the registry entry autostart (docketship#724)', async () => {
    const configPath = setup({ registry: [{ name: 'app', dir: '/tmp/app', autostart: { max: 3 } }] })
    const { code, out } = await run(['--config', configPath, 'app', '--scope', 'story'])
    expect(code).toBe(0)
    expect(JSON.parse(out).resolved.autostart).toMatchObject({ max: 3 })
  })

  it('--scope story shows the registry entry holds (docketship flux-gates)', async () => {
    const holds = [{ labels: ['domain/data'], unless: 'domain-reviewed', waiting_on: 'MechE sign-off' }]
    const configPath = setup({ registry: [{ name: 'app', dir: '/tmp/app', holds }] })
    const { code, out } = await run(['--config', configPath, 'app', '--scope', 'story'])
    expect(code).toBe(0)
    expect(JSON.parse(out).resolved.holds).toEqual(holds)
  })

  it('a repo override file holds list replaces the registry list', async () => {
    const configPath = setup({ registry: [{ name: 'app', dir: '/tmp/app', tracker: 'github acme/app', holds: [{ labels: ['a'], waiting_on: 'registry' }] }] })
    const { code, out } = await run(['--config', configPath, 'app', '--scope', 'story'], serving('holds:\n  - labels: [b]\n    waiting_on: file\n'))
    expect(code).toBe(0)
    expect(JSON.parse(out).resolved.holds).toEqual([{ labels: ['b'], waiting_on: 'file' }])
  })

  it('exits 1 naming holds when a hold has no waiting_on', async () => {
    const configPath = setup({ registry: [{ name: 'app', dir: '/tmp/app', tracker: 'github acme/app' }] })
    const { code, err } = await run(['--config', configPath, 'app'], serving('holds:\n  - labels: [b]\n'))
    expect(code).toBe(1)
    expect(err).toContain('holds')
  })

  it('--scope story reads risk some and merge false for a repo whose entry sets no risk, as the brief Policy line does', async () => {
    const configPath = setup({ registry: [{ name: 'app', dir: '/tmp/app', auto_merge: true }] })
    const { out } = await run(['--config', configPath, 'app', '--scope', 'story'])
    expect(JSON.parse(out).resolved).toMatchObject({ risk: 'some', ship: 'ready', merge: false, story_default: 'proposed' })
  })

  it('--scope story ships a high-risk repo as a draft and never merges it', async () => {
    const configPath = setup({ registry: [{ name: 'app', dir: '/tmp/app', risk: 'high', auto_merge: true }] })
    const { out } = await run(['--config', configPath, 'app', '--scope', 'story'])
    expect(JSON.parse(out).resolved).toMatchObject({ risk: 'high', ship: 'draft', merge: false })
  })

  it('--scope story resolves a repo with no registry entry to the defaults: risk some, merge false', async () => {
    const configPath = setup({ registry: [] })
    const { out } = await run(['--config', configPath, '--scope', 'story', 'unlisted'])
    expect(JSON.parse(out).resolved).toMatchObject({ risk: 'some', merge: false })
  })

  it('omits the resolved block when no --scope is given', async () => {
    const configPath = setup({ registry: [{ name: 'app', dir: '/tmp/app' }] })
    expect(JSON.parse((await run(['--config', configPath, 'app'])).out).resolved).toBeUndefined()
  })

  it('exits 1 with usage when --scope names no scope', async () => {
    const configPath = setup({ registry: [{ name: 'app', dir: '/tmp/app' }] })
    expect((await run(['--config', configPath, 'app', '--scope'])).code).toBe(1)
  })

  it('exits 2 with usage when no repo is named', async () => {
    expect((await run([])).code).toBe(2)
  })
})

describe('readRegistry with a default config', () => {
  it('fills policy keys the projects.json entry omits and keeps the keys it sets', () => {
    const registryPath = join(dir, 'projects.json')
    writeFileSync(registryPath, JSON.stringify([{ name: 'a', dir: '/tmp/a', stale_after: '1d' }, { name: 'b', dir: '/tmp/b' }]))
    const defaultsPath = join(dir, 'default-config.json')
    writeFileSync(defaultsPath, JSON.stringify({ policy: { stale_after: '5d', epic_stale_after: '21d', risk: 'some' } }))
    expect(readRegistry(registryPath, loadDefaultConfig(defaultsPath))).toEqual([
      { name: 'a', dir: '/tmp/a', stale_after: '1d', epic_stale_after: '21d', risk: 'some' },
      { name: 'b', dir: '/tmp/b', stale_after: '5d', epic_stale_after: '21d', risk: 'some' },
    ])
  })

  // #678: a registry entry carries no `dir` once CONFIG-3 moves it to local.json; readRegistry needs the layout to accept it.
  it('reads a dir-less registry entry through the bridge layout: its override is repo-override and no entry is skipped', async () => {
    const configPath = setup({ registry: [{ name: 'app', tracker: 'github acme/app', risk: 'low', auto_merge: true }, { name: 'other' }] })
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      const { code, out } = await run(['--config', configPath, 'acme/app', '--scope', 'story'])
      expect(code).toBe(0)
      const printed = JSON.parse(out)
      expect(printed.keys.risk).toEqual({ value: 'low', layer: 'repo-override' })
      expect(printed.keys.auto_merge).toEqual({ value: true, layer: 'repo-override' })
      expect(printed.resolved).toMatchObject({ risk: 'low', merge: true })
      expect(stderr.mock.calls.map(([text]) => String(text)).filter((text) => text.includes('skipped'))).toEqual([])
    } finally {
      stderr.mockRestore()
    }
  })
})

describe('docketship policy <repo>: autostart.pr_backlog_max (docketship#3833)', () => {
  it('prints pr_backlog_max inside the autostart value, with the layer that set autostart', async () => {
    const configPath = setup({ registry: [{ name: 'app', dir: '/tmp/app', tracker: 'github o/app', autostart: { max: 2, pr_backlog_max: 20 } }] })
    const { code, out } = await run(['--config', configPath, '--scope', 'story', 'o/app'])
    expect(code).toBe(0)
    expect(JSON.parse(out).keys.autostart).toEqual({ value: { max: 2, pr_backlog_max: 20 }, layer: 'repo-override' })
    expect(JSON.parse(out).resolved.autostart).toEqual({ max: 2, pr_backlog_max: 20 })
  })

  it('accepts pr_backlog_max in the repo\'s committed override file', async () => {
    const configPath = setup({ registry: [{ name: 'app', dir: '/tmp/app', tracker: 'github o/app' }] })
    const { code, out } = await run(['--config', configPath, 'o/app'], serving('autostart:\n  max: 2\n  pr_backlog_max: 20\n'))
    expect(code).toBe(0)
    expect(JSON.parse(out).keys.autostart.value).toEqual({ max: 2, pr_backlog_max: 20 })
  })
})

describe('docketship policy <repo>: the workspace ceiling (docketship#4088)', () => {
  it('prints `capped by ceiling` next to auto_merge when the repo file asks for true under ceiling.auto_merge: false, and the JSON stays parseable', async () => {
    const configPath = setup({ defaults: { ceiling: { auto_merge: false } }, registry: [{ name: 'app', dir: '/tmp/app', tracker: 'github o/app' }] })
    const { code, out } = await run(['--config', configPath, '--scope', 'story', 'o/app'], serving('auto_merge: true\nrisk: low\n'))
    expect(code).toBe(0)
    const printed = JSON.parse(out)
    expect(printed.keys.auto_merge).toEqual({ value: false, layer: 'repo-file', capped: { by: 'ceiling', from: true }, note: 'capped by ceiling' })
    expect(out).toContain('capped by ceiling')
    expect(printed.resolved).toMatchObject({ risk: 'low', merge: false })
  })

  it('prints `capped by ceiling` next to risk and takes the capped risk into --scope story', async () => {
    const configPath = setup({ defaults: { ceiling: { risk: 'some' } }, registry: [{ name: 'app', dir: '/tmp/app', tracker: 'github o/app' }] })
    const { out } = await run(['--config', configPath, '--scope', 'story', 'o/app'], serving('risk: low\nauto_merge: true\n'))
    const printed = JSON.parse(out)
    expect(printed.keys.risk).toMatchObject({ value: 'some', layer: 'repo-file', note: 'capped by ceiling' })
    expect(printed.resolved).toMatchObject({ risk: 'some', merge: false })
  })

  it('prints no `capped` text for a repo whose values sit inside the ceiling, or when no ceiling is set', async () => {
    const inside = setup({ defaults: { ceiling: { auto_merge: false, risk: 'some' } }, registry: [{ name: 'app', dir: '/tmp/app', tracker: 'github o/app' }] })
    expect((await run(['--config', inside, 'o/app'], serving('risk: high\n'))).out).not.toContain('capped')
    const none = setup({ registry: [{ name: 'app', dir: '/tmp/app', tracker: 'github o/app' }] })
    expect((await run(['--config', none, 'o/app'], serving('risk: low\nauto_merge: true\n'))).out).not.toContain('capped')
  })

  it('exits 1 naming the file and key when the ceiling holds a key it does not know', async () => {
    const configPath = setup({ defaults: { ceiling: { auto_mrge: false } }, registry: [] })
    const { code, err } = await run(['--config', configPath, 'app'])
    expect(code).toBe(1)
    expect(err).toContain('auto_mrge')
  })
})
