// INBOX-4 (reqts/story-states.md): the one function that decides a story's state. Every producer path
// (classifier rows, the legacy GitHub ladder, the local ladder, the marker parser) calls it; none re-derives the mapping.

import { deferredEnd } from '../../../packages/core/src/story-rows.js';
import { STALE_FROM_STATES, type OptionStatus, type RowStatus, type StaleFrom } from './option-status.js';

/** Marker statuses written before INBOX-4. They still parse and map to a current state. */
export const LEGACY_MARKER_STATUSES = ['draft', 'needs-review', 'proposed'] as const;

export interface MarkerState {
  status: OptionStatus;
  reason: string | null;
  /** `YYYY-MM-DD`, set only on `deferred`. */
  until: string | null;
  /** INBOX-5: when the marker was last confirmed (ISO); absent when the marker carries none. */
  confirmedAt?: string;
}

/** A parsed marker status from the current or the legacy vocabulary, mapped onto a current state. */
export function markerStateOf(status: string, reason: string | null, until: string | null): MarkerState | null {
  switch (status) {
    case 'needs-input':
    case 'ready':
    case 'blocked':
    case 'deferred':
    case 'active':
    case 'done':
    case 'dropped':
      return { status, reason, until };
    case 'needs-review':
      return { status: 'needs-input', reason: reason ?? 'needs review', until: null };
    case 'draft':
      return { status: 'needs-input', reason: reason ?? 'draft', until: null };
    case 'proposed':
      return { status: 'needs-input', reason: reason ?? 'approve?', until: null };
    default:
      return null;
  }
}

export interface StoryStateInput {
  now: Date;
  /** The issue is CLOSED. */
  closed?: boolean;
  /** The ladder token (`proposed`, `done`, `dropped`, ...), when a ladder line exists. */
  token?: string | null;
  /** The ladder token is `proposed` and the repo's `story_default` is `proposed`: the story waits for approval. */
  unapproved?: boolean;
  marker?: MarkerState | null;
  /** The story has no `## Done when`. */
  draft?: boolean;
  /** `stories --lint` lines; the first is the reason. */
  lint?: readonly string[];
  /** `## Questions for James` / `needs:` / `## Parked` entries; the first is the reason. */
  questions?: readonly string[];
  /** Open `blocked_by` targets, already formatted (`#4`, `S39-1`). */
  openBlockers?: readonly string[];
  /** A lane condition the classifier decided (`on-hold`, a Fix finding): the story is blocked for this reason. */
  holdReason?: string | null;
  /** A lane condition the classifier decided (a PR waiting on review): the story needs the owner for this reason. */
  reviewReason?: string | null;
  /** A live thread or an open PR is on the story. A marker `active` alone does not set it (ALIVE-3). */
  active?: boolean;
  /** INBOX-5: the issue's creation time (ISO), the clock when the marker has no `confirmedAt`. */
  createdAt?: string | null;
  /** INBOX-5: the repo's `stale_after` in ms. Absent means the caller does not ask for `stale`. */
  staleAfterMs?: number;
}

export interface StoryState {
  state: RowStatus;
  reason: string | null;
  /** INBOX-5: set when `state` is `stale`: the state the story would read without the clock. */
  staleFrom?: StaleFrom;
  /** LIVE-1 (#31): epoch ms when a `deferred` state ends. */
  expiresAt?: number;
}

/** The reason a story reads when its marker says `active` and nothing live is on it. */
const STOPPED_REASON = 'stopped: no live thread';

const DONE_TOKENS: ReadonlySet<string> = new Set(['done', 'merged', 'closed', 'complete', 'completed', 'shipped', 'built']);

/**
 * INBOX-5: `ready`, `needs-input` and `blocked` read `stale` once `now - (confirmedAt ?? createdAt)` passes `staleAfterMs`.
 * docketship#205: a row that has not gone stale yet carries the first instant it will (1 ms past the limit) as `expiresAt`.
 */
function staleIfOld(decided: StoryState & { state: OptionStatus }, input: StoryStateInput): StoryState {
  const { state } = decided;
  const staleFrom = STALE_FROM_STATES.find((from) => from === state);
  if (input.staleAfterMs === undefined || staleFrom === undefined) return decided;
  const clock = Date.parse(input.marker?.confirmedAt ?? input.createdAt ?? '');
  if (Number.isNaN(clock)) return decided;
  if (input.now.getTime() - clock <= input.staleAfterMs) return { ...decided, expiresAt: clock + input.staleAfterMs + 1 };
  return { state: 'stale', reason: decided.reason, staleFrom };
}

export function storyState(input: StoryStateInput): StoryState {
  return staleIfOld(decideState(input), input);
}

function decideState(input: StoryStateInput): StoryState & { state: OptionStatus } {
  const { marker, now } = input;
  // 1
  if ((input.token != null && DONE_TOKENS.has(input.token)) || marker?.status === 'done') return { state: 'done', reason: null };
  // INBOX-5: a duplicate closes its issue and writes a dropped marker, so a closed issue with a dropped marker or token reads dropped.
  if (input.token === 'dropped' || marker?.status === 'dropped') return { state: 'dropped', reason: null };
  if (input.closed === true) return { state: 'done', reason: null };
  // 2: a past `until` falls through as if the marker were absent
  const deferUntil = marker?.status === 'deferred' ? marker.until : null;
  if (deferUntil !== null && now.getTime() < deferredEnd(deferUntil)) return { state: 'deferred', reason: `until ${deferUntil}`, expiresAt: deferredEnd(deferUntil) };
  // 3
  if (marker?.status === 'needs-input') return { state: 'needs-input', reason: marker.reason };
  if (input.reviewReason != null) return { state: 'needs-input', reason: input.reviewReason };
  // 4
  if (marker?.status === 'blocked' && marker.reason !== null) return { state: 'blocked', reason: marker.reason };
  if (input.holdReason != null) return { state: 'blocked', reason: input.holdReason };
  // 5
  const open = input.openBlockers ?? [];
  if (open.length > 0) return { state: 'blocked', reason: `after ${open.join(', ')}` };
  // 6
  if (input.unapproved === true) return { state: 'needs-input', reason: 'approve?' };
  // 7
  const lint = input.lint ?? [];
  if (lint.length > 0) return { state: 'needs-input', reason: lint[0] ?? null };
  if (input.draft === true) return { state: 'needs-input', reason: 'no ## Done when section' };
  // 8
  const questions = input.questions ?? [];
  if (questions.length > 0) return { state: 'needs-input', reason: questions[0] ?? null };
  // 9: ALIVE-3 (#216): a marker `active` with no live thread or open PR behind it is a stopped story, not a running one.
  if (input.active === true) return { state: 'active', reason: null };
  if (marker?.status === 'active') return { state: 'needs-input', reason: STOPPED_REASON };
  // 10
  return { state: 'ready', reason: null };
}
