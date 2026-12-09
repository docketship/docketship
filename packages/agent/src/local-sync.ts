// #2072: the agent's two local sync sources. The registry's GitHub repos and picker.db's ledger go to the hub, which owns state in the end and reads
// what the bridges hold until then. picker.db is opened read-only (`withT3Db` opens with `readOnly: true`); the agent writes nothing there.
import { parseGithubRepo } from '../../../src/producer/picker/tracker.js'
import type { RegistryProject } from '../../../src/config/registry.js'
import { readLedger } from './source/ledger.js'
import { withT3Db } from '../../../src/t3/db.js'
import type { LedgerReport } from './agent.js'

/** The GitHub repos (`owner/name`, in the registry's spelling) of the projects whose tracker is `github <repo>`. */
export function registryRepos(projects: ReadonlyArray<Pick<RegistryProject, 'tracker'>>): string[] {
  return projects.flatMap((project) => parseGithubRepo(project.tracker ?? null) ?? [])
}

export interface LedgerReaderOptions {
  dbPath: string
  warn: (message: string) => void
}

/** A reader of picker.db's launch ledger through a read-only handle. A file that cannot be opened or read warns once per call and reports nothing. */
export function createLedgerReader(options: LedgerReaderOptions): () => LedgerReport | undefined {
  return () => {
    try {
      const ledger = withT3Db(options.dbPath, (db) => readLedger(db, options.warn))
      return { launches: ledger.launches, adopted: ledger.adopted, snoozes: ledger.snoozes, automation: ledger.automation }
    } catch (error) {
      options.warn(`agent: picker.db at ${options.dbPath} not read: ${error instanceof Error ? error.message : String(error)}`)
      return undefined
    }
  }
}
