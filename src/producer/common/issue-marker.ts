// The GitHub issue body is the record of a story's process status. A hidden HTML comment
// carries a status GitHub's own open/closed state cannot: <!-- conductor: {"status":"...","reason":"..."} -->
// #897: that body marker is the legacy home. The bridge and the CLIs now write the status to one bridge-owned comment (status-comment.ts); this parser still reads a body marker as the fallback.

import { STATUSES, type OptionStatus } from './option-status.js';
import { isCalendarDate } from '../../../packages/core/src/story-rows.js';
import { LEGACY_MARKER_STATUSES, markerStateOf } from './story-state.js';
import { errorMessage } from '../../util/errors.js'

export type ParsedMarker =
  | { kind: 'missing' }
  | { kind: 'valid'; status: OptionStatus; reason: string | null; until: string | null; rawStatus: string; confirmedAt?: string; refs?: string[]; thread?: string }
  | { kind: 'invalid'; problem: string };

const ISSUE_MARKER_RE = /<!--\s*conductor:\s*([\s\S]*?)\s*-->/;
const FENCED_CODE_RE = /^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\1[`~]*[ \t]*$|(?![\s\S]))/gm;
const INLINE_CODE_RE = /(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g;

const blank = (text: string): string => text.replace(/[^\n]/g, ' ');

/** `body` with fenced and inline code replaced by spaces, so offsets still index the original. */
function maskCode(body: string): string {
  return body.replace(FENCED_CODE_RE, blank).replace(INLINE_CODE_RE, blank);
}

interface MarkerMatch {
  index: number;
  length: number;
  json: string;
}

/** The first marker comment in `body` that is not inside fenced or inline code. */
function findIssueMarker(body: string): MarkerMatch | null {
  const match = ISSUE_MARKER_RE.exec(maskCode(body));
  if (match === null) return null;
  const inner = ISSUE_MARKER_RE.exec(body.slice(match.index, match.index + match[0].length));
  return { index: match.index, length: match[0].length, json: inner?.[1] ?? '' };
}

const FULL_REF_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+$/;
const BARE_REF_RE = /^#\d+$/;

/**
 * `owner/repo#N` for a `--ref` value: a bare `#N` names `ownRepo`. Null when the text is neither shape.
 * The written case of the owner and repo is kept; callers compare refs lowercased.
 */
export function normalizeMarkerRef(text: string, ownRepo: string): string | null {
  if (FULL_REF_RE.test(text)) return text;
  if (BARE_REF_RE.test(text)) return `${ownRepo}${text}`;
  return null;
}

/** `refs` without a repeat (compared lowercased), in first-seen order. */
export function dedupeMarkerRefs(refs: readonly string[]): string[] {
  const seen = new Set<string>();
  return refs.filter((ref) => {
    const key = ref.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

const UNTIL_RE = /^\d{4}-\d{2}-\d{2}$/;
// INBOX-5: an ISO time with a `Z` or a `±hh:mm` offset. A zoneless time would read in the bridge's local zone, so it counts as absent.
const CONFIRMED_AT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * The marker in an issue body: its status, reason, `until` and blocked `refs`, `missing` when absent, `invalid` (with the reason) when the JSON or the status is unusable.
 * INBOX-4: the legacy `draft`, `needs-review` and `proposed` statuses still parse; `markerStateOf` maps them to `needs-input`.
 */
export function parseIssueMarker(body: string): ParsedMarker {
  const match = findIssueMarker(body);
  if (match === null) return { kind: 'missing' };
  return parseMarkerJson(match.json);
}

/** The marker JSON's status, reason, `until`, `confirmedAt` and `refs`: `invalid` (with the reason) when the JSON or the status is unusable. Shared by the body marker and the status comment. */
export function parseMarkerJson(text: string): ParsedMarker {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (err) {
    return { kind: 'invalid', problem: `marker is not valid JSON: ${errorMessage(err)}` };
  }
  if (typeof json !== 'object' || json === null || Array.isArray(json)) {
    return { kind: 'invalid', problem: 'marker is not a JSON object' };
  }
  const status: unknown = 'status' in json ? json.status : undefined;
  const reason: unknown = 'reason' in json ? json.reason : undefined;
  const until: unknown = 'until' in json ? json.until : undefined;
  const confirmedAt: unknown = 'confirmedAt' in json ? json.confirmedAt : undefined;
  const refsRaw: unknown = 'refs' in json ? json.refs : undefined;
  // docketship#5384: the id of the T3 thread that wrote an `active` marker; absent on a marker written outside a thread.
  const threadRaw: unknown = 'thread' in json ? json.thread : undefined;
  if (status === 'deferred' && !(typeof until === 'string' && isCalendarDate(until))) {
    return { kind: 'invalid', problem: `deferred marker needs an until of YYYY-MM-DD naming a real date, got ${JSON.stringify(until)}` };
  }
  const state =
    typeof status === 'string'
      ? markerStateOf(
          status,
          typeof reason === 'string' && reason.trim() !== '' ? reason.trim() : null,
          typeof until === 'string' && UNTIL_RE.test(until) ? until : null,
        )
      : null;
  if (state === null) {
    return { kind: 'invalid', problem: `marker status ${JSON.stringify(status)} is not one of ${[...STATUSES, ...LEGACY_MARKER_STATUSES].join(', ')}` };
  }
  // PICKER-65: `state.status` is already INBOX-4's collapsed value (needs-review -> needs-input);
  // `rawStatus` keeps the as-written string so a caller can still tell a needs-review marker apart
  // from a plain needs-input one, without widening the collapsed OptionStatus model itself.
  // INBOX-5: an unparseable confirmedAt counts as absent, so the clock falls back to the issue's createdAt.
  const confirmed = typeof confirmedAt === 'string' && CONFIRMED_AT_RE.test(confirmedAt) && !Number.isNaN(Date.parse(confirmedAt)) ? confirmedAt : null;
  // docketship#313: explicit blocker refs. Only full `owner/repo#N` strings count; anything else in the array is ignored, and no usable ref reads as no `refs` at all.
  const refs = Array.isArray(refsRaw) ? dedupeMarkerRefs(refsRaw.filter((r): r is string => typeof r === 'string' && FULL_REF_RE.test(r))) : [];
  return { kind: 'valid', ...state, rawStatus: status as string, ...(confirmed === null ? {} : { confirmedAt: confirmed }), ...(refs.length === 0 ? {} : { refs }), ...(typeof threadRaw === 'string' && threadRaw.trim() !== '' ? { thread: threadRaw.trim() } : {}) };
}
