// #2054: `docketship gh get` and `docketship gh-token`, run as child processes of the real tsup build against a sandbox hub.
// The sandbox seeds one mirrored issue for `sandbox/repo` and holds a fake App broker; no `gh`, GitHub or network call happens.
import { spawn, type ChildProcess } from 'node:child_process'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { builtCliPath } from '../../helpers/built-cli.js'

const repo = join(import.meta.dirname, '..', '..', '..')
let cli = ''

beforeAll(() => {
  cli = builtCliPath()
}, 180_000)

const children = new Set<ChildProcess>()
const sandboxes: Array<{ pid: number; stateDir: string }> = []
afterAll(() => {
  for (const child of children) if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) process.kill(child.pid, 'SIGKILL')
  for (const { stateDir } of sandboxes) rmSync(stateDir, { recursive: true, force: true })
})

interface Finished {
  code: number | null
  stdout: string
  stderr: string
}
interface Running {
  child: ChildProcess
  stdout(): string
  exited: Promise<Finished>
}

function start(args: string[], env: Record<string, string> = {}): Running {
  const child = spawn(process.execPath, [cli, ...args], { cwd: repo, env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
  children.add(child)
  let stdout = ''
  let stderr = ''
  child.stdout?.on('data', (chunk: Buffer) => (stdout += chunk.toString()))
  child.stderr?.on('data', (chunk: Buffer) => (stderr += chunk.toString()))
  const exited = new Promise<Finished>((resolve) => child.on('close', (code) => resolve({ code, stdout, stderr })))
  return { child, stdout: () => stdout, exited }
}

/** Polls until `read` returns a value. A process that exits first fails the wait at once; a hang is bounded by vitest's own test or hook timeout, not by a deadline here. */
async function until<T>(read: () => T | undefined, what: string, exited?: Promise<Finished>): Promise<T> {
  let gone: Finished | undefined
  void exited?.then((finished) => (gone = finished))
  for (;;) {
    const value = read()
    if (value !== undefined) return value
    if (gone) throw new Error(`exited with code ${gone.code} before ${what}: ${gone.stderr}`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

async function startSandbox(extra: string[] = []): Promise<{ run: Running; env: Record<string, string> }> {
  const run = start(['hub', 'sandbox', '--json', ...extra])
  const line = await until(() => run.stdout().split('\n').find((l) => l.startsWith('{')), 'the sandbox JSON line', run.exited)
  const sandbox: { url: string; token: string; pid: number; stateDir: string } = JSON.parse(line)
  sandboxes.push({ pid: sandbox.pid, stateDir: sandbox.stateDir })
  return { run, env: { DOCKETSHIP_HUB_URL: sandbox.url, DOCKETSHIP_API_TOKEN: sandbox.token } }
}

describe('docketship gh', () => {
  // One sandbox per broker setting serves every test that only calls it, so each of those tests costs one CLI start, not a sandbox start plus its calls.
  let withBroker: { run: Running; env: Record<string, string> }
  let noBroker: { run: Running; env: Record<string, string> }
  beforeAll(async () => {
    withBroker = await startSandbox()
    noBroker = await startSandbox(['--no-app-broker'])
  })

  it('prints the seeded issue as JSON with `gh get issue`', async () => {
    const issue = await start(['gh', 'get', 'sandbox/repo', 'issue', '1'], withBroker.env).exited
    expect(issue.code).toBe(0)
    expect(JSON.parse(issue.stdout)).toMatchObject({ number: 1, title: 'Sandbox issue', state: 'open' })
  })

  it('prints the seeded list with `gh get issues`', async () => {
    const issues = await start(['gh', 'get', 'sandbox/repo', 'issues'], withBroker.env).exited
    expect(issues.code).toBe(0)
    expect(JSON.parse(issues.stdout)).toMatchObject({ total: 1 })
  })

  // #4014: the sandbox mirror holds PR 2 (head `b` x 40, aggregate `failure`) and answers its check runs from a canned list; no `gh` runs.
  it('prints the check runs and commit statuses of the seeded PR with `gh get checks <n>`', async () => {
    const checks = await start(['gh', 'get', 'sandbox/repo', 'checks', '2'], withBroker.env).exited
    expect(checks.code).toBe(0)
    expect(JSON.parse(checks.stdout)).toMatchObject({
      number: 2,
      headSha: 'b'.repeat(40),
      state: 'failure',
      runs: [
        { name: 'typecheck', status: 'completed', conclusion: 'success' },
        { name: 'test', status: 'completed', conclusion: 'failure' },
      ],
      // #4029: the legacy commit statuses of the same head, which `gh pr checks` also prints.
      statuses: [
        { context: 'ci/legacy-lint', state: 'success', description: 'lint passed' },
        { context: 'deploy/preview', state: 'pending', description: null },
      ],
    })
  })

  it('exits 1 with a hint for a PR the sandbox mirror does not hold with `gh get checks`, and for a hub with no App broker', async () => {
    const missing = await start(['gh', 'get', 'sandbox/repo', 'checks', '99'], withBroker.env).exited
    expect(missing.code).toBe(1)
    expect(missing.stdout).toBe('')
    expect(missing.stderr).toContain('hint: the hub could not read GitHub for this record')
    const noApp = await start(['gh', 'get', 'sandbox/repo', 'checks', '2'], noBroker.env).exited
    expect(noApp.code).toBe(1)
    expect(noApp.stdout).toBe('')
  })

  it('lists the checks verb in the usage line of a bad verb', async () => {
    const usage = await start(['gh', 'get', 'a/b', 'bogus'], unreachable).exited
    expect(usage.code).toBe(2)
    expect(usage.stderr).toContain('checks <n>')
  })

  it.each([[['gh', 'get', 'a/b', 'checks']], [['gh', 'get', 'a/b', 'checks', '0']], [['gh', 'get', 'a/b', 'checks', 'x']]])('exits 2 on `gh get checks` with no positive number: %j', async (args) => {
    expect((await start(args, unreachable).exited).code).toBe(2)
  })

  it('exits 1 with a hint for a repo the hub does not serve', async () => {
    const missing = await start(['gh', 'get', 'other/unregistered', 'issues'], withBroker.env).exited
    expect(missing.code).toBe(1)
    expect(missing.stderr).toContain('NotFound')
    expect(missing.stderr).toContain('hint: the hub serves only registered repos')
  })

  // #2324: Node 24.11 prints `ExperimentalWarning: SQLite is an experimental feature` to stderr whenever `node:sqlite` loads and the process lives
  // one more tick. Whether it did depended on load, so the test pins the cause: the probe prints a line at exit if the process loaded `node:sqlite`.
  const sqliteProbe = `--import=data:text/javascript,process.on('exit',()=>{if(process.moduleLoadList.includes('NativeModule%20sqlite'))process.stderr.write('probe:%20loaded%20node:sqlite\\n')})`

  it('prints only the broker token on stdout with `gh-token`, and never loads node:sqlite', async () => {
    const token = await start(['gh-token', 'sandbox/repo'], { ...withBroker.env, NODE_OPTIONS: sqliteProbe }).exited
    expect(token.code).toBe(0)
    expect(token.stdout).toBe('ghs_sandbox_token\n')
    expect(token.stderr).toMatch(/^expires \d{4}-\d{2}-\d{2}T[\d:.]+Z\n$/)
  })

  it('prints the token and its expiry as JSON with `gh-token --json`', async () => {
    const json = await start(['gh-token', 'sandbox/repo', '--json'], withBroker.env).exited
    expect(json.code).toBe(0)
    expect(JSON.parse(json.stdout)).toMatchObject({ token: 'ghs_sandbox_token', expiresAt: expect.stringMatching(/^\d{4}-/) })
  })

  it('exits 1 with no token on stdout for a repo the hub does not serve with `gh-token`', async () => {
    const unregistered = await start(['gh-token', 'other/unregistered'], withBroker.env).exited
    expect(unregistered.code).toBe(1)
    expect(unregistered.stdout).toBe('')
  })

  it('exits 1 with no token on stdout when the hub has no App broker', async () => {
    const token = await start(['gh-token', 'sandbox/repo'], noBroker.env).exited
    expect(token.code).toBe(1)
    expect(token.stdout).toBe('')
    expect(token.stderr).toContain('"name":"Unavailable"')
    // #4396: this 503 is not the "repo has no App" answer, so the hint must not say it is.
    expect(token.stderr).toContain('hint: only `No GitHub App installation covers the requested repo` means the repo has no App')
  })

  const unreachable = { DOCKETSHIP_HUB_URL: 'http://127.0.0.1:1', DOCKETSHIP_HUB_TOKEN: 'x' }

  it('exits 2 on a bad repo', async () => {
    const badRepo = await start(['gh', 'get', 'not-a-repo', 'issues'], unreachable).exited
    expect(badRepo.code).toBe(2)
  })

  it('exits 2 on a bad subcommand', async () => {
    const badSub = await start(['gh', 'get', 'a/b', 'bogus'], unreachable).exited
    expect(badSub.code).toBe(2)
  })

  it.each([[['gh', 'get', 'a/b', 'issues', '--no-app-broker']], [['gh-token', 'a/b', '--no-app-broker']], [['hub', 'get', '/api/system', '--no-app-broker']]])(
    'accepts --no-app-broker only on hub sandbox: %j',
    async (args) => {
      const run = await start(args, unreachable).exited
      expect(run.code).toBe(2)
      expect(run.stderr).toContain('--no-app-broker belongs to hub sandbox')
    },
  )
})
