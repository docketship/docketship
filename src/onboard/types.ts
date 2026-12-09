import type { AfterPr } from '../core/model.js'
import type { ReviewStandard } from '../core/review-standard.js'
import type { GitHubPort } from '../ports/index.js'

// ONBOARD-2 (#3): reqts/onboarding-wizard.md "Step engine contract". Both front ends (`docketship init` and the `/setup` page) call these steps.

export type StepId = 'who' | 'machine' | 'repos' | 'repo-setup' | 'events' | 'first-view'

/** `done`: the piece is in place and the step asks nothing. `gap`: the step has something to do. `blocked`: the step cannot run, and `reason` says why. */
export type Detection<G> = { status: 'done'; summary: string } | { status: 'gap'; gap: G } | { status: 'blocked'; reason: string }

export interface OnboardContext {
  /** Runs `gh` and returns stdout; a failed run throws. */
  gh: Pick<GitHubPort, 'run'>
  /** docketship#5371: the `gh` the wizard's writes (the `epic` label, the starter epic) use for `repo`, so they carry the App token; null writes nothing. Default: `gh`. */
  writeGh?: (repo: string) => Promise<Pick<GitHubPort, 'run'> | null>
  /** `~/.config/docketship`. */
  configDir: string
  configPath: string
  registryPath: string
  /** The file that stores the choices detection cannot see (`onboarding.json`). */
  onboardingPath: string
  /** Directories scanned, two levels deep, for git checkouts with a GitHub remote. */
  checkoutRoots: string[]
  t3Url: string
  /** `DOCKETSHIP_TOKEN`; absent until the developer mints one. */
  token: string | undefined
  fetch: typeof fetch
  /** The shared relay (LIVE-7). Absent: every repo stays on tier 3 polling. */
  /** Reads a bridge preference (`PrefsStore`); the first-view step reads `picker.view`. */
  readPref?: (key: string) => string | undefined
  relay?: { url: string; clientId: string; sessionPath: string }
}

/** The choices detection cannot see. */
export interface OnboardChoices {
  /** Repos whose shared-App install the developer declined. */
  declinedApp: string[]
  /** Repos the developer chose not to track. */
  untracked: string[]
}

export interface RepoCandidate {
  /** `owner/name`. */
  repo: string
  dir: string
}

export interface RepoSetupRow {
  repo: string
  /** The `epic` label is missing. */
  needsLabel: boolean
  /** The repo has no open epic issue, so a starter epic is offered. */
  offerEpic: boolean
  /** The starter epic starts checked when the repo has no open issues. */
  epicChecked: boolean
  /** The repo already has an override file; shown in the table, never a gap (CONFIG-2, #37, is not built). */
  override: boolean
  /** docketship#2349: what the loop waits for after a PR opens in this repo (`after_pr`; `checks` when the registry sets none). */
  afterPr: AfterPr
  /** docketship#2349: the review procedure and required finding levels an `ai-review` repo is held to (`review_standard`; MoSCoW with M and S when the registry sets none). */
  reviewStandard: ReviewStandard
  /** Detection for this repo failed; the row shows GitHub's message and the other rows are unaffected. */
  error?: string
}

export type EventTier = 1 | 3

export interface RepoEvents {
  repo: string
  tier: EventTier
  /** Why the repo is on tier 3; absent on tier 1. */
  reason?: string
}

export type StepGaps = {
  who: { kind: 'not-signed-in' } | { kind: 'missing-scope'; scope: string }
  machine: { kind: 'no-config' }
  repos: { candidates: RepoCandidate[] }
  'repo-setup': { rows: RepoSetupRow[] }
  events: { repos: RepoEvents[] }
  'first-view': { view: 'needs-me' }
}

export interface StepReport {
  id: StepId
  title: string
  runsIn: 'cli' | 'page'
  detection: Detection<StepGaps[StepId]>
}

export type RepoApplyResult = { repo: string; ok: boolean; message?: string; labelCreated?: boolean; epicUrl?: string }
