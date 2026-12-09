// New (PICKER-35): the James:-tagged Done-when items a merged PR leaves behind, and the
// per-item accepted marker that tracks which of them James has already checked off.
import { describe, expect, it } from 'vitest';
import { normalizeIssueBody } from '../../../../src/core/issue-body.js';
import { acceptedItemComment, isReviewItemAccepted, ownerDoneWhenItems, reviewItemKey, stripAcceptedMarkerLines } from '../../../../src/core/review-items.js';

/** Appends an accepted marker for `text` to `body`, as the older bridge did; one line per item key, and a body that already carries this item's marker comes back unchanged. */
function upsertAcceptedMarker(body: string, text: string): string {
  const line = `<!-- conductor-review-item:${reviewItemKey(text)} accepted -->`;
  if (body.includes(line)) return body;
  const eol = body.includes('\r\n') ? '\r\n' : '\n';
  const lead = body === '' || body.endsWith('\n') ? '' : eol;
  return `${body}${lead}${line}${eol}`;
}

describe('ownerDoneWhenItems', () => {
  it('#3294: reads an owner: item and a James: item as the same kind of owner item', () => {
    const owner = "Won't: x. Done when: `test:` it passes. `owner:` looks right in `docs/a.md`";
    const alias = "Won't: x. Done when: `test:` it passes. `James:` looks right in `docs/a.md`";
    expect(ownerDoneWhenItems(owner)).toEqual([{ text: 'looks right in `docs/a.md`', referencePath: 'docs/a.md' }]);
    expect(ownerDoneWhenItems(owner)).toEqual(ownerDoneWhenItems(alias));
  });

  it('is empty with no "Done when:" at all', () => {
    expect(ownerDoneWhenItems('a story with no clause')).toEqual([]);
  });

  it('is empty when every Done-when tag is test:/cmd:', () => {
    const description = "Won't: touch anything else. Done when: `test:` it passes. `cmd:` lint is clean";
    expect(ownerDoneWhenItems(description)).toEqual([]);
  });

  it('#949: ends a James: item at the next journey: item, so the journey ref is not part of James\'s text', () => {
    const description = "Won't: x. Done when: `James:` looks right by eye `journey:` `work-graph/rows`";
    expect(ownerDoneWhenItems(description)).toEqual([{ text: 'looks right by eye', referencePath: null }]);
  });

  it('reads a bare James: item with no path or URL as uncited', () => {
    const description = "Won't: touch anything else. Done when: `test:` it passes. `James:` looks right by eye";
    expect(ownerDoneWhenItems(description)).toEqual([{ text: 'looks right by eye', referencePath: null }]);
  });

  it('reads the backtick path a James: item cites', () => {
    const description = "Won't: touch anything else. Done when: `James:` looks right in `docs/goals/epic-A.md`";
    expect(ownerDoneWhenItems(description)).toEqual([
      { text: 'looks right in `docs/goals/epic-A.md`', referencePath: 'docs/goals/epic-A.md' },
    ]);
  });

  it('reads the URL a James: item cites', () => {
    const description = "Won't: touch anything else. Done when: `James:` looks right at https://example.com/page.";
    expect(ownerDoneWhenItems(description)).toEqual([
      { text: 'looks right at https://example.com/page.', referencePath: 'https://example.com/page' },
    ]);
  });

  it('reads every James: item in order, alongside test:/cmd: tags', () => {
    const description =
      "Won't: touch anything else. Done when: `test:` unit covers it. `James:` first by eye. `cmd:` lint passes. `James:` second in `src/a.ts`";
    expect(ownerDoneWhenItems(description)).toEqual([
      { text: 'first by eye.', referencePath: null },
      { text: 'second in `src/a.ts`', referencePath: 'src/a.ts' },
    ]);
  });

  it('reads only the trailing "Done when:" clause, ignoring an earlier mention', () => {
    const description =
      '`Done when:` as a concept is mentioned here. Done when: `James:` eyeballed at https://example.com/x';
    expect(ownerDoneWhenItems(description)).toEqual([{ text: 'eyeballed at https://example.com/x', referencePath: 'https://example.com/x' }]);
  });
});

describe('reviewItemKey', () => {
  it('is a 12-character hex string', () => {
    expect(reviewItemKey('looks right by eye')).toMatch(/^[0-9a-f]{12}$/);
  });

  it('is stable for the same text', () => {
    expect(reviewItemKey('looks right by eye')).toBe(reviewItemKey('looks right by eye'));
  });

  it('differs for different text', () => {
    expect(reviewItemKey('looks right by eye')).not.toBe(reviewItemKey('looks right by eye twice'));
  });
});

describe('isReviewItemAccepted / upsertAcceptedMarker', () => {
  it('is not accepted with no marker', () => {
    expect(isReviewItemAccepted('# Title\nbody\n', 'looks right by eye')).toBe(false);
  });

  it('upsertAcceptedMarker appends a marker line that isReviewItemAccepted then finds', () => {
    const body = upsertAcceptedMarker('# Title\nbody\n', 'looks right by eye');
    expect(body).toBe(`# Title\nbody\n<!-- conductor-review-item:${reviewItemKey('looks right by eye')} accepted -->\n`);
    expect(isReviewItemAccepted(body, 'looks right by eye')).toBe(true);
  });

  it('is idempotent on a second run for the same item', () => {
    const once = upsertAcceptedMarker('body\n', 'first item');
    expect(upsertAcceptedMarker(once, 'first item')).toBe(once);
  });

  it('adds a separate marker line per item, keeping earlier ones', () => {
    const afterFirst = upsertAcceptedMarker('body\n', 'first item');
    const afterSecond = upsertAcceptedMarker(afterFirst, 'second item');
    expect(isReviewItemAccepted(afterSecond, 'first item')).toBe(true);
    expect(isReviewItemAccepted(afterSecond, 'second item')).toBe(true);
    expect(afterSecond).toBe(
      `body\n<!-- conductor-review-item:${reviewItemKey('first item')} accepted -->\n<!-- conductor-review-item:${reviewItemKey('second item')} accepted -->\n`,
    );
  });

  it('adds a newline before the marker when the body lacks a trailing one', () => {
    expect(upsertAcceptedMarker('body', 'an item')).toBe(`body\n<!-- conductor-review-item:${reviewItemKey('an item')} accepted -->\n`);
  });
});

describe('acceptedItemComment (#903)', () => {
  it('is a comment body that isReviewItemAccepted finds in the comment list, and not in a comment about another item', () => {
    const comment = acceptedItemComment('looks right by eye');
    expect(comment).toContain(`<!-- conductor-review-item:${reviewItemKey('looks right by eye')} accepted -->`);
    expect(isReviewItemAccepted('# Title\n', 'looks right by eye', ['unrelated', comment])).toBe(true);
    expect(isReviewItemAccepted('# Title\n', 'another item', [comment])).toBe(false);
  });

  it('keeps reading a marker line an older bridge wrote into the body', () => {
    const body = upsertAcceptedMarker('# Title\n', 'looks right by eye');
    expect(isReviewItemAccepted(body, 'looks right by eye', [])).toBe(true);
  });

  it('shows James the item text in the comment', () => {
    expect(acceptedItemComment('looks right by eye')).toContain('looks right by eye');
  });
});

describe('stripAcceptedMarkerLines', () => {
  it('removes a marker line and keeps the rest of the body', () => {
    const body = upsertAcceptedMarker('# Title\nbody\n', 'an item');
    expect(stripAcceptedMarkerLines(body)).toBe('# Title\nbody\n');
  });

  it('removes every marker line, in a body carrying several', () => {
    const afterFirst = upsertAcceptedMarker('body\n', 'first item');
    const afterSecond = upsertAcceptedMarker(afterFirst, 'second item');
    expect(stripAcceptedMarkerLines(afterSecond)).toBe('body\n');
  });

  it('leaves a body with no marker line unchanged', () => {
    expect(stripAcceptedMarkerLines('# Title\nbody\n')).toBe('# Title\nbody\n');
  });

  it('keeps the last Done-when item from swallowing a trailing marker line', () => {
    const description = "Won't: touch anything else. Done when: `James:` confirms the colors by eye";
    const accepted = upsertAcceptedMarker(description, 'confirms the colors by eye');
    expect(ownerDoneWhenItems(stripAcceptedMarkerLines(accepted))).toEqual([{ text: 'confirms the colors by eye', referencePath: null }]);
  });
});

describe('ownerDoneWhenItems in a bulleted Done-when (docketship#3837)', () => {
  const body = "Intro.\n\nDone when:\n\n- `test:` a PR whose `test:` and `cmd:` items are checked and whose `owner:` item is not gets success.\n- [ ] `owner:` James opens the page.\n- `cmd:` `pnpm lint` passes.\n";

  it('reads a tag word in the middle of a test: line as prose, not as an owner item', () => {
    expect(ownerDoneWhenItems(body).map((item) => item.text.split('\n')[0])).toEqual(['James opens the page.']);
  });

  it('ends the owner item at the next line that opens with a tag', () => {
    expect(ownerDoneWhenItems(body)[0]!.text).not.toContain('pnpm lint');
  });
});

describe('#4337: a review item stops at the next heading', () => {
  const BODY = 'Story.\n\n## Done when\n\n- `test:` it passes.\n- `owner:` the page reads well.\n\n## Won\'t\n\n- widen it\n\n## Guesses\n\n- a guess\n';
  const items = (body: string) => ownerDoneWhenItems(normalizeIssueBody(body));

  it.each([
    ['## Guesses', '## Guesses'],
    ["## Won't", "## Won't"],
    ['# Top', '# Top'],
  ])('ends the last owner item at %s', (_name, heading) => {
    const text = `Story.\n\n## Done when\n\n- \`owner:\` the page reads well.\n\n${heading}\n\n- later text\n`;
    expect(items(text).map((item) => item.text)).toEqual(['the page reads well.']);
  });

  it('keeps the item key when a later section is edited', () => {
    const before = items(BODY)[0]!;
    const after = items(BODY.replace('- a guess', '- a different guess\n- another'))[0]!;
    expect(reviewItemKey(after.text)).toBe(reviewItemKey(before.text));
  });

  it('reads an item accepted under the old whole-tail key as accepted', () => {
    const item = items(BODY)[0]!;
    expect(item.legacyText).toContain('## Guesses');
    const oldComment = acceptedItemComment(item.legacyText!);
    expect(isReviewItemAccepted(BODY, item, [oldComment])).toBe(true);
    expect(isReviewItemAccepted(BODY, item, [])).toBe(false);
    expect(isReviewItemAccepted(BODY, item, [acceptedItemComment(item.text)])).toBe(true);
  });

  it('carries no legacyText when the item already ends the body', () => {
    expect(items('## Done when\n\n- `owner:` by eye')[0]).toEqual({ text: 'by eye', referencePath: null });
  });
});
