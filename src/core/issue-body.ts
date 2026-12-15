// The rules a story issue's body is judged by: the heading form normalised to the inline form, and the drafting lint
// (`storyDraftingProblems`). reqts/story-intake.md names `storyDraftingProblems` as the
// import of the story-intake module.

import { fenceLines, parseMarkdown, positionOf, walk, type DocumentNode } from '../../packages/markdown/src/index.ts';
import { doneWhenEdges, isDoneWhenTitle } from './done-when-items.js';
import { DONE_WHEN_TAG_WORDS } from './done-when-tag.js';

const PATH_LINE_REF_SUFFIX_RE = /:[\d,-]+$/;

const splitLines = (text: string): string[] => text.split(/\r\n|\r|\n/);

/** #4633: a line-leading label that `doneWhenTailStart` would read as the start of the clause. */
const DONE_WHEN_LABEL_RE = /^Done when:/;
/** The text of a `## Won't` heading, ASCII or curly apostrophe. */
const WONT_TITLE_RE = /^Won['’]t\s*:?\s*$/i;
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
  const doc = parseMarkdown(written.join('\n'));
  const edges = doneWhenEdges(written);
  const fenced = fenceLines(doc);
  const headings = headingKinds(doc, written);
  const bullets = bulletKinds(doc);
  let inDoneWhen = false;
  for (const [i, line] of written.entries()) {
    const edge = edges[i] ?? null;
    if (edge !== null) inDoneWhen = edge === 'open';
    const heading = headings.get(i + 1);
    if (heading === 'done-when') {
      lines.push('Done when:');
      continue;
    }
    if (heading === 'wont') {
      lines.push("Won't:");
      continue;
    }
    if (fenced.has(i + 1)) {
      lines.push(line);
      continue;
    }
    const unlabelled = edge === null ? line.replace(DONE_WHEN_LABEL_RE, 'Done-when:') : line;
    const bullet = bullets.get(i + 1);
    const boxed = inDoneWhen && bullet === 'checkbox' ? unlabelled.replace(OPEN_CHECKBOX_OWNER_RE, '$1`$2:` ') : unlabelled;
    lines.push(bullet === 'item' ? boxed.replace(ISSUE_TAG_BULLET_RE, (_m, tag: string) => `\`${tag}:\` `) : boxed);
  }
  return lines.join('\n');
}

/** Each `#` heading line (1-based) whose text is `Done when` or `Won't`; a setext heading stays as written, since its underline line would otherwise be left behind. */
function headingKinds(doc: DocumentNode, written: readonly string[]): Map<number, 'done-when' | 'wont'> {
  const kinds = new Map<number, 'done-when' | 'wont'>();
  for (const node of walk(doc)) {
    if (node.type !== 'section') continue;
    const line = positionOf(node)?.line;
    if (line === undefined || !(written[line - 1] ?? '').trimStart().startsWith('#')) continue;
    if (isDoneWhenTitle(node.title)) kinds.set(line, 'done-when');
    else if (WONT_TITLE_RE.test(node.title.trim())) kinds.set(line, 'wont');
  }
  return kinds;
}

/** The first source line (1-based) of each list item, as a plain bullet or a checkbox, outside every fence. */
function bulletKinds(doc: DocumentNode): Map<number, 'item' | 'checkbox'> {
  const kinds = new Map<number, 'item' | 'checkbox'>();
  for (const node of walk(doc)) {
    if (node.type !== 'item' && node.type !== 'checkbox') continue;
    const line = positionOf(node)?.line;
    if (line !== undefined) kinds.set(line, node.type);
  }
  return kinds;
}

/**
 * Story #1207: the repo-relative paths a story body cites in backticks (`src/a.ts`, `src/a.ts:12`, `src/dir/`), line
 * references stripped, in first-seen order. Unlike `missingCitedPaths` it checks no checkout, so a caller outside the repo can use it.
 */
export function citedRepoPaths(body: string): string[] {
  const found: string[] = [];
  for (const node of walk(parseMarkdown(body))) {
    if (node.type !== 'code-span') continue;
    const span = node.text;
    if (!span.includes('/') || span.includes('://')) continue;
    if (span.startsWith('~') || span.startsWith('/') || /\s/.test(span)) continue;
    const resolved = span.replace(PATH_LINE_REF_SUFFIX_RE, '');
    const filename = resolved.slice(resolved.lastIndexOf('/') + 1);
    if (!(filename.includes('.') || resolved.endsWith('/'))) continue;
    if (!found.includes(resolved)) found.push(resolved);
  }
  return found;
}

