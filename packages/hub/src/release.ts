// docketship#2956 (reqts/picker-home-redesign.md, piece 6): the hub's read of which projects are ready to release.
// A ready project becomes a `Release` card in the asks list (`ask-service.ts`); a held one becomes a line in `GET /api/env`. A release source is injected, like the feeds of `env-service.ts`:
// `facts` reads each repo's develop (checks, merges ahead of the production branch, last release, the repo's open bugs) and `open` opens the repo's promotion PR. The hub never merges it.
import { releaseInputOf, releaseReady, NOTHING_TO_RELEASE, type ReleaseFacts, type ReleaseVerdict } from '../../../src/core/release-ready.ts'

export interface ReleaseSources {
  /** One entry per repo the hub watches for releases. */
  facts(): Promise<readonly ReleaseFacts[]>
  /** Opens the repo's promotion PR (develop into the production branch). Merges nothing. */
  open(repo: string): Promise<void>
}

/** A repo with something to release: its facts and the verdict on them. */
interface ReleaseState {
  facts: ReleaseFacts
  verdict: ReleaseVerdict
}

/** A repo whose release is held, and the check that holds it. */
export interface ReleaseHold {
  repo: string
  blocker: string
}

export interface Releases {
  /** Repos with merges ahead and no hold from the owner's answer, ready or held. A failing source gives an empty list. */
  states(): Promise<ReleaseState[]>
  /** The repos whose release is held, with their blockers. */
  held(): Promise<ReleaseHold[]>
  open(repo: string): Promise<void>
  /** Hides the repo's Release card until develop has a head other than `headSha`. */
  hold(repo: string, headSha: string): void
}

export interface ReleasesOptions {
  sources: ReleaseSources | undefined
  now: () => Date
  log: (message: string) => void
}

export function createReleases(options: ReleasesOptions): Releases {
  const answered = new Map<string, string>()
  const states = async (): Promise<ReleaseState[]> => {
    if (options.sources === undefined) return []
    try {
      const now = options.now().getTime()
      return (await options.sources.facts())
        .map((facts) => ({ facts, verdict: releaseReady(releaseInputOf(facts, now)) }))
        .filter((state) => state.verdict.ready || state.verdict.blocker !== NOTHING_TO_RELEASE)
        .filter((state) => answered.get(state.facts.repo.toLowerCase()) !== state.facts.headSha)
    } catch (error) {
      options.log(`release: the source failed: ${error instanceof Error ? error.message : String(error)}`)
      return []
    }
  }
  return {
    states,
    async held() {
      return (await states()).flatMap((state) => (state.verdict.ready ? [] : [{ repo: state.facts.repo, blocker: state.verdict.blocker }]))
    },
    async open(repo) {
      await options.sources?.open(repo)
    },
    hold(repo, headSha) {
      answered.set(repo.toLowerCase(), headSha)
    },
  }
}
