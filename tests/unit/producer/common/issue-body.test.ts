// The rules a story issue's body is judged by: heading form to inline form, and the drafting lint.
import { describe, expect, it } from 'vitest'
import { citedRepoPaths, normalizeIssueBody } from '../../../../src/core/issue-body.js'

describe('normalizeIssueBody', () => {
  it('turns the Done when and Won\'t headings into inline labels and backticks a tag bullet', () => {
    const body = '## Done when\n\n- test: it passes\n- cmd: `pnpm test`\n\n## Won\'t\n\n- widen it\n';
    expect(normalizeIssueBody(body)).toBe('Done when:\n\n`test:` it passes\n`cmd:` `pnpm test`\n\nWon\'t:\n\n- widen it\n');
  });

  it('leaves a fenced block as written, a Done when label, a heading and a tag bullet in it included', () => {
    const body = '## Done when\n\n- test: it passes\n\n```md\n## Won\'t\nDone when: x\n- cmd: `pnpm test`\n```\n';
    expect(normalizeIssueBody(body)).toBe('Done when:\n\n`test:` it passes\n\n```md\n## Won\'t\nDone when: x\n- cmd: `pnpm test`\n```\n');
  });

  it('leaves a setext Won\'t heading as written, so its underline keeps a heading to underline', () => {
    expect(normalizeIssueBody('Won\'t\n-----')).toBe('Won\'t\n-----');
  });

  it('accepts a curly apostrophe heading and leaves an inline body unchanged', () => {
    expect(normalizeIssueBody('## Won’t')).toBe("Won't:");
    expect(normalizeIssueBody('Won\'t: x Done when: `test:` y')).toBe('Won\'t: x Done when: `test:` y');
  });
});

describe('citedRepoPaths', () => {
  it('reads the repo paths in backtick spans outside a fence, line references stripped', () => {
    const body = 'See `src/a.ts:12` and `src/dir/`, not `https://x.test/a.ts` or `~/b.ts`.\n\n```\n`src/fenced.ts`\n```\n';
    expect(citedRepoPaths(body)).toEqual(['src/a.ts', 'src/dir/']);
  });
});
