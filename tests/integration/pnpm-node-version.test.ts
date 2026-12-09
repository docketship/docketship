import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const root = fileURLToPath(new URL('../..', import.meta.url))

// #1131: CI runs the Node `.nvmrc` names, but on Beta `pnpm` is vite-plus's shim and every
// `pnpm run`/`pnpm exec` script (the hook's `pnpm --silent typecheck`, the build scripts) inherited
// vite-plus's Node instead of the CI one. Both commands get their PATH from the same pnpm
// mechanism, so one spawn covers both. Spawning pnpm inside the repo is a local call: it runs no
// gh, no git fetch, and no T3 call.
function pnpmNodeVersion(): string {
  return execFileSync('pnpm', ['exec', 'node', '-p', 'process.version'], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim()
}

const major = (version: string): string => version.replace(/^v/, '').split('.')[0] as string

// The runtime pin and `.nvmrc` name the same Node. pnpm resolves the manifest range into the lockfile, so a
// bump of `.nvmrc` must move both manifests' `devEngines.runtime` major with it, or the local scripts would
// run a Node CI does not.
function runtimeMajor(manifestPath: string): string {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { devEngines?: { runtime?: { name?: string; version?: string; onFail?: string } } }
  const runtime = manifest.devEngines?.runtime
  expect(runtime?.name, `${manifestPath} devEngines.runtime.name`).toBe('node')
  expect(runtime?.onFail, `${manifestPath} devEngines.runtime.onFail`).toBe('download')
  return major(runtime?.version ?? '')
}

describe('pnpm runs the Node .nvmrc names (#1131)', () => {
  it('pnpm exec runs a Node whose major equals the .nvmrc major', () => {
    const want = major(readFileSync(`${root}/.nvmrc`, 'utf8').trim())
    const have = major(pnpmNodeVersion())
    expect(have).toBe(want)
  })

  it('both manifests pin a runtime whose major equals the .nvmrc major', () => {
    const want = major(readFileSync(`${root}/.nvmrc`, 'utf8').trim())
    expect(runtimeMajor(`${root}/package.json`)).toBe(want)
    expect(runtimeMajor(`${root}/relay/pulumi/package.json`)).toBe(want)
  })
})
