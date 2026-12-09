// docketship#2365: the real wiring of the agent's worktree sweeps: the machine's registry, git, gh, T3's state db and picker.db. cli-main.ts loads this
// file with a dynamic import, so the other agent paths never load it.
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Config } from '../../../src/config/config.js'
import { layoutFor } from '../../../src/config/local-config.js'
import { EMPTY_DEFAULT_CONFIG, loadDefaultConfig } from '../../../src/policy/default-config.js'
import type { AutomationRecord } from '../../../src/core/model.js'
import { ports } from '../../../src/ports/index.js'
import { nodeGitRunner } from '../../../src/producer/common/git.js'
import { parseGithubRepo } from '../../../src/producer/picker/tracker.js'
import { readRegistry } from '../../../src/config/registry.js'
import { readLedger } from './source/ledger.js'
import { defaultT3DbPath, withT3Db } from '../../../src/t3/db.js'
import { readLiveWorktreePaths, t3WorktreeRoots } from '../../../src/cli/commands/worktree-cleanup-cli.js'
import { ghCleanupReads } from '../../../src/launch/worktree-sweeps.js'
import { startAgentSweeps } from './sweeps.js'

const GH_MAX_BUFFER = 64 * 1024 * 1024
/** A `ps` or `docker` call of the flux-stack sweep ends after this long. */
const FLUX_SWEEP_TIMEOUT_MS = 60_000
/** A post-merge intent this old belongs to a run that ended: a run's steps take minutes each and its claim lapses 20 minutes after its last renewal. */
export const INTENT_FRESH_MS = 6 * 60 * 60_000

/**
 * The agent cannot read the shared store's post-merge claim, so it reads picker.db's `post-merge-intent` records instead: a merge sha with an intent newer than
 * `INTENT_FRESH_MS` counts as claimed and its scratch worktree stays. A stale scratch worktree the bridge still holds a claim for is the bridge's to remove.
 */
export function intentClaimed(records: readonly Pick<AutomationRecord, 'rule' | 'key' | 'at'>[], sha: string, now: number): boolean {
  return records.some((record) => record.rule === 'post-merge-intent' && record.key === sha && now - Date.parse(record.at) < INTENT_FRESH_MS)
}

export function realSweeps(readConfig: () => Config): { stop(): void } {
  const config = readConfig()
  const dbPath = defaultT3DbPath()
  const warn = (message: string): void => console.warn(`agent: ${message}`)
  const gh = { run: async (args: string[]) => ports().github.run(args, { maxBuffer: GH_MAX_BUFFER }) }
  return startAgentSweeps({
    projects: () =>
      readRegistry(config.registryPath, config.defaultConfigPath === undefined ? EMPTY_DEFAULT_CONFIG : loadDefaultConfig(config.defaultConfigPath), layoutFor(config)).flatMap((project) => {
        const repo = parseGithubRepo(project.tracker ?? null)
        return repo === null ? [] : [{ dir: project.dir, repo }]
      }),
    git: nodeGitRunner(),
    cleanup: { ...ghCleanupReads(gh), liveWorktrees: () => readLiveWorktreePaths(dbPath), roots: (projectDir) => t3WorktreeRoots(projectDir, dbPath) },
    claimed: async (sha) => {
      try {
        return intentClaimed(withT3Db(join(config.stateDir, 'picker.db'), (db) => readLedger(db, warn)).automation, sha, Date.now())
      } catch {
        // picker.db unreadable: no claim can be ruled out, so the scratch worktree stays.
        return true
      }
    },
    fluxStacks: {
      run: async (file, args) => {
        const env = ports().env
        // A launchd agent starts with a short PATH, and docker lives in /usr/local/bin (Docker Desktop, OrbStack) or Homebrew's bin.
        const path = [env.get('PATH'), '/usr/local/bin', '/opt/homebrew/bin', join(env.home(), '.orbstack', 'bin')].filter((p) => p !== undefined && p !== '').join(':')
        return { stdout: (await env.run(file, args, { timeoutMs: FLUX_SWEEP_TIMEOUT_MS, env: { ...env.all(), PATH: path } })).stdout }
      },
      terminate: (pid, group) => {
        try {
          process.kill(group ? -pid : pid, 'SIGTERM')
        } catch {
          // The process ended since `ps` listed it.
        }
      },
      pathExists: existsSync,
      warn,
    },
    now: () => Date.now(),
    warn,
  })
}
