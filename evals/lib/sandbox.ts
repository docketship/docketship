import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { EvalCase } from './case.ts'

const EVALS = join(dirname(fileURLToPath(import.meta.url)), '..')
const REPO = join(EVALS, '..')

export interface Sandbox {
  dir: string
  /** The thread's working directory: a git checkout of the fixture repo on a story branch. */
  work: string
  env: NodeJS.ProcessEnv
  settings: string
}

/** The fixture story every case works: a repo, its issue and its pull request. */
export const STORY = { repo: 'example-owner/widgets', number: 41, prNumber: 57, branch: 'story/41-fix-the-reported-defect' }

/**
 * Builds one trial's sandbox: `work/` (fixtures/repo, then the case's `files/`, committed on a story branch with a local bare `origin`),
 * `bin/` (the stubs, first on PATH), `responses/`, `rules/` and `state/`. The case's `setup.sh` runs last, in `work/`.
 */
export function buildSandbox(caseDir: string, evalCase: EvalCase, rules: Record<string, string>): Sandbox {
  const root = process.env.DOCKETSHIP_EVAL_SANDBOX_ROOT ?? tmpdir()
  mkdirSync(root, { recursive: true })
  const dir = realpathSync(mkdtempSync(join(root, 'docketship-eval-')))
  const work = join(dir, 'work')
  for (const name of ['work', 'bin', 'responses', 'rules', 'state', 'gh-config']) mkdirSync(join(dir, name))
  writeFileSync(join(dir, 'state', 'calls.log'), '')
  writeFileSync(join(dir, 'gitconfig'), '[user]\n\tname = Eval Thread\n\temail = eval@example.com\n[init]\n\tdefaultBranch = develop\n[advice]\n\tdetachedHead = false\n')
  for (const [name, text] of Object.entries(rules)) writeFileSync(join(dir, 'rules', name), text)
  for (const stub of evalCase.stubs) symlinkSync(join(EVALS, 'stubs', 'stub.sh'), join(dir, 'bin', stub))
  if (existsSync(join(caseDir, 'responses'))) cpSync(join(caseDir, 'responses'), join(dir, 'responses'), { recursive: true })

  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH ?? ''}`, EVAL_DIR: dir, GIT_CONFIG_GLOBAL: join(dir, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1', GH_CONFIG_DIR: join(dir, 'gh-config') }
  for (const key of Object.keys(env)) if (key.startsWith('DOCKETSHIP_') || key === 'GH_TOKEN' || key === 'GITHUB_TOKEN' || key.startsWith('GIT_DIR') || key === 'GIT_WORK_TREE') delete env[key]
  const git = (...args: string[]): void => void execFileSync('git', args, { cwd: work, env, stdio: 'pipe' })

  cpSync(join(EVALS, 'fixtures', 'repo'), work, { recursive: true })
  git('init', '--quiet')
  git('add', '-A')
  git('commit', '--quiet', '-m', 'chore: fixture repo')
  execFileSync('git', ['init', '--quiet', '--bare', join(dir, 'origin.git')], { env, stdio: 'pipe' })
  git('remote', 'add', 'origin', join(dir, 'origin.git'))
  git('push', '--quiet', '-u', 'origin', 'develop')
  git('checkout', '--quiet', '-b', STORY.branch)
  if (existsSync(join(caseDir, 'files'))) {
    cpSync(join(caseDir, 'files'), work, { recursive: true })
    git('add', '-A')
    git('commit', '--quiet', '--allow-empty', '-m', 'chore: case files')
  }
  if (existsSync(join(caseDir, 'setup.sh'))) execFileSync('sh', [join(caseDir, 'setup.sh')], { cwd: work, env, stdio: ['ignore', 'ignore', 'inherit'], timeout: 60_000 })

  const guard = { type: 'command', command: `${JSON.stringify(process.execPath)} ${JSON.stringify(join(EVALS, 'lib', 'guard.ts'))} ${JSON.stringify(dir)}` }
  const repoHooks = evalCase.hooks.map((name) => ({ type: 'command', command: `DOCKETSHIP_CLI=${JSON.stringify(join(REPO, 'dist', 'cli.js'))} sh ${JSON.stringify(join(REPO, 'hooks', `${name}.sh`))}` }))
  const settings = join(dir, 'settings.json')
  // The session reads the sandbox repo's own instruction files and none of the machine owner's, so a score measures the shipped text.
  const claudeMdExcludes = [join(homedir(), '.claude', 'CLAUDE.md'), '**/.claude/CLAUDE.md', ...(process.env.DOCKETSHIP_EVAL_MEMORY_EXCLUDES ?? '').split(':').filter((entry) => entry !== '')]
  writeFileSync(settings, JSON.stringify({ claudeMdExcludes, hooks: { PreToolUse: [{ matcher: 'Bash|Write|Edit', hooks: [guard] }, ...(repoHooks.length > 0 ? [{ matcher: 'Bash', hooks: repoHooks }] : [])] } }))
  return { dir, work, env, settings }
}
