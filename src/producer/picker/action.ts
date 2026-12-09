// PICKER-10 (claude-conductor (retired) picker-page-design.md, "Sections by required action"):
// the questions a story waits on, read from already-read task-file and story-line text.

const RESUME_HEADING_RE = /^##\s+RESUME\s*$/;
const JAMES_LINE_RE = /^James:/;
const QUESTIONS_HEADING_RE = /^##\s+Questions for James\s*$/;
// PICKER-34: a blocked thread writes its unanswerable question under `## Parked`.
const PARKED_HEADING_RE = /^##\s+Parked\s*$/;
const SECTION_HEADING_RE = /^##\s+/;
const NEEDS_TAG_RE = /needs:\s*\S/;
const NEEDS_LINE_RE = /^\s*(?:[-*]\s+)?needs:\s*\S/i;

/** True when the story's task file carries a `## Questions for James` heading. */
export function hasQuestionsForJames(taskFileText: string): boolean {
  return taskFileText.split('\n').some((l) => QUESTIONS_HEADING_RE.test(l.trim()));
}

/** True when a story line's free text carries a `needs:` tag, the same shape as `after:`. */
export function hasNeedsTag(storyLineText: string): boolean {
  return NEEDS_TAG_RE.test(storyLineText);
}

/** True for a body line that is itself a `needs:` question, which a card reads. */
export function isNeedsLine(line: string): boolean {
  return NEEDS_LINE_RE.test(line) && hasNeedsTag(line);
}

function sectionBullets(taskFileText: string, headingRe: RegExp): string[] {
  const lines = taskFileText.split('\n');
  const start = lines.findIndex((l) => headingRe.test(l.trim()));
  if (start === -1) return [];
  const out: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    const line = (lines[i] ?? '').trim();
    if (SECTION_HEADING_RE.test(line)) break;
    if (/^[-*]\s+/.test(line)) out.push(line.replace(/^[-*]\s+/, '').trim());
  }
  return out;
}

const questionsForJamesBullets = (text: string): string[] => sectionBullets(text, QUESTIONS_HEADING_RE);
// docketship#834: a `- None`, `- None.` or `- None; ...` bullet says nothing is parked; same rule as parkedQuestions in issue-graph/classify.ts.
const NONE_BULLET_RE = /^none\s*(?:[.;:]|$)/i;
const parkedBullets = (text: string): string[] => sectionBullets(text, PARKED_HEADING_RE).filter((b) => !NONE_BULLET_RE.test(b));

function resumeJamesLineTexts(taskFileText: string): string[] {
  const lines = taskFileText.split('\n');
  const start = lines.findIndex((l) => RESUME_HEADING_RE.test(l.trim()));
  if (start === -1) return [];
  const out: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    const line = (lines[i] ?? '').trim();
    if (SECTION_HEADING_RE.test(line)) break;
    if (JAMES_LINE_RE.test(line)) out.push(line.replace(JAMES_LINE_RE, '').trim());
  }
  return out;
}

function needsTagText(storyLineText: string): string | null {
  const m = /needs:\s*(.+?)\.?\s*$/.exec(storyLineText);
  return m ? (m[1] ?? '').trim() : null;
}

/**
 * The `answer` row's open questions (claude-conductor (retired) picker-page-design.md's
 * `questions?: string[]`), in priority order: the task file's `## Questions for James` bullets, else its
 * `## RESUME` `James:` line(s), else the ladder line's `needs:` tag text.
 */
export function extractQuestions(input: { taskFileText?: string | null; storyLineText?: string }): string[] {
  const taskText = input.taskFileText ?? '';
  const fromSection = questionsForJamesBullets(taskText);
  if (fromSection.length > 0) return fromSection;
  const fromParked = parkedBullets(taskText);
  if (fromParked.length > 0) return fromParked;
  const fromResume = resumeJamesLineTexts(taskText);
  if (fromResume.length > 0) return fromResume;
  const needsText = needsTagText(input.storyLineText ?? '');
  return needsText ? [needsText] : [];
}
