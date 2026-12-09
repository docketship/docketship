// docketship#2347: the setup page's services. `setup` answers what each step shows and takes the Go verb; `story-budget` holds the story budget's limits in the shared `settings:story-budget` pref.
// The thread limits, the model table and the repo switches go through the `limits`, `model-select` and `repo-settings` services the Settings cards already use. Every dependency is injected.
import { BadRequest, NotImplemented, Unavailable } from '@feathersjs/errors'
import type { Params } from '@feathersjs/feathers'
import type { z } from 'zod'
import { DEFAULT_STORY_BUDGET, STORY_BUDGET_KEY, storyBudgetFromPrefs } from '../../../src/budget/story-budget-limits.ts'
import { DEFAULT_MACHINE_AUTOSTARTS_PER_HOUR, effectiveLimits } from '../../../src/limits/effective.ts'
import { layerModelSelect } from '../../../src/model-select/layer.ts'
import { MODEL_SELECT_KEY } from '../../../src/model-select/store.ts'
import { prefillTable } from '../../../src/model-select/prefill.ts'
import { tableFor } from '../../../src/model-select/table.ts'
import { AUTOSTART_REPOS_KEY, DISABLED_REPOS_KEY, nextDisabledValue, parseAutostartRepos } from '../../../src/state/prefs-store.ts'
import { isHubUrl } from '../../../src/core/pairing-code.ts'
import { OK, parsedModelSelect, requireWriter, saving, type CardDeps } from './settings-card-services.ts'
import { serviceSchemas } from './schemas.ts'

/** The pref holding the ISO time Go last ran. The setup page and the first-run walkthrough (#2350) read it. */
const SETUP_COMPLETED_KEY = 'setup:completed-at'

interface SetupMachine {
  id: string
  label: string
  connected: boolean
}

/** What the hub knows of GitHub sign-in: the login `gh` answers, or the reason it did not. */
interface GithubCheck {
  login: string | null
  problem: string | null
}

/** What `gh repo list` named, or why it named none. */
interface GithubRepos {
  repos: string[]
  problem: string | null
}

export interface SetupDeps {
  card: CardDeps
  /** Absent: the GitHub step answers that the hub has no gh login to ask. */
  github: (() => Promise<GithubCheck>) | undefined
  /** docketship#5156: whether the hub holds a usable GitHub App key; false: every read goes through the `gh` login. */
  githubApp: boolean
  /** docketship#5197: whether this machine runs the hub and no agent (`config.json` `hubOnly`). */
  hubOnly: boolean
  machines: () => SetupMachine[]
  /** docketship#2416: the signed-in user's GitHub repos. Absent: the Repos step lists the registry's repos alone. */
  githubRepos: (() => Promise<GithubRepos>) | undefined
  /** docketship#2416: adds each repo to the registry and makes the registry read show it. Absent: Go refuses a repo the registry does not list with 501. */
  addToRegistry: ((repos: string[]) => Promise<void>) | undefined
  /** docketship#2346: issues a pairing code that names `hubUrl`. */
  pair: (hubUrl: string) => { code: string; expiresAt: string }
}

type SetupView = z.infer<typeof serviceSchemas['setup-page']['find']['result']>
type SetupGoResult = z.infer<typeof serviceSchemas['setup-page']['go']['result']>
type SetupPairResult = z.infer<typeof serviceSchemas['setup-page']['pair']['result']>
type StoryBudgetView = z.infer<typeof serviceSchemas['story-budget']['find']['result']>

const NO_GH = 'This hub has no gh login to check GitHub with'

export class SetupPageService {
  constructor(private readonly deps: SetupDeps) {}

  private async githubStep(): Promise<SetupView['github']> {
    if (this.deps.github === undefined) return { ok: false, login: null, problem: NO_GH }
    try {
      const { login, problem } = await this.deps.github()
      return login === null ? { ok: false, login: null, problem: problem ?? 'GitHub did not name a signed-in user' } : { ok: true, login, problem: null }
    } catch (error) {
      return { ok: false, login: null, problem: `The GitHub check failed: ${error instanceof Error ? error.message : String(error)}` }
    }
  }

  /** The user's GitHub repos, or none with the reason. A throw reads as a problem, so the registry's repos still show. */
  private async githubRepos(): Promise<GithubRepos> {
    if (this.deps.githubRepos === undefined) return { repos: [], problem: null }
    try {
      return await this.deps.githubRepos()
    } catch (error) {
      return { repos: [], problem: `The GitHub repo list failed: ${error instanceof Error ? error.message : String(error)}` }
    }
  }

  async find(_params: Params): Promise<SetupView> {
    const held = await this.deps.card.read()
    const limits = effectiveLimits({ stored: undefined, configMaxThreads: this.deps.card.configMaxThreads })
    const providers = await this.deps.card.catalog()
    // docketship#5110: the saved override layered over `config.json`, as the selector's pick reads it.
    const override = layerModelSelect(this.deps.card.configModelSelect(), parsedModelSelect(held[MODEL_SELECT_KEY]))
    const { table, changed } = prefillTable(providers, tableFor(override))
    const watched = new Set((parseAutostartRepos(held[AUTOSTART_REPOS_KEY]) ?? []).map((repo) => repo.toLowerCase()))
    const registry = this.deps.card.repos()
    const listed = new Set(registry.map((repo) => repo.toLowerCase()))
    const github = await this.githubRepos()
    const offered = [...new Map(github.repos.filter((repo) => !listed.has(repo.toLowerCase())).map((repo) => [repo.toLowerCase(), repo])).values()]
    return {
      github: await this.githubStep(),
      githubApp: this.deps.githubApp,
      hubOnly: this.deps.hubOnly,
      machines: this.deps.machines(),
      defaults: { machineMaxThreads: limits.machineMaxThreads, machineAutostartsPerHour: limits.machineAutostartsPerHour ?? DEFAULT_MACHINE_AUTOSTARTS_PER_HOUR, storyBudget: DEFAULT_STORY_BUDGET },
      models: { table, changed, providers: providers.length },
      repos: [
        ...registry.map((repo) => ({ repo, watching: watched.has(repo.toLowerCase()), inRegistry: true })),
        ...offered.map((repo) => ({ repo, watching: watched.has(repo.toLowerCase()), inRegistry: false })),
      ],
      reposProblem: github.problem,
      completedAt: held[SETUP_COMPLETED_KEY] ?? null,
    }
  }

  /** docketship#2346: a pairing code for the machines step. The body names the URL the other machine reaches this hub at, and the code carries it, so `join` needs no second argument. */
  async pair(data: unknown, _params: Params): Promise<SetupPairResult> {
    const parsed = serviceSchemas['setup-page'].pair.data.safeParse(data)
    if (!parsed.success || !isHubUrl(parsed.data.hubUrl)) throw new BadRequest('body needs a hubUrl that is an http or https URL')
    const issued = this.deps.pair(parsed.data.hubUrl)
    return { ...issued, command: `npx docketship join ${issued.code}` }
  }

  /**
   * Watches the chosen repos: a repo the registry lacks but the user's GitHub repos list is added to the registry first, then `autostart:repos` names them, each is switched on in `repos:disabled`, and `setup:completed-at` records the time.
   * A repo neither list names answers 400 before anything is written, and a registry add that fails answers 503 before the prefs are written.
   */
  async go(data: unknown, _params: Params): Promise<SetupGoResult> {
    const parsed = serviceSchemas['setup-page'].go.data.safeParse(data)
    if (!parsed.success) throw new BadRequest('body needs a repos array of at least one owner/repo string', { issues: parsed.error.issues })
    const names = new Map(this.deps.card.repos().map((repo) => [repo.toLowerCase(), repo]))
    const repos = [...new Set(parsed.data.repos.map((repo) => repo.toLowerCase()))]
    const unlisted = repos.filter((repo) => !names.has(repo))
    const toAdd: string[] = []
    if (unlisted.length > 0) {
      const github = new Map((await this.githubRepos()).repos.map((repo) => [repo.toLowerCase(), repo]))
      const unknown = unlisted.filter((repo) => !github.has(repo))
      if (unknown.length > 0) throw new BadRequest(`neither the registry nor your GitHub repos list ${unknown.join(', ')}`)
      toAdd.push(...unlisted.map((repo) => github.get(repo) ?? repo))
    }
    const writer = requireWriter(this.deps.card, 'the setup choices')
    const addToRegistry = this.deps.addToRegistry
    if (toAdd.length > 0 && addToRegistry === undefined) throw new NotImplemented('This hub cannot write its registry')
    if (toAdd.length > 0 && addToRegistry !== undefined) {
      try {
        await addToRegistry(toAdd)
      } catch (error) {
        throw new Unavailable(`could not add ${toAdd.join(', ')} to the registry: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    const completedAt = this.deps.card.now().toISOString()
    await saving('the setup choices', async () => {
      const disabled = (await this.deps.card.read())[DISABLED_REPOS_KEY]
      let enabled = disabled
      for (const repo of repos) enabled = nextDisabledValue(enabled, repo, true)
      await writer.set(AUTOSTART_REPOS_KEY, JSON.stringify(repos))
      if (enabled !== undefined && enabled !== disabled) await writer.set(DISABLED_REPOS_KEY, enabled)
      await writer.set(SETUP_COMPLETED_KEY, completedAt)
    })
    return { ok: true, watching: repos, completedAt }
  }
}

export class StoryBudgetService {
  constructor(private readonly deps: CardDeps) {}

  private async view(): Promise<StoryBudgetView> {
    const { limits, overridden, problems } = storyBudgetFromPrefs(await this.deps.read())
    return { limits, defaults: DEFAULT_STORY_BUDGET, overridden, problems }
  }

  async find(_params: Params): Promise<StoryBudgetView> {
    return this.view()
  }

  async save(data: unknown, _params: Params): Promise<StoryBudgetView> {
    const parsed = serviceSchemas['story-budget'].save.data.safeParse(data)
    if (!parsed.success) throw new BadRequest('body takes launches and turns (positive whole numbers) and hours (a positive number)', { issues: parsed.error.issues })
    const writer = requireWriter(this.deps, 'the story budget')
    await saving('the story budget', () => (Object.keys(parsed.data).length === 0 ? writer.delete(STORY_BUDGET_KEY) : writer.set(STORY_BUDGET_KEY, JSON.stringify(parsed.data))))
    return this.view()
  }

  async reset(_data: unknown, _params: Params): Promise<typeof OK> {
    const writer = requireWriter(this.deps, 'the story budget')
    await saving('the story budget', () => writer.delete(STORY_BUDGET_KEY))
    return OK
  }
}
