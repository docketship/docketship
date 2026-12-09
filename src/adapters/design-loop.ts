// docketship#2760: the design loop's side effects on the checkout: the files a change may edit, the model command that edits them, the build and the guard tests. reqts/design-loop.md.
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { LoopAdapters } from '../cli/commands/design-cli.js'
import type { Workspace } from '../design/design-loop.js'
import { RunError } from '../ports/types.js'
import { errorMessage } from '../util/errors.js'
import { runProgram } from './process.js'

type Run = typeof runProgram

/** Twenty minutes: one model session editing a few files. */
const DEFAULT_CHANGE_TIMEOUT_MS = 1_200_000
/** Ten minutes: `pnpm build` and the guard tests. */
const STEP_TIMEOUT_MS = 600_000
/** How much of a failed step's output a round's record keeps. */
const OUTPUT_TAIL = 600

/** The command used when the config sets no `designLoop.command`: Claude with the file tools, allowed to edit without asking. */
const DEFAULT_CHANGE_COMMAND: readonly [string, ...string[]] = ['claude', '-p', '--model', 'claude-sonnet-5-5', '--permission-mode', 'acceptEdits', '--allowedTools', 'Read,Edit,Write,Glob,Grep']

async function filesUnder(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true })
  const nested = await Promise.all(entries.map(async (entry) => (entry.isDirectory() ? filesUnder(join(dir, entry.name)) : [join(dir, entry.name)])))
  return nested.flat().sort()
}

/** Every file under `dir` with its bytes. */
async function readTree(dir: string): Promise<Map<string, Buffer>> {
  const files = new Map<string, Buffer>()
  for (const path of await filesUnder(dir)) files.set(path, await readFile(path))
  return files
}

/** One snapshot of a directory: `changed` compares it with the directory now, `restore` writes it back and deletes any file a change added. */
function directoryWorkspace(dir: string): Workspace {
  let saved = new Map<string, Buffer>()
  return {
    snapshot: async () => {
      saved = await readTree(dir)
    },
    changed: async () => {
      const now = await readTree(dir)
      return now.size !== saved.size || [...now].some(([path, bytes]) => !saved.get(path)?.equals(bytes))
    },
    restore: async () => {
      const now = await filesUnder(dir)
      for (const path of now) if (!saved.has(path)) await rm(path, { force: true })
      for (const [path, bytes] of saved) {
        await mkdir(dirname(path), { recursive: true })
        await writeFile(path, bytes)
      }
    },
  }
}

/** The most the required-element lines add to a reason. */
const NAMED_MAX = 300

/** The `required element <selector> is missing or hidden` lines a guard test printed (tests/helpers/frame-required-elements.ts), each once. The runner prints them far above the 600-character tail. */
function requiredElementLines(output: string): string {
  const found = new Set(output.match(/required element [^"'\n]+/g)?.map((line) => line.trim()))
  return [...found].join('; ').slice(0, NAMED_MAX)
}

/** A failed step as one line: the program, how it ended, the required elements its output names, and the end of its output. */
function failure(file: string, error: unknown): Error {
  if (!(error instanceof RunError)) return new Error(`${file}: ${errorMessage(error)}`)
  const output = `${error.stdout}\n${error.stderr}`
  const tail = output.trim().slice(-OUTPUT_TAIL)
  const named = requiredElementLines(output)
  return new Error(`${file} ${error.killed ? 'timed out' : `exited ${String(error.code)}`}${named === '' ? '' : ` (${named})`}${tail === '' ? '' : `: ${tail}`}`)
}

export function createLoopAdapters(opts: { root: string; command?: readonly [string, ...string[]]; timeoutMs?: number; run?: Run }): LoopAdapters {
  const { root, run = runProgram } = opts
  const [changeFile, ...changeArgs] = opts.command ?? DEFAULT_CHANGE_COMMAND
  const step = async (file: string, args: readonly string[], input?: string, timeoutMs = STEP_TIMEOUT_MS): Promise<void> => {
    try {
      await run(file, args, { cwd: root, timeoutMs, maxBuffer: 16 * 1024 * 1024, ...(input === undefined ? {} : { input }) })
    } catch (error) {
      throw failure(file, error)
    }
  }
  return {
    workspace: (target) => directoryWorkspace(join(root, target.editDir)),
    change: (brief) => step(changeFile, changeArgs, brief, opts.timeoutMs ?? DEFAULT_CHANGE_TIMEOUT_MS),
    build: () => step('pnpm', ['build']),
    guard: (target) => step('nice', ['-n', '10', ...target.guard]),
  }
}
