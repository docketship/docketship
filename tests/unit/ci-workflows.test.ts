// The pipeline is Pipecraft's: pipeline.yml runs changes -> version -> test-app -> gate -> tag/promote/release for
// develop -> main. `gate` needs test-app as well as the managed jobs, so a red suite blocks tagging and promotion.
// Every job runs on `vars.CI_RUNNER || ubuntu-latest`, which is how the repo moves to Blacksmith by variable alone, and
// Pipecraft preserves both that runs-on and the gate's needs across `pipecraft generate`.
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { tmpDir } from '../helpers/tmp.js'

interface Step {
  id?: string
  name?: string
  if?: string
  env?: Record<string, string>
  run?: string
  uses?: string
  with?: Record<string, unknown>
  'working-directory'?: string
}
interface Job {
  name?: string
  needs?: string | string[]
  strategy?: unknown
  if?: string
  'runs-on'?: string
  services?: Record<string, { image?: string; ports?: string[]; options?: string }>
  steps?: Step[]
}
interface Workflow {
  on: Record<string, unknown>
  env?: Record<string, unknown>
  jobs: Record<string, Job>
}
interface Action {
  runs: { using: string; steps: Step[] }
}

const runsOf = (job: Job | undefined): string => (job?.steps ?? []).map((step) => step.run ?? '').join('\n')

const load = (file: string): Workflow => parse(readFileSync(fileURLToPath(new URL(`../../.github/workflows/${file}`, import.meta.url)), 'utf8')) as Workflow

const SETUP = './.github/actions/setup'

// #939: `npm install --global pnpm` took 3 to 19 s, and setup-node's `npm --version` 0.4 to 11 s, on the same runners.
// Every job sets up Node and pnpm through one action that starts no npm, then installs in a step of its own.
function expectSetupWithoutNpm(job: Job | undefined): void {
  const steps = job?.steps ?? []
  const uses = steps.map((step) => step.uses ?? '')
  expect(uses.filter((use) => use.startsWith('actions/setup-node') || use.startsWith('pnpm/action-setup'))).toEqual([])
  expect(runsOf(job)).not.toMatch(/\bnpm\b/)
  const checkout = uses.findIndex((use) => use.startsWith('actions/checkout'))
  const setup = uses.indexOf(SETUP)
  const install = steps.findIndex((step) => step.run === 'pnpm install --frozen-lockfile')
  expect(checkout).toBeGreaterThanOrEqual(0)
  expect(setup).toBeGreaterThan(checkout)
  expect(install).toBeGreaterThan(setup)
}

describe('pipeline.yml', () => {
  const pipeline = load('pipeline.yml')
  const APP = 'test-app'
  const runs = runsOf(pipeline.jobs[APP])

  it('runs on develop and main pushes, on pull requests to develop, and by dispatch', () => {
    expect(Object.keys(pipeline.on)).toEqual(['workflow_dispatch', 'workflow_call', 'push', 'pull_request'])
    expect(pipeline.on.push).toEqual({ branches: ['develop', 'main'] })
    expect(pipeline.on.pull_request).toEqual({ types: ['opened', 'synchronize', 'reopened'], branches: ['develop'] })
  })

  it('keeps Pipecraft\'s job graph, and the gate waits for the tests', () => {
    expect(Object.keys(pipeline.jobs)).toEqual(['changes', 'version', APP, 'release-merge', 'gate', 'tag', 'promote', 'release'])
    expect(pipeline.jobs.gate?.needs).toEqual(['changes', 'version', APP])
  })

  // A gate that skipped `test-app` would let a red suite tag and promote, which is the failure the old `test` aggregator caught.
  // Promotion reaches the gate through `tag`: tag needs gate and requires it succeeded, and promote needs tag.
  it('tags only once the gate passed, and promotes that tag to main', () => {
    expect(pipeline.jobs.tag?.needs).toEqual(['version', 'gate'])
    expect(pipeline.jobs.tag?.if).toMatch(/needs\.gate\.result == 'success'/)
    const promote = pipeline.jobs.promote
    expect(promote?.needs).toEqual(['version', 'tag'])
    expect(promote?.if).toMatch(/needs\.tag\.result == 'success'/)
    expect(promote?.steps?.find((step) => step.uses?.includes('promote-branch'))?.with?.targetBranch).toMatch(/main/)
  })

  // The ruleset on main requires a pull request for every change and cannot list GITHUB_TOKEN as a bypass actor, so `autoPromote: true`
  // (a direct `git push origin main`) is rejected. `promote` keeps opening its pipecraft-promote/ PR (autoPromote false), and
  // `release-merge`, a custom job Pipecraft preserves, merges that PR through the API and dispatches the pipeline on main, because a
  // merge made with GITHUB_TOKEN starts no push run.
  describe('release-merge', () => {
    const job = pipeline.jobs['release-merge']
    const run = runsOf(job)

    it('leaves autoPromote false, so promote opens the release PR and never pushes main', () => {
      expect(pipeline.jobs.promote?.steps?.find((step) => step.uses?.includes('promote-branch'))?.with?.autoPromote).toMatch(/'false'/)
    })

    it('runs only on a develop push after promote opened the PR and the gate passed', () => {
      expect(job?.needs).toEqual(['version', 'gate', 'promote'])
      expect(job?.if).toMatch(/github\.ref_name == 'develop'/)
      expect(job?.if).toMatch(/needs\.gate\.result == 'success'/)
      expect(job?.if).toMatch(/needs\.promote\.result == 'success'/)
    })

    it('merges the pipecraft-promote PR as a merge commit, only when its head is the commit that passed', () => {
      expect(run).toMatch(/pipecraft-promote\/develop-to-main-/)
      expect(run).toMatch(/headRefOid/)
      expect(run).toMatch(/gh pr merge .*--merge/)
      expect(run).not.toMatch(/git push/)
    })

    it('dispatches the pipeline on main at the merge commit, with the version', () => {
      expect(run).toMatch(/gh workflow run pipeline\.yml --ref main/)
      expect(run).toMatch(/--field version=/)
      expect(run).toMatch(/--field commitSha=/)
    })

    it('uses the workflow token and runs on vars.CI_RUNNER', () => {
      expect(JSON.stringify(job)).not.toMatch(/secrets\./)
      expect(job?.['runs-on']).toBe("${{ vars.CI_RUNNER || 'ubuntu-latest' }}")
    })
  })

  it('runs every job on vars.CI_RUNNER, so the whole pipeline moves to Blacksmith by variable alone', () => {
    for (const [name, job] of Object.entries(pipeline.jobs)) expect([name, job['runs-on']]).toEqual([name, "${{ vars.CI_RUNNER || 'ubuntu-latest' }}"])
  })

  // #1009: a full-history fetch of every branch and tag took 1.9 to 11.7 s per job. A PR's checked-out merge ref has the base tip as
  // its first parent, so depth 2 holds both parents and `test:affected HEAD^1` diffs the PR against its base. develop and main keep
  // full history for the whole-suite run.
  it('checks out a PR\'s merge commit and its two parents in the test job, and full history on a push', () => {
    const checkout = pipeline.jobs[APP]?.steps?.find((step) => step.uses?.startsWith('actions/checkout'))
    expect(checkout?.with?.['fetch-depth']).toBe("${{ github.event_name == 'pull_request' && 2 || 0 }}")
  })

  it('sets up Node and pnpm in the test job through .github/actions/setup, with no npm call', () => {
    expectSetupWithoutNpm(pipeline.jobs[APP])
  })

  // #1069: the I/O lint rule (scripts/lint-io.ts) runs beside the typecheck.
  it('runs `pnpm lint` in the test job', () => {
    expect(runs).toMatch(/^\s*pnpm lint$/m)
  })

  it('typechecks and builds before it runs a test', () => {
    const typecheck = runs.indexOf('pnpm typecheck')
    const build = runs.indexOf('pnpm build')
    expect(typecheck).toBeGreaterThan(-1)
    expect(build).toBeGreaterThan(typecheck)
  })

  it('installs Chromium before the test step, so tests/browser/home.test.ts runs instead of skipping (#3050)', () => {
    const steps = pipeline.jobs[APP]?.steps ?? []
    const install = steps.findIndex((step) => /pnpm exec playwright-core install (--with-deps )?chromium/.test(step.run ?? ''))
    const tests = steps.findIndex((step) => /pnpm test:affected|pnpm vitest run/.test(step.run ?? ''))
    expect(install).toBeGreaterThanOrEqual(0)
    expect(install).toBeLessThan(tests)
  })

  it('runs only the tests a pull request\'s diff reaches, and the whole suite on develop and main', () => {
    expect(runs).toMatch(/pnpm test:affected HEAD\^1/)
    expect(runs).not.toMatch(/origin\/\$BASE_REF/)
    expect(runs).toMatch(/pnpm vitest run/)
  })

  // #1613: PR CI selects test files from develop's recorded inputs (reqts/test-result-cache.md) instead of tests/test-map.json.
  describe('the test records (#1613)', () => {
    const steps = pipeline.jobs[APP]?.steps ?? []
    const restore = steps.find((step) => step.uses?.startsWith('actions/cache/restore'))
    const save = steps.find((step) => step.uses?.startsWith('actions/cache/save'))
    const testStep = steps.find((step) => step.name?.startsWith('Run the tests'))

    it('restores develop\'s records on a pull request before the tests run', () => {
      expect(restore?.with?.path).toBe('.test-cache/results')
      expect(restore?.if).toMatch(/github\.event_name == 'pull_request'/)
      expect(String(restore?.with?.['restore-keys'])).toMatch(/^test-records-/)
      expect(steps.indexOf(restore as Step)).toBeLessThan(steps.indexOf(testStep as Step))
    })

    it('turns the records on for the test step', () => {
      expect(testStep?.env?.DOCKETSHIP_TEST_CACHE).toBe('1')
    })

    it('saves records only from a develop push, after the tests passed', () => {
      expect(save?.with?.path).toBe('.test-cache/results')
      expect(save?.if).toMatch(/github\.ref == 'refs\/heads\/develop'/)
      expect(save?.if).toMatch(/github\.event_name == 'push'/)
      expect(String(save?.with?.key)).toMatch(/^test-records-.*github\.sha/)
      expect(steps.at(-1)).toBe(save)
    })

    it('does not restore records on a push, so develop runs the whole suite', () => {
      expect(restore?.if).not.toMatch(/push/)
    })
  })

  // #5127: the Redis state-store backend is gone, so the pipeline starts no Redis container and picks no Redis-backed test file.
  describe('no Redis in the pipeline (#5127)', () => {
    const steps = pipeline.jobs[APP]?.steps ?? []

    it('starts no service container and has no step that starts a database or runs a database-backed pick', () => {
      expect(Object.keys(pipeline.jobs[APP]?.services ?? {})).toEqual([])
      expect(steps.filter((candidate) => /docker run|redis/i.test(`${candidate.name ?? ''} ${candidate.run ?? ''} ${candidate.id ?? ''}`))).toEqual([])
    })
  })
})

describe('contract-nightly.yml', () => {
  const workflow = load('contract-nightly.yml')
  const job = workflow.jobs['contract']

  it('runs on a nightly schedule and by dispatch', () => {
    expect(Object.keys(workflow.on)).toEqual(['schedule', 'workflow_dispatch'])
    expect((workflow.on.schedule as { cron: string }[] | undefined)?.[0]?.cron).toEqual(expect.any(String))
  })

  it('builds the pinned t3code commit', () => {
    const runs = runsOf(job)
    expect(workflow.env?.T3CODE_COMMIT).toEqual(expect.any(String))
    const t3codeCheckout = job?.steps?.find((step) => step.with?.repository === 'pingdotgg/t3code')
    expect(t3codeCheckout?.with?.ref).toBe('${{ env.T3CODE_COMMIT }}')
    expect(t3codeCheckout?.with?.path).toBe('t3code')
    expect(runs).toMatch(/pnpm install --frozen-lockfile/)
  })

  it('serves the pinned T3 and runs the contract test against it', () => {
    const runs = runsOf(job)
    expect(runs).toMatch(/node src\/bin\.ts serve --port 3799/)
    expect(runs).toMatch(/T3_CONTRACT_URL=http:\/\/127\.0\.0\.1:3799/)
    expect(runs).toMatch(/T3_CONTRACT_TOKEN=/)
    expect(runs).toMatch(/pnpm test:contract/)
  })

  it("records T3's responses as fixtures and fails on a fixture diff", () => {
    const runs = runsOf(job)
    const runStep = job?.steps?.find((step) => step.run?.includes('pnpm test:contract'))
    expect(runStep?.env).toMatchObject({ T3_CONTRACT_RECORD: 'tests/fixtures/t3-contract/responses.json' })
    expect(runs).toMatch(/git diff --exit-code -- tests\/fixtures\/t3-contract\//)
  })

  it('uploads the recorded fixtures even when the run fails', () => {
    const upload = job?.steps?.find((step) => step.uses?.startsWith('actions/upload-artifact'))
    expect(upload?.with).toMatchObject({ name: 't3-contract-fixtures', path: 'tests/fixtures/t3-contract/' })
    expect(upload?.if).toBe('always()')
  })
})

describe('contract-nightly.yml model-table job (#1098)', () => {
  const workflow = load('contract-nightly.yml')
  const job = workflow.jobs['model-table']

  it('is a job of its own, so a missing provider secret leaves the T3 protocol job green', () => {
    expect(Object.keys(workflow.jobs)).toEqual(['contract', 'model-table'])
  })

  it('fails when a provider secret is not set instead of skipping the cells', () => {
    const step = job?.steps?.find((s) => s.name === 'Require the provider secrets')
    expect(step?.env).toMatchObject({ OPENROUTER_API_KEY: '${{ secrets.OPENROUTER_API_KEY }}', CLAUDE_CODE_OAUTH_TOKEN: '${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}' })
    expect(step?.run).toMatch(/exit 1/)
  })

  it('serves the pinned T3 with both provider secrets in its environment', () => {
    const serve = job?.steps?.find((s) => s.run?.includes('node src/bin.ts serve'))
    expect(serve?.env).toMatchObject({ OPENROUTER_API_KEY: '${{ secrets.OPENROUTER_API_KEY }}', CLAUDE_CODE_OAUTH_TOKEN: '${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}' })
  })

  it('enables the opencode provider in the served T3 settings before T3 starts, since T3 ships it disabled', () => {
    const steps = job?.steps ?? []
    const seed = steps.findIndex((s) => s.run?.includes('userdata/settings.json'))
    const serve = steps.findIndex((s) => s.run?.includes('node src/bin.ts serve'))
    expect(seed).toBeGreaterThanOrEqual(0)
    expect(seed).toBeLessThan(serve)
    const run = steps[seed]?.run ?? ''
    expect(run).toContain('/tmp/t3-model-table/userdata/settings.json')
    const body = /<<'JSON'\n([\s\S]*?)\n\s*JSON/.exec(run)?.[1]
    expect(body).toBeDefined()
    expect(JSON.parse(body ?? '')).toEqual({ providerInstances: { opencode: { driver: 'opencode', enabled: true } } })
  })

  it('runs the model-table contract test and fails unless it printed six cell lines', () => {
    const run = job?.steps?.find((s) => s.run?.includes('model-table.contract.test.ts'))
    expect(run?.env).toMatchObject({ T3_CONTRACT_MODEL_TABLE: '1' })
    expect(run?.run).toMatch(/set -o pipefail/)
    expect(run?.run).toMatch(/grep -c '\^model-table ' model-table\.log/)
    expect(run?.run).toMatch(/-eq 6/)
  })

  // Run 42612677511 (2026-11-09, after #2564) ended all six threads with status=failed and no visible message; T3's
  // own server output was the only place the cause could sit, and the job discarded it.
  it('writes the served T3 output to a file, so a failed thread leaves its cause behind', () => {
    const serve = job?.steps?.find((s) => s.name === 'Serve the pinned T3')
    expect(serve?.run).toMatch(/node src\/bin\.ts serve [^\n]*> \/tmp\/t3-model-table\/serve\.log 2>&1 &/)
  })

  it('prints the served T3 output after the cells ran, even when the run fails', () => {
    const steps = job?.steps ?? []
    const cells = steps.findIndex((s) => s.run?.includes('model-table.contract.test.ts'))
    const print = steps.findIndex((s) => s.run?.includes('/tmp/t3-model-table/serve.log') && s.name !== 'Serve the pinned T3')
    expect(print).toBeGreaterThan(cells)
    expect(steps[print]?.if).toBe('always()')
    expect(steps[print]?.run).toMatch(/grep -E [^\n]*serve\.log/)
  })

  it('uploads the per-cell lines and the served T3 output even when the run fails', () => {
    const upload = job?.steps?.find((s) => s.uses?.startsWith('actions/upload-artifact'))
    expect(upload?.with).toMatchObject({ name: 'model-table-lines' })
    const paths = String(upload?.with?.path).split('\n').map((p) => p.trim()).filter((p) => p !== '')
    expect(paths).toEqual(['model-table.log', '/tmp/t3-model-table/serve.log'])
    expect(upload?.if).toBe('always()')
  })
})

// The pinned T3 registers no `/health` route. An unknown GET falls through to its static handler, which answers 503
// ("No static directory configured") when the runner has no web build. Every nightly run from 2026-10-31 to
// 2026-11-05 failed at this probe, in both jobs, before any contract step ran. `/.well-known/t3/environment` is an
// HttpApi endpoint (packages/contracts/src/environmentHttp.ts in t3code) that answers without a web build.
describe('contract-nightly.yml readiness probe (#1098)', () => {
  const workflow = load('contract-nightly.yml')

  for (const name of ['contract', 'model-table']) {
    it(`${name} waits for T3 on its environment descriptor, not /health`, () => {
      const serve = workflow.jobs[name]?.steps?.find((s) => s.name === 'Serve the pinned T3')
      expect(serve?.run).toMatch(/\/\.well-known\/t3\/environment/)
      expect(serve?.run).not.toMatch(/\/health/)
    })
  }
})

// The nightly built t3code `ec28eefa0` (protocol 1) while README, the contract test and the recorded fixtures all
// name protocol 2 (`2f4da5de4e`), so `reports the expected protocol version` failed once the probe above passed.
describe('contract-nightly.yml pin (#1098)', () => {
  const root = (path: string): string => fileURLToPath(new URL(`../../${path}`, import.meta.url))
  const pinned = String(load('contract-nightly.yml').env?.T3CODE_COMMIT)

  it('builds the t3code commit the recorded fixtures were taken against', () => {
    const fixtures = JSON.parse(readFileSync(root('tests/fixtures/t3-contract/responses.json'), 'utf8')) as { t3code: string }
    expect(pinned).toBe(fixtures.t3code)
  })

  // `2f4da5de4e` declares `packageManager: pnpm@12.14.0`. Corepack (bundled with Node 24) looks for
  // `bin/pnpm.cjs` in a pnpm package and pnpm 12 ships `bin/pnpm.mjs`, so `corepack pnpm` exits with MODULE_NOT_FOUND.
  // The setup action's native pnpm 12 switches itself to the version t3code declares.
  it('runs t3code through the setup action pnpm, never through corepack', () => {
    const text = readFileSync(root('.github/workflows/contract-nightly.yml'), 'utf8')
    expect(text).not.toMatch(/corepack pnpm/)
    for (const name of ['contract', 'model-table']) {
      expect(runsOf(load('contract-nightly.yml').jobs[name])).toMatch(/^pnpm --filter t3 exec node src\/bin\.ts serve/m)
    }
  })

  // #2208: the pin was 0.1.5 while Alpha ran 0.1.8, and a first turn on an imported thread failed on 0.1.5 only.
  // A source checkout reports `apps/server/package.json`'s version (0.1.7 on the 0.1.8 nightly's commit), so the
  // workflow stamps the nightly's version the way t3code's release workflow does.
  const base = (version: string): number[] => (/^(\d+)\.(\d+)\.(\d+)/.exec(version) ?? []).slice(1).map(Number)
  const fixtureVersion = (): string => {
    const fixtures = JSON.parse(readFileSync(root('tests/fixtures/t3-contract/responses.json'), 'utf8')) as {
      calls: { method: string; output?: { serverVersion?: string } }[]
    }
    return String(fixtures.calls.find((call) => call.method === 'environment')?.output?.serverVersion)
  }

  it('records a T3 whose serverVersion is at least 0.1.8', () => {
    const [major = 0, minor = 0, patch = 0] = base(fixtureVersion())
    expect(major * 1_000_000 + minor * 1_000 + patch).toBeGreaterThanOrEqual(1_008)
  })

  it('stamps the recorded serverVersion on the pinned t3code before each job serves it', () => {
    expect(String(load('contract-nightly.yml').env?.T3CODE_VERSION)).toBe(fixtureVersion())
    for (const name of ['contract', 'model-table']) {
      const steps = load('contract-nightly.yml').jobs[name]?.steps ?? []
      const stamp = steps.findIndex((step) => /node scripts\/update-release-package-versions\.ts "\$T3CODE_VERSION"/.test(step.run ?? ''))
      const serve = steps.findIndex((step) => /src\/bin\.ts serve/.test(step.run ?? ''))
      expect(stamp, `${name} has a stamp step`).toBeGreaterThan(-1)
      expect(steps[stamp]?.['working-directory']).toBe('t3code')
      expect(stamp, `${name} stamps before it serves`).toBeLessThan(serve)
    }
  })

  it("builds the t3code commit the maintainer runbook's Contract test section names", () => {
    const runbook = readFileSync(root('docs/contributing/maintainer-runbook.md'), 'utf8')
    const section = runbook.slice(runbook.indexOf('## Contract test'))
    const named = /built from t3code `([0-9a-f]{7,40})`/.exec(section)?.[1]
    expect(named).toBeDefined()
    expect(pinned.startsWith(named as string)).toBe(true)
  })
})

describe('.github/actions/setup', () => {
  const steps = (): Step[] => (parse(readFileSync(fileURLToPath(new URL('../../.github/actions/setup/action.yml', import.meta.url)), 'utf8')) as Action).runs.steps
  const step = (id: string): string => {
    const run = steps().find((s) => s.id === id)?.run
    if (run === undefined) throw new Error(`no step with id ${id}`)
    return run
  }

  let server: Server | undefined
  afterEach(async () => {
    server?.closeAllConnections()
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
    server = undefined
  })

  // Runs one step's script the way a composite `shell: bash` step does, with the runner variables pointed at a scratch dir.
  async function runStep(id: string, files: Record<string, string>, env: Record<string, string> = {}) {
    const root = tmpDir('ci-setup-')
    const workspace = join(root, 'workspace')
    mkdirSync(workspace)
    for (const [path, body] of Object.entries(files)) writeFileSync(join(workspace, path), body)
    const temp = join(root, 'temp')
    mkdirSync(temp)
    const githubPath = join(root, 'github-path')
    const githubOutput = join(root, 'github-output')
    const result = await promisify(execFile)('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', step(id)], {
      cwd: workspace,
      env: {
        PATH: process.env.PATH,
        RUNNER_OS: 'Linux',
        RUNNER_ARCH: 'X64',
        RUNNER_TEMP: temp,
        RUNNER_TOOL_CACHE: join(root, 'toolcache'),
        GITHUB_PATH: githubPath,
        GITHUB_OUTPUT: githubOutput,
        ...env,
      },
    }).then(
      () => ({ code: 0 }),
      (error: { code?: number }) => ({ code: error.code ?? 1 }),
    )
    const read = (file: string): string[] => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : [])
    return { ...result, root, temp, path: read(githubPath), output: read(githubOutput) }
  }

  function toolCacheNode(root: string, version: string): string {
    const bin = join(root, 'toolcache', 'node', version, 'x64', 'bin')
    mkdirSync(bin, { recursive: true })
    writeFileSync(join(bin, 'node'), '#!/bin/sh\n')
    chmodSync(join(bin, 'node'), 0o755)
    return bin
  }

  it('starts no npm in any step', () => {
    const action = parse(readFileSync(fileURLToPath(new URL('../../.github/actions/setup/action.yml', import.meta.url)), 'utf8')) as Action
    expect(action.runs.using).toBe('composite')
    expect(action.runs.steps.map((s) => s.run ?? '').join('\n')).not.toMatch(/\bnpm\b/)
  })

  it('puts the newest tool-cache Node that .nvmrc names on PATH, so setup-node is skipped', async () => {
    const root = tmpDir('ci-setup-cache-')
    toolCacheNode(root, '20.19.0')
    toolCacheNode(root, '24.9.0')
    const newest = toolCacheNode(root, '24.21.0')
    const result = await runStep('node', { '.nvmrc': '24\n' }, { RUNNER_TOOL_CACHE: join(root, 'toolcache') })
    expect(result.code).toBe(0)
    expect(result.path).toEqual([newest])
    expect(result.output).toEqual(['found=true'])
  })

  it('leaves PATH alone and runs actions/setup-node when the tool cache has no Node that .nvmrc names', async () => {
    const root = tmpDir('ci-setup-cache-')
    toolCacheNode(root, '20.19.0')
    const result = await runStep('node', { '.nvmrc': '24\n' }, { RUNNER_TOOL_CACHE: join(root, 'toolcache') })
    expect(result.code).toBe(0)
    expect(result.path).toEqual([])
    expect(result.output).toEqual(['found=false'])
    const fallback = steps().find((s) => s.uses?.startsWith('actions/setup-node'))
    expect(fallback?.if).toBe("steps.node.outputs.found != 'true'")
    expect(fallback?.with?.['node-version-file']).toBe('.nvmrc')
  })

  async function registry(tarball: Buffer, integrity: string): Promise<{ url: string; requests: string[] }> {
    const requests: string[] = []
    const fake = createServer((req, res) => {
      requests.push(req.url ?? '')
      const base = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`
      if (req.url === '/@pnpm/exe.linux-x64/12.10.1') {
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ dist: { tarball: `${base}/exe.linux-x64-12.10.1.tgz`, integrity } }))
      } else if (req.url === '/exe.linux-x64-12.10.1.tgz') {
        res.end(tarball)
      } else {
        res.statusCode = 404
        res.end()
      }
    })
    server = fake
    await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve))
    return { url: `http://127.0.0.1:${(fake.address() as AddressInfo).port}`, requests }
  }

  async function exeTarball(): Promise<Buffer> {
    const dir = tmpDir('ci-setup-exe-')
    mkdirSync(join(dir, 'package'))
    writeFileSync(join(dir, 'package', 'pnpm'), '#!/bin/sh\necho "pnpm stub $*"\n')
    chmodSync(join(dir, 'package', 'pnpm'), 0o755)
    writeFileSync(join(dir, 'package', 'package.json'), '{}')
    await promisify(execFile)('tar', ['czf', join(dir, 'exe.tgz'), '-C', dir, 'package'])
    return readFileSync(join(dir, 'exe.tgz'))
  }

  const sha512 = (bytes: Buffer): string => `sha512-${createHash('sha512').update(bytes).digest('base64')}`

  it('puts the packageManager version of the native pnpm binary on PATH once its sha512 matches the registry', async () => {
    const tarball = await exeTarball()
    const fake = await registry(tarball, sha512(tarball))
    const result = await runStep('pnpm', { 'package.json': JSON.stringify({ packageManager: 'pnpm@12.10.1+sha512.abc' }) }, { npm_config_registry: `${fake.url}/` })
    expect(result.code).toBe(0)
    expect(fake.requests).toEqual(['/@pnpm/exe.linux-x64/12.10.1', '/exe.linux-x64-12.10.1.tgz'])
    expect(result.path).toHaveLength(1)
    const { stdout } = await promisify(execFile)(join(result.path[0] ?? '', 'pnpm'), ['--version'])
    expect(stdout.trim()).toBe('pnpm stub --version')
  })

  it('fails and puts nothing on PATH when the tarball does not match the registry sha512', async () => {
    const tarball = await exeTarball()
    const fake = await registry(tarball, sha512(Buffer.from('another tarball')))
    const result = await runStep('pnpm', { 'package.json': JSON.stringify({ packageManager: 'pnpm@12.10.1' }) }, { npm_config_registry: fake.url })
    expect(result.code).not.toBe(0)
    expect(result.path).toEqual([])
  })
})

// docketship's Actions minutes reached 90% on 2026-11-10. enforce-pr-target.yml and pr-title-check.yml hardcoded
// `ubuntu-latest` and ran on every PR event (649 runs in 33 hours, each billed as one minute), while every other job
// ran on Blacksmith through `vars.CI_RUNNER`. A new workflow with its own runner label would bill GitHub minutes again.
describe('every workflow runs on vars.CI_RUNNER', () => {
  const dir = fileURLToPath(new URL('../../.github/workflows/', import.meta.url))
  const files = readdirSync(dir).filter((file) => file.endsWith('.yml'))

  // #3310: clean-mac.yml proves a fresh macOS home, so it runs on Blacksmith's blacksmith-6vcpu-macos-latest, a fresh VM; the self-hosted runner holds the owner's state.
  // #5160: clean-install.yml's legs install on fresh hosted machines (a by-hand run, never per PR): ubuntu-latest, the Blacksmith macOS VM, and windows-latest for WSL2. Its pack job stays on vars.CI_RUNNER.
  const CI_RUNNER = "${{ vars.CI_RUNNER || 'ubuntu-latest' }}"
  const RUNNER_OF: Record<string, string | Record<string, string>> = {
    'clean-mac.yml': 'blacksmith-6vcpu-macos-latest',
    'clean-install.yml': { pack: CI_RUNNER, linux: 'ubuntu-latest', macos: 'blacksmith-6vcpu-macos-latest', wsl2: 'windows-latest' },
  }

  it.each(files)('%s runs every job on vars.CI_RUNNER', (file) => {
    const runners = RUNNER_OF[file] ?? CI_RUNNER
    for (const [name, job] of Object.entries(load(file).jobs)) {
      const want = typeof runners === 'string' ? runners : runners[name]
      expect([file, name, job['runs-on']]).toEqual([file, name, want])
    }
  })
})
