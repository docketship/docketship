import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runAuditDaily } from '../../src/cli/commands/audit-daily-cli.js'
import { readRowLog } from '../../src/audit/row-log-source.js'
import type { AuditData } from '../../src/audit/measures.js'
import type { AuditWindow } from '../../src/audit/types.js'
import { parseArgs } from '../../src/cli.js'
import { DEFAULT_REPO_POLICY } from '../../src/core/model.js'
import { ports, RunError } from '../../src/ports/index.js'
import { installPorts } from '../helpers/install-ports.js'
import type { Ports, RunOptions } from '../../src/ports/types.js'
import type { RegistryProject } from '../../src/config/registry.js'
import { realTmpDir } from '../helpers/tmp.js'

// docketship#854: `docketship audit-daily` audits every registered repo with a GitHub tracker for the previous UTC day
// and posts one table per repo as a single comment on the digest issue.

const NOW = new Date('2026-10-26T09:00:00Z')
const registry: RegistryProject[] = [
  { name: 'alpha', dir: '/x/alpha', tracker: 'github acme/alpha' },
  { name: 'beta', dir: '/x/beta', tracker: 'github acme/beta' },
  { name: 'gamma', dir: '/x/gamma' },
]
const empty: AuditData = { threads: [], ledger: [], prs: [], issues: [], policy: DEFAULT_REPO_POLICY }

/** Eleven ledger failures of one rule on one subject inside the window put the ledger measure past its target of 0. */
const overData = (): AuditData => ({
  ...empty,
  ledger: Array.from({ length: 11 }, () => ({ rule: 'merge-gate', subject: 'acme/beta#5', at: '2026-10-25T10:00:00.000Z' })),
})

function harness(over: Partial<Parameters<typeof runAuditDaily>[1]> = {}) {
  const out: string[] = []
  const err: string[] = []
  const posted: Array<{ digest: string; body: string }> = []
  const windows: Array<[string, AuditWindow]> = []
  const io = {
    out: (t: string) => out.push(t),
    err: (t: string) => err.push(t),
    now: NOW,
    registry,
    load: async (repo: string, window: AuditWindow) => { windows.push([repo, window]); return empty },
    // #1031: never read the live T3 or picker databases from a test.
    threads: () => ({ verdicts: [], ok: true, counts: { working: 0, 'waiting-on-person': 0, 'typed-wait': 0, tidy: 0, hand: 0, unknown: 0, inconsistent: 0, silent: 0 } }),
    post: async (digest: string, body: string) => { posted.push({ digest, body }); return 'https://github.com/o/r/issues/1#issuecomment-9' },
    // #4725: never read the machine's config for a denylist peer from a test that is not about it.
    denylistPeer: (_configPath: string): string | undefined => undefined,
    ...over,
  }
  return { out, err, posted, windows, io }
}

describe('docketship audit-daily', () => {
  // docketship#3881: a hub that does not answer posts one line and exits 0, so the digest issue shows the gap and the job does not fail.
  it('posts a one-line "hub unreachable since" digest and exits 0 when the hub does not answer', async () => {
    const { posted, io, windows } = harness({
      hub: { url: 'http://hub.test', token: 'tok' },
      fetch: (async () => { throw new Error('ECONNREFUSED') }) as unknown as typeof globalThis.fetch,
    })
    expect(await runAuditDaily(['--digest', 'o/r#7'], io)).toBe(0)
    expect(posted).toEqual([{ digest: 'o/r#7', body: 'hub unreachable since 2026-10-26T09:00:00.000Z' }])
    expect(windows).toEqual([])
  })

  it('prints the same line on --dry-run and exits 0', async () => {
    const { out, io } = harness({ hub: { url: 'http://hub.test', token: 'tok' }, fetch: (async () => { throw new Error('ECONNREFUSED') }) as unknown as typeof globalThis.fetch })
    expect(await runAuditDaily(['--dry-run'], io)).toBe(0)
    expect(out.join('')).toBe('hub unreachable since 2026-10-26T09:00:00.000Z\n')
  })

  it('audits as usual when the hub answers', async () => {
    const { posted, io } = harness({ hub: { url: 'http://hub.test', token: 'tok' }, fetch: (async () => new Response('{}', { status: 200 })) as typeof globalThis.fetch })
    expect(await runAuditDaily(['--digest', 'o/r#7'], io)).toBe(0)
    expect(posted[0]!.body).toContain('acme/alpha')
  })

  // docketship#4187: on 2026-11-25 the open-threads report's hub read aborted on its timeout, the rejection escaped, and stderr held only
  // "The operation was aborted due to timeout": no step name, and no digest on #900.
  it('names the open-threads step in its error line when that step aborts on its timeout, and still posts the digest', async () => {
    const timeout = new DOMException('The operation was aborted due to timeout', 'TimeoutError')
    const { err, posted, io } = harness({ threads: () => Promise.reject(timeout) })
    expect(await runAuditDaily(['--digest', 'o/r#7'], io)).toBe(1)
    expect(err.join('')).toContain('audit-daily: open threads: The operation was aborted due to timeout\n')
    expect(posted).toHaveLength(1)
    expect(posted[0]!.body).toContain('acme/alpha')
    expect(posted[0]!.body).toContain('open threads: failed: The operation was aborted due to timeout')
  })

  // docketship#4188: the hub sends the headers of its row-log answer at once and the body 8.2 s later (Macbook, 2026-11-25). The open-threads
  // report reads that answer through `hubGet`; the digest posts with its `## Open threads` section and the run exits 0.
  describe('a hub that finishes its row-log body after 5 s', () => {
    afterEach(() => { vi.useRealTimers() })

    it('posts the digest with its open-threads section and exits 0', async () => {
      vi.useFakeTimers()
      const hub = { url: 'http://hub.test', token: 'tok' }
      const slowRowLog = (async (url: unknown, init?: RequestInit) => {
        if (String(url).endsWith('/api/system')) return new Response('{}', { status: 200 })
        const body = new ReadableStream({
          start(controller) {
            const timer = setTimeout(() => { controller.enqueue(new TextEncoder().encode('{"entries":[]}')); controller.close() }, 8200)
            init?.signal?.addEventListener('abort', () => { clearTimeout(timer); controller.error(init.signal!.reason) })
          },
        })
        return new Response(body, { status: 200 })
      }) as typeof fetch
      const { err, posted, io } = harness({
        hub,
        fetch: slowRowLog,
        threads: async () => {
          await readRowLog('/none/picker.db', { layers: ['core'] }, { hub, fetch: slowRowLog })
          return { verdicts: [], ok: true, counts: { working: 1, 'waiting-on-person': 0, 'typed-wait': 0, tidy: 0, hand: 0, unknown: 0, inconsistent: 0, silent: 0 } }
        },
      })
      const run = runAuditDaily(['--digest', 'o/r#7'], io)
      await vi.advanceTimersByTimeAsync(9000)
      expect(await run).toBe(0)
      expect(err.join('')).toBe('')
      expect(posted).toHaveLength(1)
      expect(posted[0]!.body).toContain('## Open threads')
    })
  })

  it('parses `audit-daily` as a command', () => {
    expect(parseArgs(['audit-daily', '--dry-run'])).toEqual({ command: 'audit-daily', args: ['--dry-run'] })
  })

  it('adds a silent count and lists a silent thread in the digest (#1307)', async () => {
    const { posted, io } = harness({
      threads: () => ({
        ok: false,
        counts: { working: 0, 'waiting-on-person': 1, 'typed-wait': 0, tidy: 0, hand: 0, unknown: 0, inconsistent: 0, silent: 1 },
        verdicts: [{ threadId: 't1', title: 'quiet', subject: 'story:o/r#1', row: null, klass: 'waiting-on-person', detail: 'James: apply it', silent: true }],
      }),
    })
    expect(await runAuditDaily(['--digest', 'o/r#7'], io)).toBe(0)
    const body = posted[0]!.body
    expect(body).toContain('1 waiting-on-person, 1 silent')
    expect(body).toContain('outside the invariant (1):')
    expect(body).toContain('- waiting-on-person (silent) story:o/r#1')
  })

  it('adds the open-thread counts and the threads outside the invariant to the digest (#1015, #1031)', async () => {
    const { posted, io } = harness({
      threads: () => ({
        ok: false,
        counts: { working: 1, 'waiting-on-person': 2, 'typed-wait': 0, tidy: 0, hand: 1, unknown: 0, inconsistent: 1, silent: 0 },
        verdicts: [
          { threadId: 't1', title: 'ok', subject: 'story:o/r#1', row: null, klass: 'waiting-on-person', detail: 'James: apply it', silent: false },
          { threadId: 't2', title: 'hand one', subject: null, row: null, klass: 'hand', detail: 'no launch record', silent: false },
          { threadId: 't3', title: 'stuck', subject: 'story:o/r#3', row: null, klass: 'inconsistent', detail: 'the row reads running but the newest run is completed', silent: false },
        ],
      }),
    })
    expect(await runAuditDaily(['--digest', 'o/r#7'], io)).toBe(0)
    const body = posted[0]!.body
    expect(body).toContain('## Open threads')
    expect(body).toContain('1 working, 2 waiting-on-person, 1 hand, 1 inconsistent')
    expect(body).toContain('outside the invariant (2):')
    expect(body).toContain('- hand (hand) t2 — no launch record')
    expect(body).toContain('- inconsistent story:o/r#3 — the row reads running')
    expect(body).not.toContain('story:o/r#1')
  })

  it('posts once: one table per tracked repo and a skipped line for the repo with no GitHub tracker', async () => {
    const { posted, io } = harness()
    const code = await runAuditDaily(['--digest', 'o/r#7'], io)
    expect(code).toBe(0)
    expect(posted).toHaveLength(1)
    expect(posted[0]!.digest).toBe('o/r#7')
    const body = posted[0]!.body
    expect(body).toContain('acme/alpha  2026-10-25 to 2026-10-26')
    expect(body).toContain('acme/beta  2026-10-25 to 2026-10-26')
    expect(body).toContain('skipped: gamma (no GitHub tracker)')
    expect(body.match(/ to 2026-10-26/g)).toHaveLength(2)
  })

  it('loads each repo for the previous UTC day', async () => {
    const { windows, io } = harness()
    await runAuditDaily(['--digest', 'o/r#7'], io)
    expect(windows).toEqual([
      ['acme/alpha', { since: '2026-10-25T00:00:00.000Z', until: '2026-10-26T00:00:00.000Z' }],
      ['acme/beta', { since: '2026-10-25T00:00:00.000Z', until: '2026-10-26T00:00:00.000Z' }],
    ])
  })

  it('still posts every other repo when one loader throws, and exits 1', async () => {
    const { posted, io } = harness({
      load: async (repo: string) => {
        if (repo === 'acme/alpha') throw new Error('gh: HTTP 502\nsecond line')
        return empty
      },
    })
    const code = await runAuditDaily(['--digest', 'o/r#7'], io)
    expect(code).toBe(1)
    expect(posted).toHaveLength(1)
    const body = posted[0]!.body
    expect(body).toContain('acme/alpha: audit failed: gh: HTTP 502')
    expect(body).not.toContain('second line')
    expect(body).toContain('acme/beta  2026-10-25 to 2026-10-26')
  })

  it('opens with `0 measures over target` when nothing is over', async () => {
    const { posted, io } = harness()
    await runAuditDaily(['--digest', 'o/r#7'], io)
    expect(posted[0]!.body.split('\n')[0]).toBe('0 measures over target')
    expect(posted[0]!.body).not.toMatch(/ over$/m)
  })

  it('names each over-target measure on the first line and marks its row `over`', async () => {
    const { posted, io } = harness({ load: async (repo: string) => (repo === 'acme/beta' ? overData() : empty) })
    await runAuditDaily(['--digest', 'o/r#7'], io)
    const lines = posted[0]!.body.split('\n')
    expect(lines[0]).toBe('1 measures over target: acme/beta ledger-failures')
    const overRows = lines.filter((line) => line.endsWith(' over'))
    expect(overRows).toHaveLength(1)
    expect(overRows[0]).toMatch(/^ledger rules with more than 10 failures for one subject\s+1 \(.*\)\s+0\s+over$/)
  })

  it('--dry-run prints the body to stdout and posts nothing', async () => {
    const { out, posted, io } = harness()
    const code = await runAuditDaily(['--dry-run'], io)
    expect(code).toBe(0)
    expect(posted).toEqual([])
    expect(out.join('')).toContain('acme/alpha  2026-10-25 to 2026-10-26')
  })

  it('prints the new comment URL on the last line after posting', async () => {
    const { out, io } = harness()
    await runAuditDaily(['--digest', 'o/r#7'], io)
    expect(out.join('').trimEnd().split('\n').at(-1)).toBe('https://github.com/o/r/issues/1#issuecomment-9')
  })

  it('exits 1 with usage when neither --digest nor --dry-run is given, or --digest is malformed', async () => {
    for (const argv of [[], ['--digest', 'nonsense']]) {
      const { err, posted, io } = harness()
      expect(await runAuditDaily(argv, io)).toBe(1)
      expect(err.join('')).toContain('usage: docketship audit-daily')
      expect(posted).toEqual([])
    }
  })

  it('exits 1 and posts nothing to the digest when the post itself fails', async () => {
    const { err, io } = harness({ post: async () => { throw new Error('gh: HTTP 404') } })
    expect(await runAuditDaily(['--digest', 'o/r#7'], io)).toBe(1)
    expect(err.join('')).toContain('audit-daily: post digest: gh: HTTP 404\n')
  })

  // docketship#4187: a repo whose load aborts on its timeout names that repo on stderr, not only in the digest notes.
  it('names the repo on stderr when its load aborts on its timeout', async () => {
    const timeout = new DOMException('The operation was aborted due to timeout', 'TimeoutError')
    const { err, posted, io } = harness({ load: async (repo: string) => (repo === 'acme/beta' ? Promise.reject(timeout) : empty) })
    expect(await runAuditDaily(['--digest', 'o/r#7'], io)).toBe(1)
    expect(err.join('')).toContain('audit-daily: acme/beta: The operation was aborted due to timeout\n')
    expect(posted[0]!.body).toContain('acme/beta: audit failed: The operation was aborted due to timeout')
  })
})

// #4725: each Mac keeps its own owner denylist. With `leakDenylistPeer` in the config, the daily audit reads the other Mac's list over ssh
// and reports whether the two copies hold the same terms. No line it writes holds a term.
describe('docketship audit-daily, leak denylists', () => {
  const LOCAL = ['alpha-term', 'bravo-term', 'charlie-term']
  const SSH_ARGS = ['-o', 'BatchMode=yes', 'peer-mac', 'cat', '~/.config/docketship/leak-denylist.txt']
  /** The digest #4723 defines: sha256 over the distinct lower-cased terms, sorted, joined by newlines. */
  const sha = (terms: string[]): string => createHash('sha256').update([...terms].sort().join('\n')).digest('hex')

  let base: Ports
  beforeEach(() => { base = { ...ports() } })
  afterEach(() => { installPorts(base) })

  function setup(opts: { ssh: () => string; peer?: string | null; localList?: string | null }) {
    const home = realTmpDir('audit-daily-denylist-')
    const dir = join(home, '.config', 'docketship')
    mkdirSync(dir, { recursive: true })
    if (opts.localList !== null) writeFileSync(join(dir, 'leak-denylist.txt'), opts.localList ?? `# owner\n${LOCAL.join('\n')}\n`)
    const configPath = join(home, 'config.json')
    const peer = opts.peer === undefined ? 'peer-mac' : opts.peer
    writeFileSync(configPath, JSON.stringify({
      t3Url: 'http://127.0.0.1:1',
      default: { modelSelection: { instanceId: 'a', model: 'm' }, runtimeMode: 'full-access', interactionMode: 'default' },
      ...(peer === null ? {} : { leakDenylistPeer: peer }),
    }))
    const calls: Array<{ file: string; args: string[]; opts: RunOptions | undefined }> = []
    installPorts({
      ...base,
      env: {
        ...base.env,
        home: () => home,
        run: async (file, args, runOpts) => {
          calls.push({ file, args: [...args], opts: runOpts })
          return { stdout: opts.ssh(), stderr: '' }
        },
      },
    })
    const h = harness({ denylistPeer: undefined })
    const run = () => runAuditDaily(['--digest', 'o/r#7', '--config', configPath], h.io)
    return { ...h, run, calls }
  }

  const noTerm = (text: string, terms: string[]): void => {
    for (const term of terms) expect(text.toLowerCase()).not.toContain(term)
  }

  it('reports a finding with both sha256 values and no term when the peer list differs by one term', async () => {
    const t = setup({ ssh: () => `${[...LOCAL, 'delta-term'].join('\n')}\n` })
    expect(await t.run()).toBe(0)
    expect(t.calls.map((c) => [c.file, c.args])).toEqual([['ssh', SSH_ARGS]])
    expect(t.calls[0]!.opts?.timeoutMs).toBeGreaterThan(0)
    const body = t.posted[0]!.body
    expect(body).toContain('## Leak denylists')
    expect(body).toContain(`split: this Mac sha256 ${sha(LOCAL)}, peer-mac sha256 ${sha([...LOCAL, 'delta-term'])}`)
    noTerm(`${body}${t.out.join('')}${t.err.join('')}`, [...LOCAL, 'delta-term'])
  })

  it('names the peer host and the exit code when ssh exits non-zero, and leaves the exit code at 0', async () => {
    const t = setup({ ssh: () => { throw new RunError('Command failed: ssh\nalpha-term', { code: 255, stderr: 'alpha-term', stdout: 'bravo-term' }) } })
    expect(await t.run()).toBe(0)
    const body = t.posted[0]!.body
    expect(body).toContain('not compared: ssh to peer-mac exited 255')
    noTerm(`${body}${t.out.join('')}${t.err.join('')}`, LOCAL)
  })

  it('leaves the exit code at 1 when ssh fails on a run that already failed', async () => {
    const t = setup({ ssh: () => { throw new RunError('Command failed: ssh', { code: 255 }) } })
    t.io.load = async () => { throw new Error('gh: HTTP 502') }
    expect(await t.run()).toBe(1)
    expect(t.posted[0]!.body).toContain('not compared: ssh to peer-mac exited 255')
  })

  it('names the peer host when ssh runs past its time limit', async () => {
    const t = setup({ ssh: () => { throw new RunError('timed out', { killed: true }) } })
    expect(await t.run()).toBe(0)
    expect(t.posted[0]!.body).toContain('not compared: ssh to peer-mac timed out')
  })

  it('reports a match with the shared sha256 when the lists differ only in order and case', async () => {
    const t = setup({ ssh: () => 'CHARLIE-TERM\n  Alpha-Term\n\nbravo-term\nalpha-term\n' })
    expect(await t.run()).toBe(0)
    expect(t.posted[0]!.body).toContain(`match: this Mac and peer-mac sha256 ${sha(LOCAL)}`)
  })

  it('reports that nothing was compared when this Mac has no list file', async () => {
    const t = setup({ ssh: () => 'alpha-term\n', localList: null })
    expect(await t.run()).toBe(0)
    expect(t.posted[0]!.body).toContain("not compared: this Mac's ~/.config/docketship/leak-denylist.txt cannot be read")
  })

  it('withholds a peer host name that holds a term from either list', async () => {
    for (const ssh of [() => 'zulu-term\n', (): string => { throw new RunError('x', { code: 255 }) }]) {
      const t = setup({ ssh, peer: 'secretbox.example.com', localList: 'secretbox\n' })
      expect(await t.run()).toBe(0)
      expect(t.posted[0]!.body).toContain('## Leak denylists')
      expect(t.posted[0]!.body).toContain('(peer host name withheld: it holds a denylist term)')
      noTerm(t.posted[0]!.body, ['secretbox', 'zulu-term'])
    }
  })

  it('runs no comparison and no ssh when the config sets no peer', async () => {
    const t = setup({ ssh: () => 'alpha-term\n', peer: null })
    expect(await t.run()).toBe(0)
    expect(t.calls).toEqual([])
    expect(t.posted[0]!.body).not.toContain('## Leak denylists')
  })

  it('reports a peer value that ssh would read as an option, runs no ssh, and keeps the exit code', async () => {
    const t = setup({ ssh: () => 'alpha-term\n', peer: '-oProxyCommand=true' })
    expect(await t.run()).toBe(0)
    expect(t.calls).toEqual([])
    expect(t.posted[0]!.body).toContain('not compared: the config cannot be read')
  })
})

describe('launchd/install-audit-daily.sh', () => {
  const repoRoot = resolve(import.meta.dirname, '../..')
  const installer = join(repoRoot, 'launchd/install-audit-daily.sh')
  const label = 'com.docketship.audit-daily'

  function render(args: string[] = ['acme/ops#12']): { dest: string; plist: string; stdout: string } {
    const home = realTmpDir('install-audit-daily-')
    const stdout = execFileSync('bash', [installer, ...args], { encoding: 'utf8', env: { ...process.env, HOME: home } })
    const dest = join(home, 'Library/LaunchAgents', `${label}.plist`)
    return { dest, plist: readFileSync(dest, 'utf8'), stdout }
  }

  it('writes a LaunchAgent that runs `audit-daily --digest` from the picker-live worktree, once a day', () => {
    const { plist } = render()
    expect(/<key>Label<\/key>\s*<string>(.*?)<\/string>/.exec(plist)?.[1]).toBe(label)
    const array = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(plist)?.[1] ?? ''
    const args = [...array.matchAll(/<string>(.*?)<\/string>/g)].map((m) => m[1] ?? '')
    expect(args[1]?.endsWith('/.worktrees/picker-live/dist/cli.js')).toBe(true)
    expect(args.slice(2, 4)).toEqual(['audit-daily', '--digest'])
    expect(args[4]).toMatch(/^[\w.-]+\/[\w.-]+#\d+$/)
    expect(plist).toMatch(/<key>StartCalendarInterval<\/key>/)
    expect(plist).not.toMatch(/<key>RunAtLoad<\/key>\s*<true\/>/)
    expect(plist).not.toMatch(/__[A-Z_]+__/)
  })

  it('takes the digest issue as an argument', () => {
    const { plist } = render(['acme/ops#12'])
    expect(plist).toContain('<string>acme/ops#12</string>')
  })

  // #2348: the digest issue had a default in a repo one person owns, so a new user's audit would have posted there.
  it('has no default digest issue: without an argument it prints usage, exits 2 and writes no plist', () => {
    const home = realTmpDir('install-audit-daily-none-')
    const result = spawnSync('bash', [installer], { encoding: 'utf8', env: { ...process.env, HOME: home } })
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('usage: launchd/install-audit-daily.sh <owner/repo#N>')
    expect(existsSync(join(home, 'Library/LaunchAgents', `${label}.plist`))).toBe(false)
  })

  it('never loads the job, and the plist passes plutil -lint', () => {
    const { dest, stdout } = render()
    expect(stdout).toContain('This script did not load the job')
    expect(stdout).toContain(`launchctl bootstrap gui/$(id -u) ${dest}`)
    if (existsSync('/usr/bin/plutil')) {
      expect(execFileSync('/usr/bin/plutil', ['-lint', dest], { encoding: 'utf8' })).toContain('OK')
    }
  })
})
