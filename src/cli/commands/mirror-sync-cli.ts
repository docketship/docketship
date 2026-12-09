// #1140: `docketship mirror sync <owner/repo> [--force]` fills or refreshes the component mirror — the bootstrap and recovery read. docketship#5592: the issues and PRs go to the hub store (`hub.sqlite` in the
// state directory), the only place the hub reads them from, with the mirror's meta and change log (docketship#5591). The command opens no state store. A filled mirror reads GitHub only under `--force`, which reads the whole repo (the repair read, #2632; the hub's own refresh reads by `since` cursor); the backfiller's own
// rules (cooldown, dedup) hold, since this command is just another caller of `createBackfiller`.
import { loadConfig, type Config } from '../../config/config.js'
import { createBackfiller } from '../../github-mirror/backfill.js'
import { createGhBackfillSource, type GhBackfillSourceOptions } from '../../github-mirror/adapters/gh-backfill.js'
import { createHubMirrorStore } from '../../../packages/hub/src/hub-mirror-store.js'
import { hubStorePathIn } from '../../../packages/hub/src/repo-rename.js'
import type { GitHubPort } from '../../ports/index.js'
import type { HubStore } from '../../ports/hub-store.js'
import { parseCommandArgs } from '../args.js'

const USAGE = 'usage: docketship mirror sync <owner/repo> [--force] [--config <path>]\n'
const REPO_SHAPE = /^[^/\s]+\/[^/\s]+$/

export interface MirrorSyncIo {
  /** Opens the hub store file at `path`, which is `hub.sqlite` in the config's state directory; the real caller passes `openHubStore`. The command closes it. */
  openHub(path: string): HubStore
  /** The `gh` runner the reads use. */
  gh: Pick<GitHubPort, 'run'>
  /** Test seams for the two reads; unset means the real `fetchGraphAsync` / `fetchRepoWork` through `run`. */
  readGraph?: GhBackfillSourceOptions['readGraph']
  readWork?: GhBackfillSourceOptions['readWork']
  loadConfig?: (path: string) => Config
  out(text: string): void
  err(text: string): void
}

export async function runMirrorSync(argv: string[], io: MirrorSyncIo): Promise<number> {
  const parsed = parseCommandArgs(argv, { options: { force: { type: 'boolean' } }, allowPositionals: true }, io, USAGE)
  if (parsed === undefined) return 1
  const { configPath, positionals: [subcommand, repo, extra] } = parsed
  if (subcommand !== 'sync' || repo === undefined || extra !== undefined || !REPO_SHAPE.test(repo)) {
    io.err(USAGE)
    return 2
  }
  const force = parsed.values.force === true
  const config = (io.loadConfig ?? loadConfig)(configPath)
  const hub = io.openHub(hubStorePathIn(config.stateDir))
  try {
    const log = (message: string): void => io.out(`${message}\n`)
    const backfiller = createBackfiller({
      store: createHubMirrorStore(hub, log),
      source: createGhBackfillSource({
        gh: io.gh,
        ...(io.readGraph === undefined ? {} : { readGraph: io.readGraph }),
        ...(io.readWork === undefined ? {} : { readWork: io.readWork }),
      }),
      log,
    })
    const result = await backfiller.backfill(repo, force ? { force: true, whole: true } : undefined)
    if (!result.issues && !result.prs) io.out(`${repo}: the mirror already holds this repo; use --force to refresh\n`)
  } finally {
    hub.close()
  }
  return 0
}
