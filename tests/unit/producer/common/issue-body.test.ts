// The rules a story issue's body is judged by: heading form to inline form, and the drafting lint.
import { describe, expect, it } from 'vitest'
import { normalizeIssueBody } from '../../../../src/core/issue-body.js'

describe('normalizeIssueBody', () => {
  it('turns the Done when and Won\'t headings into inline labels and backticks a tag bullet', () => {
    const body = '## Done when\n\n- test: it passes\n- cmd: `pnpm test`\n\n## Won\'t\n\n- widen it\n';
    expect(normalizeIssueBody(body)).toBe('Done when:\n\n`test:` it passes\n`cmd:` `pnpm test`\n\nWon\'t:\n\n- widen it\n');
  });

  it('accepts a curly apostrophe heading and leaves an inline body unchanged', () => {
    expect(normalizeIssueBody('## Won’t')).toBe("Won't:");
    expect(normalizeIssueBody('Won\'t: x Done when: `test:` y')).toBe('Won\'t: x Done when: `test:` y');
  });
});
