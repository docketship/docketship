// The rules a story issue's body is judged by: the heading form normalised to the inline form, and the drafting lint
// (`storyDraftingProblems`). reqts/story-intake.md names `storyDraftingProblems` as the
// import of the story-intake module.

import { doneWhenEdges } from './done-when-items.js';
import { DONE_WHEN_TAG_WORDS } from './done-when-tag.js';

const PATH_LINE_REF_SUFFIX_RE = /:[\d,-]+$/;
const BACKTICK_SPAN_RE = /`([^`\n]+)`/g;

const splitLines = (text: string): string[] => text.split(/\r\n|\r|\n/);

// #4633: `## Done-when` opens the section too, as it does for `doneWhenEdge` (#3696).
const ISSUE_DONE_WHEN_HEADING_RE = /^#{1,6}\s*Done[ -]when\s*:?\s*$/i;
/** #4633: a line-leading label that `doneWhenTailStart` would read as the start of the clause. */
const DONE_WHEN_LABEL_RE = /^Done when:/;
const ISSUE_WONT_HEADING_RE = /^#{1,6}\s*Won['’]t\s*:?\s*$/i;
const ISSUE_TAG_BULLET_RE = new RegExp(`^\\s*[-*]\\s*(${DONE_WHEN_TAG_WORDS}):\\s*`);
/** #4630: an unticked checkbox line with a bare owner tag, `- [ ] owner: x`; group 1 is the list marker and the box. */
const OPEN_CHECKBOX_OWNER_RE = /^(\s*[-*]\s*\[ \]\s*)(owner|the owner|James):\s*/;

/**
 * Rewrites a story issue's heading form into the inline form `ownerDoneWhenItems` (review-items.ts) reads.
 * A `## Done when` heading becomes `Done when:`, a `## Won't` heading (ASCII or curly
 * apostrophe) becomes `Won't:`, and a line-leading `- test:`/`- cmd:`/`- owner:`/`- James:` bullet gets
 * its tag backticked (`` `test:` ``). Inside the Done when section, an unticked `- [ ] owner:` or
 * `- [ ] James:` line keeps its box and gets the same backticks; a ticked one, and a progress copy in a
 * later section such as `## Handoff`, stay as written. A line-leading `Done when:` that opens no section
 * (a `## Handoff` progress label, `doneWhenEdges`) becomes `Done-when:`, so no reader of the inline form
 * starts the clause there. A body already in the inline form with none of these lines passes through unchanged.
 */
export function normalizeIssueBody(body: string): string {
  const lines: string[] = [];
  const written = splitLines(body);
  const edges = doneWhenEdges(written);
  let inDoneWhen = false;
  for (const [i, line] of written.entries()) {
    const edge = edges[i] ?? null;
    if (edge !== null) inDoneWhen = edge === 'open';
    const stripped = line.trim();
    if (ISSUE_DONE_WHEN_HEADING_RE.test(stripped)) {
      lines.push('Done when:');
      continue;
    }
    if (ISSUE_WONT_HEADING_RE.test(stripped)) {
      lines.push("Won't:");
      continue;
    }
    const unlabelled = edge === null ? line.replace(DONE_WHEN_LABEL_RE, 'Done-when:') : line;
    const boxed = inDoneWhen ? unlabelled.replace(OPEN_CHECKBOX_OWNER_RE, '$1`$2:` ') : unlabelled;
    lines.push(boxed.replace(ISSUE_TAG_BULLET_RE, (_m, tag: string) => `\`${tag}:\` `));
  }
  return lines.join('\n');
}

/**
 * Story #1207: the repo-relative paths a story body cites in backticks (`src/a.ts`, `src/a.ts:12`, `src/dir/`), line
 * references stripped, in first-seen order. Unlike `missingCitedPaths` it checks no checkout, so a caller outside the repo can use it.
 */
export function citedRepoPaths(body: string): string[] {
  const found: string[] = [];
  for (const m of body.matchAll(BACKTICK_SPAN_RE)) {
    const span = m[1]!;
    if (!span.includes('/') || span.includes('://')) continue;
    if (span.startsWith('~') || span.startsWith('/') || /\s/.test(span)) continue;
    const resolved = span.replace(PATH_LINE_REF_SUFFIX_RE, '');
    const filename = resolved.slice(resolved.lastIndexOf('/') + 1);
    if (!(filename.includes('.') || resolved.endsWith('/'))) continue;
    if (!found.includes(resolved)) found.push(resolved);
  }
  return found;
}

