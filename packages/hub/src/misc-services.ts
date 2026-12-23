// docketship#2362: the hub's answers to the bridge routes the page still called after the rows moved: `repo-settings` (the Settings card's repo
// switches and the read health of each repo, in place of the bridge's `/api/repos` and `/api/sync`).
import { BadRequest, NotFound, NotImplemented, Unavailable } from '@feathersjs/errors'
import type { Params } from '@feathersjs/feathers'
import type { HubGithub } from './github.ts'
import type { Journal } from './journal.ts'
import type { RowWrites } from './row-writes.ts'
import { serviceSchemas } from './schemas.ts'

interface RepoSetting {
  repo: string
  enabled: boolean
  tracker: string
  readAt: string | null
  error: string | null
  failingSince: string | null
  rateLimited: boolean
  rateLimitedResetAt: string | null
}

const iso = (ms: number): string => new Date(ms).toISOString()

/** docketship#4304: who pressed a repo switch. `credential` is the kind of bearer or cookie the request presented; `id` is the named token's or the page session's record id. */
export interface RepoSwitchActor {
  credential: string
  id?: string
  name?: string
}

/** The actor `app.ts` records in `params` (`credential`, `apiTokenId`, `sessionId`); a named token's name comes from `nameOfToken`. */
export async function repoSwitchActor(params: Params, nameOfToken: (id: string) => Promise<string | undefined>): Promise<RepoSwitchActor> {
  const text = (key: string): string | undefined => {
    const value: unknown = key in params ? (params as Record<string, unknown>)[key] : undefined
    return typeof value === 'string' && value !== '' ? value : undefined
  }
  const credential = text('credential') ?? 'unknown'
  const token = text('apiTokenId')
  const session = text('sessionId')
  if (token !== undefined) {
    const name = await nameOfToken(token)
    return { credential, id: token, ...(name === undefined ? {} : { name }) }
  }
  return session === undefined ? { credential } : { credential, id: session }
}

/** What `RepoSettingsService` reads and writes to add a repo (docketship#2416): the user's GitHub repos and the registry writer. Either absent: the hub cannot offer or write. */
export interface RepoAddDeps {
  githubRepos?: (() => Promise<{ repos: string[]; problem: string | null }>) | undefined
  addToRegistry?: ((repos: string[]) => Promise<void>) | undefined
}

/** The journal a repo switch is written to, and how it names the caller. */
export interface RepoSwitchJournal {
  journal: Pick<Journal, 'append'>
  now: () => Date
  warn: (message: string) => void
  actorOf: (params: Params) => Promise<RepoSwitchActor>
}

export class RepoSettingsService {
  constructor(
    private readonly github: Pick<HubGithub, 'repos' | 'readHealth'>,
    /** The repos (lowercase) Settings turned off: the shared `repos:disabled` pref as the hub reads it. */
    private readonly disabled: () => readonly string[] | Promise<readonly string[]>,
    private readonly writes: Pick<RowWrites, 'setRepoEnabled'> | undefined,
    /** Reads the shared store again after a write, so the list and the rows hold it. */
    private readonly settle: (() => Promise<void>) | undefined,
    /** docketship#4304: absent, a switch is not journaled. */
    private readonly switchJournal?: RepoSwitchJournal,
    private readonly adding: RepoAddDeps = {},
  ) {}

  /** Tail of the queued `add` calls. */
  private addQueue: Promise<void> = Promise.resolve()

  /** The GitHub list, or no repos and the failure text when `gh` throws. */
  private async githubRepos(): Promise<{ repos: string[]; problem: string | null }> {
    if (this.adding.githubRepos === undefined) return { repos: [], problem: null }
    try {
      return await this.adding.githubRepos()
    } catch (error) {
      return { repos: [], problem: `could not list your GitHub repos: ${error instanceof Error ? error.message : String(error)}` }
    }
  }

  private async list(): Promise<RepoSetting[]> {
    const off = new Set(await this.disabled())
    return this.github.repos().map((repo) => {
      const health = this.github.readHealth(repo)
      const failing = health.failing
      return {
        repo,
        enabled: !off.has(repo.toLowerCase()),
        tracker: `github ${repo}`,
        readAt: health.readAt === null ? null : iso(health.readAt),
        // A rate-limited read is not a repo the registry tracker is wrong about, so it carries no error text.
        error: failing === null || failing.rateLimited ? null : failing.message,
        failingSince: failing === null ? null : iso(failing.since),
        rateLimited: failing?.rateLimited === true,
        rateLimitedResetAt: failing?.rateLimited === true ? failing.resetAt : null,
      }
    })
  }

  /** `GET /api/repo-settings`: every repo the hub serves. */
  async find(_params: Params): Promise<RepoSetting[]> {
    return this.list()
  }

  /** `GET /api/repo-settings/offered`: the GitHub repos the registry lacks, and why the list is empty or partial. */
  async get(id: string, _params: Params): Promise<{ offered: string[]; problem: string | null }> {
    if (id !== 'offered') throw new NotFound(`No repo-settings record ${id}`)
    const have = new Set(this.github.repos().map((repo) => repo.toLowerCase()))
    const { repos, problem } = await this.githubRepos()
    return { offered: repos.filter((repo) => !have.has(repo.toLowerCase())), problem }
  }

  /**
   * `POST /api/repo-settings:add`: adds each repo to the registry, switches it on, and answers the list as it stands. It leaves `autostart:repos` alone.
   * A repo neither the registry nor the GitHub list names answers 400 before anything is written; a hub with no writer answers 501; a registry write that throws answers 503. A switch that throws does not stop the others: every repo is tried, and 503 names the ones that stayed off.
   */
  async add(data: unknown, _params: Params): Promise<RepoSetting[]> {
    // Adds run one at a time: the registry writer reads, awaits and writes, so two at once could each start from the same list and drop an entry.
    const run = this.addQueue.then(() => this.addNow(data))
    this.addQueue = run.then(() => undefined, () => undefined)
    return run
  }

  private async addNow(data: unknown): Promise<RepoSetting[]> {
    const parsed = serviceSchemas['repo-settings'].add.data.safeParse(data)
    if (!parsed.success) throw new BadRequest('body needs a repos array of at least one owner/repo string', { issues: parsed.error.issues })
    const served = new Map(this.github.repos().map((repo) => [repo.toLowerCase(), repo]))
    const wanted = [...new Set(parsed.data.repos.map((repo) => repo.toLowerCase()))]
    const unlisted = wanted.filter((repo) => !served.has(repo))
    const toAdd: string[] = []
    if (unlisted.length > 0) {
      const github = new Map((await this.githubRepos()).repos.map((repo) => [repo.toLowerCase(), repo]))
      const unknown = unlisted.filter((repo) => !github.has(repo))
      if (unknown.length > 0) throw new BadRequest(`neither the registry nor your GitHub repos list ${unknown.join(', ')}`)
      toAdd.push(...unlisted.map((repo) => github.get(repo) ?? repo))
    }
    const writes = this.writes
    if (writes === undefined) throw new NotImplemented('This hub has no shared store to write the repo switch to')
    const addToRegistry = this.adding.addToRegistry
    if (toAdd.length > 0 && addToRegistry === undefined) throw new NotImplemented('This hub cannot write its registry')
    if (toAdd.length > 0 && addToRegistry !== undefined) {
      try {
        await addToRegistry(toAdd)
      } catch (error) {
        throw new Unavailable(`could not add ${toAdd.join(', ')} to the registry: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    const failed: string[] = []
    for (const repo of wanted) {
      const name = served.get(repo) ?? toAdd.find((added) => added.toLowerCase() === repo) ?? repo
      try {
        await writes.setRepoEnabled(name, true)
      } catch {
        failed.push(name)
      }
    }
    await this.settle?.()
    if (failed.length > 0) throw new Unavailable(`added to the registry, but could not switch on ${failed.join(', ')}; switch ${failed.length === 1 ? 'it' : 'them'} on in Settings`)
    return this.list()
  }

  /** `POST /api/repo-settings:switch`: turns the repo (any case) on or off for every bridge and the hub, and answers the list as it stands. */
  async switch(data: unknown, params: Params): Promise<RepoSetting[]> {
    const parsed = serviceSchemas['repo-settings'].switch.data.safeParse(data)
    if (!parsed.success) throw new BadRequest('body needs a repo string and an enabled boolean', { issues: parsed.error.issues })
    const { repo: wanted, enabled, remind } = parsed.data
    const repo = this.github.repos().find((name) => name.toLowerCase() === wanted.toLowerCase())
    if (repo === undefined) throw new NotFound(`this hub serves no GitHub repo ${wanted}`)
    if (this.writes === undefined) throw new NotImplemented('This hub has no shared store to write the repo switch to')
    const wasEnabled = !(await this.disabled()).includes(repo.toLowerCase())
    await this.writes.setRepoEnabled(repo, enabled, remind === true)
    await this.settle?.()
    await this.journalSwitch(repo, enabled, wasEnabled, params)
    return this.list()
  }

  /** docketship#4304: one `repo.switch` event per press, written after the pref changed. A journal failure warns and changes nothing the switch did. */
  private async journalSwitch(repo: string, enabled: boolean, wasEnabled: boolean, params: Params): Promise<void> {
    const sink = this.switchJournal
    if (sink === undefined) return
    const subject = `repo:${repo.toLowerCase()}`
    try {
      await sink.journal.append({
        threadId: subject,
        subject,
        kind: 'repo.switch',
        source: 'settings',
        at: sink.now().toISOString(),
        durationMs: 0,
        inputs: { repo: repo.toLowerCase(), enabled, wasEnabled, actor: await sink.actorOf(params) },
        output: {},
        outcome: enabled ? 'on' : 'off',
      })
    } catch (error) {
      sink.warn(`journal: the repo.switch event for ${repo} was not written: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}
