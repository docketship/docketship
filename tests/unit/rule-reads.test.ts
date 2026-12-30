// docketship#4623: `scripts/rule-reads.ts` samples story-thread transcripts and prints, per file under `src/templates/rules/`, how many sampled threads
// that hit the file's trigger ran `docketship rule <file>` before their first triggering action. The transcripts here are hand-built JSONL in Claude Code's shape.
import { spawnSync } from 'node:child_process'
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { tmpDir } from '../helpers/tmp.ts'

const ROOT_DIR = join(import.meta.dirname, '..', '..')
const SCRIPT = join(ROOT_DIR, 'scripts', 'rule-reads.ts')
const RULE_NAMES = readdirSync(join(ROOT_DIR, 'src', 'templates', 'rules')).map((f) => f.replace(/\.md$/, '')).sort()
const RULE_CMD = 'node /x/dist/cli.js rule --autostart'

const run = (...args: string[]) => spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', SCRIPT, ...args], { encoding: 'utf8' })

type Step = { bash: string } | { tool: string; input?: Record<string, unknown> } | { text: string }

/** One transcript line per event; a `Work story` first prompt marks a story thread. */
function transcript(start: string, steps: Step[], firstPrompt = 'Work story docketship/docketship#1 "x"'): string {
  const lines: unknown[] = [{ type: 'user', timestamp: start, message: { role: 'user', content: firstPrompt } }]
  steps.forEach((step, i) => {
    const ts = new Date(Date.parse(start) + (i + 1) * 1000).toISOString()
    if ('text' in step) lines.push({ type: 'assistant', timestamp: ts, message: { role: 'assistant', content: [{ type: 'text', text: step.text }] } })
    else {
      const [name, input] = 'bash' in step ? ['Bash', { command: step.bash }] : [step.tool, step.input ?? {}]
      lines.push({ type: 'assistant', timestamp: ts, message: { role: 'assistant', content: [{ type: 'tool_use', id: `t${i}`, name, input }] } })
    }
  })
  return `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`
}

function root(files: Record<string, string>): string {
  const dir = tmpDir('rule-reads-')
  const project = join(dir, 'projects', '-proj')
  mkdirSync(project, { recursive: true })
  for (const [name, text] of Object.entries(files)) writeFileSync(join(project, `${name}.jsonl`), text)
  return join(dir, 'projects')
}

const SINCE = '2026-11-28T22:30:02Z'
const parse = (stdout: string) => Object.fromEntries(stdout.trim().split('\n').map((line) => [line.split(':')[0], line.split(': ')[1]]))

describe('scripts/rule-reads.ts', () => {
  it('prints one `<file>: N of M` line for each file under src/templates/rules', () => {
    const r = run('--root', root({}), '--last', '20', '--since', SINCE)
    expect(r.status, r.stderr).toBe(0)
    const lines = r.stdout.trim().split('\n')
    expect(lines).toHaveLength(RULE_NAMES.length)
    expect(lines.map((l) => l.split(':')[0]).sort()).toEqual(RULE_NAMES)
    expect(lines.every((l) => /^[a-z-]+: \d+ of \d+$/.test(l))).toBe(true)
    expect(lines).toContain('before-pr: 0 of 0')
  })

  it('counts a thread that read before-pr before gh pr create in N and M, and one that did not in M only', () => {
    const r = run(
      '--root',
      root({
        read: transcript('2026-11-29T01:00:00Z', [{ bash: `${RULE_CMD} rules/before-pr.md` }, { bash: 'gh pr create --title x' }]),
        skipped: transcript('2026-11-29T02:00:00Z', [{ bash: 'gh pr create --title x' }]),
        late: transcript('2026-11-29T03:00:00Z', [{ bash: 'gh pr create --title x' }, { bash: `${RULE_CMD} before-pr` }]),
        untriggered: transcript('2026-11-29T04:00:00Z', [{ bash: 'ls' }]),
      }),
      '--last',
      '20',
      '--since',
      SINCE,
    )
    expect(r.status, r.stderr).toBe(0)
    expect(parse(r.stdout)['before-pr']).toBe('1 of 3')
  })

  it('reads a rule by bare name, rules/ path or .md suffix, with flags in either place', () => {
    const r = run(
      '--root',
      root({
        a: transcript('2026-11-29T01:00:00Z', [{ bash: 'node /x/dist/cli.js rule tests --autostart' }, { bash: 'pnpm exec vitest run --maxWorkers=2 tests/unit/a.test.ts' }]),
        b: transcript('2026-11-29T02:00:00Z', [{ bash: 'docketship rule rules/tests.md' }, { bash: 'nice -n 10 pnpm test:full' }]),
      }),
      '--last',
      '20',
      '--since',
      SINCE,
    )
    expect(parse(r.stdout).tests).toBe('2 of 2')
  })

  it('samples only story threads that started after --since, newest first, up to --last', () => {
    const triggers: Step[] = [{ bash: 'gh pr create --title x' }]
    const r = run(
      '--root',
      root({
        before: transcript('2026-11-28T22:00:00Z', triggers),
        notStory: transcript('2026-11-29T01:00:00Z', triggers, 'fix this bug please'),
        oldest: transcript('2026-11-29T02:00:00Z', triggers),
        middle: transcript('2026-11-29T03:00:00Z', triggers),
        newest: transcript('2026-11-29T04:00:00Z', [{ bash: `${RULE_CMD} before-pr` }, ...triggers]),
      }),
      '--last',
      '2',
      '--since',
      SINCE,
    )
    expect(parse(r.stdout)['before-pr']).toBe('1 of 2')
    expect(r.stderr).toContain('sampled 2')
  })

  it.each([
    ['tests', { bash: 'pnpm exec vitest run --maxWorkers=2 tests/unit/a.test.ts' }],
    ['deleting-code', { bash: 'git rm src/old.ts' }],
    ['child-briefs', { tool: 'Agent', input: { prompt: 'x' } }],
    ['follow-ups', { bash: 'node /x/dist/cli.js story file docketship/docketship --epic 1' }],
    ['waiting', { tool: 'mcp__t3-code__t3_background_wait' }],
    ['rebasing', { bash: 'git rebase refs/remotes/origin/develop' }],
    ['merge-policy', { bash: 'gh pr comment 5 --body ok' }],
    ['parking-brief', { bash: 'gh issue edit https://github.com/o/r/issues/1 --add-label needs-decision' }],
    ['owner-only', { bash: 'gh issue edit https://github.com/o/r/issues/1 --add-label needs-decision' }],
    ['decisions', { bash: 'gh issue edit https://github.com/o/r/issues/1 --add-label needs-decision' }],
    ['done-when-drafting', { bash: 'gh api repos/o/r/issues/1 -X PATCH -F body=@body.md' }],
    ['red-checks', { bash: 'node /x/dist/cli.js gh get o/r checks 7' }],
  ] as const)('%s: a triggering step with no earlier read counts in M only', (name, step) => {
    const r = run('--root', root({ t: transcript('2026-11-29T01:00:00Z', [step]) }), '--last', '20', '--since', SINCE)
    expect(parse(r.stdout)[name], r.stdout).toBe('0 of 1')
    const read = run('--root', root({ t: transcript('2026-11-29T01:00:00Z', [{ bash: `${RULE_CMD} ${name}` }, step]) }), '--last', '20', '--since', SINCE)
    expect(parse(read.stdout)[name], read.stdout).toBe('1 of 1')
  })

  it('counts a final message that ends on WAITING ON as a waiting trigger', () => {
    const r = run('--root', root({ t: transcript('2026-11-29T01:00:00Z', [{ text: 'done\nWAITING ON CHECKS: the suite (t3_background_wait)' }]) }), '--last', '20', '--since', SINCE)
    expect(parse(r.stdout).waiting).toBe('0 of 1')
  })

  it('exits 2 with a usage line for a missing or malformed --since', () => {
    const r = run('--root', root({}), '--last', '20')
    expect(r.status).toBe(2)
    expect(r.stderr).toContain('usage:')
    expect(run('--root', root({}), '--since', 'yesterday').status).toBe(2)
  })
})
