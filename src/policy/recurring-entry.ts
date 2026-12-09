import { z } from 'zod'
import { parseCron } from '../core/recurring.js'

/**
 * docketship#4090: one `recurring:` entry of a repo's file. The label `recurring:<id>` marks each story it files, so `id` is a label-safe slug. A body with no `## Done when` line makes the whole file invalid,
 * so no entry files a story without one. `cron` is five UTC fields (`parseCron`); there is no timezone key. Ids are unique within the list.
 */
const RecurringEntrySchema = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/, 'must be a lower-case slug of up to 40 characters'),
    cron: z.string().superRefine((value, ctx) => {
      try {
        parseCron(value)
      } catch (error) {
        ctx.addIssue({ code: 'custom', message: error instanceof Error ? error.message : String(error) })
      }
    }),
    title: z.string().min(1),
    labels: z.array(z.string().min(1)).default([]),
    body: z.string().regex(/^## Done when[ \t]*$/m, 'must contain a "## Done when" section'),
  })
  .strict()

export const RecurringSchema = z.array(RecurringEntrySchema).refine((entries) => new Set(entries.map((e) => e.id)).size === entries.length, 'ids must be unique')
