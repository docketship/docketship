// #238: `scripts/lint-regex.ts --list` prints one `file:line bucket` row per baselined site; the checked-in baseline keeps `pnpm lint` green.
// REGEX-239: packages/markdown is a leaf. `scripts/lint-boundaries.ts` (rule markdown-isolated, run by `pnpm lint`) fails a file under packages/markdown/src that imports an internal file outside it.
import { execFile } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import { tmpDir } from '../helpers/tmp.js'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const script = join(repoRoot, 'scripts', 'lint-regex.ts')
const boundariesScript = join(repoRoot, 'scripts', 'lint-boundaries.ts')
const run = promisify(execFile)
const lint = async (cwd: string, args: string[]): Promise<string> => (await run(process.execPath, ['--experimental-strip-types', '--no-warnings', script, ...args], { cwd })).stdout

describe('scripts/lint-regex.ts --list', () => {
  it('prints one file:line bucket row per baselined site, sorted by file and line', async () => {
    const root = tmpDir('lint-regex-list-')
    mkdirSync(join(root, 'src'), { recursive: true })
    writeFileSync(join(root, 'src/a.ts'), ['export const look = /a(?=b)/', 'export const heading = /^#+ /', 'export const alt = /a|b|c|d|e/'].join('\n'))
    writeFileSync(join(root, 'src/b.ts'), 'export const look = /a(?=b)/\nexport const again = /a(?=b)/\n')
    await lint(root, ['--update-baseline'])
    expect((await lint(root, ['--list'])).trim().split('\n')).toEqual(['src/a.ts:1 other', 'src/a.ts:2 markdown', 'src/a.ts:3 other', 'src/b.ts:1 other', 'src/b.ts:2 other'])
  })

  it('prints a row for every site the checked-in baseline covers', async () => {
    const baseline = JSON.parse(readFileSync(join(repoRoot, 'scripts', 'lint-regex-baseline.json'), 'utf8')) as { entries: { count: number }[] }
    const expected = baseline.entries.reduce((sum, entry) => sum + entry.count, 0)
    const rows = (await lint(repoRoot, ['--list'])).trim().split('\n')
    expect(rows).toHaveLength(expected)
    expect(rows.every((row) => /^\S+:\d+ \S+$/.test(row))).toBe(true)
  })
})

// REGEX-240: these four files read a story body through the Markdown AST, so the baseline holds no Markdown-syntax regex for them.
describe('the checked-in baseline', () => {
  const READ_THROUGH_THE_AST = ['src/core/done-when-items.ts', 'src/core/done-when-line.ts', 'src/core/issue-body.ts', 'src/core/story-outcome.ts']

  it('lists no Markdown-syntax entry for done-when-items, done-when-line, issue-body or story-outcome', () => {
    const baseline = JSON.parse(readFileSync(join(repoRoot, 'scripts', 'lint-regex-baseline.json'), 'utf8')) as { entries: { file: string; bucket: string }[] }
    expect(baseline.entries.filter((entry) => READ_THROUGH_THE_AST.includes(entry.file) && entry.bucket === 'markdown')).toEqual([])
  })

  it('prints no markdown row for the four files', async () => {
    const rows = (await lint(repoRoot, ['--list'])).trim().split('\n')
    expect(rows.filter((row) => READ_THROUGH_THE_AST.some((file) => row.startsWith(`${file}:`)) && row.endsWith(' markdown'))).toEqual([])
  })
})

// REGEX-245: the legacy done-check claim patterns live in one allowlisted file; printed-claim.ts and done-check.ts read a typed claim.
describe('the checked-in baseline for done-check claims', () => {
  it('allowlists src/core/legacy-claims.ts and keeps the claim patterns out of printed-claim.ts and done-check.ts', () => {
    const baseline = JSON.parse(readFileSync(join(repoRoot, 'scripts', 'lint-regex-baseline.json'), 'utf8')) as { allowlist: string[] }
    expect(baseline.allowlist).toContain('src/core/legacy-claims.ts')
    for (const file of ['src/core/printed-claim.ts', 'src/done-check/done-check.ts']) expect(readFileSync(join(repoRoot, file), 'utf8'), file).not.toMatch(/FAILED_SUMMARY_RE|PNPM_COMMAND_MISSING_RE/)
  })
})

// REGEX-242: the thread machine imports the src/core readers instead of keeping private copies, so the baseline holds no Markdown-syntax regex for thread-copies.ts.
describe('the checked-in baseline for the thread machine', () => {
  it('lists no Markdown-syntax entry for packages/core/src/thread-copies.ts', () => {
    const baseline = JSON.parse(readFileSync(join(repoRoot, 'scripts', 'lint-regex-baseline.json'), 'utf8')) as { entries: { file: string; bucket: string }[] }
    expect(baseline.entries.filter((entry) => entry.file === 'packages/core/src/thread-copies.ts' && entry.bucket === 'markdown')).toEqual([])
  })
})

// REGEX-241: the parked, owner-run, owner-input and message-step readers find Markdown marks with the string helpers of src/core/md-lines.ts, so the baseline holds no Markdown-syntax regex for them.
describe('the checked-in baseline for the parked and owner readers', () => {
  const FILES = ['parked-options', 'parked-bullets', 'owner-run', 'owner-inputs', 'message-steps', 'park-question'].map((name) => `src/core/${name}.ts`)
  it('lists no Markdown-syntax entry for parked-options.ts, parked-bullets.ts, owner-run.ts, owner-inputs.ts, message-steps.ts and park-question.ts', () => {
    const baseline = JSON.parse(readFileSync(join(repoRoot, 'scripts', 'lint-regex-baseline.json'), 'utf8')) as { entries: { file: string; bucket: string }[] }
    expect(baseline.entries.filter((entry) => FILES.includes(entry.file) && entry.bucket === 'markdown')).toEqual([])
  })

  it('prints no markdown row for the six files', async () => {
    const rows = (await lint(repoRoot, ['--list'])).trim().split('\n')
    expect(rows.filter((row) => FILES.some((file) => row.startsWith(`${file}:`) && row.endsWith(' markdown')))).toEqual([])
  })
})

// REGEX-244: the `Claude recommends` and `Options:` prose patterns live in one allowlisted legacy file; the card readers read a typed `docketship:questions` payload first.
describe('the checked-in baseline for Claude recommends and Options:', () => {
  const READERS = ['src/core/decision.ts', 'src/core/parked-options.ts', 'src/core/recommendation-line.ts', 'src/core/recommendation-payload.ts']

  it('allowlists src/core/legacy-recommendation.ts', () => {
    const baseline = JSON.parse(readFileSync(join(repoRoot, 'scripts', 'lint-regex-baseline.json'), 'utf8')) as { allowlist: string[] }
    expect(baseline.allowlist).toContain('src/core/legacy-recommendation.ts')
  })

  it('has no regex site that names Claude recommends or Options: in the files that read a recommendation', () => {
    for (const file of READERS) {
      const sites = readFileSync(join(repoRoot, file), 'utf8').split('\n').filter((line) => line.includes('/') && /(?:Claude recommends|Claude\(\?:|Options?\??:|\bOptions?\b.*\\s)/.test(line) && /(?:=|\()\s*\//.test(line))
      expect(sites, file).toEqual([])
    }
  })
})

// REGEX-243: the WAITING ON patterns live in one allowlisted legacy file; the readers of a thread's ending read a typed payload.
describe('the checked-in baseline for WAITING ON', () => {
  const READERS = ['src/core/work.ts', 'packages/core/src/thread-copies.ts', 'src/core/red-card.ts', 'src/core/hand-actions.ts', 'src/core/message-text.ts', 'src/core/model.ts']

  it('allowlists src/core/legacy-waiting-on.ts', () => {
    const baseline = JSON.parse(readFileSync(join(repoRoot, 'scripts', 'lint-regex-baseline.json'), 'utf8')) as { allowlist: string[] }
    expect(baseline.allowlist).toContain('src/core/legacy-waiting-on.ts')
  })

  it('has no regex site that names WAITING ON in the files that read a thread ending', async () => {
    const rows = (await lint(repoRoot, ['--list'])).trim().split('\n').filter((row) => READERS.some((file) => row.startsWith(`${file}:`)))
    const named = rows.filter((row) => {
      const [file, line] = row.split(' ')[0]!.split(':')
      return /WAITING ON/.test(readFileSync(join(repoRoot, file!), 'utf8').split('\n')[Number(line) - 1] ?? '')
    })
    expect(named).toEqual([])
  })
})

// REGEX-246: the owner-only prose classifier, the ask-gate rule patterns and the fix-note readers live in allowlisted legacy files; answer-pass.ts, ask-gate.ts and red-card.ts hold no regex site over the lint budget.
describe('the checked-in baseline for answer-pass, ask-gate and red-card', () => {
  const FILES = ['src/core/answer-pass.ts', 'src/core/red-card.ts', 'src/core/ask-gate.ts']
  const baseline = (): { allowlist: string[]; entries: { file: string }[] } => JSON.parse(readFileSync(join(repoRoot, 'scripts', 'lint-regex-baseline.json'), 'utf8')) as { allowlist: string[]; entries: { file: string }[] }

  it('lists no entry and no allowlist line for answer-pass.ts, red-card.ts or ask-gate.ts', () => {
    expect(baseline().entries.filter((entry) => FILES.includes(entry.file))).toEqual([])
    expect(baseline().allowlist.filter((file) => FILES.includes(file))).toEqual([])
  })

  it('prints no row for the three files', async () => {
    const rows = (await lint(repoRoot, ['--list'])).trim().split('\n')
    expect(rows.filter((row) => FILES.some((file) => row.startsWith(`${file}:`)))).toEqual([])
  })

  it('allowlists the legacy files that hold the moved patterns', () => {
    expect(baseline().allowlist).toEqual(expect.arrayContaining(['src/core/legacy-owner-only.ts', 'src/core/legacy-ask-gate-patterns.ts', 'src/core/legacy-fix-note.ts']))
  })
})

// REGEX-247: a brief and an AskUserQuestion reject third-person text at write time, so card-reason.ts only redacts names. The verb-agreement patterns for text stored before that gate live in one allowlisted legacy file.
describe('the checked-in baseline for second-person text', () => {
  const FILES = ['src/core/card-reason.ts', 'src/core/card-lint.ts', 'src/core/approved-cards.ts']
  const CONJUGATION = /\b(?:AGREE|agree|OBJECT_BEFORE|OBJECT_SIDE|SCOPE_RULES_VERB|QUESTION_VERB|reserves|forbids|requires)\b/

  it('allowlists src/core/legacy-second-person.ts', () => {
    const baseline = JSON.parse(readFileSync(join(repoRoot, 'scripts', 'lint-regex-baseline.json'), 'utf8')) as { allowlist: string[] }
    expect(baseline.allowlist).toContain('src/core/legacy-second-person.ts')
  })

  it('lists no verb-conjugation pattern for card-reason.ts, card-lint.ts or approved-cards.ts', async () => {
    const rows = (await lint(repoRoot, ['--list'])).trim().split('\n').filter((row) => FILES.some((file) => row.startsWith(`${file}:`)))
    const conjugating = rows.filter((row) => {
      const [file, line] = row.split(' ')[0]!.split(':')
      return CONJUGATION.test(readFileSync(join(repoRoot, file!), 'utf8').split('\n')[Number(line) - 1] ?? '')
    })
    expect(conjugating).toEqual([])
  })

  it('keeps the verb-agreement tables out of the three files', () => {
    for (const file of FILES) expect(readFileSync(join(repoRoot, file), 'utf8'), file).not.toMatch(CONJUGATION)
  })
})

async function boundaryFindings(cwd: string): Promise<string[]> {
  try {
    const { stdout } = await run(process.execPath, ['--experimental-strip-types', '--no-warnings', boundariesScript, '--no-baseline'], { cwd })
    return stdout.split('\n').filter((line) => line !== '')
  } catch (error) {
    return ((error as { stdout?: string }).stdout ?? '').split('\n').filter((line) => line !== '')
  }
}

describe('packages/markdown', () => {
  it('has no import of an internal file outside packages/markdown/src', async () => {
    expect((await boundaryFindings(repoRoot)).filter((line) => line.includes('markdown'))).toEqual([])
  })

  it('is reported by the lint when a markdown file imports an internal file', async () => {
    const root = tmpDir('lint-markdown-')
    mkdirSync(join(root, 'packages/markdown/src'), { recursive: true })
    mkdirSync(join(root, 'src/core'), { recursive: true })
    writeFileSync(join(root, 'packages/markdown/src/index.ts'), "import { x } from '../../../src/core/x.js'\nexport const y = x\n")
    writeFileSync(join(root, 'src/core/x.ts'), 'export const x = 1\n')
    expect(await boundaryFindings(root)).toEqual([expect.stringMatching(/^packages\/markdown\/src\/index\.ts:1:1 \[markdown-isolated\]/)])
  })
})
