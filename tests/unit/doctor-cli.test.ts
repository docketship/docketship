// #1119: `docketship doctor` checks a tracker with the same repo argument the reader uses (so `ghPort` picks
// the App token) and follows GitHub's transfer redirect.
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { runDoctor } from '../../src/cli/commands/doctor-cli.js'
import { DOCKETSHIP_LABELS, labelNamed } from '../../src/core/docketship-labels.js'
import { READINESS_IDS } from '../../src/readiness/checks.js'
import { fakeGitHub, type GitHubScript } from '../helpers/fakes/github.js'
import { tmpDir } from '../helpers/tmp.js'

/** A config path that does not exist, so a run reads none of this machine's `~/.config/docketship/config.json` (its `repoAliases` would make doctor read the aliased repos). */
const NO_CONFIG = join(tmpDir('docketship-doctor-noconfig-'), 'no-such-config.json')

function fixture(tracker: string): string {
  const dir = tmpDir('docketship-doctor-')
  const path = join(dir, 'projects.json')
  writeFileSync(path, JSON.stringify([{ name: 'docketship', dir: '/work/docketship', tracker }], null, 2))
  return path
}

/** A repo that holds every listed label unless `held` says otherwise: the label list read (`gh api --paginate .../labels`) answers `held`, every other call goes to `run`. */
function io(run: NonNullable<GitHubScript['run']>, held: readonly string[] = DOCKETSHIP_LABELS.map((label) => label.name)) {
  const lines: string[] = []
  const script: NonNullable<GitHubScript['run']> = (args, opts) => (args.includes('--paginate') ? held.join('\n') : run(args, opts))
  return { lines, io: { out: (line: string) => void lines.push(line), err: (line: string) => void lines.push(line), gh: fakeGitHub({ run: script }) } }
}

describe('docketship doctor (#1119)', () => {
  it('reports a transferred tracker, names the repo to the runner (the App token path), and rewrites it with --write', async () => {
    const path = fixture('github old/name')
    const seen: Array<string | undefined> = []
    const run: NonNullable<GitHubScript['run']> = async (_args, opts) => {
      seen.push(opts?.repo)
      return 'new/name\n'
    }
    const { lines, io: doctorIo } = io(run)

    expect(await runDoctor(['--registry', path, '--config', NO_CONFIG], doctorIo)).toBe(1)
    expect(lines.join('\n')).toContain('stale old/name -> new/name')
    expect(seen).toEqual(['old/name'])
    expect(JSON.parse(readFileSync(path, 'utf8'))[0].tracker).toBe('github old/name')

    lines.length = 0
    expect(await runDoctor(['--registry', path, '--config', NO_CONFIG, '--write'], doctorIo)).toBe(0)
    expect(lines.join('\n')).toContain('wrote 1 tracker')
    expect(JSON.parse(readFileSync(path, 'utf8'))[0].tracker).toBe('github new/name')
  })

  it('exits 0 when every tracker names its canonical repo', async () => {
    const path = fixture('github acme/app')
    const { lines, io: doctorIo } = io(async () => 'acme/app\n')

    expect(await runDoctor(['--registry', path, '--config', NO_CONFIG], doctorIo)).toBe(0)
    expect(lines).toEqual(['ok acme/app', 'run docketship health for live checks'])
  })

  it('reports a tracker the reader cannot resolve and does not rewrite it', async () => {
    const path = fixture('github gone/repo')
    const { lines, io: doctorIo } = io(async () => {
      throw new Error("gh: Could not resolve to a Repository with the name 'gone/repo'.")
    })

    expect(await runDoctor(['--registry', path, '--config', NO_CONFIG, '--write'], doctorIo)).toBe(1)
    expect(lines.join('\n')).toContain('unreadable gone/repo: gh: Could not resolve')
    expect(JSON.parse(readFileSync(path, 'utf8'))[0].tracker).toBe('github gone/repo')
  })
})

describe('docketship doctor: the docketship labels (docketship#136)', () => {
  const heldBut = (...absent: string[]): string[] => DOCKETSHIP_LABELS.map((label) => label.name).filter((name) => !absent.includes(name))

  it('fails for a repo missing on-hold, naming the label', async () => {
    const path = fixture('github acme/app')
    const { lines, io: doctorIo } = io(async () => 'acme/app\n', heldBut('on-hold'))
    expect(await runDoctor(['--registry', path], doctorIo)).toBe(1)
    expect(lines.join('\n')).toContain('missing-labels acme/app: on-hold')
    expect(lines.join('\n')).toContain('rerun with --write to create them')
    expect(doctorIo.gh.runs.filter((run) => run.includes('POST'))).toEqual([])
  })

  it('creates the missing label with the list colour and description under --write, and exits 0', async () => {
    const path = fixture('github acme/app')
    const { lines, io: doctorIo } = io(async () => 'acme/app\n', heldBut('on-hold', 'approved'))
    expect(await runDoctor(['--registry', path, '--write'], doctorIo)).toBe(0)
    const create = (name: string): string[] => ['api', 'repos/acme/app/labels', '-X', 'POST', '-f', `name=${name}`, '-f', `color=${labelNamed(name)!.color}`, '-f', `description=${labelNamed(name)!.description}`]
    expect(doctorIo.gh.runs.filter((run) => run.includes('POST'))).toEqual([create('approved'), create('on-hold')])
    expect(lines.join('\n')).toContain('created labels on acme/app: approved, on-hold')
  })

  it('exits 1 when a create fails, and names the error', async () => {
    const path = fixture('github acme/app')
    const { lines, io: doctorIo } = io(async (args) => {
      if (args.includes('POST')) throw new Error('gh: Resource not accessible by integration (HTTP 403)')
      return 'acme/app\n'
    }, heldBut('on-hold'))
    expect(await runDoctor(['--registry', path, '--write'], doctorIo)).toBe(1)
    expect(lines.join('\n')).toContain('Resource not accessible by integration')
  })

  it('reads the labels of no repo that is stale or unreadable', async () => {
    const path = fixture('github old/name')
    const { io: doctorIo } = io(async () => 'new/name\n', heldBut('on-hold'))
    await runDoctor(['--registry', path], doctorIo)
    expect(doctorIo.gh.runs.filter((run) => run.includes('--paginate'))).toEqual([])
  })
})

describe('docketship doctor with no relay (#3291)', () => {
  it('prints the 15-minute notice when the config has no relay key, and none when it has one', async () => {
    const path = fixture('github acme/app')
    const configDir = tmpDir('docketship-doctor-config-')
    const base = { t3Url: 'http://127.0.0.1:3773', registryPath: path, default: { modelSelection: { instanceId: 'claudeAgent', model: 'claude-sonnet-5' }, runtimeMode: 'approval-required', interactionMode: 'default' } }
    const bare = join(configDir, 'bare.json')
    const relayed = join(configDir, 'relayed.json')
    writeFileSync(bare, JSON.stringify(base))
    writeFileSync(relayed, JSON.stringify({ ...base, relay: { url: 'https://relay.example', clientId: 'Iv1.mine' } }))

    const without = io(async () => 'acme/app\n')
    expect(await runDoctor(['--config', bare], without.io)).toBe(0)
    expect(without.lines).toContain('GitHub updates every 15 minutes; a relay makes them instant (docs/relay.md)')

    const withRelay = io(async () => 'acme/app\n')
    expect(await runDoctor(['--config', relayed], withRelay.io)).toBe(0)
    expect(withRelay.lines.join('\n')).not.toContain('15 minutes')
  })
})

describe('docketship doctor: the workspace ceiling (docketship#4088)', () => {
  function ceilingFixture(registry: unknown[], ceiling: unknown): string[] {
    const dir = tmpDir('docketship-doctor-ceiling-')
    const registryPath = join(dir, 'projects.json')
    writeFileSync(registryPath, JSON.stringify(registry))
    const defaultConfigPath = join(dir, 'default-config.json')
    writeFileSync(defaultConfigPath, JSON.stringify({ ceiling }))
    const configPath = join(dir, 'config.json')
    writeFileSync(configPath, JSON.stringify({ t3Url: 'http://127.0.0.1:3773', registryPath, defaultConfigPath, localConfigPath: join(dir, 'local.json'), default: { modelSelection: { instanceId: 'claudeAgent', model: 'm' }, runtimeMode: 'full-access', interactionMode: 'default' } }))
    return ['--config', configPath]
  }
  const serveFile = (yamlByRepo: Record<string, string>): NonNullable<GitHubScript['run']> => async (args, opts) => {
    if (args.some((arg) => arg.includes('/contents/'))) {
      const yaml = yamlByRepo[opts?.repo ?? '']
      if (yaml === undefined) throw Object.assign(new Error('gh: Not Found (HTTP 404)'), { stdout: 'HTTP/2.0 404 Not Found\r\n\r\n{"message":"Not Found"}' })
      return `HTTP/2.0 200 OK\r\nEtag: "v1"\r\n\r\n${yaml}`
    }
    return `${opts?.repo}\n`
  }

  it('lists each repo whose declared auto_merge or risk exceeds the ceiling, with the declared and the capped value, and leaves the exit code alone', async () => {
    const args = ceilingFixture(
      [
        { name: 'a', dir: '/work/a', tracker: 'github acme/a', auto_merge: true },
        { name: 'b', dir: '/work/b', tracker: 'github acme/b' },
        { name: 'c', dir: '/work/c', tracker: 'github acme/c', risk: 'some' },
      ],
      { auto_merge: false, risk: 'some' },
    )
    const { lines, io: doctorIo } = io(serveFile({ 'acme/b': 'risk: low\n' }))
    expect(await runDoctor(args, doctorIo)).toBe(0)
    const text = lines.join('\n')
    expect(text).toContain('exceeds-ceiling acme/a: auto_merge true, ceiling false (repo-override)')
    expect(text).toContain('exceeds-ceiling acme/b: risk low, ceiling some (repo-file)')
    expect(text).not.toContain('exceeds-ceiling acme/c')
  })

  it('reads no repo file and prints no exceeds-ceiling line when the default config has no ceiling', async () => {
    const args = ceilingFixture([{ name: 'a', dir: '/work/a', tracker: 'github acme/a', auto_merge: true }], undefined)
    const { lines, io: doctorIo } = io(serveFile({}))
    expect(await runDoctor(args, doctorIo)).toBe(0)
    expect(lines.join('\n')).not.toContain('exceeds-ceiling')
    expect(doctorIo.gh.runs.filter((run) => run.some((arg) => arg.includes('/contents/')))).toEqual([])
  })
})


describe('docketship doctor names the health command (docketship#5125)', () => {
  it('prints `run docketship health for live checks` as its last line, after the registry checks and the relay notice', async () => {
    const path = fixture('github acme/app')
    const { lines, io: doctorIo } = io(async () => 'acme/app\n')
    expect(await runDoctor(['--registry', path, '--config', NO_CONFIG], doctorIo)).toBe(0)
    expect(lines.at(-1)).toBe('run docketship health for live checks')
  })

  it('prints it last when a check failed, too', async () => {
    const path = fixture('github gone/repo')
    const { lines, io: doctorIo } = io(async () => {
      throw new Error('gh: Could not resolve')
    })
    expect(await runDoctor(['--registry', path, '--config', NO_CONFIG], doctorIo)).toBe(1)
    expect(lines.at(-1)).toBe('run docketship health for live checks')
  })
})

describe('docketship doctor --json (docketship#133)', () => {
  const NODE_OK = { nodeVersion: '24.1.0', nodeRange: '>=24' }

  function json(lines: string[]): { checkedAt: string; results: Record<string, { status: string; summary: string; fix: string | null }> } {
    return JSON.parse(lines.join('\n')) as ReturnType<typeof json>
  }

  it('prints only results keyed by every id in READINESS_IDS, with the checks it has no probes for read as n/a', async () => {
    const path = fixture('github acme/app')
    const { lines, io: doctorIo } = io(async () => 'acme/app\n')
    expect(await runDoctor(['--registry', path, '--json'], doctorIo)).toBe(0)
    const body = json(lines)
    expect(Object.keys(body.results)).toEqual([...READINESS_IDS])
    expect(body.results.registry).toMatchObject({ status: 'ok' })
    expect(body.results.store).toMatchObject({ status: 'n/a' })
    expect(typeof body.checkedAt).toBe('string')
  })

  it('names a failed check with its fix and exits 1', async () => {
    const path = fixture('github gone/repo')
    const { lines, io: doctorIo } = io(async () => {
      throw new Error('gh: Could not resolve')
    })
    expect(await runDoctor(['--registry', path, '--json'], doctorIo)).toBe(1)
    const registry = json(lines).results.registry
    expect(registry?.status).toBe('fail')
    expect(registry?.summary).toContain('1 unreadable')
    expect(registry?.fix).toContain('read access')
  })

  it('carries the machine checks when the machine probes are passed', async () => {
    const path = fixture('github acme/app')
    const { lines, io: doctorIo } = io(async () => 'acme/app\n')
    const machine = { ...NODE_OK, run: async () => { throw new Error('not found') }, t3Environment: async () => { throw new Error('down') }, t3DbPath: '/x', t3Columns: () => null, hubToken: 'unset' as const }
    expect(await runDoctor(['--registry', path, '--json'], { ...doctorIo, machine })).toBe(1)
    const body = json(lines)
    expect(body.results.node?.status).toBe('ok')
    expect(body.results.gh?.status).toBe('fail')
    expect(body.results.gh?.fix).toContain('gh auth login')
  })

  it('rejects --json with --offline', async () => {
    const { lines, io: doctorIo } = io(async () => '')
    expect(await runDoctor(['--offline', '--json'], doctorIo)).toBe(1)
    expect(lines.join('\n')).toContain('usage: docketship doctor')
  })
})
