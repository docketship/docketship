// LIVE-220 (#220): reqts/live-2-etag-polling.md. The zod schemas of the records the bridge holds for each repo (the open PRs, their checks and
// the issue graph), which the picker mirror adapter (src/github-mirror/adapters/picker.ts) validates a held record against.
import { z } from 'zod';
import { BlockerSchema } from '../issue-graph/schema.js';
import { REVIEW_DECISIONS } from '../../core/model.js';

export const CheckSchema = z.enum(['success', 'failure', 'pending', 'none']);

export const OpenPrSchema = z.object({
  number: z.number(),
  title: z.string(),
  url: z.string(),
  isDraft: z.boolean(),
  mergeable: z.enum(['MERGEABLE', 'CONFLICTING', 'UNKNOWN']),
  mergeableProbedSha: z.string().optional(),
  baseRef: z.string(),
  headRef: z.string(),
  headSha: z.string(),
  labels: z.array(z.string()),
  closingIssues: z.array(z.number()),
  checks: CheckSchema,
  createdAt: z.string(),
  body: z.string(),
  reviewDecision: z.enum(REVIEW_DECISIONS).nullable(),
  files: z.array(z.string()),
  filesTruncated: z.boolean(),
  fileStats: z.array(z.object({ path: z.string(), additions: z.number(), deletions: z.number() })).optional(),
  releasePrs: z.array(z.string()).optional(),
  author: z.string().nullable().optional(),
  authorIsBot: z.boolean().optional(),
  bodyEdit: z.object({ at: z.string(), editor: z.object({ login: z.string(), isBot: z.boolean() }).nullable() }).optional(),
  requestedReviewers: z.array(z.string()).optional(),
  reviewRequestedAt: z.string().optional(),
  lastPushAt: z.string().optional(),
  comments: z.array(z.string()).optional(),
  humanCommits: z.number().int().nonnegative().optional(),
  humanCommitsSha: z.string().optional(),
  failingCheckContexts: z.array(z.object({ name: z.string(), conclusion: z.string().nullable(), state: z.string().nullable() })).optional(),
  checkContexts: z.array(z.object({ name: z.string(), conclusion: z.string().nullable(), state: z.string().nullable() })).optional(),
  checksRunning: z.literal(true).optional(),
  pendingStatus: z.object({ name: z.string(), since: z.string(), description: z.string().optional() }).optional(),
  checksAt: z.string().optional(),
  inMergeQueue: z.literal(true).optional(),
});

const StateSchema = z.enum(['OPEN', 'CLOSED']);
const PrStateSchema = z.enum(['OPEN', 'CLOSED', 'MERGED']);

export const GraphIssueSchema = z.object({
  number: z.number(),
  title: z.string(),
  state: StateSchema,
  stateReason: z.string().nullable(),
  body: z.string(),
  url: z.string(),
  updatedAt: z.string(),
  createdAt: z.string().optional(),
  closedAt: z.string().optional(),
  labels: z.array(z.string()),
  author: z.object({ login: z.string().nullable(), isBot: z.boolean(), association: z.string().nullable().optional() }).optional(),
  /** docketship#4768: the newest edit of the body. */
  bodyEdit: z.object({ at: z.string(), editor: z.object({ login: z.string(), isBot: z.boolean() }).nullable() }).optional(),
  /** docketship#3289: who added the newest `approved` label, and the text outside logins wrote; both ride with the held issue. */
  approvedBy: z.object({ login: z.string().nullable(), isBot: z.boolean() }).nullable().optional(),
  /** docketship#3490: who added the newest `on-hold` label and when. */
  heldBy: z.object({ login: z.string().nullable(), at: z.string() }).nullable().optional(),
  /** docketship#3494: the author and time of the status comment that wrote the marker. */
  markerBy: z.object({ login: z.string().nullable(), at: z.string() }).optional(),
  /** The time of the newest brief comment. */
  briefAt: z.string().optional(),
  outsideText: z.array(z.object({ login: z.string().nullable(), association: z.string().nullable(), kind: z.enum(['body', 'comment']), text: z.string() })).optional(),
  labelColors: z.record(z.string(), z.string()).optional(),
  parent: z.object({ number: z.number(), state: StateSchema, labels: z.array(z.string()) }).nullable(),
  subIssues: z.object({ nodes: z.array(z.object({ number: z.number(), title: z.string(), state: StateSchema, stateReason: z.string().nullable().optional(), body: z.string(), labels: z.array(z.string()), repo: z.string().optional(), updatedAt: z.string().optional() })), hasNextPage: z.boolean() }).optional(),
  blockedBy: z.object({ total: z.number(), nodes: z.array(BlockerSchema), unlisted: z.number().optional() }),
  comments: z.array(z.string()),
  recentComments: z.array(z.object({
    login: z.string().nullable(),
    createdAt: z.string(),
    isBot: z.boolean(),
  })).optional(),
  prs: z.array(z.object({ number: z.number(), state: PrStateSchema, baseRefName: z.string(), body: z.string(), mergedAt: z.string().optional() })),
});
