// #2345 Done-when 4: `docketship` is published to npm. package.json sets `publishConfig.provenance: true`, which npm accepts only from
// a supported CI run, so the publish runs in .github/workflows/npm-publish.yml and authenticates through npm trusted publishing
// (GitHub Actions OIDC) instead of a long-lived token. A token printed into a thread's tool output on 2026-11-13, which is why no
// token path exists in this workflow.
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'

const ROOT = resolve(import.meta.dirname, '../..')

interface Step {
  name?: string
  uses?: string
  run?: string
  env?: Record<string, string>
}
interface Workflow {
  on: Record<string, unknown>
  permissions?: Record<string, string>
  jobs: Record<string, { 'runs-on': string; permissions?: Record<string, string>; steps: Step[] }>
}

const text = readFileSync(join(ROOT, '.github/workflows/npm-publish.yml'), 'utf8')
const workflow = parse(text) as Workflow
const job = Object.values(workflow.jobs)[0]!
const runs = job.steps.map((s) => s.run ?? '').join('\n')

describe('npm-publish workflow', () => {
  it('runs only when someone dispatches it, so a push never publishes', () => {
    expect(Object.keys(workflow.on)).toEqual(['workflow_dispatch'])
  })

  it('asks GitHub for an OIDC token and grants nothing beyond reading the repo', () => {
    expect(job.permissions).toEqual({ contents: 'read', 'id-token': 'write' })
  })

  it('runs on the repo runner (vars.CI_RUNNER, Blacksmith), like every other workflow, so it needs no GitHub-hosted minutes', () => {
    expect(job['runs-on']).toBe("${{ vars.CI_RUNNER || 'ubuntu-latest' }}")
  })

  it('publishes without provenance, which npm accepts only from a GitHub-hosted runner', () => {
    expect(runs).toMatch(/npm publish .*--provenance=false/)
  })

  it('holds no npm token', () => {
    expect(text).not.toMatch(/NPM_TOKEN|NODE_AUTH_TOKEN|_authToken|secrets\./)
  })

  it('upgrades npm to a release that supports trusted publishing before it publishes', () => {
    expect(runs).toMatch(/npm install --global npm@11/)
    expect(runs.indexOf('npm install --global npm@11')).toBeLessThan(runs.indexOf('npm publish'))
  })

  it('publishes under the latest tag, so npx docketship resolves the new version', () => {
    expect(runs).toMatch(/npm publish .*--tag latest/)
  })

  it('builds through the repo setup action and a frozen install', () => {
    expect(job.steps.some((s) => s.uses === './.github/actions/setup')).toBe(true)
    expect(runs).toContain('pnpm install --frozen-lockfile')
  })
})
