import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, symlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const EVALS = join(dirname(fileURLToPath(import.meta.url)), '..')
const CACHE = join(EVALS, '.cache')

/** Commands a brief names. Each resolves to the sandbox's `docketship` stub, which a thread finds on PATH. */
const COMMANDS: Record<string, string> = {
  ISSUE_STATUS: 'issue-status', EPIC_VERIFY: 'epic-verify', VERIFY_LIVE: 'verify-live', BODY_TEMPLATE: 'body-template', BRIEF: 'brief', RUN: 'run', LESSON: 'lesson',
  STORY_FILE: 'story file', STORY_RELATED: 'story related', GH_GET: 'gh get', GH_TOKEN_COMMAND: 'gh-token', SANDBOX_UP: 'sandbox up --json', POLICY: 'policy', RAPTOR: 'raptor candidates', RULE: 'rule',
}

export interface BriefRequest {
  brief: 'start' | 'review' | 'none'
  autostart: boolean
  repo: string
  number: number
  title: string
  prNumber: number
}

/** Bundles the render entry once per process. The bundle reads `src/templates/` through a link, so a template edit needs no rebuild step. */
export async function buildRenderer(): Promise<string> {
  mkdirSync(CACHE, { recursive: true })
  if (!existsSync(join(CACHE, 'templates'))) symlinkSync(join(EVALS, '..', 'src', 'templates'), join(CACHE, 'templates'))
  const outfile = join(CACHE, 'render.mjs')
  await build({ entryPoints: [join(EVALS, 'lib', 'render-entry.ts')], outfile, bundle: true, platform: 'node', format: 'esm', packages: 'external', logLevel: 'error' })
  return outfile
}

export function renderBrief(renderer: string, request: BriefRequest): { brief: string; rules: Record<string, string> } {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const [key, subcommand] of Object.entries(COMMANDS)) env[`DOCKETSHIP_${key}`] = `docketship ${subcommand}`
  const out = execFileSync(process.execPath, [renderer, JSON.stringify(request)], { env, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
  return JSON.parse(out) as { brief: string; rules: Record<string, string> }
}
