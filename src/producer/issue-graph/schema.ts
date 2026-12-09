// lib/issue-graph/schema.ts: the graph, lane and reason types (GRAPH-1, claude-conductor (retired) issue-graph.md).
// The zod schemas parse what `gh api graphql` returns for GRAPH_QUERY; the lane enum and the reason
// code enum are the vocabulary every reader of `classify` shares.

import { z } from 'zod';
import type { ReviewItem } from '../../core/model.js';

const LANES = ['done', 'fix', 'running', 'answer', 'review', 'approve', 'held', 'waiting', 'draft', 'ready', 'merge'] as const;
const LaneSchema = z.enum(LANES);
export type Lane = z.infer<typeof LaneSchema>;

const REASON_CODES = [
  'no-epic', // I1
  'epic-not-labelled', // I2
  'epic-nesting', // I3
  'closed-epic-open-children', // I4
  'stored-ladder-id', // I5
  'blocked-by-cycle', // I6
  'merged-pr-left-open', // I7
  'dropped-blocker',
  'blocker-overflow',
  'unknown-journey', // docketship#949, #4779: a `journey:` Done-when item names a feature that is not in the feature map, or its line names no readable ref
  'thread-running',
  'pr-open',
  'parked-question',
  'needs-review',
  'pr-ready-to-merge',
  'not-approved',
  'on-hold',
  'blocked',
  'no-done-when',
  'lint',
  'marker-needs-input', // INBOX-4: a `needs-input` marker (or a legacy draft/proposed one)
  'marker-needs-review', // PICKER-65: a `needs-review` marker, for the review lane
  'marker-blocked', // INBOX-4: a `blocked` marker with a reason
  'marker-blocker-closed', // docketship#129: a `blocked` marker whose named issues are all closed or not found
  'deferred', // INBOX-4: a `deferred` marker whose `until` has not passed
] as const;
const ReasonCodeSchema = z.enum(REASON_CODES);
export type ReasonCode = z.infer<typeof ReasonCodeSchema>;

export const INVARIANT_OF: Partial<Record<ReasonCode, string>> = {
  'no-epic': 'I1',
  'epic-not-labelled': 'I2',
  'epic-nesting': 'I3',
  'closed-epic-open-children': 'I4',
  'stored-ladder-id': 'I5',
  'blocked-by-cycle': 'I6',
  'merged-pr-left-open': 'I7',
};

const ReasonSchema = z.object({
  code: ReasonCodeSchema,
  /** Invariant id (`I1` to `I7`) when the reason is an invariant failure. */
  invariant: z.string().optional(),
  text: z.string(),
  /** Issue numbers the reason names (blockers, the unlabelled epic, the other holder of an id). */
  refs: z.array(z.number()).optional(),
});
export type Reason = z.infer<typeof ReasonSchema>;

const StateSchema = z.enum(['OPEN', 'CLOSED']);
const StateReasonSchema = z.enum(['COMPLETED', 'NOT_PLANNED', 'DUPLICATE', 'REOPENED']).nullable();

export const BlockerSchema = z.object({
  number: z.number(),
  state: StateSchema,
  stateReason: StateReasonSchema.optional(),
  repository: z.object({ nameWithOwner: z.string() }).nullable().optional(),
});

/** One issue as GRAPH_QUERY returns it. */
const RawIssueSchema = z.object({
  number: z.number(),
  title: z.string(),
  state: StateSchema,
  stateReason: StateReasonSchema.optional(),
  body: z.string().nullable(),
  url: z.string(),
  updatedAt: z.string(),
  /** GRAPH-3: the issue's creation time; optional so recorded fixtures without it still parse. */
  createdAt: z.string().optional(),
  /** INBOX-9: when the issue closed; optional so recorded fixtures without it still parse. */
  closedAt: z.string().nullish(),
  labels: z.object({ nodes: z.array(z.object({ name: z.string(), color: z.string().optional() })) }),
  /** TEAM-2 (#43): optional so recorded fixtures without it still parse. */
  assignees: z.object({ nodes: z.array(z.object({ login: z.string() })) }).optional(),
  /** docketship#3025: the issue's author; null for a deleted account. Optional so recorded fixtures without it still parse. */
  author: z.object({ login: z.string(), __typename: z.string() }).nullish(),
  /** docketship#3289: GitHub's `authorAssociation` of the issue's author (OWNER, MEMBER, COLLABORATOR, CONTRIBUTOR, NONE, ...). Optional so recorded fixtures without it still parse. */
  authorAssociation: z.string().nullish(),
  /** docketship#3289: the newest label events on the issue; the newest one for `approved` names who added it. Optional so recorded fixtures without it still parse. */
  timelineItems: z.object({
    nodes: z.array(z.object({
      createdAt: z.string().optional(),
      label: z.object({ name: z.string() }).nullish(),
      actor: z.object({ login: z.string(), __typename: z.string() }).nullish(),
    }).nullable()),
  }).optional(),
  parent: z
    .object({
      number: z.number(),
      state: StateSchema,
      labels: z.object({ nodes: z.array(z.object({ name: z.string() })) }),
      /** docketship#5065: absent in a read recorded before the query asked for it. */
      repository: z.object({ nameWithOwner: z.string() }).optional(),
    })
    .nullable(),
  /** docketship#4768: GitHub's `lastEditedAt` and `editor` of the issue body. */
  lastEditedAt: z.string().nullish(),
  editor: z.object({ login: z.string(), __typename: z.string() }).nullable().optional(),
  subIssues: z.object({ nodes: z.array(z.object({ number: z.number(), title: z.string(), state: StateSchema, stateReason: StateReasonSchema.optional(), body: z.string().nullable(), updatedAt: z.string().optional(), repository: z.object({ nameWithOwner: z.string() }).optional(), labels: z.object({ nodes: z.array(z.object({ name: z.string() })) }).optional() })), pageInfo: z.object({ hasNextPage: z.boolean() }) }).optional(),
  blockedBy: z.object({ totalCount: z.number(), nodes: z.array(BlockerSchema) }),
  /** docketship#4829: GitHub's count of the open blockers, one the token cannot read included. */
  issueDependenciesSummary: z.object({ blockedBy: z.number() }).optional(),
  comments: z.object({
    nodes: z.array(z.object({
      body: z.string(),
      createdAt: z.string().optional(),
      lastEditedAt: z.string().nullish(),
      author: z.object({ login: z.string(), __typename: z.string() }).nullable().optional(),
      editor: z.object({ login: z.string(), __typename: z.string() }).nullable().optional(),
      authorAssociation: z.string().nullish(),
    }).nullable()),
  }),
  closedByPullRequestsReferences: z.object({
    nodes: z.array(z.object({ number: z.number(), state: z.enum(['OPEN', 'CLOSED', 'MERGED']), baseRefName: z.string(), body: z.string(), mergedAt: z.string().nullish() })),
  }),
});
export type RawIssue = z.infer<typeof RawIssueSchema>;

const ConnectionSchema = z.object({
  nodes: z.array(RawIssueSchema),
  pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
});

/** One response page. `open` and `closed` are absent once their connection is exhausted. */
export const GraphPageSchema = z.object({
  data: z.object({
    repository: z.object({
      defaultBranchRef: z.object({ name: z.string() }).nullable(),
      open: ConnectionSchema.optional(),
      closed: ConnectionSchema.optional(),
    }),
    rateLimit: z.object({ cost: z.number(), remaining: z.number(), limit: z.number().optional(), resetAt: z.string().optional() }),
  }),
});
export type GraphPage = z.infer<typeof GraphPageSchema>;

/** docketship#129: the `errors` array of a failed batch; only each error's `type` is read. */
export const MarkerRefsErrorsSchema = z.object({ errors: z.array(z.object({ type: z.string().optional() })) });

/** docketship#129: one batched response; each alias `r<k>` is a repository holding the issue or pull request, or null when either is missing. A PR is OPEN, CLOSED or MERGED. */
export const MarkerRefsPageSchema = z.object({
  data: z.object({ rateLimit: z.object({ cost: z.number(), remaining: z.number().optional(), limit: z.number().optional(), resetAt: z.string().optional() }) }).catchall(z.object({ issueOrPullRequest: z.object({ __typename: z.string(), state: z.enum(['OPEN', 'CLOSED', 'MERGED']) }).nullable() }).nullable()),
});

/** docketship#3274: one batched response of named PRs; each alias `r<k>` is a repository holding the pull request, or null when either is missing. */
export const RunPrsPageSchema = z.object({
  data: z.object({ rateLimit: z.object({ cost: z.number(), remaining: z.number().optional(), limit: z.number().optional(), resetAt: z.string().optional() }) }).catchall(z.object({ pullRequest: z.object({ state: z.enum(['OPEN', 'CLOSED', 'MERGED']), baseRefName: z.string() }).nullable() }).nullable()),
});

/** docketship#908: one batched response of full comment pages, each issue under its alias `c<k>`; a null alias is an issue that no longer resolves. */
export const CommentsPageSchema = z.object({
  data: z.object({ rateLimit: z.object({ cost: z.number(), remaining: z.number().optional(), limit: z.number().optional(), resetAt: z.string().optional() }) }).catchall(
    z
      .object({ issue: z.object({ comments: z.object({ nodes: z.array(z.object({ body: z.string() }).nullable()), pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }) }) }).nullable() })
      .nullable(),
  ),
});

/** An issue after parsing: labels flattened, blockers normalised. */
export interface GraphIssue {
  number: number;
  title: string;
  state: 'OPEN' | 'CLOSED';
  stateReason: string | null;
  body: string;
  url: string;
  updatedAt: string;
  /** GRAPH-3: the issue's creation time, as GitHub reports it; absent when the source carried none. */
  createdAt?: string;
  /** INBOX-9: when the issue closed, as GitHub reports it; absent when the source carried none. */
  closedAt?: string;
  labels: string[];
  /** TEAM-2 (#43): logins assigned to the issue; absent when the source carried none. */
  assignees?: string[];
  /** docketship#3025: who filed the issue; `isBot` is true for any account GitHub does not type `User`. Absent when the source carried none. */
  author?: { login: string | null; isBot: boolean; association?: string | null };
  /** docketship#4768: the newest edit of the body; absent when it was never edited or the read carried none. A null editor is a deleted account. */
  bodyEdit?: { at: string; editor: { login: string; isBot: boolean } | null };
  /** docketship#3289: who added the newest `approved` label; null when the read saw label events and none was `approved`. Absent when the read carried no label events. */
  approvedBy?: { login: string | null; isBot: boolean } | null;
  /** docketship#3490: who added the newest `on-hold` label and when; null when the read saw label events and none was `on-hold`. Absent when the read carried no label events. */
  heldBy?: { login: string | null; at: string } | null;
  /** docketship#3494: the author and time of the newest status comment (its last edit, else its creation), which wrote the story's marker. Absent when there is no status comment, or the read carried no stamp for it. */
  markerBy?: { login: string | null; at: string };
  /** The time of the newest brief comment (its last edit, else its creation); absent when there is no brief comment or the read carried no time for it. */
  briefAt?: string;
  /** docketship#3289: the body and comments written by a login whose GitHub association is not OWNER, MEMBER or COLLABORATOR; absent when none or when the read carried no associations. */
  outsideText?: Array<{ login: string | null; association: string | null; kind: 'body' | 'comment'; text: string }>;
  /** GRAPH-3: hex color (no `#`) by label name, for the picker's label chips. Absent or partial when the source carried no colors. */
  labelColors?: Record<string, string>;
  /** The parent issue in this repo; null for an issue with no GitHub parent, or one whose parent is in another repo (docketship#5065). */
  parent: { number: number; state: 'OPEN' | 'CLOSED'; labels: string[] } | null;
  subIssues?: { nodes: Array<{ number: number; title: string; state: 'OPEN' | 'CLOSED'; stateReason?: string | null; body: string; labels: string[]; repo?: string; updatedAt?: string }>; hasNextPage: boolean };
  /** docketship#4829: `unlisted` counts the open blockers GitHub's summary holds and `nodes` leaves out; absent when the read carried no summary. */
  blockedBy: { total: number; nodes: z.infer<typeof BlockerSchema>[]; unlisted?: number };
  comments: string[];
  /** Newest three comment authors; absent for a graph read before actors were selected. */
  recentComments?: Array<{ login: string | null; createdAt: string; isBot: boolean }>;
  prs: { number: number; state: 'OPEN' | 'CLOSED' | 'MERGED'; baseRefName: string; body: string; mergedAt?: string }[];
}

/** docketship#3274: the state of a PR a Run step names, and the branch it targets. */
export interface HeldRunPr {
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  baseRefName: string;
}

export interface Graph {
  repo: string;
  defaultBranch: string | null;
  issues: GraphIssue[];
  /** docketship#129: state of the issues a `blocked` marker names that `issues` cannot answer, keyed `owner/repo#N` (lowercase). `null` = not found. */
  markerRefs?: Record<string, 'OPEN' | 'CLOSED' | null>;
  /** docketship#3274: state and base of the PRs an open story's newest after-merge Run step names that the story's own closing list does not hold, keyed `owner/repo#N` (lowercase, the step's repo). `null` = not found. */
  runPrs?: Record<string, HeldRunPr | null>;
}

/** Local facts that are never stored on GitHub (claude-conductor (retired) issue-graph.md "Overlay"). Each only adds a reason or moves an issue to `running`. */
export interface Overlay {
  /** Issue numbers a live T3 thread is bound to. */
  threads?: ReadonlySet<number>;
  /** `stories --lint` hits by issue number. */
  lint?: ReadonlyMap<number, readonly string[]>;
  /** Issue numbers whose open PR is green and waiting for merge approval. */
  mergeReady?: ReadonlySet<number>;
  /** docketship#949: the feature names of the feature map. Unset, no `journey:` item is checked against it. */
  knownFeatures?: ReadonlySet<string>;
}

export interface Policy {
  /** The repo's registry entry resolves `risk: low`, which approves every story. */
  repoRiskLow: boolean;
}

export interface ClassifyOptions {
  /** Epic issue number -> prefix, from `docs/goals` on develop (`readDevelopEpicPrefixes`). */
  known?: ReadonlyMap<number, string> | undefined;
  /** INBOX-4: the clock for a `deferred` marker's `until`. Default: the current time. */
  now?: Date | undefined;
  /** docketship#270: classify only this issue number (docketship#3379: or these numbers). The graph is still read whole, for ancestors, blockers and cycles. */
  only?: number | ReadonlySet<number> | undefined;
}

export type Kind = 'epic' | 'story' | 'task';

export interface Classified {
  number: number;
  title: string;
  state: 'OPEN' | 'CLOSED';
  kind: Kind;
  lane: Lane;
  reasons: Reason[];
  /** Nearest ancestor labelled `epic` (itself when it is one); null when none. */
  epic: number | null;
  /** `<epic prefix>-<number>` for a story or task, the prefix for an epic, null with no epic. Never read from a title (GRAPH-8). */
  ladderId: string | null;
  /** PICKER-35: the issue's unaccepted `owner:`-tagged Done-when items, only once a PR has merged into the default branch and left the issue open (`classify.ts`'s `mergedPr`). `[]` with no merged PR, or once every item carries its accepted marker. */
  reviewItems: ReviewItem[];
  /** PICKER-35: the last markdown image URL in that merged PR's body, `null` with no merged PR or no image. */
  reviewScreenshotUrl: string | null;
}

/** #312: one `issueOrPullRequest(number)` response. A pull request carries only its `__typename`; a missing number is `null`. */
export const IssueReadPageSchema = z.object({
  data: z.object({
    repository: z.object({ issueOrPullRequest: z.union([RawIssueSchema.extend({ __typename: z.literal('Issue') }), z.object({ __typename: z.literal('PullRequest') })]).nullable() }).nullable(),
    rateLimit: z.object({ cost: z.number(), remaining: z.number(), limit: z.number().optional(), resetAt: z.string().optional() }),
  }),
});
