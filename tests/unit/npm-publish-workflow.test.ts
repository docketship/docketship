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

  it('runs on GitHub-hosted ubuntu-latest so npm attaches verified Sigstore provenance', () => {
    expect(job['runs-on']).toBe('ubuntu-latest')
    expect(runs).toMatch(/npm publish .*--provenance(?!\s*=false)/)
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

  it('runs a frozen pnpm install before publish', () => {
    expect(runs).toContain('pnpm install --frozen-lockfile')
  })
})
