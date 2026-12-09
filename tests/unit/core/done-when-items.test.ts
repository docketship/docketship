import { describe, expect, it } from 'vitest'
import { doneWhenCmdFindings, doneWhenCmdLint, doneWhenRunnabilityLint, notACommandShape, notACommandWord, scanDoneWhenItems } from '../../../src/core/done-when-items.js'

// docketship#3484: the pure check that names a Done-when `cmd:` item no shell can run, by item number and word.

const body = (...lines: string[]): string => `## Done when\n${lines.join('\n')}\n\n## Won't\n- nothing\n`

describe('doneWhenCmdLint (#3484)', () => {
  it('names a command whose inner backtick leaves a quote open, and passes one whose quotes close (#4348)', () => {
    const open = "- `cmd:` `grep -c '^- \\*\\*O15\\*\\* `src/done-check/done-check.ts:43`' reqts/portable-loop.md` prints `1`"
    expect(doneWhenCmdLint(body(open))).toEqual([expect.stringContaining("the command's quote is left open (')")])
    expect(doneWhenCmdLint(body("- `cmd:` `pnpm test` and `grep -c 'y reqts/a.md`"))).toEqual([expect.stringContaining('the joined command')])
    expect(doneWhenCmdLint(body("- `cmd:` `grep -c 'a b' \"c d\" reqts/a.md`"))).toEqual([])
  })

  it('flags a checkbox cmd: line with prose, as prediction#1946 and #1539 wrote them (#3500)', () => {
    expect(doneWhenCmdLint(body('- [ ] cmd: One status evaluator serves both fleets.', '- [ ] `cmd:` the Findings section ends with `GO` or `NO-GO`.', '- [x] `cmd:` `pnpm test`'))).toEqual([
      'Done-when cmd item 1 names no command: it has no backticked command',
      'Done-when cmd item 2 runs `GO`, which is not a command',
    ])
  })

  it('flags an HTTP method as the first word, as #3448 did with `GET /api/runway`', () => {
    expect(doneWhenCmdLint(body('- `cmd:` `pnpm typecheck` exits 0', '- `cmd:` against the live hub, `GET /api/runway` lists 3 Claude accounts'))).toEqual(['Done-when cmd item 2 runs `GET`, which is not a command'])
  })

  it('flags a cmd item with no backticked span, and numbers it among all items', () => {
    expect(doneWhenCmdLint(body('- `journey:` work-graph/draft', '- `cmd:` One status evaluator serves both fleets.'))).toEqual(['Done-when cmd item 2 names no command: it has no backticked command'])
  })

  it('flags a word that starts with a capital letter, as prediction#1539 did with `GO`', () => {
    expect(doneWhenCmdLint(body('- `cmd:` the Findings section ends with `GO` or `NO-GO`.'))).toEqual(['Done-when cmd item 1 runs `GO`, which is not a command'])
  })

  it('flags a bare filename, as docketship#3310 did with `clean-mac.yml`, and a filename that leads a command span', () => {
    expect(doneWhenCmdLint(body('- `cmd:` `clean-mac.yml` passes on the PR head.'))).toEqual(['Done-when cmd item 1 runs `clean-mac.yml`, which is not a command'])
    expect(doneWhenCmdLint(body('- `cmd:` `clean-mac.yml passes`'))).toEqual(['Done-when cmd item 1 runs `clean-mac.yml`, which is not a command'])
  })

  it('flags a lone path span with the ./ rewrite, since done-check reads it as a name', () => {
    expect(doneWhenCmdLint(body('- `cmd:` `scripts/test.sh` passes'))).toEqual(['Done-when cmd item 1 runs `scripts/test.sh`, which is not a command; done-check reads a lone path as a name, so write `./scripts/test.sh`'])
  })

  it('flags a span that holds only assignments', () => {
    expect(doneWhenCmdLint(body('- `cmd:` `FOO=1 BAR=2` is set'))).toEqual(['Done-when cmd item 1 names no command: `FOO=1 BAR=2` holds only assignments'])
  })

  it.each(['- `cmd:` `pnpm typecheck` exits 0', '- `cmd:` `docketship verify-live <merge sha>` exits 0', '- `cmd:` `./scripts/x.sh` exits 0', '- `cmd:` `FOO=1 pnpm test` exits 0', '- `cmd:` `/usr/bin/grep -n x y` exits 1', '- `cmd:` `scripts/test.sh openapi` exits 0', '- `cmd:` `.github/scripts/check-migration-stop.sh step <merge sha>` exits 0'])('adds no lint for %s', (line) => {
    expect(doneWhenCmdLint(body(line))).toEqual([])
  })

  it('reads no cmd line outside `## Done when`, and no `test:` or `journey:` line', () => {
    expect(doneWhenCmdLint('## Notes\n- `cmd:` GET /x\n\n## Done when\n- `test:` GET /x\n- `journey:` a/b\n')).toEqual([])
  })

  it('returns the bullet as written with each finding', () => {
    expect(doneWhenCmdFindings(body('- `cmd:` `GO` ends it'))).toEqual([{ number: 1, message: 'Done-when cmd item 1 runs `GO`, which is not a command', line: '- `cmd:` `GO` ends it' }])
  })
})

// docketship#4782: quoted output such as `0 failed` holds a space, so it reads as the item's command and done-check later runs `0`.
describe('doneWhenCmdLint: quoted output read as the command (#4782)', () => {
  // The prediction#3066 line, as filed.
  const item3066 = '- `cmd:` each of the five `.github/scripts/test-*.sh` files runs and prints a count line ending `0 failed`.'

  it('names `0` for the prediction#3066 line', () => {
    expect(doneWhenCmdLint(body(item3066))).toEqual(['Done-when cmd item 1 runs `0`, which is not a command'])
  })

  it.each([
    '- `cmd:` `pnpm test` prints a count line ending `0 failed`.',
    '- `cmd:` `FOO=1 pnpm test` prints a count line ending `0 failed`.',
    '- `cmd:` `T=$(docketship gh-token o/r) && gh pr view 1` runs, and the count line ends `0 failed`.',
    '- `cmd:` `./scripts/x.sh` prints a count line ending `0 failed`.',
    '- `cmd:` `7z t build.7z` prints a count line ending `0 failed`.',
  ])('adds no finding for %s', (line) => {
    expect(doneWhenCmdLint(body(line))).toEqual([])
  })
})

// docketship#4002: a slash word with no extension, such as a status context, that `isCommandSpan` took for the item's command.
describe('doneWhenCmdLint: a slash word that names no path (#4002)', () => {
  const statusContext = 'Done-when cmd item 1 runs `docketship/done-when`, which is not a command (a word with a slash that names no path in the repo)'
  // The #3992 item before its 2026-11-22 edit: the first backticked span is the status context.
  const item3992 = '- `cmd:` against the live hub, how many sit pending on `docketship/done-when` with no `untrusted body` record exits 0'

  it('flags a status context as the first command-like span, with no repo to check', () => {
    expect(doneWhenCmdLint(body('- `cmd:` `docketship/done-when` is green on the PR head'))).toEqual([statusContext])
  })

  it('flags the #3992 item text from before its 2026-11-22 edit', () => {
    expect(doneWhenCmdLint(body(item3992))).toEqual([statusContext])
  })

  it.each([
    '- `cmd:` `scripts/test.sh openapi` exits 0',
    '- `cmd:` `node_modules/.bin/vitest` exits 0',
    '- `cmd:` `node_modules/.bin/vitest run tests/unit/x.test.ts` exits 0',
    '- `cmd:` `./tools/run` exits 0',
    '- `cmd:` `../tools/run` exits 0',
    '- `cmd:` `/usr/bin/grep` exits 0',
    '- `cmd:` `~/bin/run` exits 0',
  ])('adds no finding for a path-shaped command in %s', (line) => {
    expect(doneWhenCmdLint(body(line))).toEqual([])
  })

  it('keeps the ./ rewrite finding for a lone `scripts/test.sh`, which the shape rules already flag', () => {
    expect(doneWhenCmdLint(body('- `cmd:` `scripts/test.sh` passes'))).toEqual(['Done-when cmd item 1 runs `scripts/test.sh`, which is not a command; done-check reads a lone path as a name, so write `./scripts/test.sh`'])
  })

  it('with a repo-path check, flags a slash word that is not an existing path and passes one that is', () => {
    const exists = (p: string): boolean => p === 'tools/run'
    expect(doneWhenCmdLint(body('- `cmd:` `docketship/done-when` is green'), exists)).toEqual([statusContext])
    expect(doneWhenCmdLint(body('- `cmd:` `tools/run` exits 0'), exists)).toEqual([])
    expect(doneWhenCmdLint(body('- `cmd:` `node_modules/.bin/vitest` exits 0'), () => false)).toEqual(['Done-when cmd item 1 runs `node_modules/.bin/vitest`, which is not a command (a word with a slash that names no path in the repo)'])
  })

  it('with no repo-path check, flags a word like `tools/run` that is outside the known script directories', () => {
    expect(doneWhenCmdLint(body('- `cmd:` `tools/run` exits 0'))).toEqual(['Done-when cmd item 1 runs `tools/run`, which is not a command (a word with a slash that names no path in the repo)'])
  })

  it('flags a slash word after leading assignments, and leaves a slash word the other rules reject to them', () => {
    expect(doneWhenCmdLint(body('- `cmd:` `FOO=1 docketship/done-when` is green'))).toEqual([statusContext])
    expect(doneWhenCmdLint(body('- `cmd:` `services/api/coverage-map.json passes`'))).toEqual([])
    expect(doneWhenRunnabilityLint(body('- `cmd:` `docketship/done-when` is green'))).toEqual([])
  })
})

// docketship#4265: a plain `- cmd:` bullet that no run reads gets a finding that quotes the line.
describe('doneWhenCmdLint: a plain cmd: bullet that is not read (#4265)', () => {
  const unread = (line: string): string => `done-check skips the Done-when line "${line}": a plain \`- cmd:\` bullet runs only when a program command in backticks comes right after the tag and no command in it changes cloud infrastructure, writes to a database or takes the machine off the tailnet`

  it('quotes each skipped line, with or without a backticked span', () => {
    expect(doneWhenCmdLint(body('- cmd: production serves `/ko/`.', '- cmd: the report lists no open flag.', '- cmd: `pnpm test` exits 0'))).toEqual([
      unread('- cmd: production serves `/ko/`.'),
      unread('- cmd: the report lists no open flag.'),
    ])
  })

  it('reads no plain bullet outside the Done when section', () => {
    expect(doneWhenCmdLint('## Notes\n- cmd: the build is green\n\n## Done when\n- test: x\n\n## Won\'t\n- cmd: nothing\n')).toEqual([])
  })

  it('lints a plain bullet that is read as it lints any other item', () => {
    expect(doneWhenRunnabilityLint(body('- cmd: `gh issue close 7`'))).toEqual(['Done-when cmd item 1 writes to GitHub or the tracker (gh issue close); done-check cannot run it'])
  })
})

describe('notACommandWord', () => {
  it.each([
    ['GET', 'an HTTP method'],
    ['Run', 'a word that starts with a capital letter'],
    ['clean-mac.yml', 'a filename'],
    ['0', 'a number'],
  ])('%s is %s', (word, why) => {
    expect(notACommandWord(word)).toBe(why)
  })
  it.each(['pnpm', 'docketship', './x.sh', '/usr/bin/git', '~/bin/y', '$(pwd)/z', 'node'])('%s is a command word', (word) => {
    expect(notACommandWord(word)).toBeNull()
  })
})

describe('doneWhenRunnabilityLint (#3878)', () => {
  it('flags a placeholder, a GitHub write and a non-command first word, each with item number and reason', () => {
    expect(doneWhenRunnabilityLint(body(
      '- `cmd:` `pnpm test`',
      '- `cmd:` `grep -c <name> src/x.ts` prints 1',
      '- `cmd:` `gh pr create --title x`',
      '- `cmd:` `gh issue comment 4 --body x`',
      '- `cmd:` `owner: check the page`',
      '- `cmd:` `services/api/tests/coverage-map.json lists x`',
      '- `cmd:` `domain/* holds`',
    ))).toEqual([
      'Done-when cmd item 2 names <name>, which has no value before the merge',
      'Done-when cmd item 3 writes to GitHub or the tracker (gh pr create); done-check cannot run it',
      'Done-when cmd item 4 writes to GitHub or the tracker (gh issue comment); done-check cannot run it',
      'Done-when cmd item 5 runs `owner:`, which is not a command (a word ending in a colon)',
      'Done-when cmd item 6 runs `services/api/tests/coverage-map.json`, which is not a command (a path to a data file)',
      'Done-when cmd item 7 runs `domain/*`, which is not a command (a glob)',
    ])
  })

  it('leaves items that open with a command, and the <pr>, <sha> and <merge sha> placeholders, alone', () => {
    expect(doneWhenRunnabilityLint(body(
      '- `cmd:` `pnpm typecheck` exits 0',
      '- `cmd:` `grep -c x src/a.ts` prints 1',
      '- `cmd:` `node dist/cli.js policy o/r`',
      '- `cmd:` `gh issue list --repo o/r` prints 0 rows',
      '- `cmd:` `docketship verify-live <merge sha>`',
      '- `cmd:` `test -f <sha>.txt`',
      '- `cmd:` `curl -s localhost:1/x`',
      '- `cmd:` `./scripts/x.sh` and `/usr/bin/test -d y`',
      '- `cmd:` `FOO=1 pnpm test`',
      '- `cmd:` `scripts/test.sh guards`',
      '- `cmd:` `node_modules/.bin/vitest run x`',
      '- `cmd:` `scripts/pr-preflight.sh`',
      '- `cmd:` `infra/select-backend.sh`',
      '- `cmd:` `services/x.py --run`',
    ))).toEqual([])
  })

  it('decides by shape, with no PATH lookup', () => {
    expect(notACommandShape('pnpm')).toBeNull()
    expect(notACommandShape('./x')).toBeNull()
    expect(notACommandShape('/usr/bin/test')).toBeNull()
    expect(notACommandShape('a/b')).toBeNull()
    expect(notACommandShape('a/b/')).not.toBeNull()
    expect(notACommandShape('a/b.json')).not.toBeNull()
  })
})

// docketship#4179: the spans after the first command that are commands too. Each shape is a line from a docketship or flux issue.
describe('scanDoneWhenItems: joined commands (#4179)', () => {
  const joined = (rest: string): string[] => scanDoneWhenItems(body(`- \`cmd:\` ${rest}`))[0]?.joined.map((j) => j.command) ?? []

  it.each([
    ['`scripts/test.sh research` and `scripts/test.sh backend` run green on the head SHA', ['scripts/test.sh backend']],
    ['`nice -n 10 pnpm typecheck` exits 0 and `nice -n 10 pnpm lint` exits 0', ['nice -n 10 pnpm lint']],
    ['`docketship sandbox up --json`, then `docketship drive snapshot`', ['docketship drive snapshot']],
    ['`grep -c a f` prints 0 and `grep -c b f`', ['grep -c b f']],
    ['`curl -sI https://x.test | rg -i csp`, `curl -sI https://x.test | rg -ci report`', ['curl -sI https://x.test | rg -ci report']],
    ['`pnpm build` && `FOO=1 node scripts/x.ts` and then `./check.sh`', ['FOO=1 node scripts/x.ts', './check.sh']],
  ])('reads %s', (rest, expected) => {
    expect(joined(rest)).toEqual(expected)
  })

  it.each([
    '`pnpm test` prints `Tests  2 passed (2)` and `0 failed`',
    '`pnpm build` exits 0 and prints `3 of 3 hubs passed`',
    '`rg -l x src` names `src/a.ts`, `docs/b.md` and `CLAUDE.md`',
    '`rg x src` names a line with `git push`',
    '`gh pr view 3` reads `success` and `docketship/done-when`',
    '`pnpm lint` and known-bad: `pnpm lint --bad`',
    '`pnpm lint` known-bad: `pnpm lint --a` and `pnpm lint --b`',
    '`psql -c x`, `select * from public.users`',
  ])('reads no second command in %s', (rest) => {
    expect(joined(rest)).toEqual([])
  })

  it('reads the exit code a joined span names', () => {
    expect(scanDoneWhenItems(body('- `cmd:` `rg a f` and `rg b f exits 1`'))[0]?.joined).toEqual([{ command: 'rg b f', expectExit: 1 }])
  })

  it('applies the filing refusals to a joined command', () => {
    expect(doneWhenRunnabilityLint(body('- `cmd:` `docketship sandbox down` and `lsof -i :<port>`'))).toEqual(['Done-when cmd item 1 names <port>, which has no value before the merge'])
    expect(doneWhenRunnabilityLint(body('- `cmd:` `pnpm lint` and `gh pr merge 3`'))[0]).toContain('writes to GitHub')
    expect(doneWhenRunnabilityLint(body('- `cmd:` `pulumi preview` and `pulumi up`'))[0]).toContain('joins a command that changes cloud infrastructure (pulumi up)')
  })

  // docketship#4182
  // docketship#4309
  it('names a first or joined command that writes to a database', () => {
    expect(doneWhenRunnabilityLint(body('- `cmd:` `alembic upgrade head`'))[0]).toContain('writes to a database (alembic upgrade)')
    expect(doneWhenRunnabilityLint(body('- `cmd:` `pnpm lint` and `psql -c "DELETE FROM t"`'))[0]).toContain('joins a command that writes to a database')
    expect(doneWhenRunnabilityLint(body('- `cmd:` `psql -c "select 1"`'))).toEqual([])
  })

  // docketship#4814
  it('names a first, joined or known-bad command that takes the machine off the tailnet', () => {
    expect(doneWhenRunnabilityLint(body('- `cmd:` `tailscale down`'))[0]).toContain('takes the machine off the tailnet (tailscale down)')
    expect(doneWhenRunnabilityLint(body('- `cmd:` `true` and `tailscale down`'))[0]).toContain('joins a command that takes the machine off the tailnet')
    expect(doneWhenRunnabilityLint(body('- `cmd:` `true` known-bad: `tailscale down`'))[0]).toContain('has a known-bad command that takes the machine off the tailnet')
  })

  // docketship#4834
  it('names a first, joined or known-bad command that signs the machine out of the tailnet or stops a service', () => {
    expect(doneWhenRunnabilityLint(body('- `cmd:` `tailscale logout`'))[0]).toContain('(tailscale logout)')
    expect(doneWhenRunnabilityLint(body('- `cmd:` `true` and `tailscale logout`'))[0]).toContain('joins a command that')
    expect(doneWhenRunnabilityLint(body('- `cmd:` `launchctl bootout gui/501/x`'))[0]).toContain('(launchctl bootout)')
    expect(doneWhenRunnabilityLint(body('- `cmd:` `true` known-bad: `launchctl bootout gui/501/x`'))[0]).toContain('has a known-bad command that')
    expect(doneWhenRunnabilityLint(body('- `cmd:` `launchctl print gui/501/x`'))).toEqual([])
    expect(doneWhenRunnabilityLint(body('- `cmd:` `rg "launchctl bootout" docs`'))).toEqual([])
  })

  // docketship#4814
  it('reads no item in a plain `- cmd:` bullet that takes the machine off the tailnet', () => {
    expect(scanDoneWhenItems(body('- cmd: `tailscale down` on the build machine'))).toEqual([])
  })

  it('applies the cloud-infrastructure refusal to the first command', () => {
    expect(doneWhenRunnabilityLint(body('- `cmd:` `aws ecs update-service --cluster c --service s`'))[0]).toContain('changes cloud infrastructure (aws ecs update-service)')
    expect(doneWhenRunnabilityLint(body('- `cmd:` `pulumi up` and `pnpm lint`'))[0]).toContain('changes cloud infrastructure (pulumi up)')
    expect(doneWhenRunnabilityLint(body('- `cmd:` `aws ecs describe-services --cluster c`'))).toEqual([])
  })
})

// docketship#4310: a bold or setext Won't line ends the Done when section like a `Won't:` line does.
describe('scanDoneWhenItems: a Won\'t line written bold or as a setext heading (#4310)', () => {
  const doneWhen = '## Done when\n- cmd: `pnpm typecheck`\n\n'
  const tails: Record<string, string> = {
    'a bold Won\'t: line': '**Won\'t:**\n- cmd: `pnpm lint`\n',
    'a bold Won\'t line with the colon outside': '**Won\'t**:\n- cmd: `pnpm lint`\n',
    'an underscore-bold Won\'t: line': '__Won\'t:__\n- cmd: `pnpm lint`\n',
    'a bold Won\'t: line with text after it': '**Won\'t:** change the opener\n- cmd: `pnpm lint`\n',
    'a plain Won\'t: line': 'Won\'t:\n- cmd: `pnpm lint`\n',
    'a setext Won\'t heading with ---': 'Won\'t\n-----\n- cmd: `pnpm lint`\n',
    'a setext Won\'t heading with ===': 'Won\'t\n=====\n- cmd: `pnpm lint`\n',
  }

  for (const [name, tail] of Object.entries(tails)) {
    it(`returns no item for a cmd: bullet under ${name}`, () => {
      expect(scanDoneWhenItems(doneWhen + tail).map((item) => item.command)).toEqual(['pnpm typecheck'])
    })
  }

  it('keeps a cmd: bullet whose text only mentions Won\'t', () => {
    expect(scanDoneWhenItems('## Done when\n- cmd: `pnpm typecheck`\n- cmd: `pnpm lint` (Won\'t regress)\n').map((item) => item.command)).toEqual(['pnpm typecheck', 'pnpm lint'])
  })

  it('keeps both items when a thematic break follows a bullet and no Won\'t text sits above it', () => {
    expect(scanDoneWhenItems('## Done when\n- cmd: `pnpm typecheck`\n---\n- cmd: `pnpm lint`\n').map((item) => item.command)).toEqual(['pnpm typecheck', 'pnpm lint'])
  })
})
