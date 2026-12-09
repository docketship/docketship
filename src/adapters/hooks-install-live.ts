// docketship#3306: the real effects behind `docketship hooks install|uninstall`: the settings file, the hook links, the manifest and the terminal question. The orchestrator (`src/hooks/install.ts`) takes them as `HooksDeps`.
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import type { HooksDeps, LinkState } from '../hooks/install.js'
import { fixedInstallRoot, fixedInstallStore } from './fixed-install-live.js'

interface HooksLiveOptions {
  home: string
  /** The installed docketship package root (the directory that holds `hooks/` and `dist/`). */
  packageRoot: string
  out(line: string): void
  err(line: string): void
  /** Answers the confirm question; the default asks on the terminal. Tests pass their own. */
  confirm?(question: string): Promise<boolean>
  interactive?: boolean
  now?(): Date
}

function linkState(path: string): LinkState {
  try {
    const stat = lstatSync(path)
    return stat.isSymbolicLink() ? { kind: 'symlink', target: readlinkSync(path) } : { kind: 'other' }
  } catch {
    return { kind: 'none' }
  }
}

/** `rmSync` with `force`, except that a symlink is unlinked here: Node 24.11.1's `rmSync` returns without an error and leaves a symlink whose target is gone (docketship#3677). */
export function removeNoFollow(path: string, options: { recursive?: boolean } = {}): void {
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true) unlinkSync(path)
  else rmSync(path, { recursive: options.recursive === true, force: true })
}

export async function askOnTerminal(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    return /^y(es)?$/i.test((await rl.question(`${question} [y/N] `)).trim())
  } finally {
    rl.close()
  }
}

export function realHooksDeps(options: HooksLiveOptions): HooksDeps {
  const { home } = options
  return {
    home,
    settingsPath: join(home, '.claude', 'settings.json'),
    hooksDir: join(home, '.claude', 'hooks'),
    manifestPath: join(home, '.local', 'state', 'docketship', 'hooks-install.json'),
    packageRoot: options.packageRoot,
    fixedInstall: fixedInstallStore(fixedInstallRoot(home)),
    now: options.now ?? (() => new Date()),
    readText: (path) => {
      try {
        return readFileSync(path, 'utf8')
      } catch {
        return undefined
      }
    },
    writeText: (path, text) => {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, text)
    },
    removeFile: (path) => removeNoFollow(path),
    fileExists: (path) => existsSync(path),
    linkState,
    makeLink: (target, path) => {
      mkdirSync(dirname(path), { recursive: true })
      symlinkSync(target, path)
    },
    interactive: options.interactive ?? (process.stdin.isTTY === true && process.stdout.isTTY === true),
    confirm: options.confirm ?? askOnTerminal,
    out: options.out,
    err: options.err,
  }
}
