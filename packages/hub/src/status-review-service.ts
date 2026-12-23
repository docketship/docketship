// docketship#303: the hub's `status-review` service. `find` answers the owner's setting (`settings:status-review`, in the shared prefs) and the newest reports; `save` writes the setting and re-syncs the review's deadline.
import { BadRequest } from '@feathersjs/errors'
import type { Params } from '@feathersjs/feathers'
import type { z } from 'zod'
import type { AutomationRecord } from '../../../src/core/model.ts'
import { DEFAULT_STATUS_REVIEW, readStatusReviewSetting, STATUS_REVIEW_KEY, STATUS_REVIEW_RULE } from '../../../src/core/status-review.ts'
import { requireWriter, saving, type CardDeps } from './settings-card-services.ts'
import { serviceSchemas } from './schemas.ts'

/** How many of the newest reports `find` lists. */
const REPORTS_LISTED = 7

type StatusReviewView = z.infer<typeof serviceSchemas['status-review']['find']['result']>
type StatusReviewReport = StatusReviewView['reports'][number]

/** `hooks` is a Feathers service property, so the service keeps these under `review`. */
export interface StatusReviewHooks {
  /** Re-arms or cancels the review's deadline after the setting changed. */
  sync: () => Promise<void>
  /** The `status-review` records of the review. */
  records: () => readonly AutomationRecord[]
  /** Writes one automation record (the answer to a ready-approval card). Absent: answering the card is a 501. */
  record?: (record: AutomationRecord) => Promise<void>
}

/** The report a `status-review` record holds, or null for a record that is no report or holds a value the schema rejects. */
export function reportOf(record: AutomationRecord): StatusReviewReport | null {
  if (record.rule !== STATUS_REVIEW_RULE || record.key === null) return null
  try {
    const parsed = serviceSchemas['status-review'].find.result.shape.reports.element.safeParse({ dueAt: record.key, ...(JSON.parse(record.value ?? '') as object) })
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

export class StatusReviewService {
  constructor(private readonly deps: CardDeps, private readonly review: StatusReviewHooks | undefined) {}

  private async view(): Promise<StatusReviewView> {
    const setting = readStatusReviewSetting((await this.deps.read())[STATUS_REVIEW_KEY])
    const reports = (this.review?.records() ?? []).flatMap((record) => reportOf(record) ?? []).sort((a, b) => Date.parse(b.dueAt) - Date.parse(a.dueAt)).slice(0, REPORTS_LISTED)
    return { ...setting, defaults: DEFAULT_STATUS_REVIEW, reports }
  }

  async find(_params: Params): Promise<StatusReviewView> {
    return this.view()
  }

  async save(data: unknown, _params: Params): Promise<StatusReviewView> {
    const parsed = serviceSchemas['status-review'].save.data.safeParse(data)
    if (!parsed.success) throw new BadRequest('body takes enabled (true or false) and time (HH:MM, 00:00 to 23:59, UTC)', { issues: parsed.error.issues })
    const writer = requireWriter(this.deps, 'the daily status review')
    await saving('the daily status review', () => writer.set(STATUS_REVIEW_KEY, JSON.stringify(parsed.data)))
    await this.review?.sync()
    return this.view()
  }
}
