// #3311: .github/workflows/export-public.yml pushes a snapshot to the public repo. Pipecraft pushes a plain `vX.Y.Z` tag on every
// private release, so a tag push must not start the export; the owner starts it by dispatch, dry run first.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

interface WorkflowInput {
  required?: boolean
  default?: boolean
}
interface Workflow {
  on: { push?: unknown; workflow_dispatch?: { inputs?: Record<string, WorkflowInput> } }
}

const workflow = parse(readFileSync(join(root, '.github', 'workflows', 'export-public.yml'), 'utf8')) as Workflow

describe('.github/workflows/export-public.yml (#3311)', () => {
  it('has no push trigger, so a Pipecraft release tag never pushes to the public repo', () => {
    expect(workflow.on.push).toBeUndefined()
  })

  it('starts by dispatch with a required tag and a dry run that defaults to true', () => {
    const inputs = workflow.on.workflow_dispatch?.inputs
    expect(inputs?.tag?.required).toBe(true)
    expect(inputs?.dry_run?.default).toBe(true)
  })
})
