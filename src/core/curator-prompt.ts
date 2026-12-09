// docketship#4222 (reqts/lessons.md § Curator, step 3): the text the curator's model reads and the reader of what it prints. Pure: no model, no process, no clock.
import type { CuratorInput } from './lesson-delta.ts'

const MAX_ADDS = 3

/** The prompt for one settled thread. The model answers with one JSON object and nothing else; code validates it against `CuratorReplySchema` and merges it. */
export function curatorPrompt(input: CuratorInput): string {
  const list = (items: readonly string[]): string => (items.length === 0 ? '(none)' : items.map((item) => `- ${item}`).join('\n'))
  return [
    'You are the lesson curator of a coding-agent hub. One agent thread just ended. Read what went wrong in it and propose short lessons that a later thread in the same repo would act on.',
    '',
    'Rules:',
    `- Propose at most ${MAX_ADDS} lessons. Propose none when nothing in the input shows a repeatable mistake.`,
    '- Each lesson text is one imperative sentence of at most 240 characters on one line.',
    '- Set repo to the repo below, or "*" when the lesson holds in every repo.',
    '- paths lists the file globs the lesson applies to, or [] when it applies everywhere.',
    '- Name a carried lesson under harmed only when the digest shows the thread followed it and was then corrected.',
    '- Set supersedes to the id of a stored lesson below when your lesson contradicts it. Leave supersedes out when no stored lesson contradicts yours.',
    '',
    `Repo: ${input.repo}`,
    '',
    'Digest of the thread (corrections, failed tool calls, questions):',
    input.digest.trim() === '' ? '(none)' : input.digest,
    '',
    'Review comments by humans on the thread\'s PR:',
    list(input.facts.reviewComments),
    '',
    'Failing checks on the PR head, each with its first output line:',
    list(input.facts.failingChecks),
    '',
    'Lessons the thread\'s brief carried:',
    list(input.carried.map(({ id, title }) => `${id} ${title}`)),
    '',
    'Stored lessons that may share words with this thread:',
    list(input.candidates.map(({ id, title, text }) => `${id} ${title}: ${text}`)),
    '',
    'Answer with one JSON object and nothing else:',
    '{"add":[{"title":"...","text":"...","repo":"...","paths":["..."],"supersedes":"<stored lesson id, or omit>"}],"harmed":[{"id":"...","reason":"..."}]}',
  ].join('\n')
}

/** Reads the JSON object a model printed: bare, in a code fence, or inside prose. Throws when none parses. The caller validates the shape. */
export function parseCuratorStdout(stdout: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(stdout)?.[1]
  const candidates = [stdout.trim(), ...(fenced === undefined ? [] : [fenced.trim()])]
  const first = stdout.indexOf('{')
  const last = stdout.lastIndexOf('}')
  if (first !== -1 && last > first) candidates.push(stdout.slice(first, last + 1))
  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate)
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) return parsed
    } catch {
      // try the next reading
    }
  }
  throw new Error('the curator command printed no JSON object')
}
