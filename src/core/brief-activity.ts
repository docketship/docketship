// The activity that expires a card's brief: the ending thread ran again, the hub launched a thread, or the owner answered after the brief was written.
// Pure: facts in, three timestamps out. `decisionFor` compares them with the brief's own time (`isBriefSuperseded`).
import type { BriefActivity } from './brief.js'
import type { AutomationRecord, LaunchRecord, ThreadFacts, Work } from './model.js'

const newest = (times: readonly string[]): string | null => times.reduce<string | null>((best, t) => (Number.isNaN(Date.parse(t)) ? best : best === null || Date.parse(t) > Date.parse(best) ? t : best), null)

/**
 * `endingRunAt`: when the newest run of the ended thread started (null while the thread has not ended).
 * `hubLaunchedAt`: the newest launch autostart pressed, cleanups aside.
 * `ownerAnsweredAt`: the newest launch that is neither a cleanup nor autostart's, and the newest message in a bound thread the owner wrote. A message docketship or an automation record sent does not count,
 * and neither does the first message of a thread autostart launched (docketship#5555): T3 marks it `user`, and it carries the time of the thread's first run.
 */
export function briefActivityOf(work: Work, threads: readonly ThreadFacts[], launches: readonly Pick<LaunchRecord, 'threadId' | 'kind' | 'createdAt' | 'autostart'>[], automation: readonly AutomationRecord[], threadOf: (id: string) => ThreadFacts | undefined): BriefActivity {
  const ended = work.kind === 'ended' ? threadOf(work.thread.threadId) : undefined
  const sent = new Set(automation.flatMap((r) => (r.messageId != null ? [r.messageId] : [])))
  const pressed = launches.filter((l) => l.kind !== 'cleanup')
  const hubThreads = new Set(launches.flatMap((l) => (l.autostart === true ? [l.threadId] : [])))
  const owned = threads.flatMap((t) => {
    const briefedAt = hubThreads.has(t.threadId) ? t.runs.find((r) => r.ordinal === 1)?.requestedAt : undefined
    return t.messages.filter((m) => m.role === 'user' && m.createdBy !== 'docketship' && !sent.has(m.id) && m.createdAt !== briefedAt).map((m) => m.createdAt)
  })
  return {
    endingRunAt: ended === undefined ? null : newest(ended.runs.map((r) => r.requestedAt)),
    hubLaunchedAt: newest(pressed.filter((l) => l.autostart === true).map((l) => l.createdAt)),
    ownerAnsweredAt: newest([...pressed.filter((l) => l.autostart !== true).map((l) => l.createdAt), ...owned]),
  }
}
