// #139: `docketship doctor` fails a machine that would file or commit to a public repo without the leak guard working.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { runDoctor } from '../../src/cli/commands/doctor-cli.js'
import type { DoctorProbes } from '../../src/readiness/probes.js'
import { DOCKETSHIP_LABELS } from '../../src/core/docketship-labels.js'
import { T3_READ_SCHEMA } from '../../src/t3/read-schema.js'
import { SUPPORTED_T3 } from '../../src/t3/supported.js'
import { fakeGitHub } from '../helpers/fakes/github.js'
import { tmpDir } from '../helpers/tmp.js'

const SECRET_TERM = 'zebrafinch'

function registry(entries: Array<{ name: string; dir: string; tracker: string }>): string {
  const path = join(tmpDir('docketship-doctor-leak-'), 'projects.json')
  writeFileSync(path, JSON.stringify(entries))
  return path
}

/** Machine probes for a healthy machine with a leak denylist and a clean commit identity; a test overrides the leak piece it breaks. */
function probes(leak: NonNullable<DoctorProbes['leak']>): DoctorProbes {
  return {
    nodeVersion: '24.1.0',
    nodeRange: '>=24',
    run: async (file) => (file === 'tailscale' ? JSON.stringify({ Self: { DNSName: 'hub.example.test.' } }) : `${file} 1.0.0`),
    t3Environment: async () => ({ serverVersion: '0.1.8', orchestrationProtocolVersion: SUPPORTED_T3.protocol }),
    t3DbPath: '/home/u/.t3/userdata/statev2.sqlite',
    t3Columns: (table) => (T3_READ_SCHEMA[table] === undefined ? null : [...T3_READ_SCHEMA[table]]),
    t3Url: 'http://127.0.0.1:3773',
    hubToken: 'set',
    config: { githubApp: true, stateStore: 'sqlite', relay: false },
    leak,
  }
}

/** A `gh` whose `repos/<repo>` answers say whether each repo is private; the label list read (`--paginate`) holds every docketship label, so the #136 label check passes. */
function gh(visibility: Record<string, 'public' | 'private'>) {
  return fakeGitHub({
    run: async (args) => {
      if (args.includes('--paginate')) return DOCKETSHIP_LABELS.map((label) => label.name).join('\n')
      const repo = (args[1] ?? '').replace(/^repos\//, '')
      return args.includes('.private') ? `${visibility[repo] === 'private'}\n` : `${repo}\n`
    },
  })
}

async function doctor(entries: Array<{ name: string; dir: string; tracker: string }>, visibility: Record<string, 'public' | 'private'>, leak: NonNullable<DoctorProbes['leak']>): Promise<{ code: number; text: string }> {
  const lines: string[] = []
  const code = await runDoctor(['--registry', registry(entries)], { out: (line) => void lines.push(line), err: (line) => void lines.push(line), gh: gh(visibility), machine: probes(leak) })
  return { code, text: lines.join('\n') }
}

const publicEntry = { name: 'pub', dir: '/work/pub', tracker: 'github acme/pub' }
const privateEntry = { name: 'priv', dir: '/work/priv', tracker: 'github acme/priv' }
const visibility = { 'acme/pub': 'public', 'acme/priv': 'private' } as const

describe('docketship doctor leak checks (#139)', () => {
  it('fails the leak-denylist line, naming the fix, when the registry lists a public repo and the machine has no denylist', async () => {
    const { code, text } = await doctor([publicEntry], visibility, { denylist: undefined, gitEmail: async () => 'bot@users.noreply.github.com' })
    expect(code).toBe(1)
    expect(text).toMatch(/fail leak-denylist[^\n]*acme\/pub[^\n]*fix: [^\n]*leak-denylist\.txt/)
  })

  it('passes the leak-denylist line when the denylist exists, and skips it when the registry lists only private repos', async () => {
    const withList = await doctor([publicEntry], visibility, { denylist: [SECRET_TERM], gitEmail: async () => 'bot@users.noreply.github.com' })
    expect(withList.code).toBe(0)
    expect(withList.text).toContain('ok leak-denylist')

    const privateOnly = await doctor([privateEntry], visibility, { denylist: undefined, gitEmail: async () => undefined })
    expect(privateOnly.code).toBe(0)
    expect(privateOnly.text).toContain('skip leak-denylist')
  })

  it('fails the leak-identity line for a checkout whose git email holds a denylist term, names the repo-local bot identity fix, and prints neither the term nor the email', async () => {
    const email = `dev@${SECRET_TERM}.example`
    const { code, text } = await doctor([publicEntry], visibility, { denylist: [SECRET_TERM], gitEmail: async () => email })
    expect(code).toBe(1)
    expect(text).toMatch(/fail leak-identity pub[^\n]*fix: [^\n]*config user\.email/)
    expect(text).toContain('repo-local')
    expect(text).not.toContain(SECRET_TERM)
    expect(text).not.toContain(email)
  })

  it('passes the leak-identity line for a GitHub noreply address, which the guard exempts, and for a clean address', async () => {
    const noreply = await doctor([publicEntry], visibility, { denylist: [SECRET_TERM], gitEmail: async () => `1+${SECRET_TERM}@users.noreply.github.com` })
    expect(noreply.code).toBe(0)
    expect(noreply.text).toContain('ok leak-identity pub')

    const clean = await doctor([publicEntry], visibility, { denylist: [SECRET_TERM], gitEmail: async () => 'dev@example.com' })
    expect(clean.code).toBe(0)
  })

  it('runs no leak check and no visibility lookup when the doctor gets no leak probes', async () => {
    const lines: string[] = []
    const calls: Array<readonly string[]> = []
    const spy = fakeGitHub({
      run: async (args) => {
        calls.push(args)
        if (args.includes('--paginate')) return DOCKETSHIP_LABELS.map((label) => label.name).join('\n')
        return 'acme/pub\n'
      },
    })
    const machine = { ...probes({ denylist: undefined, gitEmail: async () => undefined }), leak: undefined }
    const code = await runDoctor(['--registry', registry([publicEntry])], { out: (line) => void lines.push(line), err: (line) => void lines.push(line), gh: spy, machine })
    expect(code).toBe(0)
    expect(lines.join('\n')).not.toContain('leak-')
    expect(calls.some((args) => args.includes('.private'))).toBe(false)
  })
})
