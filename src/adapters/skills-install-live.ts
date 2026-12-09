// docketship#3422: the real effects behind `docketship skills install`: the links, the manifest and the terminal question. They are the hooks installer's effects with a manifest path of their own.
import { join } from 'node:path'
import type { SkillsDeps } from '../skills/install.js'
import { realHooksDeps } from './hooks-install-live.js'

interface SkillsLiveOptions {
  home: string
  /** The installed docketship package root (the directory that holds `skills/` and `dist/`). */
  packageRoot: string
  out(line: string): void
  err(line: string): void
  /** Answers the confirm question; the default asks on the terminal. Tests pass their own. */
  confirm?(question: string): Promise<boolean>
  interactive?: boolean
}

export function realSkillsDeps(options: SkillsLiveOptions): SkillsDeps {
  const { home, packageRoot, out, err, confirm, interactive } = options
  const base = realHooksDeps({ home, packageRoot, out, err, ...(confirm === undefined ? {} : { confirm }), ...(interactive === undefined ? {} : { interactive }) })
  return {
    home,
    packageRoot,
    manifestPath: join(home, '.local', 'state', 'docketship', 'skills-install.json'),
    readText: base.readText,
    writeText: base.writeText,
    removeFile: base.removeFile,
    fileExists: base.fileExists,
    linkState: base.linkState,
    makeLink: base.makeLink,
    interactive: base.interactive,
    confirm: base.confirm,
    out,
    err,
  }
}
