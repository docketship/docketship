// #114: the workflow that runs scripts/install-matrix.sh on a fresh Linux and a fresh macOS machine (epic #72 Done-when items 1 and 2).
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'

const ROOT = resolve(import.meta.dirname, '../..')
const WORKFLOW = join(ROOT, '.github/workflows/clean-install.yml')

interface Step {
  name?: string
  uses?: string
  run?: string
  with?: Record<string, unknown>
}
interface Job {
  'runs-on': string
  'timeout-minutes'?: number
  steps: Step[]
}
interface Workflow {
  on: { pull_request?: { branches?: string[]; paths?: string[] }; workflow_dispatch?: unknown }
  permissions?: Record<string, string>
  jobs: Record<string, Job>
}

const text = existsSync(WORKFLOW) ? readFileSync(WORKFLOW, 'utf8') : ''
const workflow = parse(text) as Workflow
const jobs = Object.values(workflow?.jobs ?? {})
const runsOf = (job: Job): string => job.steps.map((s) => s.run ?? '').join('\n')

describe('clean-install workflow', () => {
  it('exists at .github/workflows/clean-install.yml', () => {
    expect(existsSync(WORKFLOW)).toBe(true)
  })

  it('has one ubuntu-latest job and one macos-latest job', () => {
    expect(jobs.map((j) => j['runs-on']).sort()).toEqual(['macos-latest', 'ubuntu-latest'])
  })

  it.each(['ubuntu-latest', 'macos-latest'])('packs the tarball and runs install-matrix.sh on it in the %s job', (os) => {
    const job = jobs.find((j) => j['runs-on'] === os)!
    const runs = runsOf(job)
    expect(runs).toContain('pnpm pack')
    expect(runs).toMatch(/scripts\/install-matrix\.sh\s+\S*docketship-\S*\.tgz/)
    expect(runs.indexOf('pnpm pack')).toBeLessThan(runs.indexOf('scripts/install-matrix.sh'))
  })

  it.each(['ubuntu-latest', 'macos-latest'])('installs dependencies and the .nvmrc Node before packing in the %s job', (os) => {
    const job = jobs.find((j) => j['runs-on'] === os)!
    expect(job.steps.find((s) => s.uses?.startsWith('actions/setup-node'))?.with?.['node-version-file']).toBe('.nvmrc')
    expect(runsOf(job)).toContain('pnpm install --frozen-lockfile')
  })

  it('bounds each job with a timeout', () => {
    for (const job of jobs) expect(job['timeout-minutes']).toBeGreaterThan(0)
  })

  it('runs on pull requests to develop and main, and on manual dispatch', () => {
    expect(workflow.on.pull_request?.branches).toEqual(['main', 'develop'])
    expect(workflow.on).toHaveProperty('workflow_dispatch')
  })

  it('runs on a pull request only when the install code, the install scripts or this workflow change, so macOS minutes stay low', () => {
    const paths = workflow.on.pull_request?.paths ?? []
    expect(paths).toContain('.github/workflows/clean-install.yml')
    expect(paths).toContain('scripts/install-matrix.sh')
    expect(paths).toContain('scripts/install-check.ts')
    expect(paths).toContain('package.json')
  })

  it('grants read access to the repo and nothing else, and holds no secret', () => {
    expect(workflow.permissions).toEqual({ contents: 'read' })
    expect(text).not.toMatch(/secrets\./)
  })
})
