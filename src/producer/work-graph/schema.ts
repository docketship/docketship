// INBOX-2 (#21): the key and type vocabulary for the bridge's one work graph. `build.ts` assembles
// it; `loop.ts` persists and serves it. No `project`-kind node: the issue's own edge list never
// connects one to anything, and every other key already carries the repo as a qualifier.

import type { Checks, Mergeable, ReviewDecision } from '../../core/model.js';

type EdgeKind = 'sub_issue' | 'blocked_by' | 'closes' | 'base';

export interface EpicNode {
  kind: 'epic';
  key: string;
  repo: string;
  number: number;
}

export interface StoryNode {
  kind: 'story';
  key: string;
  repo: string;
  /** The GitHub issue number, else the ladder id (`X-1`) when the story is known only from a PR branch with no closing reference. */
  id: string;
  /** Set when `id` is a real issue number; `null` for a ladder-id-only placeholder. */
  number: number | null;
  /** INBOX-6 (#25): `false` once the issue graph shows the issue closed; absent reads as open. */
  open?: boolean;
}

export interface PrNode {
  kind: 'pr';
  key: string;
  repo: string;
  number: number;
  title: string;
  url: string;
  isDraft: boolean;
  checks: Checks;
  /** INBOX-3 (#22): the PR's head and base branches, so a row can show them and a thread can be matched to it. */
  headRef: string;
  baseRef: string;
  /** INBOX-7 (#26): the head commit, so a PR marked reviewed at one sha reads in review again after a new commit. Absent in an older snapshot. */
  headSha?: string;
  /** INBOX-6 (#25): inputs to the PR state rules, copied from the `OpenPr`. */
  mergeable: Mergeable;
  labels: string[];
  createdAt: string;
  body: string;
  reviewDecision: ReviewDecision | null;
  files: string[];
  /** INBOX-6 (#25): the PR changed more files than `files` lists. */
  filesTruncated: boolean;
  /** docketship#3189: copied from the `OpenPr`; absent in an older snapshot. */
  fileStats?: Array<{ path: string; additions: number; deletions: number }>;
  /** docketship#54: copied from the `OpenPr`; absent on a PR that is not a promotion and in an older snapshot. */
  releasePrs?: string[];
  /** TEAM-2 (#43): copied from the `OpenPr`; absent in an older snapshot. */
  author?: string | null;
  authorIsBot?: boolean;
  /** docketship#3877: copied from the `OpenPr`; absent in an older snapshot. */
  bodyEdit?: { at: string; editor: { login: string; isBot: boolean } | null };
  requestedReviewers?: string[];
  /** reqts/reviewer-nudge-72h.md: copied from the `OpenPr`; absent in an older snapshot. */
  reviewRequestedAt?: string;
  /** docketship#426: copied from the `OpenPr`; absent in an older snapshot. */
  lastPushAt?: string;
  /** TEAM-5 (#672): copied from the `OpenPr`; absent in an older snapshot. */
  comments?: string[];
  /** #1091: the failing check contexts of the head rollup, copied from the `OpenPr`: a CheckRun's name and conclusion, a StatusContext's context name and state. Absent in an older snapshot. */
  failingCheckContexts?: Array<{ name: string; conclusion: string | null; state: string | null }>;
  /** docketship#4081: copied from the `OpenPr`: every named context of the head rollup. Absent in an older snapshot or when the rollup was not fully read. */
  checkContexts?: Array<{ name: string; conclusion: string | null; state: string | null }>;
  /** Same field as on `OpenPr`: the rollup reads `failure` while a context is still running. */
  checksRunning?: true;
  /** #1459: copied from the `OpenPr`: the pending commit statuses a pending rollup waits on. */
  pendingStatus?: { name: string; since: string; description?: string };
  /** docketship#3477: copied from the `OpenPr`: the newest check or status time at the head. */
  checksAt?: string;
  /** reqts/merge-queue-enqueue.md: copied from the `OpenPr`: the PR is in its base branch's merge queue. */
  inMergeQueue?: true;
}

interface EnvNode {
  kind: 'env';
  key: string;
  repo: string;
  branch: string;
  sha: string;
  checks: Checks;
}

/**
 * docketship#425: a branch pushed to the repo that no PR names and that holds commits the default branch lacks. `author` is the last commit's account login
 * (`null` when GitHub has none), `lastCommitAt` its time, `ahead` the count of commits the default branch lacks.
 */
export interface BranchNode {
  kind: 'branch';
  key: string;
  repo: string;
  branch: string;
  sha: string;
  author: string | null;
  lastCommitAt: string;
  ahead: number;
  /** The branch's page on GitHub. */
  url: string;
}

export type WorkGraphNode = EpicNode | StoryNode | PrNode | EnvNode | BranchNode;

export interface WorkGraphEdge {
  from: string;
  to: string;
  kind: EdgeKind;
}

/** INBOX-6 (#25): what the PR state rules read from a registry entry. `risk` is already resolved (`scope_risk.story`, else `risk`, default `some`). */
interface RegistryRepoPolicy {
  risk: string;
  auto_merge: boolean;
  merge_hold?: { hold?: string[]; hold_paths?: string[]; labels?: string[] };
}

export interface WorkGraph {
  nodes: WorkGraphNode[];
  edges: WorkGraphEdge[];
  /** INBOX-3 (#22): `owner/repo` -> the registry dir the repo's rows carry as `project`. Set by the runtime; absent from a graph built without a registry. */
  projects?: Record<string, string>;
  /** INBOX-6 (#25): `owner/repo` -> merge policy. Absent reads as `{}`: no policy means risk `some`, so every PR holds. */
  policies?: Record<string, RegistryRepoPolicy>;
}

export const epicKey = (repo: string, number: number): string => `epic:${repo}#${number}`;
export const storyKey = (repo: string, id: string | number): string => `story:${repo}#${id}`;
export const prKey = (repo: string, number: number): string => `pr:${repo}#${number}`;
export const envKey = (repo: string, branch: string): string => `env:${repo}@${branch}`;
export const branchKey = (repo: string, branch: string): string => `branch:${repo}@${branch}`;
