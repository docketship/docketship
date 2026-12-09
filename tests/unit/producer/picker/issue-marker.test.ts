import { describe, expect, it } from 'vitest';
import { parseIssueMarker } from '../../../../src/producer/common/issue-marker.js';

describe('parseIssueMarker', () => {
  it('reads status and reason from the comment anywhere in the body', () => {
    const body = 'intro\n\n<!-- conductor: {"status":"needs-review","reason":"PM to check copy"} -->\n\n## Done when\n- x';
    expect(parseIssueMarker(body)).toEqual({ kind: 'valid', status: 'needs-input', reason: 'PM to check copy', until: null, rawStatus: 'needs-review' });
  });

  it('accepts a marker with no reason', () => {
    expect(parseIssueMarker('<!-- conductor: {"status":"draft"} -->')).toEqual({ kind: 'valid', status: 'needs-input', reason: 'draft', until: null, rawStatus: 'draft' });
  });

  it('maps the legacy needs-review, draft and proposed markers to needs-input, never invalid', () => {
    expect(parseIssueMarker('<!-- conductor: {"status":"needs-review"} -->')).toEqual({ kind: 'valid', status: 'needs-input', reason: 'needs review', until: null, rawStatus: 'needs-review' });
    expect(parseIssueMarker('<!-- conductor: {"status":"draft","reason":"no Done when"} -->')).toEqual({ kind: 'valid', status: 'needs-input', reason: 'no Done when', until: null, rawStatus: 'draft' });
    expect(parseIssueMarker('<!-- conductor: {"status":"proposed"} -->')).toEqual({ kind: 'valid', status: 'needs-input', reason: 'approve?', until: null, rawStatus: 'proposed' });
  });

  it('parses a deferred marker whose until is missing, not a string or not a real calendar date as invalid, naming until', () => {
    for (const extra of ['', ',"until":5', ',"until":"11/01/2026"', ',"until":"2026-13-01"', ',"until":"2026-02-31"']) {
      const parsed = parseIssueMarker(`<!-- conductor: {"status":"deferred"${extra}} -->`);
      expect(parsed.kind).toBe('invalid');
      if (parsed.kind === 'invalid') expect(parsed.problem).toContain('until');
    }
  });

  it('reads until from a deferred marker', () => {
    expect(parseIssueMarker('<!-- conductor: {"status":"deferred","until":"2026-11-01"} -->')).toEqual({ kind: 'valid', status: 'deferred', reason: null, until: '2026-11-01', rawStatus: 'deferred' });
  });

  it('accepts the current needs-input marker with its reason', () => {
    expect(parseIssueMarker('<!-- conductor: {"status":"needs-input","reason":"Which DB?"} -->')).toEqual({ kind: 'valid', status: 'needs-input', reason: 'Which DB?', until: null, rawStatus: 'needs-input' });
  });

  it('reports a body with no marker as missing', () => {
    expect(parseIssueMarker('## Done when\n- x\n<!-- some other comment -->')).toEqual({ kind: 'missing' });
  });

  it('reports malformed JSON as invalid, naming the problem', () => {
    const parsed = parseIssueMarker('<!-- conductor: {"status": needs-review} -->');
    expect(parsed.kind).toBe('invalid');
  });

  it('reports an unknown status as invalid, naming the status', () => {
    const parsed = parseIssueMarker('<!-- conductor: {"status":"wobbling"} -->');
    expect(parsed).toEqual({ kind: 'invalid', problem: expect.stringContaining('wobbling') });
  });

  it('reports a JSON value that is not an object as invalid', () => {
    expect(parseIssueMarker('<!-- conductor: [1] -->').kind).toBe('invalid');
  });

  const EXAMPLE = '<!-- conductor: {"status":"needs-review"} -->';

  it('ignores a marker inside a fenced code block', () => {
    expect(parseIssueMarker(`How to mark:\n\n\`\`\`html\n${EXAMPLE}\n\`\`\`\n`)).toEqual({ kind: 'missing' });
    expect(parseIssueMarker(`~~~\n${EXAMPLE}\n~~~`)).toEqual({ kind: 'missing' });
    expect(parseIssueMarker(`\`\`\`\n${EXAMPLE}\n`)).toEqual({ kind: 'missing' });
  });

  it('ignores a marker inside inline code', () => {
    expect(parseIssueMarker(`write \`${EXAMPLE}\` in the body`)).toEqual({ kind: 'missing' });
  });

  it('reads the real marker that follows a fenced example', () => {
    const body = `\`\`\`\n${EXAMPLE}\n\`\`\`\n<!-- conductor: {"status":"draft"} -->`;
    expect(parseIssueMarker(body)).toEqual({ kind: 'valid', status: 'needs-input', reason: 'draft', until: null, rawStatus: 'draft' });
  });

  it('reads an optional confirmedAt (INBOX-5)', () => {
    expect(parseIssueMarker('<!-- conductor: {"status":"ready","confirmedAt":"2026-10-08T12:00:00Z"} -->')).toEqual({
      kind: 'valid',
      status: 'ready',
      reason: null,
      until: null,
      rawStatus: 'ready',
      confirmedAt: '2026-10-08T12:00:00Z',
    });
  });

  it('counts an invalid confirmedAt as absent (INBOX-5)', () => {
    for (const bad of ['"yesterday"', '5', 'null', '"2026-13-45T00:00:00Z"']) {
      expect(parseIssueMarker(`<!-- conductor: {"status":"ready","confirmedAt":${bad}} -->`), bad).toEqual({
        kind: 'valid',
        status: 'ready',
        reason: null,
        until: null,
        rawStatus: 'ready',
      });
    }
  });

  it('requires a Z or a +hh:mm offset on confirmedAt (INBOX-5)', () => {
    for (const ok of ['2026-10-08T12:00:00Z', '2026-10-08T12:00:00.250Z', '2026-10-08T12:00:00+02:00', '2026-10-08T12:00:00-07:00']) {
      expect(parseIssueMarker(`<!-- conductor: {"status":"ready","confirmedAt":"${ok}"} -->`), ok).toMatchObject({ kind: 'valid', confirmedAt: ok });
    }
    for (const bad of ['2026-10-08T12:00:00', '2026-10-08T12:00', '2026-10-08T12:00:00+0200', '2026-10-08T12:00:00 UTC']) {
      expect(parseIssueMarker(`<!-- conductor: {"status":"ready","confirmedAt":"${bad}"} -->`), bad).toEqual({
        kind: 'valid',
        status: 'ready',
        reason: null,
        until: null,
        rawStatus: 'ready',
      });
    }
  });
});
