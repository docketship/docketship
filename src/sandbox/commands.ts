import { fileURLToPath } from 'node:url'
import { resolvePagePaths } from '../cli/page-paths.js'
import { ports } from '../ports/index.js'
import { driveMain } from './drive-cli.js'
import { recordMain, runRecorderMain } from './drive-record.js'
import { runFakeT3Main } from './fake-t3.js'
import { runSandboxHubMain } from './hub.js'
import { sandboxMain } from './sandbox-cli.js'

const io = { out: (line: string): void => console.log(line), err: (line: string): void => console.error(line) }

/** The `sandbox` command. `entryUrl` is `import.meta.url` of the bundle's entry: `sandbox up` spawns that file for its children. */
export async function sandboxCommand(argv: string[], entryUrl: string): Promise<number | void> {
  // #947, #2801: `run-hub` and `run-fake-t3` are the child processes `sandbox up` spawns; they stay alive on their listener.
  if (argv[0] === 'run-hub') return runSandboxHubMain(argv.slice(1), resolvePagePaths(entryUrl))
  if (argv[0] === 'run-fake-t3') return runFakeT3Main(argv.slice(1))
  // docketship#2635: done-check's journey runner ends `sandbox up` with SIGTERM at its limit; `up` then stops the children it detached, which no later `sandbox down` can find.
  const abort = new AbortController()
  const watching = argv[0] === 'up'
  const onTerm = (): void => abort.abort(new Error('sandbox up was stopped by SIGTERM'))
  if (watching) process.once('SIGTERM', onTerm)
  try {
    return await sandboxMain(argv, { ...io, cliPath: fileURLToPath(entryUrl), env: ports().env.all(), signal: abort.signal })
  } finally {
    if (watching) process.removeListener('SIGTERM', onTerm)
  }
}

/** The `drive` command. */
export async function driveCommand(argv: string[], entryUrl: string): Promise<number | void> {
  // #1092: `run-recorder` is the child process `drive record start` spawns; it stays alive on its browser.
  if (argv[0] === 'run-recorder') return runRecorderMain(argv.slice(1))
  if (argv[0] === 'record') return recordMain(argv.slice(1), { ...io, cliPath: fileURLToPath(entryUrl), env: ports().env.all() })
  return driveMain(argv, { ...io, env: ports().env.all() })
}
