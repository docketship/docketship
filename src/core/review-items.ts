// New (PICKER-35, claude-conductor (retired) picker-page-design.md): a merged PR does not retire the James:-tagged
// Done-when items a story's issue body still carries. `ownerDoneWhenItems` is the shared,
// tested extraction for those items, ported out of `storyDraftingProblems`'s own James:-tag-
// and-path-citation logic (src/producer/common/issue-body.ts), which now calls this instead of
// repeating it. `reviewItemKey`/`isReviewItemAccepted`/`upsertAcceptedMarker` track which items
// The owner has already accepted, each as its own marker line (issue-marker-write.ts's
// `upsertMarker` replaces one shared slot; this is additive, one line per item key).

import { createHash } from 'node:crypto';
import type { ReviewItem } from './model.js';
import { DONE_WHEN_TAG_WORDS, isOwnerTag } from './done-when-tag.js';
import { ownerName } from './owner.js'

/** #4337: a review item plus `legacyText`, the text an older bridge keyed it by (the tag to the next tagged item or the end of the body). Set only when it differs from `text`. */
interface KeyedReviewItem extends ReviewItem {
  legacyText?: string;
}

const BACKTICK_SPAN_RE = /`([^`\n]+)`/g;
const DONE_WHEN_TAG_RE = new RegExp(`^(${DONE_WHEN_TAG_WORDS}):`);
/** What may precede an item's tag on its own line: indent, a list marker and a checkbox. */
const LINE_ITEM_LEAD_RE = /^\s*(?:[-*+]\s+)?(?:\[[ xX]\]\s+)?$/;
const URL_RE = /https?:\/\/\S+/;
/** #4337: a line that opens a section ends the review item before it. `normalizeIssueBody` rewrites a `## Won't` heading to a `Won't:` line, so that line ends one too. */
const ITEM_END_LINE_RE = /^(?:#{1,2}[ \t]|Won['’]t:[ \t]*$)/m;

const DONE_WHEN_LINE_RE = /^Done when:[ \t\r]*$/gm;

/**
 * #4633: where the text of a description's Done when clause starts (the index just past its `Done when:`), or -1 with no "Done when:".
 * The clause opens at the LAST line that is only `Done when:`, which is what `normalizeIssueBody` writes for a `## Done when` heading; a
 * later section can mention the phrase in a bullet without moving the start. With no such line (a one-line story description, "...
 * Done when: ..."), it is the LAST "Done when:" anywhere, so a description that quotes the phrase before its real trailing clause still
 * reads the trailing clause.
 */
function doneWhenTailStart(description: string): number {
  let lineStart = -1;
  for (const m of description.matchAll(DONE_WHEN_LINE_RE)) lineStart = m.index! + 'Done when:'.length;
  if (lineStart !== -1) return lineStart;
  const idx = description.lastIndexOf('Done when:');
  return idx === -1 ? -1 : idx + 'Done when:'.length;
}

/**
 * Every `owner:`- or `James:`-tagged Done-when item in `description` (a story line's free text, or an issue
 * body already run through `normalizeIssueBody`), in Done-when order. Reads only the text after
 * the clause that `doneWhenTailStart` finds; `[]` with no "Done when:" at
 * all, or when every tagged span is `test:`/`cmd:`.
 */
export function ownerDoneWhenItems(description: string): KeyedReviewItem[] {
  const start = doneWhenTailStart(description);
  if (start === -1) return [];
  const doneWhenTail = description.slice(start);
  const allSpans: Array<{ start: number; end: number; tag: string; opensLine: boolean }> = [];
  for (const m of doneWhenTail.matchAll(BACKTICK_SPAN_RE)) {
    const tagMatch = DONE_WHEN_TAG_RE.exec(m[1]!);
    if (!tagMatch) continue;
    const lineStart = doneWhenTail.lastIndexOf('\n', m.index! - 1) + 1;
    allSpans.push({ start: m.index!, end: m.index! + m[0].length, tag: tagMatch[1]!, opensLine: lineStart > 0 && LINE_ITEM_LEAD_RE.test(doneWhenTail.slice(lineStart, m.index!)) });
  }
  // docketship#3837: a bulleted Done-when tags an item only with the span that opens its line; a tag word later in the line
  // ("whose `owner:` item is not") is prose. The one-line form, with no tag opening a line, keeps reading every tag span.
  const tagSpans = allSpans.some((span) => span.opensLine) ? allSpans.filter((span) => span.opensLine) : allSpans;
  const items: KeyedReviewItem[] = [];
  for (let i = 0; i < tagSpans.length; i++) {
    const span = tagSpans[i]!;
    if (!isOwnerTag(span.tag)) continue;
    const stop = i + 1 < tagSpans.length ? tagSpans[i + 1]!.start : doneWhenTail.length;
    const legacy = doneWhenTail.slice(span.start, stop);
    const heading = ITEM_END_LINE_RE.exec(legacy.slice(span.end - span.start));
    const item = heading ? legacy.slice(0, span.end - span.start + heading.index) : legacy;
    const text = item.slice(span.end - span.start).trim();
    const legacyText = legacy.slice(span.end - span.start).trim();
    const pathSpan = [...item.matchAll(BACKTICK_SPAN_RE)].find((s) => s[1]!.includes('/'));
    const urlMatch = URL_RE.exec(item);
    const referencePath = pathSpan ? pathSpan[1]! : urlMatch ? urlMatch[0].replace(/[).,]+$/, '') : null;
    items.push(legacyText === text ? { text, referencePath } : { text, referencePath, legacyText });
  }
  return items;
}

/** A short, stable id for a review item's `text` (the first 12 hex characters of its sha1), used
 * as the accepted marker's key below. */
export function reviewItemKey(text: string): string {
  return createHash('sha1').update(text).digest('hex').slice(0, 12);
}

function acceptedMarkerLine(key: string): string {
  return `<!-- conductor-review-item:${key} accepted -->`;
}

const MARKER_LINE_RE = /^<!-- conductor-review-item:([0-9a-f]{12}) accepted -->$/;

/**
 * `body` with every accepted-marker line removed. A marker `upsertAcceptedMarker` appended after the
 * last item (or inside the last section) would otherwise read as part of an item's `legacyText`;
 * `classify.ts` calls this before `ownerDoneWhenItems` so an accepted item's own marker never
 * changes what `isReviewItemAccepted` looks up for it.
 */
export function stripAcceptedMarkerLines(body: string): string {
  return body
    .split(/\r\n|\r|\n/)
    .filter((line) => !MARKER_LINE_RE.test(line.trim()))
    .join('\n');
}

/**
 * #903: the issue comment that records `text` accepted. It carries the same marker line a body once held, so `isReviewItemAccepted` reads
 * both. A comment is the record because a whole-body PATCH erases a human edit that lands between its read and its write.
 */
export function acceptedItemComment(text: string): string {
  return `${ownerName()} accepted this review item: ${text}\n\n${acceptedMarkerLine(reviewItemKey(text))}`;
}

/**
 * True when `comments` (the issue's comment bodies) or `body` (a marker line an older bridge wrote into it) carries an accepted marker for
 * the item, keyed by `reviewItemKey` of its text or, for a marker an older bridge wrote, of its `legacyText`.
 */
export function isReviewItemAccepted(body: string, item: string | Pick<KeyedReviewItem, 'text' | 'legacyText'>, comments: readonly string[] = []): boolean {
  const { text, legacyText } = typeof item === 'string' ? { text: item, legacyText: undefined } : item;
  // #4337: a marker written before a review item stopped at its heading carries the key of the text that ran to the end of the body.
  const lines = [acceptedMarkerLine(reviewItemKey(text)), ...(legacyText === undefined ? [] : [acceptedMarkerLine(reviewItemKey(legacyText))])];
  return lines.some((line) => body.includes(line) || comments.some((comment) => comment.includes(line)));
}

/** The keys of the marker lines an older bridge wrote into `body`. */
export function bodyMarkerKeys(body: string): string[] {
  return body.split(/\r\n|\r|\n/).flatMap((line) => MARKER_LINE_RE.exec(line.trim())?.[1] ?? []);
}

/** The comment `acceptedItemComment` writes: the text it quotes, then the marker that keys it. */
const ACCEPT_COMMENT_RE = /^[^\n]*? accepted this review item: ([\s\S]*?)\n\n<!-- conductor-review-item:([0-9a-f]{12}) accepted -->\s*$/;

/** docketship#4451: the item text read today from each accept comment whose marker keys exactly the text it quotes. A whole tail is cut at its first heading, as `ownerDoneWhenItems` cuts an item. */
function quotedItemTexts(comments: readonly string[]): Set<string> {
  return new Set(
    comments.flatMap((comment) => {
      const match = ACCEPT_COMMENT_RE.exec(comment.replace(/\r\n/g, '\n'));
      if (match === null || reviewItemKey(match[1]!) !== match[2]) return [];
      const heading = ITEM_END_LINE_RE.exec(match[1]!);
      return [(heading ? match[1]!.slice(0, heading.index) : match[1]!).trim()];
    }),
  );
}

/**
 * docketship#4451: the texts of the `items` accepted only under an old key, so a new-key accept comment must be posted before a body write keeps or loses them. No marker keys the item's current
 * text, and either a marker keys its `legacyText`, or an accept comment quotes a whole tail that begins with this item (an earlier fold or edit changed the tail since).
 */
export function oldKeyAcceptedItems(items: readonly KeyedReviewItem[], body: string, comments: readonly string[]): string[] {
  const quoted = quotedItemTexts(comments);
  const old = items.filter((item) => !isReviewItemAccepted(body, item.text, comments) && (isReviewItemAccepted(body, item, comments) || quoted.has(item.text)));
  return [...new Set(old.map((item) => item.text))];
}
