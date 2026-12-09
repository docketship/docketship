// STL-6: the budget's run events in the hub journal's day files. The story budget writes a `run-start` and a `run-end` entry for each run of a story's thread, and the journal writers (`journal-writers.ts`, `budget`) turn each into a
// `budget.run-start` or `budget.run-end` event: `subject` is the story key (`story:owner/repo#N`) and `output` holds the run's `threadId` and `ordinal`. `docketship metrics paths` reads them to report thread hours per state.
import { z } from 'zod'
import { JournalEventSchema, type JournalEvent } from './journal-event.ts'
import { createNodeJournalFiles } from './journal.ts'
import type { RunEvent } from '../../core/src/story-compute.ts'

const RunOutputSchema = z.object({ threadId: z.string().min(1), ordinal: z.number().int() })

/** The two event kinds the reader keeps; its cheap text test on each line also lets every other event line pass unparsed. */
const KINDS = new Map<string, 'start' | 'end'>([['budget.run-start', 'start'], ['budget.run-end', 'end']])

/**
 * Every `budget.run-start` and `budget.run-end` event in `<dir>/<day>.jsonl`, in day order. A line that holds the kind's name but is not such an event (a half-written last line, say) is skipped, and each file with such lines warns
 * once with their count. A missing directory reads as no events. Only finished days have a file: the hub writes a day's file after the day ends, so today's events come from the running hub (`parseRunEventLines`).
 */
export async function readJournalRunEvents(dir: string, warn: (message: string) => void = () => undefined): Promise<RunEvent[]> {
  const files = createNodeJournalFiles(dir)
  const events: RunEvent[] = []
  for (const day of await files.days()) {
    const text = await files.read(day)
    let skipped = 0
    for (const line of (text ?? '').split('\n')) {
      if (!line.includes('"budget.run-')) continue
      const event = runEventOf(line)
      if (event === null) skipped += 1
      else events.push(event)
    }
    if (skipped > 0) warn(`hub journal: ${day}.jsonl: ${skipped} ${skipped === 1 ? 'line is' : 'lines are'} not a budget run event and ${skipped === 1 ? 'was' : 'were'} skipped`)
  }
  return events
}

function runEventOf(line: string): RunEvent | null {
  let json: unknown
  try {
    json = JSON.parse(line)
  } catch {
    return null
  }
  const event = JournalEventSchema.safeParse(json)
  return event.success ? runEventOfJournalEvent(event.data) : null
}

function runEventOfJournalEvent(event: JournalEvent): RunEvent | null {
  const kind = KINDS.get(event.kind)
  const output = RunOutputSchema.safeParse(event.output)
  return kind === undefined || !output.success ? null : { kind, story: event.subject, threadId: output.data.threadId, ordinal: output.data.ordinal, at: event.at }
}

/**
 * STL-13: the run events in `text`, the JSONL a running hub's `GET /api/journal?rule=<kind>&format=jsonl` answers. The day files lack today's events, and the hub holds them. The caller joins these with the
 * files' events: `pairRuns` keeps one start and one end for a run whatever number of copies the files and the hub hold, so a run that crosses midnight UTC pairs across the two. A line that is not such an event is skipped.
 */
export function parseRunEventLines(text: string): RunEvent[] {
  return text.split('\n').flatMap((line) => {
    const event = line.includes('"budget.run-') ? runEventOf(line) : null
    return event === null ? [] : [event]
  })
}
