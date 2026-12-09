// Moved from lib/picker/options.ts (PICKOWN-1) so core/issue-marker.ts does not import lib/.
// lib/issue-graph/schema.ts builds its zod `status` enum from this tuple, so the list has one home.

// INBOX-4 (reqts/story-states.md): a story reads one of these seven states, decided by `storyState`
// (story-state.ts). `needs-input` carries its reason (an approval, a lint line, a question) and rides
// `action: 'answer'`. The old `draft` and `needs-review` collapsed into `needs-input`; `stale` (INBOX-5) is derived from the clock, so it is a row status only (ROW_STATUSES), never a marker value.
export const STATUSES = ['needs-input', 'ready', 'blocked', 'deferred', 'active', 'done', 'dropped'] as const;

export type OptionStatus = (typeof STATUSES)[number];

/** INBOX-5: a row also reads `stale`. `storyState` derives it; `issue-status` rejects it as a marker value. INBOX-9: an epic row also reads `proposed` or `verify`, never a marker value. */
const ROW_STATUSES = [...STATUSES, 'stale', 'proposed', 'verify'] as const;

export type RowStatus = (typeof ROW_STATUSES)[number];

/** INBOX-5: the states a story can go stale from. A stale row keeps the behaviour of its `staleFrom` state. */
export const STALE_FROM_STATES = ['ready', 'needs-input', 'blocked'] as const;

export type StaleFrom = (typeof STALE_FROM_STATES)[number];
