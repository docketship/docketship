import fs from 'node:fs'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { checkoutEnv, executeDoneCheck, findWrite, nvmNodeBinDir, parseDoneCheckItems, pnpmShim, realDoneCheckIo, runDoneCheck, runningNodeBinDir, worktreeCheckout, worktreeCheckoutAt, type DoneCheckIo } from '../../src/done-check/done-check.js'
import { createCheckRuns } from '../../packages/agent/src/check-runs.js'
import type { GitRunner } from '../../src/producer/common/git.js'
import { createPorts, RunError, type Ports } from '../../src/ports/index.js'
import { installPorts } from '../helpers/install-ports.js'
import type { DriveSnapshot } from '../../src/sandbox/drive-snapshot.js'
import { normalizeIssueBody } from '../../src/core/issue-body.js'
import { acceptedItemComment, ownerDoneWhenItems } from '../../src/core/review-items.js'
import { doneWhenLineOf, doneWhenUnrunnableOnly } from '../../src/core/done-when-line.js'
import { sourceReply } from '../helpers/done-check-source.js'
import { FLUX_JOURNEY_REPOS } from '../../src/verify/feature-entry.js'
import { concurrentIssue, type ConcurrentIssue } from '../helpers/fakes/concurrent-issue.js'
import { fakeGitHub } from '../helpers/fakes/github.js'
import { tmpDir } from '../helpers/tmp.js'

// #950: done-check runs a PR's cmd: items at its head SHA. The shell is real (a temp dir of tiny scripts); gh, git and the checkout are fakes.

const SHA = 'a'.repeat(39) + '1'
let dir: string
beforeEach(() => void (dir = tmpDir('done-check-test-')))
function script(name: string, body: string): void {
  fs.writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
}

/** Programs that reach a cloud account or GitHub. The real shell never starts one: a refusal test that ran red would otherwise run the command it expects to be refused (#4179). */
const REACHES_OUTSIDE_RE = /(?<![\w./-])(?:aws|pulumi|terraform|gh|tailscale)(?![\w./-])/

async function realExec(command: string, opts: { cwd: string; env: NodeJS.ProcessEnv; input: string }) {
  if (REACHES_OUTSIDE_RE.test(command)) throw new Error(`the real shell does not run \`${command}\` under test; pass a fake exec`)
  const { spawnSync } = await import('node:child_process')
  const r = spawnSync('/bin/sh', ['-c', command], { cwd: opts.cwd, env: opts.env, input: opts.input, encoding: 'utf8' })
  return { code: r.status, output: `${r.stdout}${r.stderr}` }
}

function doneWhen(...bullets: string[]): string {
  return `intro\n\n## Done when\n\n${bullets.map((b) => `- ${b}`).join('\n')}\n\n## Won't\n\n- nothing\n`
}

function fakeIo(issueBody: string, extra: Partial<DoneCheckIo> = {}, issueComments = '', prComments = '', prBody = 'Closes #7') {
  const calls: string[][] = []
  const out: string[] = []
  const err: string[] = []
  const io: DoneCheckIo = {
    gh: fakeGitHub({ run: (args) => {
      calls.push([...args])
      if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ headRefOid: SHA, body: prBody, closingIssuesReferences: [{ number: 7 }] })
      const source = sourceReply(args, { 7: issueBody })
      if (source !== null) return source
      if (args[0] === 'api' && args[1] === 'repos/o/r/issues/7/comments') return issueComments
      if (args[0] === 'api' && args[1] === 'repos/o/r/issues/9/comments') return prComments
      return ''
    } }),
    checkout: async (_pr, sha) => {
      expect(sha).toBe(SHA)
      return { dir, cleanup: async () => {} }
    },
    exec: async (command, opts) => {
      return realExec(command, opts)
    },
    nodeBinDir: () => '/usr/bin',
    pathExists: fs.existsSync,
    out: (t) => void out.push(t),
    err: (t) => void err.push(t),
    ...extra,
  }
  return { io, calls, out, err }
}

const statusCall = (calls: string[][]) => calls.find((c) => c[0] === 'api' && c[1] === `repos/o/r/statuses/${SHA}`)
const commentCall = (calls: string[][]) => calls.find((c) => c[0] === 'pr' && c[1] === 'comment')

// `FLUX_JOURNEY_REPOS` is empty by default (reqts/portable-loop.md O15), so this file names its flux repo and removes it afterwards (`isolate: false` shares modules between files).
beforeAll(() => void FLUX_JOURNEY_REPOS.add('acme/widgets'))
afterAll(() => void FLUX_JOURNEY_REPOS.delete('acme/widgets'))

describe('done-check', () => {
  describe('owner: Done-when items (#3837)', () => {
    const OWNER = 'James adds the PREDICTION_API_KEY secret in the repo settings.'
    const statusOf = (calls: string[][]) => statusCall(calls)?.find((a) => a.startsWith('description='))
    const stateOf = (calls: string[][]) => statusCall(calls)?.find((a) => a.startsWith('state='))

    it('posts success when every cmd: item passes and an owner: item is open, and names the open owner item in the description', async () => {
      script('a.sh', 'echo ok')
      const { io, calls } = fakeIo(doneWhen('`cmd:` `./a.sh`', `owner: ${OWNER}`))
      expect(await runDoneCheck(['o/r', '9'], io)).toBe(0)
      expect(stateOf(calls)).toBe('state=success')
      expect(statusOf(calls)).toContain('1 passed, 0 failed, 0 unrunnable of 1')
      expect(statusOf(calls)).toContain('owner open: James adds the PREDICTION_API_KEY')
      expect((statusOf(calls) ?? '').length).toBeLessThanOrEqual('description='.length + 140)
    })

    it('still posts failure when a cmd: item fails and an owner: item is open', async () => {
      script('a.sh', 'exit 1')
      const { io, calls } = fakeIo(doneWhen('`cmd:` `./a.sh`', `owner: ${OWNER}`))
      expect(await runDoneCheck(['o/r', '9'], io)).toBe(1)
      expect(stateOf(calls)).toBe('state=failure')
    })

    it('does not name an owner item that an accepted comment records', async () => {
      script('a.sh', 'echo ok')
      const body = doneWhen('`cmd:` `./a.sh`', `owner: ${OWNER}`)
      const [parsed] = ownerDoneWhenItems(normalizeIssueBody(body))
      const { io, calls } = fakeIo(body, {}, acceptedItemComment(parsed!.text))
      expect(await runDoneCheck(['o/r', '9'], io)).toBe(0)
      expect(statusOf(calls)).toBe('description=1 passed, 0 failed, 0 unrunnable of 1')
    })
  })

  describe('the recursion refusal reads what the command runs (#4543)', () => {
    const RECURSES = 'the command runs done-check, which would recurse'

    const run = async (command: string) => {
      const ran: string[] = []
      const { io, out } = fakeIo(doneWhen(`\`cmd:\` \`${command}\``), { exec: async (one) => (ran.push(one), { code: 0, output: '' }) })
      await runDoneCheck(['o/r', '9'], io)
      return { ran, out: out.join('') }
    }

    it.each([
      // acme/widgets#2627 at d3b677e7c
      'rg -c "done-check host" docs/agents/issue-tracker.md .github/ISSUE_TEMPLATE/task.md .github/ISSUE_TEMPLATE/defect.md .ai/skills/resolve-issue/SKILL.md',
      "grep -c 'done-check host' README.md",
      'grep -c "done-check host" README.md',
      "git grep -n 'done-check host' -- docs",
      'git grep -n "done-check host" -- docs',
      "/usr/bin/grep -c -e'done-check host' README.md",
      '! rg -q "done-check host" README.md',
      'pnpm build && LC_ALL=C rg -c "done-check host" README.md | head -1',
      "rg -c 'run $(docketship done-check)' README.md",
    ])('runs a search whose quoted argument holds the words: %s', async (command) => {
      const { ran, out } = await run(command)
      expect(out).not.toContain(RECURSES)
      expect(ran).toEqual([command])
    })

    it.each([
      'docketship done-check owner/repo 1',
      'node dist/cli.js done-check owner/repo 1',
      'bash -c "docketship done-check owner/repo 1"',
      "bash -c 'node dist/cli.js done-check owner/repo 1'",
      'rg -c "done-check host" README.md && docketship done-check owner/repo 1',
      'rg -c "done-check host" README.md; docketship done-check owner/repo 1',
      'rg -c "done-check host" README.md | xargs docketship done-check',
      'rg "$(docketship done-check owner/repo 1)" README.md',
      'rg $(docketship done-check owner/repo 1) README.md',
      "rg --pre 'done-check' pattern README.md",
      'git grep -O"docketship done-check owner/repo 1" pattern',
      // the shell removes the quotes, so a quoted option still starts the program
      'git grep "-Odocketship done-check owner/repo 1" pattern',
      "git grep '--open-files-in-pager=docketship done-check owner/repo 1' pattern",
      'git grep \\-O"docketship done-check owner/repo 1" pattern',
      'rg "--pre" "done-check" README.md',
      'git commit -m "grep" && docketship "done-check" owner/repo 1',
      "rg $'a\\'b' README.md; docketship done-check 'owner/repo' 1",
    ])('still refuses a command that runs done-check: %s', async (command) => {
      const { ran, out } = await run(command)
      expect(out).toContain(RECURSES)
      expect(ran).toEqual([])
    })
  })

  describe('the write and cloud-change refusals read what the command runs (#4561)', () => {
    const WRITES = 'the command writes to GitHub or the tracker'
    const CHANGES = 'command changes cloud infrastructure'

    const run = async (bullet: string) => {
      const ran: string[] = []
      const { io, out } = fakeIo(doneWhen(bullet), { exec: async (one) => (ran.push(one), { code: 0, output: '' }) })
      await runDoneCheck(['o/r', '9'], io)
      return { ran, out: out.join('') }
    }

    it.each(
      ['git push', 'pulumi up'].flatMap((words) => [
        `rg -c "${words}" README.md`,
        `grep -c '${words}' README.md`,
        `git grep -n "${words}" -- docs`,
      ]),
    )('runs a search whose quoted argument holds the words: %s', async (command) => {
      const { ran, out } = await run(`\`cmd:\` \`${command}\``)
      expect(out).not.toContain(WRITES)
      expect(out).not.toContain(CHANGES)
      expect(ran).toEqual([command])
    })

    it('runs a plain `- cmd:` bullet whose search holds the words', async () => {
      const { ran } = await run('cmd: `rg -c "pulumi up" README.md`')
      expect(ran).toEqual(['rg -c "pulumi up" README.md'])
    })

    it.each([
      ['git push', WRITES],
      ['bash -c "git push origin HEAD"', WRITES],
      ['rg -c "git push" README.md && git push', WRITES],
      ['rg "$(git push)" README.md', WRITES],
      ["rg --pre 'git push' pattern README.md", WRITES],
      ['pulumi up', CHANGES],
      ['bash -c "pulumi up --yes"', CHANGES],
      ['rg -c "pulumi up" README.md; pulumi up', CHANGES],
      ['rg "$(pulumi up)" README.md', CHANGES],
    ])('still refuses: %s', async (command, refusal) => {
      const { ran, out } = await run(`\`cmd:\` \`${command}\``)
      expect(out).toContain(refusal)
      expect(ran).toEqual([])
    })
  })

  describe('a command that takes the machine off the tailnet (#4814)', () => {
    // The runner here is always a fake: no case may start a real `tailscale`.
    const run = async (bullet: string) => {
      const ran: string[] = []
      const { io, calls, out } = fakeIo(doneWhen(bullet), { exec: async (one) => (ran.push(one), { code: 0, output: '' }) })
      const code = await runDoneCheck(['o/r', '9'], io)
      return { code, ran, calls, out: out.join('') }
    }

    // docketship/docketship#2396
    it('reads unrunnable, names tailscale down and starts no command of the item', async () => {
      const { code, ran, calls, out } = await run('`cmd:` `tailscale down` and then `docketship tailnet recover --json`')
      expect(ran).toEqual([])
      expect(code).toBe(1)
      expect(out).toContain('**unrunnable**')
      expect(out).toContain('command takes the machine off the tailnet (tailscale down); done-check does not start it')
      expect(statusCall(calls)?.find((a) => a.startsWith('description='))).toBe('description=0 passed, 0 failed, 1 unrunnable of 1')
    })

    it.each([
      '`cmd:` `sudo tailscale down`',
      '`cmd:` `/Applications/Tailscale.app/Contents/MacOS/Tailscale down`',
      '`cmd:` `"/Applications/Tailscale.app/Contents/MacOS/Tailscale" down`',
      '`cmd:` `tailscale --socket=/tmp/ts.sock down`',
      '`cmd:` `tailscale --socket /tmp/ts.sock down --accept-risk=lose-ssh`',
      '`cmd:` `bash -c "tailscale down; sleep 1"`',
      '`cmd:` `true` and `tailscale down`',
      '`cmd:` `true` known-bad: `tailscale down`',
    ])('starts no command of: %s', async (bullet) => {
      const { ran, out } = await run(bullet)
      expect(ran).toEqual([])
      expect(out).toContain('takes the machine off the tailnet')
    })

    it.each(['tailscale status --json', 'rg -c "tailscale down" README.md', 'echo tailscale downloads'])('still runs: %s', async (command) => {
      const { ran } = await run(`\`cmd:\` \`${command}\``)
      expect(ran).toEqual([command])
    })

    it.each([
      ['pulumi up', 'changes cloud infrastructure'],
      ['alembic upgrade head', 'writes to a database'],
    ])('starts no command of an item whose known-bad command is %s', async (command, refusal) => {
      const { ran, out } = await run(`\`cmd:\` \`true\` known-bad: \`${command}\``)
      expect(ran).toEqual([])
      expect(out).toContain(refusal)
    })
  })

  describe('a command that signs the machine out of the tailnet or stops a service (#4834)', () => {
    // The runner here is always a fake: no case may start a real `tailscale` or `launchctl`.
    const run = async (bullet: string) => {
      const ran: string[] = []
      const { io, calls, out } = fakeIo(doneWhen(bullet), { exec: async (one) => (ran.push(one), { code: 0, output: '' }) })
      const code = await runDoneCheck(['o/r', '9'], io)
      return { code, ran, calls, out: out.join('') }
    }

    it('reads unrunnable, names tailscale logout and starts no command of the item', async () => {
      const { code, ran, out } = await run('`cmd:` `tailscale logout`')
      expect(ran).toEqual([])
      expect(code).toBe(1)
      expect(out).toContain('**unrunnable**')
      expect(out).toContain('tailscale logout')
    })

    it('reads unrunnable, names launchctl bootout and starts no command of the item', async () => {
      const { code, ran, out } = await run('`cmd:` `launchctl bootout gui/501/com.example.agent`')
      expect(ran).toEqual([])
      expect(code).toBe(1)
      expect(out).toContain('**unrunnable**')
      expect(out).toContain('launchctl bootout')
    })

    it.each([
      ['`cmd:` `sudo tailscale logout`', 'tailscale logout'],
      ['`cmd:` `/Applications/Tailscale.app/Contents/MacOS/Tailscale logout`', 'tailscale logout'],
      ['`cmd:` `tailscale --socket=/tmp/ts.sock logout`', 'tailscale logout'],
      ['`cmd:` `bash -c "tailscale logout; sleep 1"`', 'tailscale logout'],
      ['`cmd:` `true` and `tailscale logout`', 'tailscale logout'],
      ['`cmd:` `true` known-bad: `tailscale logout`', 'tailscale logout'],
      ['`cmd:` `sudo launchctl bootout system/com.example.daemon`', 'launchctl bootout'],
      ['`cmd:` `/bin/launchctl bootout gui/501 /Library/LaunchAgents/a.plist`', 'launchctl bootout'],
      ['`cmd:` `bash -c "launchctl bootout gui/501/x; sleep 1"`', 'launchctl bootout'],
      ['`cmd:` `true` and `launchctl bootout gui/501/x`', 'launchctl bootout'],
      ['`cmd:` `true` known-bad: `launchctl bootout gui/501/x`', 'launchctl bootout'],
    ])('starts no command of: %s', async (bullet, named) => {
      const { ran, out } = await run(bullet)
      expect(ran).toEqual([])
      expect(out).toContain(named)
    })

    it.each([
      'launchctl print gui/501/com.example.agent',
      'launchctl list',
      'tailscale status --json',
      'rg -c "tailscale logout" README.md',
      'rg -c "launchctl bootout" README.md',
      'echo tailscale logouts',
    ])('still runs: %s', async (command) => {
      const { ran } = await run(`\`cmd:\` \`${command}\``)
      expect(ran).toEqual([command])
    })
  })

  describe('an item the runner cannot run in its checkout (#4327)', () => {
    const PNPM_MISSING = 'ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL  Command "vitest" not found'
    const resultLine = (out: string[]) => out.join('').split('\n').find((l) => l.startsWith('- ['))

    it('reads unrunnable and names the missing install when pnpm cannot find a command, the repo has a pnpm-lock.yaml and the checkout has no node_modules', async () => {
      fs.writeFileSync(path.join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n')
      const { io, calls, out } = fakeIo(doneWhen('`cmd:` `pnpm exec vitest run tests/unit/a.test.ts`'), { exec: async () => ({ code: 1, output: PNPM_MISSING }) })
      expect(await runDoneCheck(['o/r', '9'], io)).toBe(1)
      expect(resultLine(out)).toMatch(/^- \[ \] \*\*unrunnable\*\*: .*pnpm install/)
      expect(statusCall(calls)?.find((a) => a.startsWith('description='))).toBe('description=0 passed, 0 failed, 1 unrunnable of 1')
    })

    it('still reads fail when the checkout has node_modules, so a real missing binary is a failure', async () => {
      fs.writeFileSync(path.join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n')
      fs.mkdirSync(path.join(dir, 'node_modules'))
      const { io, out } = fakeIo(doneWhen('`cmd:` `pnpm exec vitest run`'), { exec: async () => ({ code: 1, output: PNPM_MISSING }) })
      await runDoneCheck(['o/r', '9'], io)
      expect(resultLine(out)).toMatch(/^- \[ \] \*\*fail\*\*/)
    })

    describe('a program no declared dependency ships (#4503)', () => {
      const missing = (name: string) => `Error: ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL\n\n  × Command "${name}" not found`
      const manifest = (file: string, json: unknown): void => {
        fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
        fs.writeFileSync(path.join(dir, file), JSON.stringify(json))
      }
      beforeEach(() => {
        fs.writeFileSync(path.join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n')
        manifest('package.json', { devDependencies: { vitest: '5.1.0' } })
        manifest('node_modules/vitest/package.json', { name: 'vitest', bin: './vitest.mjs' })
      })
      const runWith = async (command: string, output: string) => {
        const { io, calls, out } = fakeIo(doneWhen(`\`cmd:\` \`${command}\``), { exec: async () => ({ code: 1, output }) })
        expect(await runDoneCheck(['o/r', '9'], io)).toBe(1)
        return { line: resultLine(out), calls }
      }

      it('reads unrunnable and names the program when the checkout has node_modules', async () => {
        const { line, calls } = await runWith('pnpm exec tsx src/cli.ts', missing('tsx'))
        expect(line).toMatch(/^- \[ \] \*\*unrunnable\*\*: .*`tsx`/)
        expect(statusCall(calls)?.find((a) => a.startsWith('description='))).toBe('description=0 passed, 0 failed, 1 unrunnable of 1')
      })

      it('still reads fail for a name a declared dependency ships', async () => {
        expect((await runWith('pnpm exec vitest run', missing('vitest'))).line).toMatch(/^- \[ \] \*\*fail\*\*/)
      })

      it('still reads fail when a failing command only quotes the message for a program it does not run', async () => {
        expect((await runWith('pnpm exec vitest run tests/a.test.ts', missing('tsx'))).line).toMatch(/^- \[ \] \*\*fail\*\*/)
      })

      it('still reads fail when a declared dependency is not installed, since its bins are unknown', async () => {
        fs.rmSync(path.join(dir, 'node_modules', 'vitest'), { recursive: true })
        expect((await runWith('pnpm exec tsx src/cli.ts', missing('tsx'))).line).toMatch(/^- \[ \] \*\*fail\*\*/)
      })
    })

    it('still reads fail when the repo has no pnpm-lock.yaml', async () => {
      const { io, out } = fakeIo(doneWhen('`cmd:` `pnpm exec vitest run`'), { exec: async () => ({ code: 1, output: PNPM_MISSING }) })
      await runDoneCheck(['o/r', '9'], io)
      expect(resultLine(out)).toMatch(/^- \[ \] \*\*fail\*\*/)
    })

    it('reads "unrunnable: timed out after <n> min" for an item the runner killed on its time limit, not "exited by signal or timeout"', async () => {
      const { io, out } = fakeIo(doneWhen('`cmd:` `scripts/test.sh guards`'), { exec: async () => ({ code: null, output: 'running guards', timedOut: true }) })
      expect(await runDoneCheck(['o/r', '9'], io)).toBe(1)
      const line = resultLine(out)
      expect(line).toContain('**unrunnable**: timed out after 10 min')
      expect(line).not.toContain('by signal or timeout')
    })

    describe('docketship#5385: --item-timeout <minutes>', () => {
      /** A command that needs 2 minutes: the fake runner reads `timeoutMs` like the real one and reports a kill when the limit is shorter. */
      const TWO_MINUTES = 2 * 60_000
      const twoMinuteCommand: DoneCheckIo['exec'] = async (_command, opts) => (TWO_MINUTES > opts.timeoutMs ? { code: null, output: 'running suite', timedOut: true } : { code: 0, output: 'suite ok' })
      const run = async (...flags: string[]) => {
        const { io, out, err } = fakeIo(doneWhen('`cmd:` `scripts/test.sh guards`'), { exec: twoMinuteCommand })
        const code = await runDoneCheck(['o/r', '9', ...flags], io)
        return { code, line: resultLine(out), err: err.join('') }
      }

      it('passes a 2-minute command with --item-timeout 3 and reads it unrunnable with --item-timeout 1', async () => {
        const roomy = await run('--item-timeout', '3')
        expect(roomy.code).toBe(0)
        expect(roomy.line).toMatch(/^- \[x\] \*\*pass\*\*/)
        const tight = await run('--item-timeout', '1')
        expect(tight.code).toBe(1)
        expect(tight.line).toContain('**unrunnable**: timed out after 1 min')
      })

      it('keeps the 10-minute limit when the flag is absent', async () => {
        const seen: number[] = []
        const { io } = fakeIo(doneWhen('`cmd:` `scripts/test.sh guards`'), { exec: async (_command, opts) => { seen.push(opts.timeoutMs); return { code: 0, output: 'ok' } } })
        await runDoneCheck(['o/r', '9'], io)
        expect(seen).toEqual([10 * 60_000])
      })

      it('names the limit and the flag that raises it in an unrunnable item caused by the timeout', async () => {
        const { line } = await run('--item-timeout', '1')
        expect(line).toContain('timed out after 1 min')
        expect(line).toContain('--item-timeout <minutes>')
        expect(line).toContain('Done-check item limit: <minutes> minutes')
      })

      it('prints usage and runs nothing for a limit that is not a positive number', async () => {
        for (const bad of ['0', '-3', 'abc', '']) {
          const { io, err } = fakeIo(doneWhen('`cmd:` `scripts/test.sh guards`'), { exec: async () => { throw new Error('exec must not run') } })
          expect(await runDoneCheck(['o/r', '9', '--item-timeout', bad], io)).toBe(2)
          expect(err.join('')).toContain('usage: docketship done-check')
        }
        const { io, err } = fakeIo(doneWhen('`cmd:` `scripts/test.sh guards`'))
        expect(await runDoneCheck(['o/r', '9', '--item-timeout'], io)).toBe(2)
        expect(err.join('')).toContain('usage: docketship done-check')
      })
    })

    describe('docketship#5395: the PR body asks for the item limit of the hub\'s run', () => {
      const TWO_MINUTES = 2 * 60_000
      const twoMinuteCommand: DoneCheckIo['exec'] = async (_command, opts) => (TWO_MINUTES > opts.timeoutMs ? { code: null, output: 'running suite', timedOut: true } : { code: 0, output: 'suite ok' })
      /** The agent's own `check` wiring (`createCheckRuns`) over the real `executeDoneCheck`: the path the hub's `check` command takes. It passes no limit; the PR body is the only place one can come from. */
      const hubRun = async (prBody: string, exec: DoneCheckIo['exec'] = twoMinuteCommand) => {
        const { io, calls } = fakeIo(doneWhen('`cmd:` `scripts/test.sh guards`'), { exec }, '', '', prBody)
        const runs = createCheckRuns({ projects: () => [], execute: executeDoneCheck, io: () => io, now: () => new Date(0) })
        const ran = await runs.run('done-check', { repo: 'o/r', pr: 9, sha: SHA, repoDir: dir })
        const posted = commentCall(calls)
        return { ran, comment: posted?.[posted.indexOf('--body') + 1] ?? '' }
      }

      it('passes a 2-minute command under a 3-minute ask and reads it unrunnable under a 1-minute ask', async () => {
        const roomy = await hubRun('Closes #7\n\nDone-check item limit: 3 minutes\n')
        expect(roomy.ran.code).toBe(0)
        expect(roomy.comment).toContain('- [x] **pass**')
        const tight = await hubRun('Closes #7\n\nDone-check item limit: 1 minute\n')
        expect(tight.ran.code).toBe(1)
        expect(tight.comment).toContain('**unrunnable**: timed out after 1 min')
      })

      it('keeps the 10-minute limit for a PR body with no such line, or a line that is not a positive number', async () => {
        for (const body of ['Closes #7', 'Closes #7\n\nDone-check item limit: 0 minutes', 'Closes #7\n\nDone-check item limit: soon', 'Closes #7 (Done-check item limit: 30 minutes) in prose']) {
          const seen: number[] = []
          await hubRun(body, async (_command, opts) => { seen.push(opts.timeoutMs); return { code: 0, output: 'ok' } })
          expect(seen).toEqual([10 * 60_000])
        }
      })

      it('does not cut an ask above the 25-minute run limit silently: the item gets 25 minutes and the PR comment names the run limit', async () => {
        const seen: number[] = []
        const { comment } = await hubRun('Closes #7\n\nDone-check item limit: 40 minutes\n', async (_command, opts) => { seen.push(opts.timeoutMs); return { code: 0, output: 'ok' } })
        expect(seen).toEqual([25 * 60_000])
        expect(comment).toContain('asked for an item limit of 40 min')
        expect(comment).toContain('25-minute run limit')
      })

      it('adds no run-limit sentence for an ask at or under 25 minutes', async () => {
        const { comment } = await hubRun('Closes #7\n\nDone-check item limit: 25 minutes\n')
        expect(comment).not.toContain('run limit')
      })

      it('lets --item-timeout on the command line win over the PR body', async () => {
        const seen: number[] = []
        const { io } = fakeIo(doneWhen('`cmd:` `scripts/test.sh guards`'), { exec: async (_c, opts) => { seen.push(opts.timeoutMs); return { code: 0, output: 'ok' } } }, '', '', 'Closes #7\n\nDone-check item limit: 3 minutes')
        await runDoneCheck(['o/r', '9', '--item-timeout', '40'], io)
        expect(seen).toEqual([40 * 60_000])
      })
    })

    it('reads fail for an item that exits non-zero, and for one that ended on a signal before the time limit', async () => {
      const seen: string[] = []
      for (const ran of [{ code: 2, output: 'boom' }, { code: null, output: 'killed' }]) {
        const { io, out } = fakeIo(doneWhen('`cmd:` `scripts/test.sh db`'), { exec: async () => ran })
        await runDoneCheck(['o/r', '9'], io)
        seen.push(resultLine(out) ?? '')
      }
      expect(seen[0]).toContain('**fail**: exited 2, expected 0')
      expect(seen[1]).toContain('**fail**: exited by signal or timeout, expected 0')
    })
  })

  it('runs each cmd: item at the head SHA, prints the SHA on each output line, and posts a success status and one comment', async () => {
    script('a.sh', 'echo one; echo two')
    script('b.sh', 'echo three')
    const body = doneWhen('`cmd:` `./a.sh` prints two lines.', '`cmd:` `./b.sh`')
    const { io, calls, out } = fakeIo(body)
    expect(await runDoneCheck(['o/r', '9'], io)).toBe(0)
    const printed = out.join('')
    for (const word of ['one', 'two', 'three']) expect(printed).toContain(`[${SHA.slice(0, 7)}] ${word}`)
    expect(statusCall(calls)).toEqual(['api', `repos/o/r/statuses/${SHA}`, '-f', 'state=success', '-f', 'context=docketship/done-when', '-f', 'description=2 passed, 0 failed, 0 unrunnable of 2'])
    expect(calls.filter((c) => c[0] === 'pr' && c[1] === 'comment')).toHaveLength(1)
    expect(commentCall(calls)?.[6]).toContain(SHA)
  })

  it('a nonzero exit fails the item and posts a failure status', async () => {
    script('bad.sh', 'echo oops; exit 3')
    const { io, calls } = fakeIo(doneWhen('`cmd:` `./bad.sh`'))
    expect(await runDoneCheck(['o/r', '9'], io)).toBe(1)
    expect(statusCall(calls)).toContain('state=failure')
    expect(commentCall(calls)?.[6]).toContain('exited 3, expected 0')
  })

  it('an exit of 127 is unrunnable and names the first word, not a failing check (#2037)', async () => {
    const { io, calls } = fakeIo(doneWhen('`cmd:` the `Run the schema migration` step is fast'))
    expect(await runDoneCheck(['o/r', '9'], io)).toBe(1)
    const comment = commentCall(calls)?.[6]
    expect(comment).toContain('**unrunnable**: command not found: Run')
    expect(comment).not.toContain('**fail**')
    expect(comment).toContain('0 passed, 0 failed, 1 unrunnable of 1')
  })

  it('an item that expects exit 127 still passes on 127 (#2037)', async () => {
    script('nf.sh', 'exit 127')
    const { io, calls } = fakeIo(doneWhen('`cmd:` `./nf.sh exits 127`'))
    expect(await runDoneCheck(['o/r', '9'], io)).toBe(0)
    expect(statusCall(calls)).toContain('state=success')
  })

  it('an exit other than 127 keeps its fail report (#2037)', async () => {
    script('e2.sh', 'exit 252')
    const { io, calls } = fakeIo(doneWhen('`cmd:` `./e2.sh`'))
    expect(await runDoneCheck(['o/r', '9'], io)).toBe(1)
    expect(commentCall(calls)?.[6]).toContain('**fail**: exited 252, expected 0')
  })

  it('`exits N` in the command span sets the expected exit code', async () => {
    script('one.sh', 'exit 1')
    const { io, calls } = fakeIo(doneWhen('`cmd:` `./one.sh exits 1`'))
    expect(await runDoneCheck(['o/r', '9'], io)).toBe(0)
    expect(statusCall(calls)).toContain('state=success')
  })

  it('an item that declares a known-bad case and exits 0 on it fails', async () => {
    // the MISTAKES 2026-10-26 / flux 2026-09-25 shape: a check that reads nothing and always says ok
    script('lax.sh', 'echo ok')
    const { io, calls } = fakeIo(doneWhen('`cmd:` `./lax.sh` known-bad: `printf "" | ./lax.sh`'))
    expect(await runDoneCheck(['o/r', '9'], io)).toBe(1)
    expect(statusCall(calls)).toContain('state=failure')
    expect(commentCall(calls)?.[6]).toContain('exited 0 on its declared known-bad case `printf "" | ./lax.sh`')
  })

  it('an item passes when its known-bad case exits non-zero', async () => {
    script('strict.sh', 'read line || exit 1; [ -n "$line" ] || exit 1; echo ok')
    const { io, calls } = fakeIo(doneWhen('`cmd:` `printf "x\\n" | ./strict.sh` known-bad: `printf "" | ./strict.sh`'))
    expect(await runDoneCheck(['o/r', '9'], io)).toBe(0)
    expect(statusCall(calls)).toContain('state=success')
  })

  it('a known-bad command that writes to GitHub makes the item unrunnable', async () => {
    script('ok.sh', 'echo ok')
    const { io, calls } = fakeIo(doneWhen('`cmd:` `./ok.sh` known-bad: `git push origin HEAD`'))
    expect(await runDoneCheck(['o/r', '9'], io)).toBe(1)
    expect(commentCall(calls)?.[6]).toContain('unrunnable**: known-bad command: the command writes to GitHub')
  })

  it('reports an item that writes to GitHub as unrunnable, does not run it, and fails the status', async () => {
    script('touch.sh', 'touch ran-marker')
    const { io, calls } = fakeIo(doneWhen('`cmd:` `gh api repos/o/r/issues/1 -X PATCH -f state=closed`', '`cmd:` `./touch.sh`'))
    expect(await runDoneCheck(['o/r', '9'], io)).toBe(1)
    expect(statusCall(calls)).toContain('description=1 passed, 0 failed, 1 unrunnable of 2')
    expect(statusCall(calls)).toContain('state=failure')
    expect(commentCall(calls)?.[6]).toMatch(/unrunnable\*\*: the command writes to GitHub/)
    expect(calls.filter((c) => c[0] === 'api' && c[1] === 'repos/o/r/issues/1')).toEqual([])
  })

  it('reports an absolute /Users path the machine lacks as unrunnable', async () => {
    const { io, calls } = fakeIo(doneWhen('`cmd:` `/Users/nobody-950/bin/tool --check`'))
    expect(await runDoneCheck(['o/r', '9'], io)).toBe(1)
    expect(commentCall(calls)?.[6]).toContain('unrunnable**: path /Users/nobody-950/bin/tool does not exist on this machine')
  })

  it('substitutes the CI Node for a missing .nvm node path', async () => {
    fs.writeFileSync(path.join(dir, '.nvmrc'), '22\n')
    const bin = path.join(dir, 'nodebin')
    fs.mkdirSync(bin)
    script('nodebin/node', 'echo "node stub $@"')
    const { io, out } = fakeIo(doneWhen('`cmd:` `/Users/nobody-950/.nvm/versions/node/v22.0.0/bin/node -v`'), { nodeBinDir: () => bin })
    expect(await runDoneCheck(['o/r', '9'], io)).toBe(0)
    expect(out.join('')).toContain('node stub -v')
  })

  it('reports every item unrunnable when the repo .nvmrc Node is not installed', async () => {
    fs.writeFileSync(path.join(dir, '.nvmrc'), '99\n')
    script('a.sh', 'echo hi')
    const { io, calls } = fakeIo(doneWhen('`cmd:` `./a.sh`'), { nodeBinDir: () => null })
    expect(await runDoneCheck(['o/r', '9'], io)).toBe(1)
    expect(commentCall(calls)?.[6]).toContain('Node 99 (the repo\'s .nvmrc) is not installed on this machine')
  })

  describe('a machine without the .nvmrc Node under ~/.nvm (#4158)', () => {
    const statusPosts = (calls: string[][]) => calls.filter((c) => c[0] === 'api' && String(c[1]).includes('/statuses/'))
    const existingStatus = (calls: string[][], count: string): DoneCheckIo['gh'] => fakeGitHub({ run: (args) => {
      calls.push([...args])
      if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ headRefOid: SHA, body: 'Closes #7', closingIssuesReferences: [{ number: 7 }] })
      if (args[0] === 'api' && args[1] === `repos/o/r/commits/${SHA}/status`) return count
      return sourceReply(args, { 7: doneWhen('`cmd:` `./a.sh`') }) ?? ''
    } })

    it('runs each cmd: item with the running Node bin dir first on PATH when no nvm Node has the .nvmrc major and the running Node has it', async () => {
      fs.writeFileSync(path.join(dir, '.nvmrc'), '24\n')
      const bin = path.join(dir, 'running-bin')
      fs.mkdirSync(bin)
      script('running-bin/node', 'echo "running node stub"')
      script('a.sh', 'node -v')
      const { io, calls, out } = fakeIo(doneWhen('`cmd:` `./a.sh`'), { nodeBinDir: () => null, runningNodeBinDir: (major) => (major === '24' ? bin : null) })
      expect(await runDoneCheck(['o/r', '9'], io)).toBe(0)
      expect(out.join('')).toContain('running node stub')
      expect(statusCall(calls)?.find((a) => a.startsWith('state='))).toBe('state=success')
    })

    it('posts no status or comment, prints the missing-Node line and exits 1 when no Node has the .nvmrc major and the head sha already has a done-when status', async () => {
      fs.writeFileSync(path.join(dir, '.nvmrc'), '99\n')
      script('a.sh', 'echo hi')
      const calls: string[][] = []
      const { io, err } = fakeIo('', { nodeBinDir: () => null, runningNodeBinDir: () => null, gh: existingStatus(calls, '1') })
      expect(await runDoneCheck(['o/r', '9'], io)).toBe(1)
      expect(statusPosts(calls)).toEqual([])
      expect(calls.filter((c) => c[0] === 'pr' && c[1] === 'comment')).toEqual([])
      expect(err.join('')).toContain("Node 99 (the repo's .nvmrc) is not installed on this machine")
    })

    it('runs no command when it posts nothing for the missing Node', async () => {
      fs.writeFileSync(path.join(dir, '.nvmrc'), '99\n')
      const execs: string[] = []
      const calls: string[][] = []
      const { io } = fakeIo('', { nodeBinDir: () => null, runningNodeBinDir: () => null, gh: existingStatus(calls, '1'), exec: async (command) => { execs.push(command); return { code: 0, output: '' } } })
      await runDoneCheck(['o/r', '9'], io)
      expect(execs).toEqual([])
    })

    it('still posts the unrunnable failure when no done-when status is on the head sha yet', async () => {
      fs.writeFileSync(path.join(dir, '.nvmrc'), '99\n')
      const calls: string[][] = []
      const { io } = fakeIo('', { nodeBinDir: () => null, runningNodeBinDir: () => null, gh: existingStatus(calls, '0') })
      expect(await runDoneCheck(['o/r', '9'], io)).toBe(1)
      expect(statusPosts(calls)).toHaveLength(1)
      expect(statusPosts(calls)[0]).toContain('state=failure')
    })
  })

  describe('runningNodeBinDir (#4158)', () => {
    it('returns the directory of the running Node when its major equals the .nvmrc major', () => {
      expect(runningNodeBinDir('24', { version: 'v24.22.3', execPath: '/vp/node/24.22.3/bin/node' })).toBe('/vp/node/24.22.3/bin')
    })

    it('returns null when the running Node has another major (#1065: pnpm exec once ran Node 26)', () => {
      expect(runningNodeBinDir('24', { version: 'v26.0.0', execPath: '/vp/node/26.0.0/bin/node' })).toBeNull()
    })

    it('does not match a major that only shares a prefix (2 against 24)', () => {
      expect(runningNodeBinDir('2', { version: 'v24.22.3', execPath: '/x/bin/node' })).toBeNull()
    })
  })

  it('substitutes <pr> and <sha>', async () => {
    script('echo-args.sh', 'echo "args: $1 $2"')
    const { io, out } = fakeIo(doneWhen('`cmd:` `./echo-args.sh <pr> <sha>`'))
    expect(await runDoneCheck(['o/r', '9'], io)).toBe(0)
    expect(out.join('')).toContain(`[${SHA.slice(0, 7)}] args: 9 ${SHA}`)
  })

  it('#1563: before the merge, a <merge sha> item is left for the merge commit and does not turn the status red', async () => {
    script('ok.sh', 'exit 0')
    script('after.sh', 'echo ran; exit 1')
    const { io, calls } = fakeIo(doneWhen('`cmd:` `./ok.sh`', '`cmd:` `./after.sh <merge sha>`'))
    expect(await runDoneCheck(['o/r', '9'], io)).toBe(0)
    expect(statusCall(calls)).toEqual(['api', `repos/o/r/statuses/${SHA}`, '-f', 'state=success', '-f', 'context=docketship/done-when', '-f', 'description=1 passed, 0 failed, 0 unrunnable, 1 after the merge of 2'])
    expect(commentCall(calls)?.[6]).toContain('**after-merge**: runs at the merge commit once the PR merges')
    expect(commentCall(calls)?.[6]).not.toContain('ran')
  })

  // docketship#4786: at the merge commit the `docketship` shim finds no dist/cli.js, so on a machine with no installed copy the item exits 1.
  const pkg = (fields: object): void => fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(fields))
  const BUILDS_DOCKETSHIP = { name: 'docketship', bin: { docketship: 'dist/cli.js' } }

  it.each([
    '`cmd:` `docketship verify-live <merge sha>` exits 0',
    'cmd: post-deploy `docketship policy o/r` exits 0',
    '`cmd:` post-deploy `pnpm install --frozen-lockfile && T=$(docketship gh-token o/r) && echo "$T"`',
    '`cmd:` post-deploy `docketship policy o/r && pnpm build`',
    '`cmd:` `./ok.sh` and `docketship verify-live <merge sha>`',
    '`cmd:` `docketship policy o/r` and `./after.sh <merge sha>`',
    '`cmd:` post-deploy `cd ../deployed && docketship policy o/r`',
    '`cmd:` post-deploy `npx docketship health` on the hub host exits 0 and prints `store`, `relay` and `hub` lines.',
    '`cmd:` post-deploy `npx -y docketship health` exits 0',
    '`cmd:` post-deploy `pnpm exec docketship health` exits 0',
  ])('holds the PR on an after-merge item that runs docketship with no build in a repo that builds it (#4786): %s', async (bullet) => {
    pkg(BUILDS_DOCKETSHIP)
    const ran: string[] = []
    const { io, calls } = fakeIo(doneWhen(bullet), { exec: async (command) => (ran.push(command), { code: 0, output: '' }) })
    expect(await runDoneCheck(['o/r', '9'], io)).toBe(1)
    expect(ran).toEqual([])
    expect(statusCall(calls)).toContain('state=failure')
    expect(commentCall(calls)?.[6]).toContain('**unrunnable**: the command runs `docketship` with no build before it')
    expect(commentCall(calls)?.[6]).toContain('pnpm build &&')
  })

  it.each([
    ['./dist/cli.js as its docketship bin', { name: 'x', bin: { docketship: './dist/cli.js' } }],
    ['one bin under the package name docketship', { name: 'docketship', bin: 'dist/cli.js' }],
  ])('reads a checkout with %s as one that builds docketship (#4786)', async (_why, fields) => {
    pkg(fields)
    const { io, calls } = fakeIo(doneWhen('`cmd:` `docketship verify-live <merge sha>`'))
    expect(await runDoneCheck(['o/r', '9'], io)).toBe(1)
    expect(commentCall(calls)?.[6]).toContain('**unrunnable**')
  })

  it.each([
    ['no package.json', null],
    ['a package.json with no bin', { name: 'flux' }],
    ['another bin', { name: 'flux', bin: { flux: 'dist/cli.js' } }],
    ['a docketship bin the checkout does not build into dist/cli.js', { name: 'x', bin: { docketship: 'bin/docketship.sh' } }],
    ['one dist/cli.js bin under another package name', { name: 'flux', bin: 'dist/cli.js' }],
  ])('leaves a bare docketship item for the merge commit in a repo with %s (#4786)', async (_why, fields) => {
    if (fields !== null) pkg(fields)
    const { io, calls } = fakeIo(doneWhen('`cmd:` `docketship verify-live <merge sha>` exits 0'))
    expect(await runDoneCheck(['o/r', '9'], io)).toBe(0)
    expect(commentCall(calls)?.[6]).toContain('**after-merge**')
  })

  it.each([
    ['its own build', ['`cmd:` post-deploy `pnpm install --frozen-lockfile --ignore-scripts && pnpm build && docketship verify-live <merge sha>`']],
    ['a build an earlier item runs in the same checkout', ['`cmd:` `pnpm build`', '`cmd:` `docketship verify-live <merge sha>`']],
    ['its own build ahead of npx docketship', ['`cmd:` post-deploy `pnpm install --frozen-lockfile --ignore-scripts && pnpm build && npx docketship health`']],
    ['a build a joined command runs first', ['`cmd:` `pnpm build` and `docketship verify-live <merge sha>`']],
    ['an argument that only names docketship', ['`cmd:` post-deploy `./count.sh docketship <merge sha>`']],
    ['a quoted search for the word', ['`cmd:` post-deploy `rg -c "x|docketship policy" notes.md`']],
  ])('leaves an after-merge item for the merge commit in a repo that builds docketship when it has %s (#4786)', async (_why, bullets) => {
    pkg(BUILDS_DOCKETSHIP)
    const { io, calls } = fakeIo(doneWhen(...bullets), { exec: async () => ({ code: 0, output: '' }) })
    expect(await runDoneCheck(['o/r', '9'], io)).toBe(0)
    expect(commentCall(calls)?.[6]).toContain('**after-merge**')
  })

  it('counts the build a journey: item runs ahead of a bare docketship item (#4786)', async () => {
    pkg(BUILDS_DOCKETSHIP)
    const sandboxSnapshot = async (): Promise<DriveSnapshot> => ({ url: 'http://127.0.0.1:1/', rows: [], banners: [] })
    const { io, calls } = fakeIo(doneWhen('`journey:` `picker/a`', '`cmd:` `docketship verify-live <merge sha>`'), { sandboxSnapshot })
    await runDoneCheck(['o/r', '9'], io)
    expect(commentCall(calls)?.[6]).toContain('**after-merge**')
    expect(commentCall(calls)?.[6]).not.toContain('**unrunnable**')
  })

  it('suggests, after a command-not-found item, a verify-live item that a repo that builds docketship leaves for the merge commit (#4786)', async () => {
    pkg(BUILDS_DOCKETSHIP)
    const first = fakeIo(doneWhen('`cmd:` `no-such-docket-cmd /api/runway` lists 3 accounts'))
    await runDoneCheck(['o/r', '9'], first.io)
    const posted = first.calls.find((c) => c[0] === 'issue' && c[1] === 'comment')?.[6] ?? ''
    const suggested = /`cmd:`[^`\n]*`[^`\n]*verify-live <merge sha>`/.exec(posted)?.[0] ?? 'no suggestion'
    const second = fakeIo(doneWhen(suggested))
    expect(await runDoneCheck(['o/r', '9'], second.io)).toBe(0)
    expect(commentCall(second.calls)?.[6]).toContain('**after-merge**')
  })

  it('#1563: a <merge sha> item with another placeholder stays unrunnable before the merge', async () => {
    const { io, calls } = fakeIo(doneWhen('`cmd:` `./after.sh <merge sha> <mystery>`'))
    expect(await runDoneCheck(['o/r', '9'], io)).toBe(1)
    expect(commentCall(calls)?.[6]).toContain('placeholder <mystery> has no value before the merge')
  })

  // docketship#4762: a bare `<merge sha>` span names when the item runs. The command is a later span.
  const AT_FIRST = '`cmd:` at `<merge sha>`: `./after.sh`'

  it('parses the span after a bare <merge sha> as the command (#4762)', () => {
    const [item] = parseDoneCheckItems(doneWhen('`cmd:` at `<merge sha>`: `pnpm build && node dist/cli.js lesson compact --closed --rekey-only` re-keys every item'))
    expect(item?.command).toBe('pnpm build && node dist/cli.js lesson compact --closed --rekey-only')
    expect(item?.skipped).toEqual([])
  })

  it.each(['<merge sha>', '<pr>', '<sha>', '<head sha>'])('never parses a lone %s span as a command (#4762)', (value) => {
    expect(parseDoneCheckItems(doneWhen(`\`cmd:\` \`${value}\``))[0]?.command).toBeNull()
  })

  it('leaves an item that names a bare <merge sha> before its command for the merge commit and runs none of it (#4762)', async () => {
    const ran: string[] = []
    const { io, calls } = fakeIo(doneWhen('`cmd:` `./ok.sh`', `${AT_FIRST} and \`./joined.sh\` known-bad: \`./bad.sh\``), { exec: async (command) => (ran.push(command), { code: 0, output: '' }) })
    expect(await runDoneCheck(['o/r', '9'], io)).toBe(0)
    expect(ran).toEqual(['./ok.sh'])
    expect(statusCall(calls)).toContain('description=1 passed, 0 failed, 0 unrunnable, 1 after the merge of 2')
  })

  it('runs an item that names a bare <head sha> before its command before the merge (#4762)', async () => {
    const ran: string[] = []
    const { io } = fakeIo(doneWhen('`cmd:` at `<head sha>`: `./ok.sh`'), { exec: async (command) => (ran.push(command), { code: 0, output: '' }) })
    expect(await runDoneCheck(['o/r', '9'], io)).toBe(0)
    expect(ran).toEqual(['./ok.sh'])
  })

  // docketship#4323: a check only a deploy can pass is marked `post-deploy`; before the merge it is left for the merge commit, so the held PR does not read red.
  it.each([
    ['the backticked tag', '`cmd:` post-deploy `./deployed.sh` exits 0'],
    ['the plain tag', 'cmd: post-deploy `./deployed.sh` exits 0'],
    ['the checkbox form', '[ ] `cmd:` post-deploy `./deployed.sh` exits 0'],
  ])('leaves a post-deploy item (%s) for the merge commit and posts a success status', async (_form, bullet) => {
    script('ok.sh', 'exit 0')
    script('deployed.sh', 'echo dev alarms: 0; exit 1')
    const { io, calls, out } = fakeIo(doneWhen('`cmd:` `./ok.sh`', bullet))
    expect(await runDoneCheck(['o/r', '9'], io)).toBe(0)
    expect(statusCall(calls)).toEqual(['api', `repos/o/r/statuses/${SHA}`, '-f', 'state=success', '-f', 'context=docketship/done-when', '-f', 'description=1 passed, 0 failed, 0 unrunnable, 1 after the merge of 2'])
    expect(commentCall(calls)?.[6]).toContain('**after-merge**: runs at the merge commit once the PR merges')
    expect(out.join('')).not.toContain('dev alarms')
  })

  it('still runs, and fails, an item that only mentions post-deploy after its command', async () => {
    script('deployed.sh', 'exit 1')
    const { io, calls } = fakeIo(doneWhen('`cmd:` `./deployed.sh` exits 0 with no post-deploy step'))
    expect(await runDoneCheck(['o/r', '9'], io)).toBe(1)
    expect(statusCall(calls)).toContain('state=failure')
  })

  // docketship#1084: a journey: item runs through the journey runner on a sandbox picker built from the checkout.
  describe('journey: items', () => {
    const snapshot = (rows = 4): DriveSnapshot => ({
      url: 'http://127.0.0.1:1/',
      rows: Array.from({ length: rows }, (_, i) => ({ key: `story:o/r#${i}`, id: `#${i}`, title: 'A story', state: 'Ready', section: 'you:ready', actions: [{ op: 'start', text: 'Start', disabled: false }] })),
      banners: [],
    })
    function featureMap(...journeys: string[]): void {
      fs.mkdirSync(path.join(dir, 'verify', 'features'), { recursive: true })
      fs.writeFileSync(path.join(dir, 'verify', 'features', 'picker.md'), `# Picker\n\n## Journeys\n\n${journeys.map((j) => `- ${j}`).join('\n')}\n`)
    }
    function withSandbox(read: () => Promise<DriveSnapshot>) {
      const reads: string[] = []
      return { reads, sandboxSnapshot: async (checkoutDir: string) => (reads.push(checkoutDir), read()) }
    }

    it('passes a journey whose checks hold on the checkout\'s sandbox page, prints its line with the head SHA, and posts a success status', async () => {
      featureMap('start-a-story: rows >= 1; action start')
      const sandbox = withSandbox(async () => snapshot())
      const { io, calls, out } = fakeIo(doneWhen('`journey:` `picker/start-a-story`'), sandbox)
      expect(await runDoneCheck(['o/r', '9'], io)).toBe(0)
      expect(sandbox.reads).toEqual([dir])
      expect(out.join('')).toContain(`[${SHA.slice(0, 7)}] journey picker/start-a-story: pass (rows >= 1; action start)`)
      expect(commentCall(calls)?.[6]).toContain('**pass**')
      expect(statusCall(calls)).toContain('state=success')
    })

    it('runs a journey written with a checkbox (#4795)', async () => {
      featureMap('start-a-story: rows >= 1; action start')
      const sandbox = withSandbox(async () => snapshot())
      const { io, calls, out } = fakeIo(doneWhen('[ ] `journey:` `picker/start-a-story`'), sandbox)
      expect(await runDoneCheck(['o/r', '9'], io)).toBe(0)
      expect(sandbox.reads).toEqual([dir])
      expect(out.join('')).toContain(`[${SHA.slice(0, 7)}] journey picker/start-a-story: pass (rows >= 1; action start)`)
      expect(statusCall(calls)).toContain('description=1 passed, 0 failed, 0 unrunnable of 1')
    })

    it('fails a journey whose check does not hold, with the check and the page in its output', async () => {
      featureMap('crowded: rows >= 9')
      const { io, calls, out } = fakeIo(doneWhen('`journey:` `picker/crowded`'), withSandbox(async () => snapshot(4)))
      expect(await runDoneCheck(['o/r', '9'], io)).toBe(1)
      expect(out.join('')).toContain(`[${SHA.slice(0, 7)}] journey picker/crowded: fail (rows >= 9: the page lists 4 rows)`)
      expect(commentCall(calls)?.[6]).toContain('**fail**: rows >= 9: the page lists 4 rows')
      expect(statusCall(calls)).toContain('state=failure')
    })

    it('builds the sandbox once for several journey: items and keeps a cmd: item in its place', async () => {
      featureMap('a: rows >= 1', 'b: rows >= 2')
      script('c.sh', 'echo between')
      const sandbox = withSandbox(async () => snapshot())
      const { io, out } = fakeIo(doneWhen('`journey:` `picker/a`', '`cmd:` `./c.sh`', '`journey:` `picker/b`'), sandbox)
      expect(await runDoneCheck(['o/r', '9'], io)).toBe(0)
      expect(sandbox.reads).toHaveLength(1)
      expect(out.join('')).toMatch(/journey picker\/a: pass[\s\S]*between[\s\S]*journey picker\/b: pass/)
    })

    it('fails a journey the checkout\'s feature map does not define', async () => {
      featureMap('a: rows >= 1')
      const { io, calls } = fakeIo(doneWhen('`journey:` `picker/missing`'), withSandbox(async () => snapshot()))
      expect(await runDoneCheck(['o/r', '9'], io)).toBe(1)
      expect(commentCall(calls)?.[6]).toContain('**fail**: the feature map has no journey picker/missing')
    })

    it('fails every journey with the cause when the sandbox cannot be built or read', async () => {
      featureMap('a: rows >= 1')
      const { io, calls } = fakeIo(doneWhen('`journey:` `picker/a`'), withSandbox(async () => { throw new Error('pnpm build exited 1') }))
      expect(await runDoneCheck(['o/r', '9'], io)).toBe(1)
      expect(commentCall(calls)?.[6]).toContain('cannot read the live page: pnpm build exited 1')
    })

    it('reports a journey: item as unrunnable when this machine has no sandbox runner', async () => {
      featureMap('a: rows >= 1')
      const { io, calls } = fakeIo(doneWhen('`journey:` `picker/a`'))
      expect(await runDoneCheck(['o/r', '9'], io)).toBe(1)
      expect(commentCall(calls)?.[6]).toContain('unrunnable**: this machine has no sandbox runner for journey: items')
    })

    it('reports a journey: item that names no <feature>/<name> as unrunnable', async () => {
      featureMap('a: rows >= 1')
      const sandbox = withSandbox(async () => snapshot())
      const { io, calls } = fakeIo(doneWhen('`journey:` the picker lists a story'), sandbox)
      expect(await runDoneCheck(['o/r', '9'], io)).toBe(1)
      expect(commentCall(calls)?.[6]).toContain('unrunnable**: the item names no <feature>/<name> journey')
      expect(sandbox.reads).toEqual([])
    })
  })

  // docketship#4144: a flux PR's journey: item runs through the checkout's own `scripts/flux-ctl` and posts `docketship/journeys`.
  describe('journey: items on a flux PR (#4144)', () => {
    const FLUX = 'acme/widgets'
    const fluxStatuses = (calls: string[][], context: string) => calls.find((c) => c[0] === 'api' && c[1] === `repos/${FLUX}/statuses/${SHA}` && c.includes(`context=${context}`))
    /** A `scripts/flux-ctl` that logs each subcommand to `flux-calls.log` and prints `journeyOut` with exit `journeyExit` for `journey`. */
    function fluxCtl(journeyOut: string, journeyExit = 0, upExit = 0): void {
      fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true })
      fs.writeFileSync(path.join(dir, 'journey-out.txt'), journeyOut)
      fs.writeFileSync(
        path.join(dir, 'scripts', 'flux-ctl'),
        `#!/bin/sh\necho "$*" >> "${dir}/flux-calls.log"\ncase "$1" in\n  up) exit ${upExit} ;;\n  journey) cat "${dir}/journey-out.txt"; exit ${journeyExit} ;;\nesac\nexit 0\n`,
        { mode: 0o755 },
      )
    }
    const fluxCalls = (): string[] => (fs.existsSync(path.join(dir, 'flux-calls.log')) ? fs.readFileSync(path.join(dir, 'flux-calls.log'), 'utf8').trim().split('\n') : [])
    const sandboxNeverRuns = { sandboxSnapshot: async (): Promise<DriveSnapshot> => { throw new Error('the picker sandbox must not run for a flux PR') } }

    it('runs up, journey and down in the head checkout, reports pass for "result":"pass", and posts a success docketship/journeys status', async () => {
      fluxCtl('{"result":"pass","journey":"templates/sections"}\n')
      const { io, calls, out } = fakeIo(doneWhen('`journey:` `templates/sections`'), sandboxNeverRuns)
      expect(await runDoneCheck([FLUX, '9'], io)).toBe(0)
      expect(fluxCalls()).toEqual(['up', 'journey templates/sections', 'down'])
      expect(out.join('')).toContain(`[${SHA.slice(0, 7)}] {"result":"pass","journey":"templates/sections"}`)
      expect(commentCall(calls)?.[6]).toContain('**pass**')
      const journeys = fluxStatuses(calls, 'docketship/journeys')
      expect(journeys).toContain('state=success')
      expect(journeys?.find((a) => a.startsWith('description='))).toContain('1 passed, 0 failed, 0 unrunnable of 1')
    })

    it('fails naming failedStep for "result":"fail", keeps the evidence lines, and posts a failure status', async () => {
      fluxCtl('{"result":"fail","failedStep":"expect heading \\"Sections\\"","screenshots":["/tmp/shot.png"]}\n', 1)
      const { io, calls, out } = fakeIo(doneWhen('`journey:` `templates/sections`'), sandboxNeverRuns)
      expect(await runDoneCheck([FLUX, '9'], io)).toBe(1)
      expect(commentCall(calls)?.[6]).toContain('**fail**: journey templates/sections failed at step: expect heading "Sections"')
      expect(out.join('')).toContain('/tmp/shot.png')
      const journeys = fluxStatuses(calls, 'docketship/journeys')
      expect(journeys).toContain('state=failure')
      expect(journeys?.find((a) => a.startsWith('description='))).toContain('0 passed, 1 failed, 0 unrunnable of 1')
      expect(fluxCalls()).toEqual(['up', 'journey templates/sections', 'down'])
    })

    it('stops the stack once for several journey items, and still stops it when the journey fails', async () => {
      fluxCtl('{"result":"fail","failedStep":"s"}\n', 1)
      const { io } = fakeIo(doneWhen('`journey:` `templates/sections`', '`journey:` `templates/list`'), sandboxNeverRuns)
      await runDoneCheck([FLUX, '9'], io)
      expect(fluxCalls()).toEqual(['up', 'journey templates/sections', 'journey templates/list', 'down'])
    })

    it('reports unrunnable and an error status when the checkout has no scripts/flux-ctl', async () => {
      const { io, calls } = fakeIo(doneWhen('`journey:` `templates/sections`'), sandboxNeverRuns)
      expect(await runDoneCheck([FLUX, '9'], io)).toBe(1)
      expect(commentCall(calls)?.[6]).toContain('**unrunnable**: scripts/flux-ctl is not in the checkout')
      const journeys = fluxStatuses(calls, 'docketship/journeys')
      expect(journeys).toContain('state=error')
      expect(journeys?.find((a) => a.startsWith('description='))).toContain('0 passed, 0 failed, 1 unrunnable of 1')
    })

    it('reports unrunnable, runs no journey and still stops the stack when scripts/flux-ctl up fails', async () => {
      fluxCtl('{"result":"pass"}\n', 0, 3)
      const { io, calls } = fakeIo(doneWhen('`journey:` `templates/sections`'), sandboxNeverRuns)
      expect(await runDoneCheck([FLUX, '9'], io)).toBe(1)
      expect(fluxCalls()).toEqual(['up', 'down'])
      expect(commentCall(calls)?.[6]).toContain('**unrunnable**: scripts/flux-ctl up exited 3')
      expect(fluxStatuses(calls, 'docketship/journeys')).toContain('state=error')
    })

    it('reads "result":"error" as a journey that did not run: unrunnable with flux\'s reason, an error status, and the stack still stops (#4154)', async () => {
      fluxCtl('{"result":"error","reason":"no such journey: templates/sections"}\n', 1)
      const { io, calls } = fakeIo(doneWhen('`journey:` `templates/sections`'), sandboxNeverRuns)
      expect(await runDoneCheck([FLUX, '9'], io)).toBe(1)
      expect(commentCall(calls)?.[6]).toContain('**unrunnable**: journey templates/sections did not run: no such journey: templates/sections')
      const journeys = fluxStatuses(calls, 'docketship/journeys')
      expect(journeys).toContain('state=error')
      expect(journeys?.find((a) => a.startsWith('description='))).toContain('0 passed, 0 failed, 1 unrunnable of 1')
      expect(fluxCalls()).toEqual(['up', 'journey templates/sections', 'down'])
    })

    it('posts failure, not error, when one journey failed and another did not run (#4154)', async () => {
      fluxCtl('{"result":"fail","failedStep":"s"}\n', 1)
      fs.writeFileSync(path.join(dir, 'scripts', 'flux-ctl'), `#!/bin/sh\necho "$*" >> "${dir}/flux-calls.log"\ncase "$2" in\n  templates/a) echo '{"result":"fail","failedStep":"s"}'; exit 1 ;;\n  templates/b) echo '{"result":"error","reason":"no stack"}'; exit 1 ;;\nesac\nexit 0\n`, { mode: 0o755 })
      const { io, calls } = fakeIo(doneWhen('`journey:` `templates/a`', '`journey:` `templates/b`'), sandboxNeverRuns)
      expect(await runDoneCheck([FLUX, '9'], io)).toBe(1)
      const journeys = fluxStatuses(calls, 'docketship/journeys')
      expect(journeys).toContain('state=failure')
      expect(journeys?.find((a) => a.startsWith('description='))).toContain('0 passed, 1 failed, 1 unrunnable of 2')
    })

    it('reads a journey the runner killed at its time limit as unrunnable, not as a failure without a result (#4327)', async () => {
      fluxCtl('{"result":"pass"}\n', 0)
      const { io, calls } = fakeIo(doneWhen('`journey:` `templates/sections`'), { ...sandboxNeverRuns, exec: async (command, opts) => (command.includes('journey') ? { code: null, output: '', timedOut: true } : realExec(command, opts)) })
      expect(await runDoneCheck([FLUX, '9'], io)).toBe(1)
      expect(commentCall(calls)?.[6]).toContain('**unrunnable**: timed out after 10 min')
      expect(fluxStatuses(calls, 'docketship/journeys')).toContain('state=error')
    })

    it('fails a journey that printed no result', async () => {
      fluxCtl('boom\n', 1)
      const { io, calls } = fakeIo(doneWhen('`journey:` `templates/sections`'), sandboxNeverRuns)
      expect(await runDoneCheck([FLUX, '9'], io)).toBe(1)
      expect(commentCall(calls)?.[6]).toContain('**fail**: scripts/flux-ctl journey templates/sections printed no result (exit 1)')
    })

    it('posts no docketship/journeys status for a flux PR with only cmd: items, and none for a docketship PR with a journey item', async () => {
      script('a.sh', 'echo ok')
      const cmdOnly = fakeIo(doneWhen('`cmd:` `./a.sh`'))
      await runDoneCheck([FLUX, '9'], cmdOnly.io)
      expect(fluxStatuses(cmdOnly.calls, 'docketship/journeys')).toBeUndefined()
      fs.mkdirSync(path.join(dir, 'verify', 'features'), { recursive: true })
      fs.writeFileSync(path.join(dir, 'verify', 'features', 'picker.md'), '# Picker\n\n## Journeys\n\n- a: rows >= 1\n')
      const picker = fakeIo(doneWhen('`journey:` `picker/a`'), { sandboxSnapshot: async () => ({ url: 'http://127.0.0.1:1/', rows: [{ key: 'k', id: '#1', title: 't', state: 'Ready', section: 'you:ready', actions: [] }], banners: [] }) })
      await runDoneCheck(['o/r', '9'], picker.io)
      expect(picker.calls.some((c) => c.includes('context=docketship/journeys'))).toBe(false)
    })
  })

  // docketship#4308: a plain `- cmd:` line the parser skips (#4265) is named on the PR, whether or not another item ran.
  describe('a skipped plain cmd: line (#4308)', () => {
    const SKIPPED = '- cmd: production serves `/ko/`.'
    const skippedBody = (...bullets: string[]): string => `intro\n\n## Done when\n\n${bullets.join('\n')}\n\n## Won't\n\n- nothing\n`
    const prComments = (calls: string[][]) => calls.filter((c) => c[0] === 'pr' && c[1] === 'comment').map((c) => c[6] ?? '')
    const skippedComments = (calls: string[][]) => prComments(calls).filter((b) => b.includes('docketship:cmd-line-skipped'))

    it('quotes the skipped line in a PR comment when another cmd: item runs, and leaves the status at its result', async () => {
      script('a.sh', 'echo ok')
      const { io, calls } = fakeIo(skippedBody('- `cmd:` `./a.sh`', SKIPPED))
      expect(await runDoneCheck(['o/r', '9'], io)).toBe(0)
      const [comment] = skippedComments(calls)
      expect(comment).toContain(SKIPPED)
      expect(comment).toContain(`sha=${SHA}`)
      expect(statusCall(calls)).toContain('state=success')
      expect(statusCall(calls)).toContain('description=1 passed, 0 failed, 0 unrunnable of 1')
    })

    it('tells the PR which line was skipped when it is the story\'s only cmd: line, and posts no status', async () => {
      const { io, calls } = fakeIo(skippedBody('- test: something', SKIPPED))
      expect(await executeDoneCheck(['o/r', '9'], io)).toMatchObject({ code: 1, outcome: null, noItems: true })
      expect(skippedComments(calls)).toHaveLength(1)
      expect(skippedComments(calls)[0]).toContain(SKIPPED)
      expect(statusCall(calls)).toBeUndefined()
    })

    it('posts the comment once per head sha', async () => {
      const first = fakeIo(skippedBody('- test: something', SKIPPED))
      await runDoneCheck(['o/r', '9'], first.io)
      const marker = skippedComments(first.calls)[0]?.split('\n')[0] ?? ''
      expect(marker).toContain('docketship:cmd-line-skipped')
      const second = fakeIo(skippedBody('- test: something', SKIPPED), {}, '', marker)
      await runDoneCheck(['o/r', '9'], second.io)
      expect(skippedComments(second.calls)).toEqual([])
    })

    it('posts nothing about a line when the story has no skipped line, and runs no skipped line', async () => {
      script('a.sh', 'echo ok')
      const { io, calls } = fakeIo(skippedBody('- `cmd:` `./a.sh`'))
      await runDoneCheck(['o/r', '9'], io)
      expect(skippedComments(calls)).toEqual([])
    })

    it('posts no skipped-line comment when the run skips comments', async () => {
      const { io, calls } = fakeIo(skippedBody('- test: something', SKIPPED))
      await executeDoneCheck(['o/r', '9'], io, { comment: false })
      expect(skippedComments(calls)).toEqual([])
    })
  })

  describe('a rerun at a red head whose bodies hold no item (#4789)', () => {
    const REWRITTEN = doneWhen('`test:` something', 'owner: James reads the page.')
    const field = (call: string[] | undefined, name: string): string | undefined => call?.find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1)
    /** What `gh api repos/o/r/commits/<sha>/status` answers when the head's `docketship/done-when` is `held`; nothing when it has none. */
    const rerun = (held: { state: string; description: string } | null) => {
      const calls: string[][] = []
      const gh = fakeGitHub({ run: (args) => {
        calls.push([...args])
        if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ headRefOid: SHA, body: 'Closes #7', closingIssuesReferences: [{ number: 7 }] })
        if (args[0] === 'api' && args[1] === `repos/o/r/commits/${SHA}/status`) return held === null ? '' : `${JSON.stringify({ ...held, context: 'docketship/done-when' })}\n`
        return sourceReply(args, { 7: REWRITTEN }) ?? ''
      } })
      return { ...fakeIo(REWRITTEN, { gh }), calls }
    }
    /** The status a real run posts for one failing `cmd:` item. */
    const redFromItemRun = async (...more: string[]): Promise<{ state: string; description: string }> => {
      script('a.sh', 'exit 1')
      const first = fakeIo(doneWhen('`cmd:` `./a.sh`', ...more))
      await runDoneCheck(['o/r', '9'], first.io)
      return { state: field(statusCall(first.calls), 'state') ?? '', description: field(statusCall(first.calls), 'description') ?? '' }
    }

    it.each([
      ['a failed item', []],
      ['a failed item and an open owner: item', [`owner: ${'James reads the long page. '.repeat(8)}`]],
    ])('replaces the failure of %s with a success that says no item is left', async (_name, more) => {
      const held = await redFromItemRun(...more)
      expect(held.state).toBe('failure')
      const { io, calls } = rerun(held)

      expect(await executeDoneCheck(['o/r', '9'], io)).toEqual({ code: 0, outcome: null, noItems: true })

      expect(field(statusCall(calls), 'state')).toBe('success')
      expect(field(statusCall(calls), 'context')).toBe('docketship/done-when')
      expect(field(statusCall(calls), 'description')).toBe('no cmd: or journey: item is left to run; the earlier failure no longer applies')
    })

    it.each([
      ['no docketship/done-when status', null],
      ['a success status', { state: 'success', description: '1 passed, 0 failed, 0 unrunnable of 1' }],
      ['a pending status of another kind', { state: 'pending', description: 'waiting for a person' }],
      ['a failure that done-check did not word', { state: 'failure', description: 'blocked by a person' }],
    ])('posts no status over a head with %s', async (_name, held) => {
      const { io, calls, err } = rerun(held)

      expect(await executeDoneCheck(['o/r', '9'], io)).toEqual({ code: 1, outcome: null, noItems: true })

      expect(statusCall(calls)).toBeUndefined()
      expect(err.join('')).toContain('no status posted')
    })
  })

  // docketship#4815: removing every journey: line leaves no run that would post docketship/journeys again.
  describe('a red docketship/journeys status on a flux head with no journey: item left (#4815)', () => {
    const FLUX = 'acme/widgets'
    const field = (call: string[] | undefined, name: string): string | undefined => call?.find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1)
    const posted = (calls: string[][], context: string) => calls.filter((c) => c[0] === 'api' && c[1]?.endsWith(`/statuses/${SHA}`) && c.includes(`context=${context}`))
    type Held = { state: string; description: string }
    /** A run whose closing issue reads `body`, on a head whose newest statuses are `held`, by context. */
    const rerun = (body: string, held: Record<string, Held>, repo = FLUX) => {
      const calls: string[][] = []
      const gh = fakeGitHub({ run: (args) => {
        calls.push([...args])
        if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ headRefOid: SHA, body: 'Closes #7', closingIssuesReferences: [{ number: 7 }] })
        if (args[0] === 'api' && args[1] === `repos/${repo}/commits/${SHA}/status`) {
          const context = Object.keys(held).find((name) => args.some((a) => a.includes(`"${name}"`)))
          return context === undefined ? '' : `${JSON.stringify({ ...held[context], context })}\n`
        }
        return sourceReply(args, { 7: body }) ?? ''
      } })
      return { ...fakeIo(body, { gh }), calls }
    }
    /** The `docketship/journeys` status a real run posts for one journey item whose flux-ctl prints `out`. */
    const journeysFromRun = async (out: string): Promise<Held> => {
      fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true })
      fs.writeFileSync(path.join(dir, 'scripts', 'flux-ctl'), `#!/bin/sh\n[ "$1" = journey ] && echo '${out}'\nexit 0\n`, { mode: 0o755 })
      const first = fakeIo(doneWhen('`journey:` `templates/sections`'))
      await runDoneCheck([FLUX, '9'], first.io)
      const call = first.calls.find((c) => c.includes('context=docketship/journeys'))
      return { state: field(call, 'state') ?? '', description: field(call, 'description') ?? '' }
    }
    const RED_RUNS = [
      ['failure', '{"result":"fail","failedStep":"s"}'],
      ['error', '{"result":"error","reason":"no stack"}'],
    ] as const
    const NO_JOURNEY_LEFT = 'no journey: item is left to run; the earlier result no longer applies'

    it.each(RED_RUNS)('replaces a %s with a success when the bodies keep a passing cmd: item', async (state, out) => {
      const held = await journeysFromRun(out)
      expect(held.state).toBe(state)
      script('a.sh', 'echo ok')
      const { io, calls } = rerun(doneWhen('`cmd:` `./a.sh`'), { 'docketship/journeys': held })

      expect(await runDoneCheck([FLUX, '9'], io)).toBe(0)

      const journeys = posted(calls, 'docketship/journeys')
      expect(journeys).toHaveLength(1)
      expect(field(journeys[0], 'state')).toBe('success')
      expect(field(journeys[0], 'description')).toBe(NO_JOURNEY_LEFT)
    })

    it.each(RED_RUNS)('replaces a %s with a success when the bodies hold no item, and exits 0', async (_state, out) => {
      const held = await journeysFromRun(out)
      const { io, calls } = rerun(doneWhen('`test:` something'), { 'docketship/journeys': held })

      expect(await executeDoneCheck([FLUX, '9'], io)).toEqual({ code: 0, outcome: null, noItems: true })

      const journeys = posted(calls, 'docketship/journeys')
      expect(journeys).toHaveLength(1)
      expect(field(journeys[0], 'state')).toBe('success')
      expect(field(journeys[0], 'description')).toBe(NO_JOURNEY_LEFT)
      expect(posted(calls, 'docketship/done-when')).toEqual([])
    })

    it('replaces both red statuses on a head with no item left', async () => {
      const held = await journeysFromRun(RED_RUNS[0][1])
      const { io, calls } = rerun(doneWhen('`test:` something'), { 'docketship/journeys': held, 'docketship/done-when': { state: 'failure', description: '0 passed, 1 failed, 0 unrunnable of 1' } })

      expect(await runDoneCheck([FLUX, '9'], io)).toBe(0)

      expect(posted(calls, 'docketship/done-when').map((c) => field(c, 'state'))).toEqual(['success'])
      expect(posted(calls, 'docketship/journeys').map((c) => field(c, 'state'))).toEqual(['success'])
    })

    const KEPT: Array<[string, Record<string, Held>]> = [
      ['no docketship/journeys status', {}],
      ['a success docketship/journeys status', { 'docketship/journeys': { state: 'success', description: '1 passed, 0 failed, 0 unrunnable of 1' } }],
      ['a failure that done-check did not word', { 'docketship/journeys': { state: 'failure', description: 'blocked by a person' } }],
    ]

    it.each(KEPT)('posts no docketship/journeys status for a cmd:-only run on a head with %s', async (_name, held) => {
      script('a.sh', 'echo ok')
      const { io, calls } = rerun(doneWhen('`cmd:` `./a.sh`'), held)

      expect(await runDoneCheck([FLUX, '9'], io)).toBe(0)

      expect(posted(calls, 'docketship/journeys')).toEqual([])
    })

    it.each(KEPT)('posts no status for a run with no item on a head with %s', async (_name, held) => {
      const { io, calls, err } = rerun(doneWhen('`test:` something'), held)

      expect(await executeDoneCheck([FLUX, '9'], io)).toEqual({ code: 1, outcome: null, noItems: true })

      expect(calls.filter((c) => c[1]?.endsWith(`/statuses/${SHA}`))).toEqual([])
      expect(err.join('')).toContain('no status posted')
    })

    it('reads no docketship/journeys status in a repo that runs no flux journeys', async () => {
      const { io, calls } = rerun(doneWhen('`test:` something'), { 'docketship/journeys': { state: 'failure', description: '0 passed, 1 failed, 0 unrunnable of 1' } }, 'o/r')

      expect(await runDoneCheck(['o/r', '9'], io)).toBe(1)

      expect(calls.some((c) => c.some((a) => a.includes('docketship/journeys')))).toBe(false)
    })
  })

  it('posts nothing and exits 1 when the PR has no cmd: or journey: items', async () => {
    const { io, calls, err } = fakeIo(doneWhen('`test:` something'))
    expect(await runDoneCheck(['o/r', '9'], io)).toBe(1)
    expect(statusCall(calls)).toBeUndefined()
    expect(err.join('')).toContain('no cmd: or journey: Done-when items')
  })

  it('reports noItems on the run result so a caller can tell it from a failed run (#2352)', async () => {
    const { io } = fakeIo(doneWhen('`test:` something'))
    expect(await executeDoneCheck(['o/r', '9'], io)).toMatchObject({ code: 1, outcome: null, noItems: true })
  })

  it('exits 2 with usage on a bad argument', async () => {
    const { io, err } = fakeIo('')
    expect(await runDoneCheck(['o/r'], io)).toBe(2)
    expect(err.join('')).toContain('usage: docketship done-check')
  })

  // docketship#1221: Example-Org/example-app#1590's three cmd: lines. The first backticked span of the first two is a
  // filename or a `<slug>` path pattern, not the command; the parser must skip it and run the real span.
  it('runs the PR #1590 Done-when lines: a prose lead-in naming a bare filename does not run that filename', async () => {
    fs.writeFileSync(path.join(dir, 'CLAUDE.md'), '## MISTAKES.md\n\nEntries live in `mistakes/`.\n')
    fs.writeFileSync(path.join(dir, 'MISTAKES.md'), '# Mistakes\n\n## 2026-10-26 an entry\n\nAdd a file in `mistakes/`.\n')
    fs.mkdirSync(path.join(dir, 'mistakes'))
    const body = fs.readFileSync(path.join(import.meta.dirname, '../fixtures/done-check/pr-1590-done-when.md'), 'utf8')
    const { io, calls, out } = fakeIo(body, {
      exec: async (command, opts) => {
        if (!command.startsWith('git diff ')) return realExec(command, opts)
        return { code: 0, output: 'MISTAKES.md\nmistakes/2026-10-26-a.md\n' }
      },
    })
    // The first item says its `grep -c` prints `0`; this checkout's MISTAKES.md holds one entry, so that item fails (#4277).
    expect(await runDoneCheck(['o/r', '9'], io)).toBe(1)
    expect(commentCall(calls)?.[6]).toContain('**fail**: printed `1`, the item says it prints `0`')
    expect(out.join('')).toContain('Entries live in `mistakes/`.')
    expect(out.join('')).toContain('MISTAKES.md\n')
    expect(commentCall(calls)?.[6]).not.toContain('command not found')
    expect(statusCall(calls)).toContain('description=2 passed, 1 failed, 0 unrunnable of 3')
  })

  it('a path pattern with <slug> as the only span is unrunnable for having no command, not for a placeholder', async () => {
    const { io, calls } = fakeIo(doneWhen('`cmd:` entries live one per file in `mistakes/YYYY-MM-DD-<slug>.md`'))
    expect(await runDoneCheck(['o/r', '9'], io)).toBe(1)
    expect(commentCall(calls)?.[6]).toContain('unrunnable**: the item has no command in backticks')
    expect(commentCall(calls)?.[6]).not.toContain('placeholder')
  })
})

describe('done-check parsing', () => {
  it('reads only bullets under the Done when heading', () => {
    const items = parseDoneCheckItems('- `cmd:` `outside`\n\n## Done when\n\n- `test:` t\n- `cmd:` `a --x exits 2`\n- `James:` j\n\n## Won\'t\n\n- `cmd:` `after`\n')
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ tag: 'cmd', command: 'a --x', expectExit: 2, knownBad: null })
    expect(parseDoneCheckItems('## Done when\n- `cmd:` `c` known-bad: `d --bad`\n')[0]).toMatchObject({ command: 'c', knownBad: 'd --bad' })
    expect(parseDoneCheckItems('## Done when\n- `journey:` `picker/start-a-story`\n- `journey:` prose only\n').map((i) => i.journeyRef)).toEqual(['picker/start-a-story', null])
  })

  it('#3696: reads bullets under a line-leading Done when: and under ## Done-when, up to Won\'t:', () => {
    expect(parseDoneCheckItems("Why.\n\nDone when:\n- `cmd:` `a`\n\nWon't:\n- `cmd:` `after`\n").map((i) => i.command)).toEqual(['a'])
    expect(parseDoneCheckItems("## Done-when\n\n- [ ] `cmd:` `b`\n").map((i) => i.command)).toEqual(['b'])
    expect(parseDoneCheckItems("**Done when:** `cmd:` `c`\n")).toEqual([])
  })

  it('#4757: a Done-when: line under ## Handoff does not reopen the section for the ticked cmd: bullet below it', () => {
    const handoff = '## Handoff\n\nDone-when:\n- [x] `cmd:` the two-file vitest command on `a8f45f627`: 2 passed\n'
    expect(parseDoneCheckItems(`## Done when\n\n- \`cmd:\` \`a\`\n\n## Won't\n\n- none\n\n${handoff}`).map((i) => i.command)).toEqual(['a'])
    // A body whose only section is the inline form still reads its items (#3696), and an inline line after a non-Handoff heading still opens.
    expect(parseDoneCheckItems("Why.\n\nDone when:\n- `cmd:` `a`\n\nWon't:\n- none\n\n## Handoff\n\nDone when:\n- [x] `cmd:` `b`\n").map((i) => i.command)).toEqual(['a'])
    expect(parseDoneCheckItems('## Notes\n\nDone when:\n- `cmd:` `c`\n').map((i) => i.command)).toEqual(['c'])
  })

  it('#4757: done-check runs only the items under ## Done when when ## Handoff holds a Done-when: line and a ticked cmd: bullet', async () => {
    const body = `${doneWhen('`cmd:` `true`')}\n## Handoff\n\nDone-when:\n- [x] \`cmd:\` the two-file vitest command on \`a8f45f627\`: 2 passed\n`
    const { io, calls } = fakeIo(body)
    expect(await runDoneCheck(['o/r', '9'], io)).toBe(0)
    expect(statusCall(calls)).toContain('description=1 passed, 0 failed, 0 unrunnable of 1')
  })

  it('reads a checkbox cmd: bullet, with or without backticks around the tag (#3500)', () => {
    const items = parseDoneCheckItems('## Done when\n- [ ] cmd: x\n- [ ] `cmd:` x\n- [x] `cmd:` `pnpm test`\n- [X] cmd: `pnpm lint exits 2`\n')
    expect(items.map((i) => ({ tag: i.tag, text: i.text, command: i.command, expectExit: i.expectExit }))).toEqual([
      { tag: 'cmd', text: 'cmd: x', command: null, expectExit: 0 },
      { tag: 'cmd', text: 'cmd: x', command: null, expectExit: 0 },
      { tag: 'cmd', text: 'cmd: `pnpm test`', command: 'pnpm test', expectExit: 0 },
      { tag: 'cmd', text: 'cmd: `pnpm lint exits 2`', command: 'pnpm lint', expectExit: 2 },
    ])
  })

  it('a checkbox bullet with another tag, or a line that only mentions cmd:, is not an item (#3500)', () => {
    expect(parseDoneCheckItems('## Done when\n- [ ] `test:` `pnpm test`\n- journey: a/b\n- [ ] the cmd: line\n- the cmd: `pnpm test` line\n')).toEqual([])
  })

  it('reads a checkbox journey: bullet, ticked or not, with or without backticks around the tag (#4795)', () => {
    const items = parseDoneCheckItems('## Done when\n- [ ] `journey:` `a/b`\n- [x] `journey:` c/d\n* [X] journey: `e/f`\n- [ ] journey: g/h\n')
    expect(items.map((i) => ({ tag: i.tag, journeyRef: i.journeyRef }))).toEqual(['a/b', 'c/d', 'e/f', 'g/h'].map((journeyRef) => ({ tag: 'journey', journeyRef })))
  })

  it('keeps a checkbox journey: bullet it cannot read as an item with no ref, and reads checkbox prose after a plain tag as no item (#4795)', () => {
    const items = parseDoneCheckItems('## Done when\n- [ ] `journey:` the owner walks through it\n- [ ] journey: a/b on the sandbox\n- [ ] journey: the owner walks through it\n- [ ] the journey: a/b line\n')
    expect(items.map((i) => ({ text: i.text, journeyRef: i.journeyRef }))).toEqual([
      { text: 'journey: the owner walks through it', journeyRef: null },
      { text: 'journey: a/b on the sandbox', journeyRef: null },
    ])
  })

  it('reads a plain cmd: bullet that opens with a backticked program command (#4265)', () => {
    const items = parseDoneCheckItems('## Done when\n- cmd: `pnpm test`\n* cmd: `./a.sh exits 2` prints nothing\n- cmd: `pnpm lint` and `pnpm typecheck`\n')
    expect(items.map((i) => ({ text: i.text, command: i.command, expectExit: i.expectExit, joined: i.joined.map((j) => j.command) }))).toEqual([
      { text: 'cmd: `pnpm test`', command: 'pnpm test', expectExit: 0, joined: [] },
      { text: 'cmd: `./a.sh exits 2` prints nothing', command: './a.sh', expectExit: 2, joined: [] },
      { text: 'cmd: `pnpm lint` and `pnpm typecheck`', command: 'pnpm lint', expectExit: 0, joined: ['pnpm typecheck'] },
    ])
  })

  it('lists a later program span that no join word introduces as skipped, and no span a join word or a comma introduces (#4181)', () => {
    const [item] = parseDoneCheckItems('## Done when\n- `cmd:` `pnpm lint`, `pnpm typecheck` and `git status`; today `aws ecs list-services` read `0 failed`\n')
    expect(item?.joined.map((j) => j.command)).toEqual(['pnpm typecheck', 'git status'])
    expect(item?.skipped).toEqual(['aws ecs list-services'])
  })

  // Shapes from open stories on 2026-11-26: prose before the span, a path or a name in backticks, and no span at all.
  it.each([
    '- cmd: production serves `/ko/` with `lang="ko"`.',
    '- cmd: a bare `python scripts/repair.py` against the database, run as a one-off task.',
    '- cmd: `/media/hx-story.de.mp4` exists.',
    '- cmd: `.pipecraftrc`\'s site paths cover every root file.',
    '- cmd: the report lists no open flag.',
  ])('reads no item from a plain cmd: bullet that does not open with a program command: %s (#4265)', (line) => {
    expect(parseDoneCheckItems(`## Done when\n${line}\n`)).toEqual([])
  })

  it('runs a plain cmd: bullet at the head SHA and posts the status (#4265)', async () => {
    script('a.sh', 'echo plain-ran')
    const { io, calls, out } = fakeIo(doneWhen('cmd: `./a.sh` prints a line.'))
    expect(await runDoneCheck(['o/r', '9'], io)).toBe(0)
    expect(out.join('')).toContain('plain-ran')
    expect(statusCall(calls)).toContain('description=1 passed, 0 failed, 0 unrunnable of 1')
  })

  // docketship#4265: the cloud guard of #4179 skips an item's first command, and a plain bullet that never ran can name a person's step.
  it.each([
    '- cmd: `terraform destroy -auto-approve` is never run against prod.',
    '- cmd: `pulumi up --yes --stack prod` is run by James after the merge.',
    '- cmd: `aws s3 rm s3://bucket --recursive` is what James runs once.',
    '- cmd: `pnpm build` and `pulumi up` succeed.',
  ])('reads no item from a plain cmd: bullet whose command changes cloud infrastructure: %s (#4265)', (line) => {
    expect(parseDoneCheckItems(`## Done when\n${line}\n`)).toEqual([])
  })

  // docketship#4309
  it.each([
    '- cmd: `psql -c "DELETE FROM users"` is what James runs once.',
    '- cmd: `prisma migrate deploy` is run by James after the merge.',
  ])('reads no item from a plain cmd: bullet whose command writes to a database: %s (#4309)', (line) => {
    expect(parseDoneCheckItems(`## Done when\n${line}\n`)).toEqual([])
  })

  it('runs `pnpm test` from a plain cmd: bullet and posts docketship/done-when (#4265)', async () => {
    const ran: string[] = []
    const { io, calls } = fakeIo(doneWhen('cmd: `pnpm test`'), { exec: async (command) => (ran.push(command), { code: 0, output: '' }) })
    expect(await runDoneCheck(['o/r', '9'], io)).toBe(0)
    expect(ran).toEqual(['pnpm test'])
    expect(statusCall(calls)).toContain('context=docketship/done-when')
    expect(statusCall(calls)).toContain('state=success')
  })

  it('runs no command from a plain cmd: bullet outside the Done when section (#4265)', async () => {
    const ran: string[] = []
    const { io, calls } = fakeIo("## Done when\n\n- test: x\n\n## Won't\n\n- cmd: `./a.sh`\n\n## Notes\n\n- cmd: `./a.sh`\n", { exec: async (command) => (ran.push(command), { code: 0, output: '' }) })
    expect(await runDoneCheck(['o/r', '9'], io)).toBe(1)
    expect(ran).toEqual([])
    expect(statusCall(calls)).toBeUndefined()
  })

  it('picks the command span in the PR #1590 lines, not the filename or the <slug> path pattern (#1221)', () => {
    const body = fs.readFileSync(path.join(import.meta.dirname, '../fixtures/done-check/pr-1590-done-when.md'), 'utf8')
    expect(parseDoneCheckItems(body).map((item) => item.command)).toEqual([
      "/usr/bin/grep -c '^## 20' MISTAKES.md",
      "/usr/bin/grep -n 'mistakes/' CLAUDE.md",
      'git diff --name-only origin/develop...HEAD',
    ])
  })

  it('a bare filename is not a command span, but ./file, /path and multi-word spans are', () => {
    const command = (span: string): string | null => parseDoneCheckItems(`## Done when\n\n- \`cmd:\` ${span}\n`)[0]?.command ?? null
    expect(command('`CLAUDE.md`')).toBeNull()
    expect(command('`mistakes/YYYY-MM-DD-<slug>.md`')).toBeNull()
    expect(command('`./a.sh`')).toBe('./a.sh')
    expect(command('`/usr/bin/grep -n x CLAUDE.md`')).toBe('/usr/bin/grep -n x CLAUDE.md')
    expect(command('`ls mistakes`')).toBe('ls mistakes')
  })

  it('findWrite flags gh writes and passes read-only gh', () => {
    expect(findWrite('gh api repos/o/r/issues/1')).toBeNull()
    expect(findWrite('gh pr view 3 --json state')).toBeNull()
    expect(findWrite('gh issue comment 3 --body x')).not.toBeNull()
    expect(findWrite('git push origin HEAD')).not.toBeNull()
    expect(findWrite('gh api -X POST repos/o/r/issues')).not.toBeNull()
  })

  it('nvmNodeBinDir picks the newest installed version of a major and null when absent', () => {
    for (const v of ['v22.2.0', 'v22.10.0', 'v24.0.0']) {
      fs.mkdirSync(path.join(dir, v, 'bin'), { recursive: true })
      fs.writeFileSync(path.join(dir, v, 'bin', 'node'), '')
    }
    expect(nvmNodeBinDir('22', dir)).toBe(path.join(dir, 'v22.10.0', 'bin'))
    expect(nvmNodeBinDir('23', dir)).toBeNull()
  })
})

// docketship#1145: `done-check --at <sha>` runs a merged PR's cmd: items at the merge commit, substituting `<merge sha>`.
describe('done-check --at', () => {
  const MERGE_SHA = 'b'.repeat(39) + '2'

  function fakeAtIo(issueBody: string, extra: Partial<DoneCheckIo> = {}, hooks: { afterRead?: (read: number, issue: ConcurrentIssue) => void; afterSourceRead?: (issue: ConcurrentIssue) => void } = {}) {
    // docketship#432: the Handoff tick goes through `editBody`, which reads and writes the issue over REST; the GraphQL source read above it stays a fixture.
    const issue = concurrentIssue(issueBody, hooks)
    let sourceRead = false
    const calls: string[][] = []
    const execs: Array<{ command: string; cwd: string }> = []
    const err: string[] = []
    const atDir = path.join(dir, 'at-wt')
    const io: DoneCheckIo = {
      gh: fakeGitHub({ run: (args) => {
        calls.push([...args])
        if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ mergeCommit: { oid: MERGE_SHA }, body: 'Closes #7', closingIssuesReferences: [{ number: 7 }] })
        const source = sourceReply(args, { 7: issueBody })
        if (source !== null) {
          // The run reads the story's body here, then runs its items; a correction can land while they run.
          if (args.includes('number=7') && !sourceRead) {
            sourceRead = true
            hooks.afterSourceRead?.(issue)
          }
          return source
        }
        return issue.serve(args)?.stdout ?? ''
      } }),
      checkout: async () => { throw new Error('the head-sha checkout must not run in --at mode') },
      checkoutAt: async (sha) => {
        expect(sha).toBe(MERGE_SHA)
        return { dir: atDir, cleanup: async () => {} }
      },
      exec: async (command, opts) => {
        execs.push({ command, cwd: opts.cwd })
        return { code: 0, output: 'ok' }
      },
      nodeBinDir: () => '/usr/bin',
      pathExists: fs.existsSync,
      out: () => {},
      err: (t) => void err.push(t),
      ...extra,
    }
    return { io, calls, execs, atDir, err, issue }
  }

  const statusCall = (calls: string[][]) => calls.find((c) => c[0] === 'api' && c[1] === `repos/o/r/statuses/${MERGE_SHA}`)
  const patchCall = (calls: string[][]) => calls.find((c) => c[0] === 'api' && c[1] === 'repos/o/r/issues/7' && c[2] === '-X' && c[3] === 'PATCH')

  it('posts nothing at the merge commit when the machine lacks the .nvmrc Node and the commit already has a done-when status (#4158)', async () => {
    fs.mkdirSync(path.join(dir, 'at-wt'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'at-wt', '.nvmrc'), '99\n')
    const calls: string[][] = []
    const { io, execs, err } = fakeAtIo(doneWhen('`cmd:` `./a.sh`'), {
      nodeBinDir: () => null,
      gh: fakeGitHub({ run: (args) => {
        calls.push([...args])
        if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ mergeCommit: { oid: MERGE_SHA }, body: 'Closes #7', closingIssuesReferences: [{ number: 7 }] })
        if (args[0] === 'api' && args[1] === `repos/o/r/commits/${MERGE_SHA}/status`) return '1'
        return sourceReply(args, { 7: doneWhen('`cmd:` `./a.sh`') }) ?? ''
      } }),
    })
    expect(await runDoneCheck(['o/r', '9', '--at', MERGE_SHA], io)).toBe(1)
    expect(calls.filter((c) => c[0] === 'api' && String(c[1]).includes('/statuses/'))).toEqual([])
    expect(execs).toEqual([])
    expect(err.join('')).toContain("Node 99 (the repo's .nvmrc) is not installed on this machine")
  })

  it('names an open owner: item in the --at status description and keeps the state success (#3837)', async () => {
    const { io, calls } = fakeAtIo(doneWhen('`cmd:` `./check.sh`', 'owner: James adds the secret.'))
    expect(await runDoneCheck(['o/r', '9', '--at', MERGE_SHA], io)).toBe(0)
    const status = statusCall(calls)
    expect(status).toContain('state=success')
    expect(status?.find((a) => a.startsWith('description='))).toBe('description=1 passed, 0 failed, 0 unrunnable of 1; owner open: James adds the secret.')
  })

  it('runs the cmd: items at the merge commit in the --at worktree and substitutes <merge sha>', async () => {
    const body = `${doneWhen('`cmd:` `./check.sh <merge sha>` exits 0')}\n## Handoff\n\n- [ ] \`cmd:\` \`./check.sh <merge sha>\` exits 0\n`
    const { io, calls, execs, atDir } = fakeAtIo(body)
    expect(await runDoneCheck(['o/r', '9', '--at', MERGE_SHA], io)).toBe(0)
    expect(execs).toEqual([{ command: `./check.sh ${MERGE_SHA}`, cwd: atDir }])
    expect(statusCall(calls)).toEqual(['api', `repos/o/r/statuses/${MERGE_SHA}`, '-f', 'state=success', '-f', 'context=docketship/done-when', '-f', 'description=1 passed, 0 failed, 0 unrunnable of 1'])
  })

  it.each([
    ['a plain command', '`cmd:` at `<merge sha>`: `./after.sh`', './after.sh'],
    ['a command that holds the placeholder too', '`cmd:` at `<merge sha>`: `./check.sh <merge sha>`', `./check.sh ${MERGE_SHA}`],
  ])('runs the span after a bare <merge sha> at the merge commit: %s (#4762)', async (_what, bullet, command) => {
    const { io, execs, atDir } = fakeAtIo(doneWhen(bullet))
    expect(await runDoneCheck(['o/r', '9', '--at', MERGE_SHA], io)).toBe(0)
    expect(execs).toEqual([{ command, cwd: atDir }])
  })

  // docketship#4415: a `post-deploy` item can pass only once someone deploys. While the story's newest Run step is `after-merge` and no output has been sent for it, a failing run waits on the deploy.
  const runComment = (when: object): string => `<!-- docketship:run ${JSON.stringify({ when, where: { machine: 'beta', repo: 'o/r', ref: 'develop', dir: '.' }, command: 'pulumi up --stack dev', changes: 'one alarm' })} -->`
  const AFTER_MERGE = runComment({ kind: 'after-merge', pr: 9, base: 'develop' })
  const OUTPUT_SENT = '<!-- docketship:run-output -->\nThe output was sent.'
  /** The `--at` run over a story with these comments, where each command in `red` exits 1. */
  function deployIo(comments: string[], bullets: string[], red: string[] = ['./deployed.sh']) {
    const base = fakeAtIo(doneWhen(...bullets), { exec: async (command) => ({ code: red.includes(command) ? 1 : 0, output: 'out' }) })
    const run = base.io.gh.run.bind(base.io.gh)
    base.io.gh = { ...base.io.gh, run: async (args, opts) => {
      if (args[0] !== 'api' || args[1] !== 'repos/o/r/issues/7/comments') return run(args, opts)
      base.calls.push([...args])
      return { stdout: comments.map((body) => JSON.stringify(body)).join('\n'), stderr: '' }
    } }
    return base
  }
  const POST_DEPLOY = '`cmd:` post-deploy `./deployed.sh` exits 0'

  it('waits on the deploy when a post-deploy item fails and the after-merge Run step has no pasted output (#4415)', async () => {
    const { io, calls } = deployIo([AFTER_MERGE], [POST_DEPLOY, '`cmd:` `./check.sh`'])
    const result = await executeDoneCheck(['o/r', '9', '--at', MERGE_SHA], io, { comment: false })
    expect(result).toMatchObject({ code: 1, awaitsDeploy: true })
    expect(result.outcome?.results.map((r) => r.status)).toEqual(['awaits-deploy', 'pass'])
    expect(statusCall(calls)).toContain('state=pending')
    expect(statusCall(calls)?.find((a) => a.startsWith('description='))).toBe('description=1 passed, 0 failed, 0 unrunnable, 1 waiting on the deploy of 2')
  })

  it.each([
    ['the output was sent after the step', [AFTER_MERGE, OUTPUT_SENT]],
    ['the story has no Run step', []],
    ['the newest Run step runs now', [AFTER_MERGE, runComment({ kind: 'now', sha: 'abcdef1' })]],
  ])('fails a failing post-deploy item when %s (#4415)', async (_why, comments) => {
    const { io, calls } = deployIo(comments, [POST_DEPLOY])
    const result = await executeDoneCheck(['o/r', '9', '--at', MERGE_SHA], io, { comment: false })
    expect(result.awaitsDeploy).toBeUndefined()
    // docketship#4643: the red item is a post-deploy item, so the hub can still hold the run when its own build lacks the merge.
    expect(result.postDeployOnly).toBe(true)
    expect(result.outcome?.results.map((r) => r.status)).toEqual(['fail'])
    expect(statusCall(calls)).toContain('state=failure')
  })

  it('waits again on an after-merge step posted after the last sent output (#4415)', async () => {
    const { io } = deployIo([AFTER_MERGE, OUTPUT_SENT, AFTER_MERGE], [POST_DEPLOY])
    expect(await executeDoneCheck(['o/r', '9', '--at', MERGE_SHA], io, { comment: false })).toMatchObject({ awaitsDeploy: true })
  })

  it('fails the run when an item with no post-deploy mark also fails (#4415)', async () => {
    const { io, calls } = deployIo([AFTER_MERGE], [POST_DEPLOY, '`cmd:` `./check.sh`'], ['./deployed.sh', './check.sh'])
    const result = await executeDoneCheck(['o/r', '9', '--at', MERGE_SHA], io, { comment: false })
    expect(result.awaitsDeploy).toBeUndefined()
    expect(result.postDeployOnly).toBeUndefined()
    expect(result.outcome?.results.map((r) => r.status)).toEqual(['awaits-deploy', 'fail'])
    expect(statusCall(calls)).toContain('state=failure')
  })

  // docketship#4780: `psql "$DATABASE_URL"` with no DATABASE_URL tries the local socket and exits 2, which reads as failing code.
  describe('a post-deploy item that reads a variable the runner does not have (#4780)', () => {
    const UNSET = 'DOCKETSHIP_TEST_UNSET_DATABASE_URL'
    const run = async (bullet: string, comments: string[] = []) => {
      const ran: string[] = []
      const base = deployIo(comments, [bullet], [])
      base.io.exec = async (command) => (ran.push(command), { code: 2, output: 'psql: error: no local socket' })
      const result = await executeDoneCheck(['o/r', '9', '--at', MERGE_SHA], base.io, { comment: false })
      return { ...base, result, ran }
    }

    it('reports unrunnable, names the variable, starts no command and stays post-deploy-only', async () => {
      const { result, ran, calls } = await run(`\`cmd:\` post-deploy \`psql "$${UNSET}" -tAc 'select 0'\` prints 0`)
      expect(result.outcome?.results.map((r) => [r.status, r.reason])).toEqual([['unrunnable', `the command reads $${UNSET}, which is not set in the done-check runner's environment`]])
      expect(ran).toEqual([])
      expect(statusCall(calls)).toContain('state=failure')
      expect(result.postDeployOnly).toBe(true)
    })

    // docketship#4797: another run cannot change such a result, so the run names each item and its variable for the hub.
    it('names each unset-variable item when no other item is red (#4797)', async () => {
      const bullet = `\`cmd:\` post-deploy \`psql "$${UNSET}" -tAc 'select 0'\` prints 0`
      const { result } = await run(bullet)
      expect(result.unsetVariableItems).toEqual([{ item: bullet.replace('`cmd:`', 'cmd:'), reason: `the command reads $${UNSET}, which is not set in the done-check runner's environment` }])
    })

    it.each([
      ['another item fails', [`\`cmd:\` post-deploy \`psql "$${UNSET}"\` exits 0`, '`cmd:` `./check.sh`']],
      ['another item cannot run for another reason', [`\`cmd:\` post-deploy \`psql "$${UNSET}"\` exits 0`, '`cmd:` post-deploy it works']],
      ['every item passes or fails', [POST_DEPLOY]],
    ])('names none when %s (#4797)', async (_why, bullets) => {
      const { io } = deployIo([], bullets, ['./check.sh', './deployed.sh'])
      const result = await executeDoneCheck(['o/r', '9', '--at', MERGE_SHA], io, { comment: false })
      expect(result.code).toBe(1)
      expect(result.unsetVariableItems).toBeUndefined()
    })

    it('names none while the item waits on the deploy (#4797)', async () => {
      const { result } = await run(`\`cmd:\` post-deploy \`psql "$${UNSET}"\` exits 0`, [AFTER_MERGE])
      expect(result.unsetVariableItems).toBeUndefined()
    })

    it('reads the joined and the known-bad commands too', async () => {
      const joined = await run(`\`cmd:\` post-deploy \`./a.sh\` exits 0 and \`./b.sh \${${UNSET}}\` exits 0`)
      expect(joined.result.outcome?.results[0]).toMatchObject({ status: 'unrunnable', reason: expect.stringContaining(`$${UNSET}`) })
      const bad = await run(`\`cmd:\` post-deploy \`./a.sh\` exits 0 known-bad: \`./a.sh "$${UNSET}"\``)
      expect(bad.result.outcome?.results[0]).toMatchObject({ status: 'unrunnable', reason: expect.stringContaining(`$${UNSET}`) })
      expect([...joined.ran, ...bad.ran]).toEqual([])
    })

    it('still waits on the deploy while the after-merge Run step has no pasted output (#4415)', async () => {
      const { result } = await run(`\`cmd:\` post-deploy \`psql "$${UNSET}"\` exits 0`, [AFTER_MERGE])
      expect(result).toMatchObject({ awaitsDeploy: true })
    })

    it('runs the command when the item has no post-deploy mark', async () => {
      const { result, ran } = await run(`\`cmd:\` \`psql "$${UNSET}"\` exits 0`)
      expect(ran).toHaveLength(1)
      expect(result.outcome?.results.map((r) => r.status)).toEqual(['fail'])
    })

    it('leaves the item for the merge commit before the merge', async () => {
      const { io } = fakeIo(doneWhen(`\`cmd:\` post-deploy \`psql "$${UNSET}"\` exits 0`))
      expect(await executeDoneCheck(['o/r', '9'], io, { comment: false })).toMatchObject({ code: 0 })
    })
  })

  it('passes a post-deploy item that succeeds with no pasted output, and reads no comment for it (#4415)', async () => {
    const { io, calls } = deployIo([AFTER_MERGE], [POST_DEPLOY], [])
    expect(await runDoneCheck(['o/r', '9', '--at', MERGE_SHA], io)).toBe(0)
    expect(calls.some((c) => c[1] === 'repos/o/r/issues/7/comments')).toBe(false)
  })

  it('runs a post-deploy item at the merge commit (#4323)', async () => {
    const { io, execs, atDir } = fakeAtIo(doneWhen('`cmd:` post-deploy `./deployed.sh` exits 0'))
    expect(await runDoneCheck(['o/r', '9', '--at', MERGE_SHA], io)).toBe(0)
    expect(execs).toEqual([{ command: './deployed.sh', cwd: atDir }])
  })

  it('a merge commit other than the one named runs nothing: no checkout, command, status or issue write (#2260)', async () => {
    const other = 'c'.repeat(40)
    const body = `${doneWhen('`cmd:` `./check.sh <merge sha>` exits 0')}\n## Handoff\n\n- [ ] \`cmd:\` \`./check.sh <merge sha>\` exits 0\n`
    const { io, calls, execs, err } = fakeAtIo(body, { checkoutAt: async () => { throw new Error('the merge-commit checkout must not run') } })
    const run = await executeDoneCheck(['o/r', '9', '--at', other], io)
    expect(run).toMatchObject({ code: 1, outcome: null, shaMismatch: MERGE_SHA })
    expect(execs).toEqual([])
    expect(statusCall(calls)).toBeUndefined()
    expect(patchCall(calls)).toBeUndefined()
    expect(err.join('')).toContain('merge commit')
  })

  it('a PR head other than --expect-sha runs nothing (#2260)', async () => {
    const { io, calls, err } = fakeIo(doneWhen('`cmd:` `true` exits 0'), { checkout: async () => { throw new Error('the checkout must not run') } })
    const run = await executeDoneCheck(['o/r', '9', '--expect-sha', 'd'.repeat(40)], io)
    expect(run).toMatchObject({ code: 1, outcome: null, shaMismatch: SHA })
    expect(calls.some((c) => c[0] === 'api' && String(c[1]).includes('/statuses/'))).toBe(false)
    expect(err.join('')).toContain('head')
  })

  it('a PR with no merge commit fails without posting a status', async () => {
    const { io, calls, err } = fakeAtIo(doneWhen('`cmd:` `./check.sh <merge sha>` exits 0'), {
      gh: fakeGitHub({ run: (args) => {
        if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ mergeCommit: null, body: '', closingIssuesReferences: [] })
        return ''
      } }),
    })
    expect(await runDoneCheck(['o/r', '9', '--at', MERGE_SHA], io)).toBe(1)
    expect(statusCall(calls)).toBeUndefined()
    expect(err.join('')).toContain('has not merged')
  })

  it('checks the item off under ## Handoff on the closing issue when it passes', async () => {
    const body = `${doneWhen('`cmd:` `./check.sh <merge sha>` exits 0')}\n## Handoff\n\n- [ ] \`cmd:\` \`./check.sh <merge sha>\` exits 0 — pending\n`
    const { io, calls } = fakeAtIo(body)
    expect(await runDoneCheck(['o/r', '9', '--at', MERGE_SHA], io)).toBe(0)
    const patch = patchCall(calls)
    expect(patch).toBeDefined()
    expect(patch![5]).toContain('- [x] `cmd:` `./check.sh <merge sha>` exits 0')
    expect(patch![5]).not.toContain('- [ ]')
  })

  it('keeps a correction made to the closing issue after the run read it, and still ticks the Handoff item (docketship#432)', async () => {
    const body = `${doneWhen('`cmd:` `./check.sh <merge sha>` exits 0')}\n## Handoff\n\n- [ ] \`cmd:\` \`./check.sh <merge sha>\` exits 0\n\nNote: wrong sentence.\n`
    // The run reads the body once, runs its items, then ticks the Handoff line; the correction lands after that first read.
    const { io, issue } = fakeAtIo(body, {}, { afterSourceRead: (held) => held.edit('wrong sentence', 'right sentence') })
    expect(await runDoneCheck(['o/r', '9', '--at', MERGE_SHA], io)).toBe(0)
    expect(issue.body).toContain('- [x] `cmd:` `./check.sh <merge sha>` exits 0')
    expect(issue.body).toContain('right sentence')
    expect(issue.body).not.toContain('wrong sentence')
  })

  it('a failed item stays unchecked and posts a failure status', async () => {
    const { io, calls } = fakeAtIo(doneWhen('`cmd:` `./check.sh <merge sha>` exits 0'), {
      exec: async () => ({ code: 1, output: 'boom' }),
    })
    expect(await runDoneCheck(['o/r', '9', '--at', MERGE_SHA], io)).toBe(1)
    expect(statusCall(calls)).toContain('state=failure')
    expect(patchCall(calls)).toBeUndefined()
  })

  it('a placeholder other than <merge sha> stays unrunnable in --at mode', async () => {
    const { io, calls } = fakeAtIo(doneWhen('`cmd:` `./check.sh <merge sha> <mystery>`'))
    expect(await runDoneCheck(['o/r', '9', '--at', MERGE_SHA], io)).toBe(1)
    expect(statusCall(calls)).toContain('state=failure')
  })

  it('--at without a sha prints the usage', async () => {
    const { io, err } = fakeAtIo('')
    expect(await runDoneCheck(['o/r', '9', '--at'], io)).toBe(2)
    expect(err.join('')).toContain('usage: docketship done-check')
  })
})

// docketship#1240: the .nvmrc Node's bin dir holds `corepack` but no `pnpm`, so a `pnpm` cmd: item exited 127 on the bridge.
describe('done-check pnpm (#1240)', () => {
  /** A Node bin dir holding `node` and, unless removed, the `corepack` shim; never a `pnpm`. */
  function nodeBinWithCorepack(name = 'nodebin'): string {
    const bin = path.join(dir, name)
    fs.mkdirSync(bin, { recursive: true })
    fs.writeFileSync(path.join(bin, 'node'), '')
    fs.writeFileSync(path.join(bin, 'corepack'), `#!/bin/sh\necho "corepack-pnpm prompt=$COREPACK_ENABLE_DOWNLOAD_PROMPT $@"\n`, { mode: 0o755 })
    return bin
  }

  it('resolves `pnpm` through the chosen Node corepack when its bin dir has no pnpm', async () => {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ packageManager: 'pnpm@12.10.1' }))
    fs.writeFileSync(path.join(dir, '.nvmrc'), '24\n')
    const bin = nodeBinWithCorepack()
    const { io, calls, out } = fakeIo(doneWhen('`cmd:` `pnpm typecheck && pnpm test`'), { nodeBinDir: () => bin })
    expect(await runDoneCheck(['o/r', '9'], io)).toBe(0)
    expect(out.join('')).toContain('[aaaaaaa] corepack-pnpm prompt=0 pnpm typecheck\n')
    expect(out.join('')).toContain('[aaaaaaa] corepack-pnpm prompt=0 pnpm test')
    expect(out.join('')).not.toContain('command not found')
    expect(statusCall(calls)).toContain('state=success')
  })

  it('leaves PATH alone when the chosen Node bin already has pnpm', () => {
    const bin = nodeBinWithCorepack()
    fs.writeFileSync(path.join(bin, 'pnpm'), '')
    expect(pnpmShim({ binDir: bin, packageManager: 'pnpm@12.10.1', pathExists: fs.existsSync, home: dir })).toBeNull()
  })

  it('does not add a shim when package.json names no pnpm, or when no corepack or machine pnpm exists', () => {
    const bin = nodeBinWithCorepack()
    expect(pnpmShim({ binDir: bin, packageManager: 'npm@10.0.0', pathExists: fs.existsSync, home: dir })).toBeNull()
    expect(pnpmShim({ binDir: bin, packageManager: null, pathExists: fs.existsSync, home: dir })).toBeNull()
    const bare = path.join(dir, 'bare')
    fs.mkdirSync(bare)
    fs.writeFileSync(path.join(bare, 'node'), '')
    expect(pnpmShim({ binDir: bare, packageManager: 'pnpm@12.10.1', pathExists: fs.existsSync, home: path.join(dir, 'empty-home') })).toBeNull()
    expect(pnpmShim({ binDir: null, packageManager: 'pnpm@12.10.1', pathExists: fs.existsSync, home: dir })).toBeNull()
  })

  it('falls back to the machine pnpm when the Node bin has no corepack', () => {
    const bin = path.join(dir, 'nocorepack')
    fs.mkdirSync(bin)
    fs.writeFileSync(path.join(bin, 'node'), '')
    fs.mkdirSync(path.join(dir, '.local', 'bin'), { recursive: true })
    fs.writeFileSync(path.join(dir, '.local', 'bin', 'pnpm'), '')
    const shim = pnpmShim({ binDir: bin, packageManager: 'pnpm@12.10.1', pathExists: fs.existsSync, home: dir })
    expect(shim).not.toBeNull()
    shim?.cleanup()
  })
})

describe('done-check exec output size', () => {
  let previousPorts: Ports
  beforeEach(() => {
    previousPorts = installPorts(createPorts())
  })
  afterEach(() => {
    installPorts(previousPorts)
  })

  it('docketship#4327: the real exec sets timedOut for a command killed at its time limit, and not for one that exits non-zero', async () => {
    const exec = realDoneCheckIo(dir).exec
    const opts = { cwd: dir, env: process.env, input: '' }
    expect(await exec('sleep 5', { ...opts, timeoutMs: 200 })).toMatchObject({ code: null, timedOut: true })
    expect((await exec('exit 3', { ...opts, timeoutMs: 5000 })).timedOut).not.toBe(true)
  })

  it('keeps a command that prints 3 MiB and exits 0 as a pass, where Node\'s 1 MiB default kills it', async () => {
    const io = realDoneCheckIo(dir)
    const result = await io.exec(`node -e "process.stderr.write('x'.repeat(3 * 1024 * 1024))"`, { cwd: dir, env: process.env, input: '', timeoutMs: 60_000 })
    expect(result.code).toBe(0)
  })

  // docketship#4039: an item that prints 6 MB keeps the last 40 lines and a count, not 6 MB of stamped strings.
  const TOTAL = 600_000
  const printMany = `node -e "let s='';for(let i=1;i<=${TOTAL};i++){s+='line '+i+'\\n';if(s.length>65536){process.stdout.write(s);s=''}}process.stdout.write(s)"`

  it('returns the last 40 lines of a 6 MB item and the count it cut', async () => {
    const io = realDoneCheckIo(dir)
    const result = await io.exec(printMany, { cwd: dir, env: process.env, input: '', timeoutMs: 60_000 })
    expect(result.code).toBe(0)
    expect(result.output.split('\n').filter((l) => l !== '')).toEqual(Array.from({ length: 40 }, (_, i) => `line ${TOTAL - 39 + i}`))
    expect(result.cutLines).toBe(TOTAL - 40)
  })

  // docketship#4239: 40 or more stderr lines pushed every stdout line out of the comment, the count line included.
  it('posts a comment whose block holds the stdout count line when the item also prints 60 stderr lines', async () => {
    const { io, calls } = fakeIo(doneWhen('`cmd:` `./noisy.sh`'), { exec: realDoneCheckIo(dir).exec })
    script('noisy.sh', `echo 'Tests  129 passed (129)'\ni=1; while [ $i -le 60 ]; do echo "install log $i" >&2; i=$((i+1)); done`)
    expect(await runDoneCheck(['o/r', '9'], io)).toBe(0)
    const body = commentCall(calls)?.[6] ?? ''
    expect(body).toContain('Tests  129 passed (129)')
    expect(body).toContain('install log 60')
    expect(body).toMatch(/\(\d+ earlier lines cut\)/)
  })

  it('keeps the last 40 stdout lines of an item that prints 60 stdout lines and nothing on stderr', async () => {
    const { io, calls } = fakeIo(doneWhen('`cmd:` `./loud.sh`'), { exec: realDoneCheckIo(dir).exec })
    script('loud.sh', 'i=1; while [ $i -le 60 ]; do echo "line $i"; i=$((i+1)); done')
    expect(await runDoneCheck(['o/r', '9'], io)).toBe(0)
    const body = commentCall(calls)?.[6] ?? ''
    expect(body).toContain('line 60')
    expect(body).toContain('line 21')
    expect(body).not.toContain('line 20\n')
    expect(body).toContain('(20 earlier lines cut)')
  })

  // A hub guards run printed pytest's FAILED line, then ~90 lines of self-test reports, so the comment's 40-line tail never named the failing test.
  it('names the FAILED and ERROR lines a red item printed before its last 40 lines', async () => {
    const { io, calls } = fakeIo(doneWhen('`cmd:` `./guards.sh` exits 0.'), { exec: realDoneCheckIo(dir).exec })
    script('guards.sh', [
      "echo '=========================== short test summary info ============================'",
      "echo 'FAILED packages/tools/tests/test_loop.py::test_ends_at_the_probe - subprocess.TimeoutExpired: timed out after 300 seconds'",
      "echo 'ERROR packages/tools/tests/test_db.py::test_setup - ConnectionError'",
      "echo '1 failed, 7083 passed, 20 skipped in 1340.84s'",
      'i=1; while [ $i -le 60 ]; do echo "  ok    self-test case $i"; i=$((i+1)); done',
      'exit 1',
    ].join('\n'))
    expect(await runDoneCheck(['o/r', '9'], io)).toBe(1)
    const body = commentCall(calls)?.[6] ?? ''
    expect(body).toContain('(24 earlier lines cut)')
    expect(body).toContain('FAILED packages/tools/tests/test_loop.py::test_ends_at_the_probe - subprocess.TimeoutExpired: timed out after 300 seconds')
    expect(body).toContain('ERROR packages/tools/tests/test_db.py::test_setup - ConnectionError')
    expect(body.indexOf('FAILED packages/tools')).toBeLessThan(body.indexOf('earlier lines cut'))
  })

  it('names no failing lines for a passing item whose cut lines held a FAILED line', async () => {
    const { io, calls } = fakeIo(doneWhen('`cmd:` `./flaky.sh` exits 0.'), { exec: realDoneCheckIo(dir).exec })
    script('flaky.sh', "echo 'FAILED tests/a.py::test_b - retried'\ni=1; while [ $i -le 60 ]; do echo \"line $i\"; i=$((i+1)); done")
    expect(await runDoneCheck(['o/r', '9'], io)).toBe(0)
    expect(commentCall(calls)?.[6] ?? '').not.toContain('FAILED tests/a.py')
  })

  it('posts the same comment for a 6 MB item as the full output gave', async () => {
    const { io, calls } = fakeIo(doneWhen('`cmd:` `./big.sh`'), { exec: realDoneCheckIo(dir).exec })
    script('big.sh', printMany)
    expect(await runDoneCheck(['o/r', '9'], io)).toBe(0)
    const stamp = `[${SHA.slice(0, 7)}]`
    const shown = Array.from({ length: 40 }, (_, i) => `  ${stamp} line ${TOTAL - 39 + i}`).join('\n')
    expect(commentCall(calls)?.[6]).toContain(`\`\`\`\n${stamp} (${TOTAL - 40} earlier lines cut)\n${shown}\n  \`\`\``)
  })
})

// docketship#4277: acme/widgets PR #2749's item said its command prints `1`, the command printed `2` and exited 0, and the item read passed.
describe('done-check compares the number an item says its command prints (#4277)', () => {
  let previousPorts: Ports
  beforeEach(() => {
    previousPorts = installPorts(createPorts())
  })
  afterEach(() => {
    installPorts(previousPorts)
  })

  async function run(item: string) {
    const { io, calls } = fakeIo(doneWhen(item), { exec: realDoneCheckIo(dir).exec })
    const code = await runDoneCheck(['o/r', '9'], io)
    return { code, state: statusCall(calls)?.find((a) => a.startsWith('state=')), comment: commentCall(calls)?.[6] ?? '' }
  }

  it.each([
    '`cmd:` `echo 2` prints `1`',
    '`cmd:` `echo 2` prints `1`, or `false` exits 0',
    '`cmd:` `echo 12` prints `1`.',
    '`cmd:` `echo 2` exits 0 and prints only `1`',
    '`cmd:` `echo 2 exits 0` then prints exactly `1`',
    '`cmd:` `true` prints `1`',
    '`cmd:` `echo 1; echo 2` prints `1`',
    '`cmd:` `echo 2; echo 1 >&2` prints `1`',
    "`cmd:` `echo 1` prints `1` and `sh -c 'echo 2'` prints `1`",
    '`cmd:` `echo 2` prints `1` before the merge',
    "`cmd:` `echo 2` prints `1` and then `sh -c true` exits 0",
  ])('does not pass %s', async (item) => {
    const r = await run(item)
    expect(r.code).toBe(1)
    expect(r.state).toBe('state=failure')
    expect(r.comment).toContain('0 passed')
  })

  it('names what the command printed and what the item says', async () => {
    expect((await run('`cmd:` `echo 2` prints `1`')).comment).toContain('**fail**: printed `2`, the item says it prints `1`')
    expect((await run('`cmd:` `true` prints `1`')).comment).toContain('**fail**: printed nothing, the item says it prints `1`')
    expect((await run("`cmd:` `true` and `sh -c 'echo 2'` prints `1`")).comment).toContain("**fail**: `sh -c 'echo 2'` printed `2`, the item says it prints `1`")
  })

  it.each([
    '`cmd:` `echo 1` prints `1`',
    "`cmd:` `printf '       1\\n\\n'` prints `1`",
    '`cmd:` `echo building; echo 1; echo warning >&2` prints `1`',
    '`cmd:` `echo 0; false exits 1` prints `0`',
    "`cmd:` `echo 1` prints `1` and `sh -c 'echo 0'` prints `0`",
  ])('passes %s', async (item) => {
    const r = await run(item)
    expect(r.comment).toContain('1 passed, 0 failed')
    expect(r.code).toBe(0)
  })

  // Each states no one number the whole output must be, so the exit code is its only check.
  it.each([
    '`cmd:` `echo 3` prints `1` or more',
    '`cmd:` `echo 0` prints `1` or fewer',
    '`cmd:` `echo 9` prints at least `7`',
    // flux#2040: every matched value is 26; the command prints the matching lines.
    "`cmd:` `echo 'node-version: 26'` prints only `26` values.",
    "`cmd:` `echo 'a match'` prints `1` line naming the file",
    // flux#1184: the number is the first of two output lines.
    "`cmd:` `echo 0; echo '57 passed, 0 failed'` prints `0` and then `<N> passed, 0 failed`",
    '`cmd:` `echo 2` exits 0 (it printed `1` before this change)',
  ])('compares no output for %s', async (item) => {
    expect((await run(item)).code).toBe(0)
  })
})

// docketship#4373: #4277 compared whole numbers only, so an item that said its command prints `CLOSED` passed when the command printed `OPEN`.
describe('done-check compares the text an item says its command prints (#4373)', () => {
  let previousPorts: Ports
  beforeEach(() => {
    previousPorts = installPorts(createPorts())
  })
  afterEach(() => {
    installPorts(previousPorts)
  })

  async function run(item: string) {
    const { io, calls } = fakeIo(doneWhen(item), { exec: realDoneCheckIo(dir).exec })
    const code = await runDoneCheck(['o/r', '9'], io)
    return { code, comment: commentCall(calls)?.[6] ?? '' }
  }

  it.each([
    '`cmd:` `echo OPEN` prints `CLOSED`',
    '`cmd:` `echo OPEN` outputs `CLOSED`',
    '`cmd:` `true` prints `CLOSED`',
    "`cmd:` `true` and `sh -c 'echo OPEN'` prints `CLOSED`",
    '`cmd:` `printf "CLO\\nSED\\n"` prints `CLOSED`',
    "`cmd:` `echo 'Tests  15 passed (15)'` prints `5 passed`",
    "`cmd:` `echo 'Tests  1 failed | 4 passed (5)'` prints `0 failed`",
    "`cmd:` `echo '=== 2 failed in 0.12s ===' >&2` prints `0 failed`",
    "`cmd:` `echo '5 passed, 2 failed'` prints `5 passed, 0 failed`",
    "`cmd:` `echo 'Tests  5 passed (5)'` prints `6 passed, 0 failed`",
    "`cmd:` `echo 'repaired no rows, 0 remain.'` prints `repaired N rows, 0 remain.`",
    // The failing summary is above the 40 lines the comment keeps.
    "`cmd:` `echo 'Tests  1 failed | 2 passed (3)'; seq 1 200` prints `0 failed`",
  ])('does not pass %s', async (item) => {
    const r = await run(item)
    expect(r.comment).toContain('0 passed, 1 failed')
    expect(r.code).toBe(1)
  })

  it('names the text the item says and the last line the command printed', async () => {
    expect((await run('`cmd:` `echo OPEN` prints `CLOSED`')).comment).toContain('**fail**: no output line holds `CLOSED`, which the item says it prints; the last line is `OPEN`')
    expect((await run('`cmd:` `true` prints `CLOSED`')).comment).toContain('**fail**: printed nothing, the item says it prints `CLOSED`')
    expect((await run("`cmd:` `echo '2 failed'` prints `0 failed`")).comment).toContain('**fail**: printed `2 failed`, the item says it prints `0 failed`')
  })

  it.each([
    '`cmd:` `echo OPEN` prints `OPEN`',
    // #1296: a passing vitest run prints no `0 failed` line.
    "`cmd:` `echo 'Tests  5 passed (5)'` prints `0 failed`",
    "`cmd:` `echo 'Tests  12 passed (12)'` prints `12 passed, 0 failed`",
    "`cmd:` `echo '13 passed in 23.10s'` prints `N passed, 0 failed`",
    "`cmd:` `echo '6 passed, 0 failed'` prints `6 passed, 0 failed`",
    "`cmd:` `echo 'ok 1 names the 2 failed checks in its comment'` prints `0 failed`",
    "`cmd:` `echo '      Tests  12 passed (12)'` prints `Tests  N passed (N)`",
    "`cmd:` `echo 'released 3 of 4 held PRs'` prints `released N of M held PRs`",
    "`cmd:` `echo 'promotion_branch main'` prints `promotion_branch  <branch>`",
    "`cmd:` `echo 'result: 3 of 3 hubs passed on develop'` prints `3 of 3 hubs passed`",
    // A capital letter that stands for itself still matches literally.
    "`cmd:` `echo 'M src/a.ts'` prints `M src/a.ts`",
    "`cmd:` `printf '\\033[32mOPEN\\033[0m\\n'` prints `OPEN`",
    "`cmd:` `echo 'ls: x: No such file or directory' >&2; false exits 1` prints `No such file or directory`",
    // The line the item names is above the 40 lines the comment keeps.
    '`cmd:` `echo CLOSED; seq 1 200` prints `CLOSED`',
    '`cmd:` `printf CLOSED` prints `CLOSED`',
    // Neither names one output, so each claims nothing.
    '`cmd:` `echo MERGED` prints `CLOSED` or `MERGED`',
    "`cmd:` `echo 'Test Files  900 passed (900)'` prints `Test Files  804 passed (804)` or higher",
  ])('passes %s', async (item) => {
    const r = await run(item)
    expect(r.comment).toContain('1 passed, 0 failed')
    expect(r.code).toBe(0)
  })
})

// docketship#1687: PR #1600's post-merge runs left 14 `done-check-at-*` worktrees at one merge sha. Every exit from a run
// removes its scratch worktree, and a checkout that fails half-built removes what it made.
describe('done-check scratch worktree cleanup (#1687)', () => {
  const MERGE = 'b'.repeat(39) + '2'
  const body = doneWhen('`cmd:` `./check.sh` exits 0')

  function cleanupIo(extra: Partial<DoneCheckIo>, gh: (args: readonly string[]) => string = () => '') {
    const cleanup = vi.fn(async () => {})
    const { io } = fakeIo(body, {
      checkout: async () => ({ dir, cleanup }),
      checkoutAt: async () => ({ dir, cleanup }),
      ...extra,
    })
    io.gh = fakeGitHub({ run: (args) => {
      if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ headRefOid: SHA, mergeCommit: { oid: MERGE }, body: 'Closes #7', closingIssuesReferences: [{ number: 7 }] })
      const source = sourceReply(args, { 7: body })
      if (source !== null) return source
      return gh(args)
    } })
    return { io, cleanup }
  }

  it.each([
    ['--at', ['o/r', '9', '--at', MERGE]],
    ['head', ['o/r', '9']],
  ])('%s: an exec that throws removes the worktree', async (_name, argv) => {
    const { io, cleanup } = cleanupIo({ exec: async () => { throw new Error('spawn blew up') } })
    await expect(runDoneCheck(argv as string[], io)).rejects.toThrow('spawn blew up')
    expect(cleanup).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['--at', ['o/r', '9', '--at', MERGE]],
    ['head', ['o/r', '9']],
  ])('%s: an item killed by its deadline (code null) removes the worktree and fails the run', async (_name, argv) => {
    const { io, cleanup } = cleanupIo({ exec: async () => ({ code: null, output: 'timed out' }) })
    expect(await runDoneCheck(argv as string[], io)).toBe(1)
    expect(cleanup).toHaveBeenCalledTimes(1)
  })

  // docketship#2559: a run past its limit is aborted. The signal reaches the item's command, the worktree is removed, and the run posts no status for the half-run.
  it.each([
    ['--at', ['o/r', '9', '--at', MERGE]],
    ['head', ['o/r', '9']],
  ])('%s: an abort during an item stops the command, removes the worktree, and posts no status or comment', async (_name, argv) => {
    const controller = new AbortController()
    const seen: Array<AbortSignal | undefined> = []
    const posted: string[][] = []
    const { io, cleanup } = cleanupIo(
      {
        exec: (_command, opts) => {
          seen.push((opts as { signal?: AbortSignal }).signal)
          return new Promise((resolve) => {
            ;(opts as { signal?: AbortSignal }).signal?.addEventListener('abort', () => resolve({ code: null, output: 'killed' }))
            queueMicrotask(() => controller.abort(new Error('limit passed')))
          })
        },
      },
      (args) => {
        posted.push([...args])
        return ''
      },
    )
    await expect(executeDoneCheck(argv as string[], io, { signal: controller.signal })).rejects.toThrow('limit passed')
    expect(seen).toEqual([controller.signal])
    expect(cleanup).toHaveBeenCalledTimes(1)
    expect(posted.filter((c) => c[0] === 'pr' && c[1] === 'comment')).toEqual([])
    expect(posted.filter((c) => String(c[1]).includes('/statuses/'))).toEqual([])
  })

  // docketship#2635, #2693: each `gh` read is async and carries the run's signal and its own timeout, so an abort reaches a read that is waiting and the event loop stays free.
  type GhSeen = { args: readonly string[]; timeoutMs: number | undefined; signal: AbortSignal | undefined }
  const timedGh = (answer: (args: readonly string[]) => string, seen: GhSeen[]): DoneCheckIo['gh'] => ({
    run: async (args, opts) => {
      seen.push({ args: [...args], timeoutMs: opts?.timeoutMs, signal: opts?.signal })
      return { stdout: answer(args), stderr: '' }
    },
  })
  const prView = JSON.stringify({ headRefOid: SHA, mergeCommit: { oid: MERGE }, body: 'Closes #7', closingIssuesReferences: [{ number: 7 }] })
  const answerGh = (args: readonly string[]): string => (args[0] === 'pr' && args[1] === 'view' ? prView : sourceReply(args, { 7: body }) ?? concurrentIssue(body).serve(args)?.stdout ?? '')

  it.each([
    ['--at', ['o/r', '9', '--at', MERGE]],
    ['head', ['o/r', '9']],
  ])('docketship#2635 %s: every gh call of a passing run carries a timeout and the run\'s signal', async (_name, argv) => {
    const seen: GhSeen[] = []
    const controller = new AbortController()
    const { io } = cleanupIo({ exec: async () => ({ code: 0, output: 'ok' }) })
    io.gh = timedGh(answerGh, seen)
    expect(await runDoneCheck(argv as string[], io, { signal: controller.signal })).toBe(0)
    expect(seen.length).toBeGreaterThanOrEqual(4)
    for (const call of seen) expect({ gh: call.args.slice(0, 2), timeoutMs: typeof call.timeoutMs, signal: call.signal }).toEqual({ gh: call.args.slice(0, 2), timeoutMs: 'number', signal: controller.signal })
    expect(seen.every((call) => (call.timeoutMs ?? 0) > 0)).toBe(true)
  })

  // docketship#2693: an abort while a read waits stops the read and rejects the run; a timer firing meanwhile shows the event loop was free.
  it.each([
    ['--at, first read', ['o/r', '9', '--at', MERGE], (args: readonly string[]) => args[0] === 'pr' && args[1] === 'view', false],
    ['head, first read', ['o/r', '9'], (args: readonly string[]) => args[0] === 'pr' && args[1] === 'view', false],
    ['--at, status post', ['o/r', '9', '--at', MERGE], (args: readonly string[]) => args[0] === 'api' && String(args[1]).includes('/statuses/'), true],
    ['head, status post', ['o/r', '9'], (args: readonly string[]) => args[0] === 'api' && String(args[1]).includes('/statuses/'), true],
  ] as Array<[string, string[], (args: readonly string[]) => boolean, boolean]>)('docketship#2693 %s: an abort during a pending gh read stops the read, rejects the run and frees the worktree', async (_name, argv, hangs, hasCheckout) => {
    const controller = new AbortController()
    const stopped: string[] = []
    let timerFired = false
    const { io, cleanup } = cleanupIo({ exec: async () => ({ code: 0, output: 'ok' }) })
    io.gh = {
      run: (args, opts) => {
        if (!hangs(args)) return Promise.resolve({ stdout: answerGh(args), stderr: '' })
        return new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener('abort', () => {
            stopped.push(args.slice(0, 2).join(' '))
            reject(new RunError('gh aborted', { killed: true }))
          })
          setTimeout(() => { timerFired = true }, 5)
          setTimeout(() => controller.abort(new Error('limit passed')), 20)
        })
      },
    }
    await expect(runDoneCheck(argv, io, { signal: controller.signal })).rejects.toThrow('limit passed')
    expect(stopped).toHaveLength(1)
    expect(timerFired).toBe(true)
    expect(cleanup).toHaveBeenCalledTimes(hasCheckout ? 1 : 0)
  })

  it.each([
    ['--at', ['o/r', '9', '--at', MERGE]],
    ['head', ['o/r', '9']],
  ])('docketship#2635 %s: a gh read that does not answer within its timeout fails the run, naming the call', async (_name, argv) => {
    const { io, cleanup } = cleanupIo({ exec: async () => ({ code: 0, output: 'ok' }) })
    io.gh = {
      run: async (args) => {
        if (args[0] === 'pr' && args[1] === 'view') throw new RunError('gh ETIMEDOUT', { killed: true })
        return { stdout: '', stderr: '' }
      },
    }
    await expect(runDoneCheck(argv as string[], io)).rejects.toThrow(/gh pr view 9.*did not answer within \d+ s/)
    expect(cleanup).not.toHaveBeenCalled()
  })

  it('docketship#2635: a gh read that times out after the checkout exists still removes the worktree', async () => {
    const { io, cleanup } = cleanupIo({ exec: async () => ({ code: 0, output: 'ok' }) })
    io.gh = {
      run: async (args) => {
        if (args[0] === 'api' && String(args[1]).includes('/statuses/')) throw new RunError('gh ETIMEDOUT', { killed: true })
        return { stdout: answerGh(args), stderr: '' }
      },
    }
    await expect(runDoneCheck(['o/r', '9', '--at', MERGE], io)).rejects.toThrow(/did not answer within/)
    expect(cleanup).toHaveBeenCalledTimes(1)
  })

  it('--at: a status post that throws removes the worktree', async () => {
    const { io, cleanup } = cleanupIo({ exec: async () => ({ code: 0, output: 'ok' }) }, (args) => {
      if (args[0] === 'api' && String(args[1]).includes('/statuses/')) throw new Error('gh down')
      return ''
    })
    await expect(runDoneCheck(['o/r', '9', '--at', MERGE], io)).rejects.toThrow('gh down')
    expect(cleanup).toHaveBeenCalledTimes(1)
  })

  const scratchGit = (failAdd: boolean) => {
    const made: string[] = []
    const git: GitRunner = {
      run: async (args) => {
        if (args[0] === 'worktree' && args[1] === 'add') {
          const wt = args[args.indexOf('--quiet') + 1] as string
          fs.mkdirSync(wt, { recursive: true })
          made.push(path.dirname(wt))
          if (failAdd) throw new Error('git worktree add failed: disk full')
        }
        if (args[0] === 'rev-parse') return { stdout: `${args.some((a) => a.startsWith('refs/docketship/done-check/')) ? SHA : MERGE}\n`, stderr: '' }
        if (args[0] === 'worktree' && args[1] === 'remove') fs.rmSync(args[3] as string, { recursive: true, force: true })
        return { stdout: '', stderr: '' }
      },
      runSync: () => ({ stdout: '', stderr: '' }),
    }
    return { git, made }
  }

  it('checkoutAt removes its scratch dir when `git worktree add` fails after the dir exists', async () => {
    const { git, made } = scratchGit(true)
    await expect(worktreeCheckoutAt('/repo', git)(MERGE)).rejects.toThrow('disk full')
    expect(made).toHaveLength(1)
    expect(fs.existsSync(made[0] as string)).toBe(false)
  })

  it('checkout removes its scratch dir when `git worktree add` fails after the dir exists', async () => {
    const { git, made } = scratchGit(true)
    await expect(worktreeCheckout('/repo', git)(9, SHA)).rejects.toThrow('disk full')
    expect(made).toHaveLength(1)
    expect(fs.existsSync(made[0] as string)).toBe(false)
  })

  /** A git where `fetch` writes FETCH_HEAD too, and `concurrent` runs another fetch (develop's tip) between the PR fetch and the next call. */
  const refGit = (prHead: string, concurrent: boolean) => {
    const refs = new Map<string, string>()
    const calls: string[][] = []
    let fetchHead = ''
    const git: GitRunner = {
      run: async (args) => {
        calls.push(args)
        if (args[0] === 'fetch') {
          const spec = args[args.length - 1] as string
          const dst = spec.includes(':') ? spec.slice(spec.indexOf(':') + 1) : null
          if (dst !== null) refs.set(dst, prHead)
          fetchHead = prHead
          if (concurrent) fetchHead = 'd'.repeat(40)
        }
        if (args[0] === 'rev-parse') {
          const name = args.find((a) => a.startsWith('refs/') || a === 'FETCH_HEAD') as string
          const value = name === 'FETCH_HEAD' ? fetchHead : refs.get(name.replace(/\^\{commit\}$/, ''))
          if (value === undefined) throw new Error(`unknown revision ${name}`)
          return { stdout: `${value}\n`, stderr: '' }
        }
        if (args[0] === 'update-ref' && args[1] === '-d') refs.delete(args[2] as string)
        if (args[0] === 'worktree' && args[1] === 'add') fs.mkdirSync(args[args.indexOf('--quiet') + 1] as string, { recursive: true })
        if (args[0] === 'worktree' && args[1] === 'remove') fs.rmSync(args[3] as string, { recursive: true, force: true })
        return { stdout: '', stderr: '' }
      },
      runSync: () => ({ stdout: '', stderr: '' }),
    }
    return { git, refs, calls }
  }

  it('checkout fetches the PR head into a ref of its own, so a fetch between the two git calls does not change the result (#1701)', async () => {
    const { git, refs, calls } = refGit(SHA, true)
    const checkout = await worktreeCheckout('/repo', git)(9, SHA)
    const fetch = calls.find((c) => c[0] === 'fetch') as string[]
    expect(fetch[fetch.length - 1]).toMatch(new RegExp(`^\\+pull/9/head:refs/docketship/done-check/9-${SHA}-[0-9a-f-]{36}$`))
    expect(calls.some((c) => c.includes('FETCH_HEAD'))).toBe(false)
    expect(calls.some((c) => c[0] === 'worktree' && c[1] === 'add' && c.includes(SHA))).toBe(true)
    expect([...refs.keys()]).toEqual([])
    await checkout.cleanup()
  })

  it('checkout still fails with "head moved" when the PR head really moved, and leaves no ref or scratch dir behind (#1701)', async () => {
    const moved = 'b'.repeat(40)
    const { git, refs, calls } = refGit(moved, false)
    await expect(worktreeCheckout('/repo', git)(9, SHA)).rejects.toThrow(`PR #9 head moved from ${SHA.slice(0, 7)} to ${moved.slice(0, 7)} while done-check started`)
    expect([...refs.keys()]).toEqual([])
    expect(calls.some((c) => c[0] === 'worktree' && c[1] === 'add')).toBe(false)
  })

  it('checkout deletes its ref when `git worktree add` fails (#1701)', async () => {
    const { git, refs } = refGit(SHA, false)
    const run = git.run
    git.run = async (args, cwd, opts) => {
      if (args[0] === 'worktree' && args[1] === 'add') throw new Error('git worktree add failed: disk full')
      return run(args, cwd, opts)
    }
    await expect(worktreeCheckout('/repo', git)(9, SHA)).rejects.toThrow('disk full')
    expect([...refs.keys()]).toEqual([])
  })

  it('two overlapping checkouts of the same PR and sha both resolve the head, and each cleanup deletes only its own ref (#1734)', async () => {
    const { git, refs } = refGit(SHA, false)
    const run = git.run
    const fetched: string[] = []
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => { release = resolve })
    git.run = async (args, cwd, opts) => {
      if (args[0] === 'fetch') fetched.push(args[args.length - 1] as string)
      const result = await run(args, cwd, opts)
      // Both fetches land before either call verifies its ref.
      if (args[0] === 'fetch') {
        if (fetched.length === 2) release()
        await gate
      }
      return result
    }
    const checkout = worktreeCheckout('/repo', git)
    const a = checkout(9, SHA)
    const b = checkout(9, SHA)
    const [first, second] = await Promise.all([a, b])
    expect(new Set(fetched.map((spec) => spec.slice(spec.indexOf(':') + 1))).size).toBe(2)
    expect([...refs.keys()]).toEqual([])
    await first.cleanup()
    await second.cleanup()
  })

  it('a checkout cleanup deletes the ref of its own run while another run still holds its ref (#1734)', async () => {
    const { git, refs } = refGit(SHA, false)
    const run = git.run
    const deleted: string[] = []
    let slowFetchDone: () => void = () => {}
    const slow = new Promise<void>((resolve) => { slowFetchDone = resolve })
    let fetches = 0
    git.run = async (args, cwd, opts) => {
      if (args[0] === 'update-ref') deleted.push(args[2] as string)
      const result = await run(args, cwd, opts)
      if (args[0] === 'fetch' && ++fetches === 2) await slow
      return result
    }
    const checkout = worktreeCheckout('/repo', git)
    const a = checkout(9, SHA)
    const b = checkout(9, SHA)
    await a
    // Run A has deleted its ref; run B's ref (written by its fetch) must still exist.
    expect(refs.size).toBe(1)
    expect(deleted).toHaveLength(1)
    slowFetchDone()
    await Promise.all([a, b]).then(([x, y]) => Promise.all([x.cleanup(), y.cleanup()]))
    expect(new Set(deleted).size).toBe(2)
    expect([...refs.keys()]).toEqual([])
  })

  it('a successful checkoutAt cleanup removes the scratch dir', async () => {
    const { git, made } = scratchGit(false)
    const checkout = await worktreeCheckoutAt('/repo', git)(MERGE)
    expect(fs.existsSync(checkout.dir)).toBe(true)
    await checkout.cleanup()
    expect(fs.existsSync(made[0] as string)).toBe(false)
  })
})

// docketship#4776: the checkout in repoDir is shared, so another fetch can move a ref between this fetch's read and its write.
describe('done-check fetch that loses a ref lock (#4776)', () => {
  const MERGE = 'b'.repeat(39) + '2'
  const LOCK = "git fetch --quiet origin failed: error: cannot lock ref 'refs/remotes/origin/develop': is at 4d38fca9f but expected ca169857a"

  /** A git whose first `failures` fetches die with `message`. */
  const flakyGit = (failures: number, message: string) => {
    const fetches: string[][] = []
    const git: GitRunner = {
      run: async (args) => {
        if (args[0] === 'fetch') {
          fetches.push(args)
          if (fetches.length <= failures) throw new Error(message)
        }
        if (args[0] === 'rev-parse') return { stdout: `${args.some((a) => a.startsWith('refs/docketship/done-check/')) ? SHA : MERGE}\n`, stderr: '' }
        if (args[0] === 'worktree' && args[1] === 'add') fs.mkdirSync(args[args.indexOf('--quiet') + 1] as string, { recursive: true })
        if (args[0] === 'worktree' && args[1] === 'remove') fs.rmSync(args[3] as string, { recursive: true, force: true })
        return { stdout: '', stderr: '' }
      },
      runSync: () => ({ stdout: '', stderr: '' }),
    }
    return { git, fetches }
  }

  it('checkoutAt fetches again when the first fetch loses a ref lock, and returns the checkout', async () => {
    const { git, fetches } = flakyGit(1, LOCK)
    const checkout = await worktreeCheckoutAt('/repo', git)(MERGE)
    expect(fetches).toHaveLength(2)
    expect(fs.existsSync(checkout.dir)).toBe(true)
    await checkout.cleanup()
  })

  it('checkoutAt rejects after 3 tries when every fetch loses a ref lock', async () => {
    const { git, fetches } = flakyGit(Number.POSITIVE_INFINITY, LOCK)
    await expect(worktreeCheckoutAt('/repo', git)(MERGE)).rejects.toThrow('cannot lock ref')
    expect(fetches).toHaveLength(3)
  })

  it('checkoutAt rejects after one try when the fetch fails with another error', async () => {
    const { git, fetches } = flakyGit(1, 'git fetch --quiet origin failed: fatal: Could not read from remote repository.')
    await expect(worktreeCheckoutAt('/repo', git)(MERGE)).rejects.toThrow('Could not read from remote repository')
    expect(fetches).toHaveLength(1)
  })

  it('checkout fetches the PR head again when the fetch loses a lock on a tag it follows', async () => {
    const { git, fetches } = flakyGit(1, "git fetch failed: error: cannot lock ref 'refs/tags/v2': Unable to create 'refs/tags/v2.lock': File exists.")
    const checkout = await worktreeCheckout('/repo', git)(9, SHA)
    expect(fetches).toHaveLength(2)
    await checkout.cleanup()
  })
})

describe('done-check colour env (#3282)', () => {
  it('runs cmd items with NO_COLOR=1 so vitest prints no ANSI codes into an anchored grep', () => {
    const { env, cleanup } = checkoutEnv(dir, { nodeBinDir: () => null, pathExists: fs.existsSync })
    cleanup()
    expect(env.NO_COLOR).toBe('1')
  })
})

describe('done-check: an exit 127 comments on the story (#3484)', () => {
  const marker = `<!-- docketship:cmd-not-a-command sha=${SHA} -->`
  const issueComment = (calls: string[][]) => calls.filter((c) => c[0] === 'issue' && c[1] === 'comment')

  it('posts the item number and word on the closing issue, with a marker for the head sha', async () => {
    const { io, calls } = fakeIo(doneWhen('`cmd:` `no-such-docket-cmd /api/runway` lists 3 accounts'))
    expect(await runDoneCheck(['o/r', '9'], io)).toBe(1)
    const posted = issueComment(calls)
    expect(posted).toHaveLength(1)
    expect(posted[0]?.slice(0, 5)).toEqual(['issue', 'comment', '7', '--repo', 'o/r'])
    expect(posted[0]?.[6]).toContain(marker)
    expect(posted[0]?.[6]).toContain('Done-when cmd item 1 runs `no-such-docket-cmd`, which is not a command')
  })

  it('posts nothing when the issue already carries the marker for this head sha', async () => {
    const { io, calls } = fakeIo(doneWhen('`cmd:` `no-such-docket-cmd /api/runway` lists 3 accounts'), {
      gh: fakeGitHub({ run: (args) => {
        calls.push([...args])
        if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ headRefOid: SHA, body: 'Closes #7', closingIssuesReferences: [{ number: 7 }] })
        if (args[1] === 'repos/o/r/issues/7/comments') return marker
        const source = sourceReply(args, { 7: doneWhen('`cmd:` `no-such-docket-cmd /api/runway` lists 3 accounts') })
        return source ?? ''
      } }),
    })
    expect(await runDoneCheck(['o/r', '9'], io)).toBe(1)
    expect(issueComment(calls)).toHaveLength(0)
  })

  it('posts nothing for a failing item that is a real command, or when every item passes', async () => {
    script('bad.sh', 'exit 3')
    script('ok.sh', 'exit 0')
    for (const line of ['`cmd:` `./bad.sh`', '`cmd:` `./ok.sh`']) {
      const { io, calls } = fakeIo(doneWhen(line))
      await runDoneCheck(['o/r', '9'], io)
      expect(issueComment(calls)).toHaveLength(0)
    }
  })
})

// docketship#4179: a cmd: item that joins a second command ran only the first and read passed.
describe('done-check: joined commands (#4179)', () => {
  const run = async (line: string) => {
    const ran: string[] = []
    const harness = fakeIo(doneWhen(line), { exec: async (command, opts) => (ran.push(command), realExec(command, opts)) })
    const code = await runDoneCheck(['o/r', '9'], harness.io)
    return { code, ran, comment: commentCall(harness.calls)?.[6] ?? '', status: statusCall(harness.calls) ?? [] }
  }

  /** Records what done-check would start, and starts no shell. */
  const dryRun = async (line: string) => {
    const ran: string[] = []
    const harness = fakeIo(doneWhen(line), { exec: async (command) => (ran.push(command), { code: 0, output: '' }) })
    const code = await runDoneCheck(['o/r', '9'], harness.io)
    return { code, ran, comment: commentCall(harness.calls)?.[6] ?? '' }
  }

  it('the test environment gives a command no AWS config or credentials file', async () => {
    const r = await run('`cmd:` `/bin/sh -c "test $AWS_CONFIG_FILE = /dev/null && test $AWS_SHARED_CREDENTIALS_FILE = /dev/null"`')
    expect(r.code).toBe(0)
  })

  it('does not pass `true` and `false` run green', async () => {
    const r = await run('`cmd:` `true` and `false` run green')
    expect(r.ran).toEqual(['true', 'false'])
    expect(r.code).toBe(1)
    expect(r.status).toContain('description=0 passed, 1 failed, 0 unrunnable of 1')
    expect(r.comment).toContain('**fail**: `false` exited 1, expected 0')
  })

  it('passes when later spans name a file or a status context', async () => {
    const r = await run('`cmd:` `true` prints nothing about `CLAUDE.md` or `docketship/done-when`')
    expect(r.ran).toEqual(['true'])
    expect(r.code).toBe(0)
  })

  it('runs commands joined by a comma, "and" and "then", and passes when each exits as expected', async () => {
    script('a.sh', 'echo "ran $1"; exit ${2:-0}')
    const r = await run('`cmd:` `./a.sh one`, `./a.sh two 2 exits 2` and `./a.sh three` exit 0, then `./a.sh four` is green')
    expect(r.ran).toEqual(['./a.sh one', './a.sh two 2', './a.sh three', './a.sh four'])
    expect(r.code).toBe(0)
    for (const word of ['ran one', 'ran two', 'ran three', 'ran four']) expect(r.comment).toContain(word)
    expect(r.comment).toContain('joined `./a.sh four`: exit 0')
  })

  it('stops at the first joined command that fails', async () => {
    script('a.sh', 'exit ${1:-0}')
    const r = await run('`cmd:` `./a.sh 0` prints 7 (one per row), and `./a.sh 3` then `./a.sh 0`')
    expect(r.ran).toEqual(['./a.sh 0', './a.sh 3'])
    expect(r.comment).toContain('**fail**: `./a.sh 3` exited 3, expected 0')
  })

  it('does not run quoted output that follows "and"', async () => {
    script('a.sh', "echo 'Tests  2 passed (2)'")
    const r = await run('`cmd:` `./a.sh x` prints `Tests  2 passed (2)` and `0 failed`, and `GET /api/rows` and no `git status`')
    expect(r.ran).toEqual(['./a.sh x'])
    expect(r.code).toBe(0)
  })

  it('runs nothing when a joined command writes to GitHub', async () => {
    const r = await dryRun('`cmd:` `true` and `gh issue close 7`')
    expect(r.ran).toEqual([])
    expect(r.code).toBe(1)
    expect(r.comment).toContain('**unrunnable**: the command writes to GitHub')
  })

  // flux#209 reads "after `./select-backend.sh` and `pulumi up`": before #4179 the second command never ran.
  it.each(['pulumi up', 'pulumi up --stack prod --yes', 'cd infra && terraform apply', 'AWS_PROFILE=p aws ecs update-service --service s', 'aws --region us-east-2 codebuild start-build --project-name p', 'aws s3 sync a s3://b'])(
    'starts nothing when a joined command changes cloud infrastructure: %s',
    async (change) => {
      const r = await dryRun(`\`cmd:\` \`true\` and \`${change}\``)
      expect(r.ran).toEqual([])
      expect(r.comment).toContain('**unrunnable**: the joined command changes cloud infrastructure')
    },
  )

  // docketship#4182: flux#884's open item starts with `aws ecs update-service ... --force-new-deployment`.
  it.each(['pulumi up', 'pulumi up --stack prod --yes', 'cd infra && terraform apply', 'aws ecs update-service --cluster c --service s --force-new-deployment', 'AWS_PROFILE=p aws ecs update-service --service s', 'aws s3 sync a s3://b'])(
    'starts nothing when the first command changes cloud infrastructure: %s',
    async (change) => {
      const r = await dryRun(`\`cmd:\` \`${change}\``)
      expect(r.ran).toEqual([])
      expect(r.code).toBe(1)
      expect(r.comment).toContain('**unrunnable**: the command changes cloud infrastructure')
    },
  )

  it('starts nothing when the first command changes infrastructure and a joined command is harmless', async () => {
    const r = await dryRun('`cmd:` `pulumi up` and `true`')
    expect(r.ran).toEqual([])
    expect(r.comment).toContain('**unrunnable**: the command changes cloud infrastructure')
  })

  it.each(['pulumi preview --stack prod', 'aws ecs describe-services --cluster c', 'node scripts/backfill.mjs --apply'])(
    'still runs a first %s',
    async (command) => {
      const r = await dryRun(`\`cmd:\` \`${command}\``)
      expect(r.code).toBe(0)
      expect(r.ran).toEqual([command])
    },
  )

  // docketship#4309: acme/widgets#2425 holds a database repair as a cmd: line; a SQL write, a migration CLI and a database admin command show the write in their text.
  const databaseWrites = [
    `psql "$DATABASE_URL" -c "UPDATE viewer_states SET state = 'x'"`,
    `psql -c 'delete from users'`,
    `mysql -e "DROP TABLE users"`,
    `sqlite3 app.db "INSERT INTO t VALUES (1)"`,
    'prisma migrate deploy',
    'pnpm exec prisma db push',
    'drizzle-kit push',
    'alembic upgrade head',
    'rails db:migrate',
    'dropdb prod',
    'pg_restore -d prod dump.sql',
  ]
  it.each(databaseWrites)(
    'starts nothing when the first command writes to a database: %s',
    async (change) => {
      const r = await dryRun(`\`cmd:\` \`${change}\``)
      expect(r.ran).toEqual([])
      expect(r.code).toBe(1)
      expect(r.comment).toContain('**unrunnable**: the command writes to a database')
    },
  )

  it('starts nothing when a joined command writes to a database', async () => {
    const r = await dryRun('`cmd:` `true` and `psql -c "DROP TABLE t"`')
    expect(r.ran).toEqual([])
    expect(r.comment).toContain('**unrunnable**: the joined command writes to a database')
  })

  it.each([`psql "$DATABASE_URL" -c "select count(*) from users"`, 'prisma migrate status', 'alembic current', 'sqlite3 app.db "select 1"', 'python scripts/repair_viewer_states.py --repair'])(
    'still runs a first %s',
    async (command) => {
      const r = await dryRun(`\`cmd:\` \`${command}\``)
      expect(r.code).toBe(0)
      expect(r.ran).toEqual([command])
    },
  )

  it.each(['pulumi preview --stack prod', 'aws ecs describe-services --cluster c', 'aws s3api get-bucket-lifecycle-configuration --bucket b', 'node scripts/backfill.mjs --apply'])(
    'does not refuse a joined %s',
    async (command) => {
      const r = await dryRun(`\`cmd:\` \`true\` and \`${command}\``)
      expect(r.code).toBe(0)
      expect(r.ran).toEqual(['true', command])
    },
  )

  it('leaves the whole item for the merge commit when a joined command names <merge sha>', async () => {
    const r = await dryRun('`cmd:` `true` and `git show <merge sha>`')
    expect(r.ran).toEqual([])
    expect(r.comment).toContain('**after-merge**')
  })

  it('reads a joined command the shell cannot find as unrunnable', async () => {
    const r = await run('`cmd:` `true` and `scripts/no-such.sh all`')
    expect(r.comment).toContain('**unrunnable**: command not found: scripts/no-such.sh')
  })
})

// docketship#5402: a rerun edits the App's done-check comment in place, so a push notifies no PR subscriber.
describe('done-check comment edited in place (#5402)', () => {
  interface Stored { id: number; type: string; body: string }
  const MARKER = '<!-- docketship:done-check -->'

  /** A PR whose comments live in `store`: `pr comment` appends a Bot comment, the PATCH and DELETE calls change it, and the read lists it as one JSON object per line. */
  function prWithComments(store: Stored[], bullets: string[] = ['`cmd:` `./a.sh`']) {
    const fake = fakeIo(doneWhen(...bullets))
    const run = fake.io.gh.run.bind(fake.io.gh)
    fake.io.gh = { ...fake.io.gh, run: async (args, opts) => {
      if (args[0] === 'api' && args[1] === 'repos/o/r/issues/9/comments') {
        fake.calls.push([...args])
        return { stdout: store.map((c) => JSON.stringify(c)).join('\n'), stderr: '' }
      }
      if (args[0] === 'pr' && args[1] === 'comment') {
        fake.calls.push([...args])
        store.push({ id: 100 + store.length, type: 'Bot', body: args[args.indexOf('--body') + 1] ?? '' })
        return { stdout: '', stderr: '' }
      }
      const edited = /^repos\/o\/r\/issues\/comments\/(\d+)$/.exec(args[1] ?? '')
      if (args[0] === 'api' && edited !== null) {
        fake.calls.push([...args])
        const at = store.findIndex((c) => c.id === Number(edited[1]))
        if (args.includes('PATCH')) store[at]!.body = (args.find((a) => a.startsWith('body=')) ?? '').slice('body='.length)
        else store.splice(at, 1)
        return { stdout: '', stderr: '' }
      }
      return run(args, opts)
    } }
    return fake
  }
  const creates = (calls: string[][]) => calls.filter((c) => c[0] === 'pr' && c[1] === 'comment')
  const patches = (calls: string[][]) => calls.filter((c) => c[0] === 'api' && /issues\/comments\/\d+$/.test(c[1] ?? '') && c.includes('PATCH'))
  const deletes = (calls: string[][]) => calls.filter((c) => c[0] === 'api' && /issues\/comments\/\d+$/.test(c[1] ?? '') && c.includes('DELETE'))

  it('creates the comment on the first run and edits that comment on the second, with no second create', async () => {
    script('a.sh', 'echo first')
    const store: Stored[] = []
    const first = prWithComments(store)
    expect(await runDoneCheck(['o/r', '9'], first.io)).toBe(0)
    expect(creates(first.calls)).toHaveLength(1)
    expect(patches(first.calls)).toHaveLength(0)

    script('a.sh', 'echo second\nexit 1')
    const second = prWithComments(store)
    expect(await runDoneCheck(['o/r', '9'], second.io)).toBe(1)
    expect(creates(second.calls)).toHaveLength(0)
    expect(patches(second.calls)).toHaveLength(1)
    expect(patches(second.calls)[0]?.[1]).toBe(`repos/o/r/issues/comments/${store[0]!.id}`)
    expect(store).toHaveLength(1)
  })

  it('opens the edited comment with the new run\'s head line, which doneWhenLineOf and doneWhenUnrunnableOnly read', async () => {
    script('a.sh', 'echo first')
    const store: Stored[] = []
    await runDoneCheck(['o/r', '9'], prWithComments(store).io)
    script('a.sh', 'echo boom\nexit 1')
    await runDoneCheck(['o/r', '9'], prWithComments(store).io)
    const body = store[0]!.body
    expect(body.split('\n')[0]).toBe(`docketship done-check at \`${SHA}\` (node 24): 0 passed, 1 failed, 0 unrunnable of 1`.replace('node 24', body.split('(')[1]!.split(')')[0]!))
    expect(doneWhenLineOf([body])).toBe('boom')
    expect(doneWhenUnrunnableOnly([body], SHA)).toBe(false)
  })

  it('keeps each earlier run\'s first line in a details block, newest first, and drops the earlier item logs', async () => {
    const store: Stored[] = []
    script('a.sh', 'echo log-of-run-one')
    await runDoneCheck(['o/r', '9'], prWithComments(store).io)
    script('a.sh', 'echo log-of-run-two\nexit 1')
    await runDoneCheck(['o/r', '9'], prWithComments(store).io)
    script('a.sh', 'echo log-of-run-three')
    await runDoneCheck(['o/r', '9'], prWithComments(store).io)
    const body = store[0]!.body
    const details = /<details>[\s\S]*<\/details>/.exec(body)?.[0] ?? ''
    const entries = details.split('\n').filter((l) => l.startsWith('- docketship done-check at '))
    expect(entries).toHaveLength(2)
    expect(entries[0]).toContain('0 passed, 1 failed')
    expect(entries[1]).toContain('1 passed, 0 failed')
    expect(body).toContain('log-of-run-three')
    expect(body).not.toContain('log-of-run-one')
    expect(body).not.toContain('log-of-run-two')
    expect(body.trimEnd().endsWith(MARKER)).toBe(true)
  })

  it('never edits a done-check comment a person wrote, and creates the App\'s comment once and edits that one afterwards', async () => {
    script('a.sh', 'echo ok')
    const person: Stored = { id: 1, type: 'User', body: `docketship done-check at \`${SHA}\` (node 24): 1 passed, 0 failed, 0 unrunnable of 1\n\n${MARKER}\n` }
    const store: Stored[] = [person]
    const first = prWithComments(store)
    await runDoneCheck(['o/r', '9'], first.io)
    expect(patches(first.calls)).toHaveLength(0)
    expect(creates(first.calls)).toHaveLength(1)
    const second = prWithComments(store)
    await runDoneCheck(['o/r', '9'], second.io)
    expect(creates(second.calls)).toHaveLength(0)
    expect(patches(second.calls)).toHaveLength(1)
    expect(patches(second.calls)[0]?.[1]).toBe('repos/o/r/issues/comments/101')
    expect(store[0]).toBe(person)
    expect(person.body).toContain(MARKER)
  })

  it('posts the comment again, carrying the history, when 10 comments came after it', async () => {
    script('a.sh', 'echo ok')
    const store: Stored[] = []
    await runDoneCheck(['o/r', '9'], prWithComments(store).io)
    for (let i = 0; i < 10; i++) store.push({ id: 500 + i, type: 'User', body: `chatter ${i}` })
    const again = prWithComments(store)
    await runDoneCheck(['o/r', '9'], again.io)
    expect(deletes(again.calls)).toHaveLength(1)
    expect(creates(again.calls)).toHaveLength(1)
    expect(patches(again.calls)).toHaveLength(0)
    const fresh = store.at(-1)!
    expect(fresh.body).toContain(MARKER)
    expect(fresh.body.split('<details>')[1]).toContain('- docketship done-check at ')
  })

  it('edits the same comment when a rerun judges the body untrusted', async () => {
    script('a.sh', 'echo ok')
    const store: Stored[] = []
    await runDoneCheck(['o/r', '9'], prWithComments(store).io)
    const untrusted = prWithComments(store)
    const view = untrusted.io.gh.run.bind(untrusted.io.gh)
    const stranger = { body: doneWhen('`cmd:` `./a.sh`'), author: { login: 'stranger', association: 'NONE' } }
    untrusted.io.gh = { ...untrusted.io.gh, run: async (args, opts) => { const reply = sourceReply(args, { 7: stranger }); return reply === null ? view(args, opts) : { stdout: reply, stderr: '' } } }
    await runDoneCheck(['o/r', '9'], untrusted.io)
    expect(creates(untrusted.calls)).toHaveLength(0)
    expect(patches(untrusted.calls)).toHaveLength(1)
    expect(store).toHaveLength(1)
    expect(store[0]!.body.split('\n')[0]).toContain('ran no command: untrusted body')
  })
})

// docketship#103: the scratch worktree has no `.venv`, and `nice` exits 127 for a file it cannot exec, so the reason named `nice`.
describe('done-check items that call the repo virtualenv (#103)', () => {
  /** A repo checkout whose `.venv/bin/python` is a stub that prints a pytest count line; a fake git makes the scratch worktree a plain dir. */
  function repoWithVenv(): { repoDir: string; git: GitRunner } {
    const repoDir = tmpDir('done-check-repo-')
    fs.mkdirSync(path.join(repoDir, '.venv', 'bin'), { recursive: true })
    fs.writeFileSync(path.join(repoDir, '.venv', 'bin', 'python'), '#!/bin/sh\necho "337 passed, 8 skipped"\n', { mode: 0o755 })
    const git: GitRunner = {
      run: async (args) => {
        if (args[0] === 'worktree' && args[1] === 'add') fs.mkdirSync(args[args.indexOf('--quiet') + 1] as string, { recursive: true })
        if (args[0] === 'rev-parse') return { stdout: `${SHA}\n`, stderr: '' }
        if (args[0] === 'worktree' && args[1] === 'remove') fs.rmSync(args[3] as string, { recursive: true, force: true })
        return { stdout: '', stderr: '' }
      },
      runSync: () => ({ stdout: '', stderr: '' }),
    }
    return { repoDir, git }
  }

  it('runs a `.venv/bin/python` item in a scratch worktree that links the repo checkout\'s .venv, and leaves that .venv in place', async () => {
    const { repoDir, git } = repoWithVenv()
    const { io, calls } = fakeIo(doneWhen('`cmd:` `nice -n 10 .venv/bin/python -m pytest -q`'), { checkout: worktreeCheckout(repoDir, git) })
    expect(await runDoneCheck(['o/r', '9'], io)).toBe(0)
    expect(statusCall(calls)).toContain('state=success')
    expect(commentCall(calls)?.[6]).toContain('337 passed, 8 skipped')
    expect(fs.existsSync(path.join(repoDir, '.venv', 'bin', 'python'))).toBe(true)
  })

  it('names the missing file, not `nice`, when the exit text is `No such file or directory` for another path', async () => {
    const plain = tmpDir('done-check-plain-')
    fs.writeFileSync(path.join(plain, 'plain.sh'), '#!/bin/sh\necho "nice: .venv/bin/python: No such file or directory" >&2\nexit 127\n', { mode: 0o755 })
    fs.writeFileSync(path.join(plain, 'gnu.sh'), '#!/bin/sh\necho "nice: ‘.venv/bin/python’: No such file or directory" >&2\nexit 127\n', { mode: 0o755 })
    for (const script of ['plain.sh', 'gnu.sh']) {
      const { io, calls } = fakeIo(doneWhen(`\`cmd:\` \`./${script}\``), { checkout: async () => ({ dir: plain, cleanup: async () => {} }) })
      expect(await runDoneCheck(['o/r', '9'], io)).toBe(1)
      const comment = commentCall(calls)?.[6]
      expect(comment).toContain('**unrunnable**: file not found: .venv/bin/python')
      expect(comment).not.toContain('command not found')
    }
  })

  it('names the missing file for a real `nice` run in a worktree with no .venv', async () => {
    const { io, calls } = fakeIo(doneWhen('`cmd:` `nice -n 10 .venv/bin/python -m pytest -q`'))
    expect(await runDoneCheck(['o/r', '9'], io)).toBe(1)
    expect(commentCall(calls)?.[6]).toContain('**unrunnable**: file not found: .venv/bin/python')
  })

  it('still reads `command not found: nosuchprogram` when the command word itself is missing', async () => {
    const { io, calls } = fakeIo(doneWhen('`cmd:` `nosuchprogram --x`'))
    expect(await runDoneCheck(['o/r', '9'], io)).toBe(1)
    const comment = commentCall(calls)?.[6]
    expect(comment).toContain('**unrunnable**: command not found: nosuchprogram')
    expect(comment).not.toContain('file not found')
  })
})
