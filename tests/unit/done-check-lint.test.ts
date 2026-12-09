import { describe, expect, it } from 'vitest'
import { doneWhenRunnabilityLint } from '../../src/core/done-when-items.js'
import { lintDoneCheckItems, type DoneCheckLintLookups } from '../../src/done-check/done-check-lint.js'

// #1841: the four cmd: shapes that reached review on 2026-11-03 (#1685 to #1688) and that done-check could not run, found from the story body alone.

const body = (...bullets: string[]): string => `intro\n\n## Done when\n\n${bullets.map((b) => `- ${b}`).join('\n')}\n\n## Won't\n\n- nothing\n`

// #2037: the older tests judge each rule on its own, so they treat every command word as a program. The `unknown-command` tests below read the machine's PATH or inject a lookup.
const anyProgram: DoneCheckLintLookups = { onPath: () => true, pathExists: () => true, repoBins: () => null, readFile: () => null }
const lint = (text: string) => lintDoneCheckItems(text, anyProgram)

describe('lintDoneCheckItems', () => {
  it('flags an item with no backticked command (#1686, #1688)', () => {
    const findings = lint(body('`cmd:` the picker lists the story under Waiting'))
    expect(findings).toEqual([expect.objectContaining({ rule: 'no-command', item: expect.stringContaining('the picker lists the story') })])
  })

  it('flags a command that runs done-check (#1687)', () => {
    const findings = lint(body('`cmd:` `docketship done-check o/r 7` exits 0'))
    expect(findings.map((f) => f.rule)).toEqual(['names-done-check'])
  })

  it('flags a /Users path, which exists on one machine only', () => {
    const findings = lint(body('`cmd:` `ls /Users/owner/Sites/system/docketship/dist`'))
    expect(findings.map((f) => f.rule)).toContain('machine-path')
  })

  it('flags node dist/ with no build step before it (#1685)', () => {
    const findings = lint(body('`cmd:` `node dist/cli.js policy o/r --scope story`'))
    expect(findings.map((f) => f.rule)).toEqual(['unbuilt-dist'])
  })

  it('passes a dist/ command that builds first', () => {
    expect(lint(body('`cmd:` `pnpm build && node dist/cli.js policy o/r --scope story`'))).toEqual([])
  })

  it('passes a test file whose name contains done-check, and flags the invocation after a pipe or &&', () => {
    expect(lint(body('`cmd:` `pnpm exec vitest run --maxWorkers=2 tests/unit/done-check.test.ts`'))).toEqual([])
    expect(lint(body('`cmd:` `pnpm build && node dist/cli.js done-check o/r 7`')).map((f) => f.rule)).toEqual(['names-done-check'])
  })

  it('passes a search for the words and still flags a run of done-check (#4543)', () => {
    expect(lint(body('`cmd:` `rg -c "done-check host" README.md`'))).toEqual([])
    expect(lint(body('`cmd:` `docketship done-check o/r 7`')).map((f) => f.rule)).toEqual(['names-done-check'])
  })

  it('passes a search for a write or a cloud change in both lints, and still flags a run of either (#4561)', () => {
    const searches = ['git push', 'pulumi up'].flatMap((words) => [`rg -c "${words}" README.md`, `grep -c '${words}' README.md`, `git grep -n "${words}" -- docs`])
    for (const command of searches) {
      for (const bullet of [`\`cmd:\` \`${command}\``, `cmd: \`${command}\``]) {
        expect(lint(body(bullet)), bullet).toEqual([])
        expect(doneWhenRunnabilityLint(body(bullet)), bullet).toEqual([])
      }
    }
    for (const [command, rule] of [['git push', 'github-write'], ['bash -c "git push"', 'github-write'], ['pulumi up', 'infra-change'], ['bash -c "pulumi up"', 'infra-change']] as const) {
      expect(lint(body(`\`cmd:\` \`${command}\``)).map((f) => f.rule), command).toEqual([rule])
      expect(doneWhenRunnabilityLint(body(`\`cmd:\` \`${command}\``)), command).toHaveLength(1)
    }
  })

  it('flags a GitHub write and an unfilled placeholder', () => {
    const rules = lint(body('`cmd:` `gh issue close 7`', '`cmd:` `pnpm exec vitest run <test file>`')).map((f) => f.rule)
    expect(rules).toEqual(['github-write', 'placeholder'])
  })

  it('passes a vitest command and the <pr>, <sha> and <merge sha> placeholders', () => {
    const items = body(
      '`cmd:` `pnpm exec vitest run --maxWorkers=2 tests/unit/done-check-lint.test.ts`',
      '`cmd:` `git cat-file -e <sha>`',
      '`cmd:` `gh api repos/o/r/pulls/<pr> --jq .number`',
      '`cmd:` `t3-work-picker verify-live <merge sha>`',
    )
    expect(lint(items)).toEqual([])
  })

  it('flags a first span that is prose, not an executable or a repo path (#2037)', () => {
    const findings = lintDoneCheckItems(body('`cmd:` the `Run the schema migration` step is fast'))
    expect(findings).toEqual([expect.objectContaining({ rule: 'unknown-command', message: expect.stringContaining('Run the schema migration') })])
  })

  it('passes a first word that is on PATH, a shell builtin, an env assignment or an existing repo path (#2037)', () => {
    const items = body(
      '`cmd:` `git cat-file -e <sha>`',
      '`cmd:` `cd src && ls`',
      '`cmd:` `FOO=1 node -v`',
      '`cmd:` `./.githooks/pre-push`',
      '`cmd:` `pnpm typecheck`',
    )
    expect(lintDoneCheckItems(items)).toEqual([])
  })

  it('flags a first word that is a path missing from the repo, and reads the injected lookups (#2037)', () => {
    const items = body('`cmd:` `./no-such-script.sh --flag`', '`cmd:` `mytool --version`')
    const findings = lintDoneCheckItems(items, { onPath: (w) => w === 'mytool', pathExists: () => false, repoBins: () => null, readFile: () => null })
    expect(findings.map((f) => [f.rule, f.message.includes('no-such-script.sh')])).toEqual([['unknown-command', true]])
  })

  // #2118: a story whose PR adds the file has no such file in the checkout when the author lints the body.
  it('passes a path-first command when a line outside the cmd: items names that path as a file the PR adds (#2118)', () => {
    const text = '## Summary\n\nThe PR adds `scripts/new-check.sh`.\n\n## Done when\n\n- `cmd:` `./scripts/new-check.sh --flag`\n- `cmd:` `tests/new.sh --check`\n- `test:` `tests/new.sh` runs\n'
    expect(lintDoneCheckItems(text, { onPath: () => true, pathExists: () => false, repoBins: () => null, readFile: () => null })).toEqual([])
  })

  it('still flags a path-first command whose path no other line of the body names (#2118)', () => {
    const text = '## Done when\n\n- `cmd:` `./scripts/typo.sh`\n- `cmd:` `./scripts/typo.sh --again`\n'
    const findings = lintDoneCheckItems(text, { onPath: () => true, pathExists: () => false, repoBins: () => null, readFile: () => null })
    expect(findings.map((f) => f.rule)).toEqual(['unknown-command', 'unknown-command'])
  })

  it('a checkbox cmd: item is not a line outside the items, so its own path does not excuse itself (#3500)', () => {
    const text = '## Done when\n\n- [ ] `cmd:` `./scripts/typo.sh`\n- [ ] cmd: `./scripts/typo.sh --again`\n'
    const findings = lintDoneCheckItems(text, { onPath: () => true, pathExists: () => false, repoBins: () => null, readFile: () => null })
    expect(findings.map((f) => f.rule)).toEqual(['unknown-command', 'unknown-command'])
  })

  it('still flags a bare first word that a prose line names, since a bare word must be on PATH (#2118)', () => {
    const text = 'The PR adds mytool.\n\n## Done when\n\n- `cmd:` `mytool --version`\n'
    expect(lintDoneCheckItems(text, { onPath: () => false, pathExists: () => true, repoBins: () => null, readFile: () => null }).map((f) => f.rule)).toEqual(['unknown-command'])
  })

  // #4004: `done-check --lint` has a checkout, so it hands its repo-path check to `doneWhenCmdFindings` (#4002).
  it('flags a command word that is not a command, which the unknown-command rule passes on PATH (#4004)', () => {
    const findings = lintDoneCheckItems(body('`cmd:` `GO` ends it'), { onPath: () => true, pathExists: () => true, repoBins: () => null, readFile: () => null })
    expect(findings.map((f) => f.rule)).toEqual(['not-a-command'])
    expect(findings[0]?.message).toContain('which is not a command')
  })

  it('flags a slash word with no extension that names no path under the root (#4004)', () => {
    const findings = lintDoneCheckItems(body('`cmd:` `docketship/done-when` is green'), { onPath: () => true, pathExists: () => false, repoBins: () => null, readFile: () => null })
    expect(findings.map((f) => f.rule)).toEqual(['unknown-command'])
  })

  it('passes tools/run when it exists under the root, and flags it when it does not (#4004)', () => {
    const exists = { onPath: () => true, pathExists: (p: string) => p === 'tools/run', repoBins: () => null, readFile: () => null }
    expect(lintDoneCheckItems(body('`cmd:` `tools/run` exits 0'), exists)).toEqual([])
    expect(lintDoneCheckItems(body('`cmd:` `tools/other` exits 0'), exists).map((f) => f.rule)).toEqual(['unknown-command'])
  })

  it('passes a no-extension slash word that a line outside the items names as a file the PR adds (#4004)', () => {
    const text = '## Summary\n\nThe PR adds `tools/run`.\n\n## Done when\n\n- `cmd:` `tools/run` exits 0\n'
    expect(lintDoneCheckItems(text, { onPath: () => true, pathExists: () => false, repoBins: () => null, readFile: () => null })).toEqual([])
  })

  it('names one finding for an item that two rules would flag (#4004)', () => {
    const findings = lintDoneCheckItems(body('`cmd:` `Run the schema migration`'), { onPath: () => false, pathExists: () => false, repoBins: () => null, readFile: () => null })
    expect(findings.map((f) => f.rule)).toEqual(['unknown-command'])
  })

  it('counts a path a plain cmd: line outside Done when names as a file the PR adds (#4265)', () => {
    const text = '## Scope\n- cmd: add `scripts/new-check.sh`\n\n## Done when\n\n- `cmd:` `scripts/new-check.sh --all` exits 0\n'
    expect(lintDoneCheckItems(text, { onPath: () => true, pathExists: () => false, repoBins: () => null, readFile: () => null })).toEqual([])
  })

  it('reads only cmd: items under ## Done when', () => {
    const text = '## Notes\n\n- `cmd:` no command here\n\n## Done when\n\n- `James:` read it\n'
    expect(lint(text)).toEqual([])
  })
})

describe('lintDoneCheckItems: joined commands (#4179)', () => {
  it('flags a write and an unfilled placeholder in a joined command', () => {
    expect(lint(body('`cmd:` `pnpm lint` and `gh issue close 7`')).map((f) => f.rule)).toEqual(['github-write'])
    expect(lint(body('`cmd:` `pnpm lint` and `lsof -i :<port>`')).map((f) => f.rule)).toEqual(['placeholder'])
  })

  it('flags a joined command that changes cloud infrastructure', () => {
    expect(lint(body('`cmd:` `pulumi preview` and `pulumi up`')).map((f) => f.rule)).toEqual(['infra-change'])
  })

  // docketship#4182
  it('flags a first command that changes cloud infrastructure', () => {
    expect(lint(body('`cmd:` `aws ecs update-service --cluster c --service s --force-new-deployment`')).map((f) => f.rule)).toEqual(['infra-change'])
    expect(lint(body('`cmd:` `pulumi up` and `pnpm lint`')).map((f) => f.rule)).toEqual(['infra-change'])
  })

  // docketship#4814
  it('flags a first, joined or known-bad command that takes the machine off the tailnet', () => {
    for (const item of ['`cmd:` `tailscale down`', '`cmd:` `true` and `tailscale down`', '`cmd:` `true` known-bad: `tailscale down`']) expect(lint(body(item)).map((f) => f.rule)).toEqual(['tailnet-cut'])
  })

  // docketship#4834
  it('flags a command that signs the machine out of the tailnet or stops a service', () => {
    for (const item of ['`cmd:` `tailscale logout`', '`cmd:` `true` and `tailscale logout`', '`cmd:` `true` known-bad: `tailscale logout`']) expect(lint(body(item)).map((f) => f.rule)).toEqual(['tailnet-cut'])
    for (const item of ['`cmd:` `launchctl bootout gui/501/x`', '`cmd:` `true` and `launchctl bootout gui/501/x`', '`cmd:` `true` known-bad: `launchctl bootout gui/501/x`']) expect(lint(body(item)).map((f) => f.rule)).toEqual(['service-stop'])
    expect(lint(body('`cmd:` `launchctl print gui/501/x`'))).toEqual([])
  })

  it('flags a known-bad command that changes cloud infrastructure or writes to a database', () => {
    expect(lint(body('`cmd:` `true` known-bad: `pulumi up`')).map((f) => f.rule)).toEqual(['infra-change'])
    expect(lint(body('`cmd:` `true` known-bad: `alembic upgrade head`')).map((f) => f.rule)).toEqual(['database-write'])
  })

  // docketship#4309
  it('flags a first or joined command that writes to a database', () => {
    expect(lint(body('`cmd:` `alembic upgrade head`')).map((f) => f.rule)).toEqual(['database-write'])
    expect(lint(body('`cmd:` `pnpm lint` and `psql -c "DROP TABLE t"`')).map((f) => f.rule)).toEqual(['database-write'])
  })

  it('passes a command that reads a database', () => {
    expect(lint(body('`cmd:` `psql -c "select 1"`'))).toEqual([])
  })

  it('passes a first command that only reads or backfills', () => {
    expect(lint(body('`cmd:` `aws ecs describe-services --cluster c`'))).toEqual([])
    expect(lint(body('`cmd:` `node scripts/backfill.mjs --apply`'))).toEqual([])
  })

  it('passes dist/ in a joined command when an earlier command of the item builds', () => {
    expect(lint(body('`cmd:` `pnpm build` and `node dist/cli.js policy o/r`'))).toEqual([])
    expect(lint(body('`cmd:` `pnpm lint` and `node dist/cli.js policy o/r`')).map((f) => f.rule)).toEqual(['unbuilt-dist'])
  })
})

// docketship#4503: `pnpm exec` falls back to PATH, so a machine-wide program passes where it was written and is `not found` on the PR.
describe('lintDoneCheckItems: pnpm exec names (#4503)', () => {
  const lookups: DoneCheckLintLookups = { onPath: () => true, pathExists: () => true, repoBins: () => new Set(['tsc', 'vitest']), readFile: () => null }
  const flagged = (...bullets: string[]) => lintDoneCheckItems(body(...bullets), lookups).filter((f) => f.rule === 'undeclared-program')

  it.each([
    'pnpm exec tsx src/cli.ts',
    'pnpm typecheck && pnpm exec tsx x.ts',
    'FOO=1 pnpm exec tsx x.ts',
    'nice -n 10 pnpm exec tsx x.ts',
    'timeout 60 pnpm exec -- tsx x.ts',
    'test "$(pnpm exec tsx x.ts)" = ok',
    'echo ok | pnpm exec tsx x.ts',
  ])('flags tsx in `%s`', (command) => {
    expect(flagged(`\`cmd:\` \`${command}\``)).toEqual([expect.objectContaining({ message: expect.stringContaining('`tsx`') })])
  })

  it.each([
    'pnpm exec vitest run --maxWorkers=2 tests/a.test.ts',
    "rg -c 'pnpm exec tsx' reqts/a.md",
    'rg -c "x; pnpm exec tsx" reqts/a.md',
    'echo pnpm exec tsx',
    'cd relay/pulumi && pnpm exec jest',
    'pnpm --dir relay/pulumi exec jest',
    'pnpm exec -r jest',
    'pnpm exec ./scripts/check.sh',
    'pnpm exec "$RUNNER" x',
    'pnpm tsx x.ts',
  ])('does not judge `%s`', (command) => {
    expect(flagged(`\`cmd:\` \`${command}\``)).toEqual([])
  })

  it('flags a joined command', () => {
    expect(flagged('`cmd:` `pnpm typecheck` and `pnpm exec tsx x.ts`')).toHaveLength(1)
  })
})

// docketship#4644: a cmd: item that runs `docketship` with no `pnpm build` exits 1 at the merge commit on a machine with no installed docketship, and the unknown-command rule named the word after the `$(`.
describe('lintDoneCheckItems: docketship with no build (#4644)', () => {
  const lookups: DoneCheckLintLookups = { onPath: (word) => word !== 'docketship' && word !== 'gh-token', pathExists: () => true, repoBins: () => null, readFile: () => null }
  const rulesOf = (...bullets: string[]) => lintDoneCheckItems(body(...bullets), lookups).map((f) => f.rule)
  const issueItem = '`cmd:` `T=$(docketship gh-token docketship/docketship) && [ -n "$T" ] && GH_TOKEN="$T" gh api repos/docketship/docketship/commits/abc/statuses`'

  it('flags the #4627 item, and the finding names pnpm build', () => {
    const findings = lintDoneCheckItems(body(issueItem), lookups)
    expect(findings).toEqual([expect.objectContaining({ rule: 'unbuilt-docketship', message: expect.stringContaining('pnpm build') })])
  })

  it.each([
    'docketship policy o/r --scope story',
    'docketship policy o/r --scope story | jq .risk',
    'cd . && docketship policy o/r',
    'test "$(docketship policy o/r --scope story)" = x',
    'FOO=1 docketship policy o/r',
    'pnpm lint && docketship policy o/r',
    'npx docketship health',
    'npx -y docketship health',
    'npx --yes docketship health',
    'pnpm exec docketship health',
  ])('flags `%s`', (command) => {
    expect(rulesOf(`\`cmd:\` \`${command}\``)).toEqual(['unbuilt-docketship'])
  })

  it('flags a joined command that runs docketship after a command that does not build', () => {
    expect(rulesOf('`cmd:` `pnpm lint` and `docketship policy o/r`')).toEqual(['unbuilt-docketship'])
  })

  it.each([
    'pnpm install --frozen-lockfile --ignore-scripts && pnpm build && T=$(docketship gh-token docketship/docketship) && [ -n "$T" ]',
    'pnpm build && docketship policy o/r --scope story',
    'pnpm install --frozen-lockfile --ignore-scripts && pnpm build && npx docketship health',
  ])('passes `%s`, which builds first', (command) => {
    expect(rulesOf(`\`cmd:\` \`${command}\``)).toEqual([])
  })

  it('passes a joined command when an earlier command builds', () => {
    expect(rulesOf('`cmd:` `pnpm build` and `docketship policy o/r`')).toEqual([])
  })

  it('flags docketship that runs before the build in the same command', () => {
    expect(rulesOf('`cmd:` `docketship policy o/r && pnpm build`')).toEqual(['unbuilt-docketship'])
  })

  it.each([
    'rg -c "docketship policy" README.md',
    'echo docketship policy',
    'node dist/cli.js policy o/r; pnpm build',
    'pnpm exec vitest run tests/unit/docketship-x.test.ts',
    'rg docketship src',
  ])('does not judge `%s`', (command) => {
    expect(rulesOf(`\`cmd:\` \`${command}\``)).not.toContain('unbuilt-docketship')
  })

  it('leaves a done-check run to names-done-check alone', () => {
    expect(rulesOf('`cmd:` `docketship done-check o/r 7`')).toEqual(['names-done-check'])
  })

  it('does not name the word after $( as an unknown command', () => {
    const rules = rulesOf(issueItem)
    expect(rules).not.toContain('unknown-command')
  })
})

describe('doneWhenRunnabilityLint: assignment with a substitution (#4644)', () => {
  it('reads the command after `T=$(...) &&`, not the words inside the substitution, and not as assignments only', () => {
    const text = body('`cmd:` `T=$(docketship gh-token docketship/docketship) && [ -n "$T" ]`')
    expect(doneWhenRunnabilityLint(text)).toEqual([])
    expect(lint(text).map((f) => f.rule)).toEqual(['unbuilt-docketship'])
  })
})
