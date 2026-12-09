import { describe, it, expect } from 'vitest';
import { extractQuestions, hasNeedsTag, hasQuestionsForJames } from '../../../../src/producer/picker/action.js';

describe('hasQuestionsForJames', () => {
  it('finds the heading', () => {
    expect(hasQuestionsForJames('# Title\n\n## Questions for James\n\n- one?\n')).toBe(true);
  });

  it('is false without it', () => {
    expect(hasQuestionsForJames('# Title\n\n## RESUME\nPhase: BUILD\n')).toBe(false);
  });
});

describe('hasNeedsTag', () => {
  it('finds a needs: tag on a story line', () => {
    expect(hasNeedsTag('proposed · Add retry · needs: which backoff?')).toBe(true);
  });

  it('is false without one', () => {
    expect(hasNeedsTag('proposed · Add retry · after: S1')).toBe(false);
  });
});

describe('extractQuestions', () => {
  it('prefers the ## Questions for James bullets', () => {
    const taskFileText = '## RESUME\nJames: which registry entry?\n\n## Questions for James\n- which backoff?\n- which env?\n';
    expect(extractQuestions({ taskFileText })).toEqual(['which backoff?', 'which env?']);
  });

  it('falls back to the RESUME James: line(s) with no Questions section', () => {
    const taskFileText = '## RESUME\nPhase: BUILD\nJames: which registry entry?\n';
    expect(extractQuestions({ taskFileText })).toEqual(['which registry entry?']);
  });

  it('falls back to the needs: tag text with no task file', () => {
    expect(extractQuestions({ storyLineText: 'proposed · Add retry · needs: which backoff?' })).toEqual(['which backoff?']);
  });

  it('is empty with nothing to ask', () => {
    expect(extractQuestions({ taskFileText: '## RESUME\nPhase: BUILD\n' })).toEqual([]);
  });
});

describe('PICKER-34: a ## Parked section in the local story record', () => {
  const taskFileText = '# Story\n\n## Parked\n\n- Context: two readings of the Done-when\n- Which backoff, fixed or jittered?\n\n## Outcome\nnone yet\n';

  it('carries the Parked bullets as questions', () => {
    expect(extractQuestions({ taskFileText })).toEqual(['Context: two readings of the Done-when', 'Which backoff, fixed or jittered?']);
  });

  it('carries no question from a ## Parked section with no bullets (docketship#258)', () => {
    expect(extractQuestions({ taskFileText: '# Story\n\n## Parked\n\nNone.\n\n## Outcome\nnone yet\n' })).toEqual([]);
  });

  it('carries no question from a lone `- None` bullet, but keeps `- None of the options fit` (docketship#834)', () => {
    const doc = (bullet: string) => `# Story\n\n## Parked\n\n${bullet}\n\n## Outcome\nnone yet\n`;
    expect(extractQuestions({ taskFileText: doc('- None; no open questions remain.') })).toEqual([]);
    expect(extractQuestions({ taskFileText: doc('- None of the options fit; James picks the SKU.') })).toEqual(['None of the options fit; James picks the SKU.']);
  });

  it('ranks ## Questions for James above ## Parked', () => {
    const both = `${taskFileText}\n## Questions for James\n- which env?\n`;
    expect(extractQuestions({ taskFileText: both })).toEqual(['which env?']);
  });
});

