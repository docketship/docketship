import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { runDoneCheck, type DoneCheckIo } from '../../src/done-check/done-check.js'
import { FLUX_JOURNEY_REPOS } from '../../src/verify/feature-entry.js'
import type { DriveSnapshot } from '../../src/sandbox/drive-snapshot.js'
import { sourceReply } from '../helpers/done-check-source.js'
import { fakeGitHub } from '../helpers/fakes/github.js'
import { tmpDir } from '../helpers/tmp.js'

// docketship#112: a repo is a flux repo when its default-branch `.github/docketship.yml` names it under `journeys.flux_ctl_repos`.
// This file never calls `FLUX_JOURNEY_REPOS.add`; `isolate: false` shares that set between files, so it asserts the set is empty too.

const SHA = 'a'.repeat(39) + '1'
const FLUX = 'policy-org/flux-app'
let dir: string
beforeEach(() => {
  dir = tmpDir('done-check-flux-policy-')
})
afterEach(() => void expect([...FLUX_JOURNEY_REPOS]).toEqual([]))

const body = (...bullets: string[]): string => `intro\n\n## Done when\n\n${bullets.map((b) => `- ${b}`).join('\n')}\n\n## Won't\n\n- nothing\n`

/** The `gh api -i` answer for the repo file: 200 with `yaml`, or 404 when `yaml` is null. */
const repoFileReply = (yaml: string | null): string => (yaml === null ? 'HTTP/2 404\n\n{"message":"Not Found"}' : `HTTP/2 200\netag: "e1"\n\n${yaml}`)

function fakeIo(repo: string, repoFile: string | null, extra: Partial<DoneCheckIo> = {}) {
  const calls: string[][] = []
  const io: DoneCheckIo = {
    gh: fakeGitHub({
      run: (args) => {
        calls.push([...args])
        if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ headRefOid: SHA, body: 'Closes #7', closingIssuesReferences: [{ number: 7 }] })
        const source = sourceReply(args, { 7: body('`journey:` `templates/sections`') })
        if (source !== null) return source
        if (args[0] === 'api' && args.at(-1) === `repos/${repo}/contents/.github/docketship.yml`) return repoFileReply(repoFile)
        return ''
      },
    }),
    checkout: async () => ({ dir, cleanup: async () => {} }),
    exec: async (command, opts) => {
      const { spawnSync } = await import('node:child_process')
      const r = spawnSync('/bin/sh', ['-c', command], { cwd: opts.cwd, env: opts.env, input: opts.input, encoding: 'utf8' })
      return { code: r.status, output: `${r.stdout}${r.stderr}` }
    },
    nodeBinDir: () => '/usr/bin',
    pathExists: fs.existsSync,
    out: () => {},
    err: () => {},
    ...extra,
  }
  return { io, calls }
}

/** A `scripts/flux-ctl` that logs each subcommand to `flux-calls.log` and passes every journey. */
function fluxCtl(): void {
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'scripts', 'flux-ctl'), `#!/bin/sh\necho "$*" >> "${dir}/flux-calls.log"\n[ "$1" = journey ] && echo '{"result":"pass"}'\nexit 0\n`, { mode: 0o755 })
}
const fluxCalls = (): string[] => (fs.existsSync(path.join(dir, 'flux-calls.log')) ? fs.readFileSync(path.join(dir, 'flux-calls.log'), 'utf8').trim().split('\n') : [])
const journeysStatus = (calls: string[][], repo: string) => calls.find((c) => c[0] === 'api' && c[1] === `repos/${repo}/statuses/${SHA}` && c.includes('context=docketship/journeys'))
const sandboxReads: string[] = []
const sandbox = {
  sandboxSnapshot: async (checkoutDir: string): Promise<DriveSnapshot> => {
    sandboxReads.push(checkoutDir)
    return { url: 'http://127.0.0.1:1/', rows: [{ key: 'k', id: '#1', title: 't', state: 'Ready', section: 'you:ready', actions: [] }], banners: [] }
  },
}

describe('done-check reads journeys.flux_ctl_repos from the repo file (#112)', () => {
  beforeEach(() => void (sandboxReads.length = 0))

  it('runs flux-ctl up, journey and down for a repo the policy names, and posts docketship/journeys on the head SHA', async () => {
    fluxCtl()
    const { io, calls } = fakeIo(FLUX, `journeys:\n  flux_ctl_repos:\n    - ${FLUX}\n`, { sandboxSnapshot: sandbox.sandboxSnapshot })
    expect(await runDoneCheck([FLUX, '9'], io)).toBe(0)
    expect(fluxCalls()).toEqual(['up', 'journey templates/sections', 'down'])
    expect(sandboxReads).toEqual([])
    const status = journeysStatus(calls, FLUX)
    expect(status).toContain('state=success')
    expect(status?.find((a) => a.startsWith('description='))).toContain('1 passed, 0 failed, 0 unrunnable of 1')
  })

  it('matches the repo name in any case, as GitHub reads it', async () => {
    fluxCtl()
    const { io, calls } = fakeIo(FLUX, `journeys:\n  flux_ctl_repos: [Policy-Org/Flux-App]\n`, { sandboxSnapshot: sandbox.sandboxSnapshot })
    expect(await runDoneCheck([FLUX, '9'], io)).toBe(0)
    expect(fluxCalls()).toEqual(['up', 'journey templates/sections', 'down'])
    expect(journeysStatus(calls, FLUX)).toContain('state=success')
  })

  it('runs the journey on the picker sandbox and posts no docketship/journeys status for a repo the policy does not name', async () => {
    fs.mkdirSync(path.join(dir, 'verify', 'features'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'verify', 'features', 'templates.md'), '# Templates\n\n## Journeys\n\n- sections: rows >= 1\n')
    const { io, calls } = fakeIo(FLUX, `journeys:\n  flux_ctl_repos:\n    - someone-else/other-app\n`, { sandboxSnapshot: sandbox.sandboxSnapshot })
    await runDoneCheck([FLUX, '9'], io)
    expect(sandboxReads).toEqual([dir])
    expect(fluxCalls()).toEqual([])
    expect(journeysStatus(calls, FLUX)).toBeUndefined()
  })

  it('runs the journey on the picker sandbox for a repo with no repo file', async () => {
    fs.mkdirSync(path.join(dir, 'verify', 'features'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'verify', 'features', 'templates.md'), '# Templates\n\n## Journeys\n\n- sections: rows >= 1\n')
    const { io, calls } = fakeIo(FLUX, null, { sandboxSnapshot: sandbox.sandboxSnapshot })
    await runDoneCheck([FLUX, '9'], io)
    expect(sandboxReads).toEqual([dir])
    expect(journeysStatus(calls, FLUX)).toBeUndefined()
  })
})
