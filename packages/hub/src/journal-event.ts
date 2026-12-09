// docketship#2336: the shape of one journal event. It sits apart from journal.ts so the OpenAPI generator, which runs under Node's strip-only TypeScript, can import it without loading the journal's classes.
import { z } from 'zod'

const Text = z.string().min(1)
/** A free-form record of facts. A writer puts ids and digests here, never a message body. */
const Facts = z.record(z.string(), z.unknown())

export const JournalEventSchema = z.object({
  eventId: Text,
  /** Groups the events one cause produced: a decision, the delivery it sent, the message that arrived after. A root event's cause id is its own event id. */
  causeId: Text,
  threadId: Text,
  subject: Text,
  /** What happened, as a dotted name such as `rule.nudge` or `delivery.message`. */
  kind: Text,
  /** The part of docketship that wrote the event, such as `automation`, `delivery`, `launch`. */
  source: Text,
  at: z.iso.datetime(),
  durationMs: z.number().int().min(0),
  inputs: Facts,
  output: Facts,
  outcome: Text,
})

export type JournalEvent = z.infer<typeof JournalEventSchema>
