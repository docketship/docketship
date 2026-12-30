// The project registry (`projects.json`): the entries the bridge tracks, with the default config's policy keys filled in.
import fs from 'node:fs';
import { resolveCheckout, type RegistryLayout } from './local-config.js';
import { EMPTY_DEFAULT_CONFIG, type DefaultConfig } from '../policy/default-config.js';
import { ApprovalsSchema, JourneysPolicySchema, type ApprovalGateValues, type JourneysValues } from '../policy/approvals.js';
import { POLICY_KEYS } from '../policy/keys.js';
import { ownerOnlyOf } from '../policy/owner-only.js';
import { resolvePolicy } from '../policy/resolver.js';

export interface RegistryProject {
  name: string;
  dir: string;
  /** CONFIG-3 (#38): no local checkout exists, so `dir` is the bridge's own clone (`<stateDir>/clones/<name>`). */
  bridgeClone?: true;
  /** CONFIG-3 (#38): the dir `local.json` or the entry named, when it does not exist on this machine. */
  configuredDir?: string;
  short?: string;
  /** `low` (default), `some`, or `high`. Gates a `proposed` story per claude-conductor (retired) goal-ladder.md's "Default state of a story". */
  risk?: string;
  /**
   * `active` or `proposed`. Overrides `risk`'s default for every story in
   * this repo (claude-conductor (retired) goal-ladder.md, "Default state of a story", override
   * 3). An epic header `stories_default:` (override 2) takes precedence
   * over this for that epic's own stories.
   */
  story_default?: string;
  /** INBOX-5: how long a ready, needs-input or blocked story may go unconfirmed before it reads `stale`, `<n>d` or `<n>h`. Default `3d`. */
  stale_after?: string;
  /** INBOX-9: how long an active epic may go without progress before it reads `stale`, `<n>d` or `<n>h`. Default `14d`. */
  epic_stale_after?: string;
  /** CONFIG-1 (#148): how long a running thread may go quiet before it reads `likely stalled`, `<n>m`. Default `30m`. */
  stall_limit?: string;
  /** docketship#1146: how long an auto-merge PR waits after it opens, `0`, `<n>h` or `<n>d`. Default `6h`. */
  merge_window?: string;
  /** INBOX-6 (#25): the merge policy fields the PR state rules read. `scope_risk.story` overrides `risk` for a story's PR. */
  auto_merge?: boolean;
  scope_risk?: { story?: string };
  merge_hold?: { hold?: string[]; hold_paths?: string[]; labels?: string[] };
  /** docketship#724: the bridge starts eligible stories itself, up to `max` running threads in this repo. */
  autostart?: { max: number; labels?: string[]; pr_backlog_max?: number };
  /** policy holds: labels that send a story to approval even under `story_default: active`; `compliance/*` matches a prefix. */
  approval_labels?: string[];
  /** docketship#2700: the kinds of question the answer pass never answers (a kind name or a phrase). Unset: the default list (`OWNER_ONLY_DEFAULT`, src/core/answer-pass.ts). */
  answer_pass?: { owner_only: string[] };
  /** docketship#3289: logins trusted to file a story beside the repo owner and the GitHub associations OWNER, MEMBER and COLLABORATOR. */
  trusted_authors?: string[];
  /** docketship#2349: `checks`, `ai-review` or `none`; `policy-source.ts` validates it. */
  after_pr?: string;
  /** docketship#2349: the review procedure and required finding levels for `after_pr: ai-review`; `policy-source.ts` validates it. */
  review_standard?: { procedure?: string; required?: string[] | string };
  /** docketship#2349: the branch a promotion PR merges into. */
  promotion_branch?: string;
  /** reqts/fix-skips-process-checks.md: `skip_checks` lists the failing checks a Fix cannot clear; `policy-source.ts` validates it. */
  fix?: { skip_checks?: string[] };
  /** reqts/reviewer-nudge-72h.md: `false` turns off the hub's 72-hour reminder comment for this repo. Unset: on. */
  reviewer_nudge?: boolean;
  /** docketship#4089: the command a thread's done claim must pass in its worktree before the hub settles it; `policy-source.ts` validates it. `timeout` is `<n>m`, default `10m`. */
  verify?: { cmd?: string; timeout?: string };
  /** docketship#4082: windows in which the merge lane lands nothing (`.github/docketship.yml` layer; `src/policy/keys.ts` validates it). */
  merge_freeze?: Array<{ from: string; to: string; reason: string }>;
  /** docketship#4081: the two check tiers (`.github/docketship.yml` layer; `src/policy/keys.ts` validates it). */
  checks?: { ready?: string[]; batch?: string[] };
  /** docketship#4084: the merge batch settings (`.github/docketship.yml` layer; `src/policy/keys.ts` validates it). */
  merge_batch?: { max?: number; form_window?: string; test_timeout?: string };
  /** docketship#4108: `container` runs a start or fix thread's commands in its own container; unset or `none`: as before. */
  sandbox?: 'none' | 'container';
  /** docketship#4585: the helped credits and distinct stories a lesson of this repo needs for its Promote card; `policy-source.ts` validates it. */
  lesson_promote_after?: { helped?: number; stories?: number };
  /** reqts/approvals-policy.md: the approval gates and journey settings (`.github/docketship.yml` layer; `src/policy/approvals.ts` validates them). */
  approvals?: ApprovalGateValues[];
  journeys?: JourneysValues;
  /** policy holds: a story with any of `labels` and without `unless` waits on `waiting_on`. */
  holds?: Array<{ labels: string[]; unless?: string; waiting_on: string }>;
  /**
   * SOURCE-1: `github <owner>/<repo>`, read when the repo's EPICS.md names no `tracker:`. The
   * picker builds this repo's ladder from that repo's issues, merged over docs/goals/.
   */
  tracker?: string;
  /** docketship#1494: true lets the bridge store an epic's derived short code as the `id:` line of the epic's body. Unset: the picker only reads this repo's issues. */
  write_epic_ids?: boolean;
  /** docketship#408: the cloud profile (an AWS CLI profile name) whose month-to-date spend the nightly review records as this repo's `cloud-cost` score. Unset: the repo has no cloud billing source and no score. */
  cloud_profile?: string;
}

/**
 * CONFIG-1 (#148): `defaults` is the workspace default config. A policy key the entry omits takes the default
 * config's value (`resolvePolicy`'s layers); a key the entry sets keeps its own. Package defaults stay with the readers.
 */
export function readRegistry(registryPath: string | undefined, defaults: DefaultConfig = EMPTY_DEFAULT_CONFIG, layout?: RegistryLayout): RegistryProject[] {
  // #2348: an unset path and a file that does not exist both read as no registry; any other read error still throws.
  if (registryPath === undefined) return [];
  let raw: string;
  try {
    raw = fs.readFileSync(registryPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch (error) {
    throw new SyntaxError(`${registryPath}: ${(error as Error).message}`);
  }
  if (!Array.isArray(data)) throw new TypeError(`${registryPath}: expected a JSON array`);
  const projects: RegistryProject[] = [];
  data.forEach((entry, index) => {
    if (typeof entry !== 'object' || entry === null) {
      process.stderr.write(`picker: registry entry ${index}: not an object, skipped\n`);
      return;
    }
    const e = entry as Record<string, unknown>;
    // CONFIG-3 (#38): with a layout, `dir` is a personal key, so an entry needs only a name.
    if (typeof e.name !== 'string' || (layout === undefined && typeof e.dir !== 'string')) {
      process.stderr.write(`picker: registry entry ${index}: missing string name${layout === undefined ? '/dir' : ''}, skipped\n`);
      return;
    }
    const project: RegistryProject = { name: e.name, dir: typeof e.dir === 'string' ? e.dir : '' };
    if (layout !== undefined) {
      const checkout = resolveCheckout(layout, e.name, typeof e.dir === 'string' ? e.dir : undefined);
      project.dir = checkout.dir;
      if (checkout.bridgeClone) project.bridgeClone = true;
      if (checkout.configuredDir !== undefined) project.configuredDir = checkout.configuredDir;
    }
    if (typeof e.short === 'string') project.short = e.short;
    if (typeof e.risk === 'string') project.risk = e.risk;
    if (typeof e.story_default === 'string') project.story_default = e.story_default;
    if (typeof e.tracker === 'string') project.tracker = e.tracker;
    if (typeof e.cloud_profile === 'string' && e.cloud_profile !== '') project.cloud_profile = e.cloud_profile;
    else if (e.cloud_profile !== undefined && typeof e.cloud_profile !== 'string') process.stderr.write(`picker: registry entry ${index}: cloud_profile must be a string, the repo has no cloud cost score\n`);
    if (e.write_epic_ids === true) project.write_epic_ids = true;
    else if (e.write_epic_ids !== undefined && e.write_epic_ids !== false) process.stderr.write(`picker: registry entry ${index}: write_epic_ids must be a boolean, the repo stays read only\n`);
    // INBOX-5: `<n>d` or `<n>h`; buildProjectOptions parses it and warns on a value it cannot read.
    if (typeof e.stale_after === 'string') project.stale_after = e.stale_after;
    else if (e.stale_after !== undefined) process.stderr.write(`picker: registry entry ${index}: stale_after must be a string like "3d", using the default\n`);
    // INBOX-9: same format as stale_after; buildProjectOptions parses it.
    if (typeof e.epic_stale_after === 'string') project.epic_stale_after = e.epic_stale_after;
    else if (e.epic_stale_after !== undefined) process.stderr.write(`picker: registry entry ${index}: epic_stale_after must be a string like "14d", using the default\n`);
    // INBOX-6 (#25): merge policy for the PR state rules.
    if (typeof e.auto_merge === 'boolean') project.auto_merge = e.auto_merge;
    const scopeStory = (e.scope_risk as { story?: unknown } | null | undefined)?.story;
    if (typeof scopeStory === 'string') project.scope_risk = { story: scopeStory };
    const hold = e.merge_hold as { hold?: unknown; hold_paths?: unknown; labels?: unknown } | null | undefined;
    if (typeof hold === 'object' && hold !== null) {
      const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
      project.merge_hold = { hold: strings(hold.hold), hold_paths: strings(hold.hold_paths), labels: strings(hold.labels) };
    }
    if (typeof e.stall_limit === 'string') project.stall_limit = e.stall_limit;
    if (typeof e.after_pr === 'string') project.after_pr = e.after_pr;
    if (typeof e.promotion_branch === 'string' && e.promotion_branch.length > 0) project.promotion_branch = e.promotion_branch;
    if (typeof e.reviewer_nudge === 'boolean') project.reviewer_nudge = e.reviewer_nudge;
    if (e.sandbox === 'none' || e.sandbox === 'container') project.sandbox = e.sandbox;
    if (typeof e.lesson_promote_after === 'object' && e.lesson_promote_after !== null && !Array.isArray(e.lesson_promote_after)) project.lesson_promote_after = e.lesson_promote_after as RegistryProject['lesson_promote_after'];
    const approvals = ApprovalsSchema.safeParse(e.approvals);
    if (approvals.success) project.approvals = approvals.data;
    const journeys = JourneysPolicySchema.safeParse(e.journeys);
    if (journeys.success && journeys.data !== undefined) project.journeys = journeys.data;
    if (typeof e.verify === 'object' && e.verify !== null && !Array.isArray(e.verify)) project.verify = e.verify as RegistryProject['verify'];
    const fixKey = e.fix as { skip_checks?: unknown } | null | undefined;
    if (typeof fixKey === 'object' && fixKey !== null && Array.isArray(fixKey.skip_checks)) project.fix = { skip_checks: fixKey.skip_checks.filter((x): x is string => typeof x === 'string' && x.length > 0) };
    if (typeof e.review_standard === 'object' && e.review_standard !== null && !Array.isArray(e.review_standard)) project.review_standard = e.review_standard as RegistryProject['review_standard'];
    if (typeof e.merge_window === 'string') project.merge_window = e.merge_window;
    else if (e.merge_window === 0) project.merge_window = '0';
    const answerPass = e.answer_pass as { owner_only?: unknown; james_only?: unknown } | null | undefined;
    const ownerOnly = typeof answerPass === 'object' && answerPass !== null ? (Array.isArray(answerPass.owner_only) ? answerPass.owner_only : answerPass.james_only) : undefined;
    if (Array.isArray(ownerOnly)) project.answer_pass = { owner_only: ownerOnlyOf({ owner_only: ownerOnly.filter((x): x is string => typeof x === 'string' && x.length > 0) }) ?? [] };
    if (Array.isArray(e.trusted_authors)) project.trusted_authors = e.trusted_authors.filter((x): x is string => typeof x === 'string' && x.length > 0);
    if (Array.isArray(e.approval_labels)) project.approval_labels = e.approval_labels.filter((x): x is string => typeof x === 'string' && x.length > 0);
    const auto = e.autostart as { max?: unknown; labels?: unknown; pr_backlog_max?: unknown } | null | undefined;
    if (typeof auto === 'object' && auto !== null) {
      if (typeof auto.max === 'number' && Number.isInteger(auto.max) && auto.max > 0) {
        // An explicit `labels: []` means any ready story; only a missing `labels` takes the policy default (`approved`, packages/hub/src/github-read/policy-source.ts).
        const labels = Array.isArray(auto.labels) ? auto.labels.filter((x): x is string => typeof x === 'string' && x.length > 0) : undefined;
        const backlog = typeof auto.pr_backlog_max === 'number' && Number.isInteger(auto.pr_backlog_max) && auto.pr_backlog_max > 0 ? auto.pr_backlog_max : undefined;
        project.autostart = { max: auto.max, ...(labels === undefined ? {} : { labels }), ...(backlog === undefined ? {} : { pr_backlog_max: backlog }) };
      } else process.stderr.write(`picker: registry entry ${index}: autostart.max must be a positive integer, autostart is off\n`);
    }
    else if (auto !== null && auto !== undefined) process.stderr.write(`picker: registry entry ${index}: autostart must be an object { max, labels? }, autostart is off\n`);
    if (Array.isArray(e.holds)) {
      const holds: NonNullable<RegistryProject['holds']> = [];
      for (const raw of e.holds as unknown[]) {
        const h = raw as { labels?: unknown; unless?: unknown; waiting_on?: unknown } | null;
        const labels = Array.isArray(h?.labels) ? h.labels.filter((x): x is string => typeof x === 'string' && x.length > 0) : [];
        if (h !== null && labels.length > 0 && typeof h.waiting_on === 'string' && h.waiting_on.length > 0) {
          holds.push({ labels, ...(typeof h.unless === 'string' && h.unless.length > 0 ? { unless: h.unless } : {}), waiting_on: h.waiting_on });
        } else process.stderr.write(`picker: registry entry ${index}: a holds item needs labels and waiting_on, skipped\n`);
      }
      project.holds = holds;
    }
    else if (e.holds !== undefined && e.holds !== null) process.stderr.write(`picker: registry entry ${index}: holds must be an array, ignored\n`);
    projects.push(withDefaultConfig(project, defaults));
  });
  return projects;
}

function withDefaultConfig(project: RegistryProject, defaults: DefaultConfig): RegistryProject {
  const resolved = resolvePolicy(defaults, project);
  const filled: Record<string, unknown> = { ...project };
  for (const key of POLICY_KEYS) {
    if (resolved[key].layer === 'default-config') filled[key] = resolved[key].value;
  }
  return filled as unknown as RegistryProject;
}
