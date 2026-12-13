// docketship#2610 (reqts/self-healing.md): the hub's one path for an automatic repair. It runs the bridge's `runHeal` (24 h cap per subject and invariant, `heal:<invariant>` record written before the repair)
// over the hub's merged ledger and its automation writer, so the bridge and the hub share one meaning of "repaired once". After a repair it checks whether the invariant keeps breaking
// (`escalationDue`): the third repair in 24 h, or the same subject twice in 7 days, files one defect story in docketship through the hub's `gh`, labeled `self-heal` and `approved` (the owner approved
// that on 2026-11-09), and a later repeat comments on the open story. The filing is a `heal:<invariant>:story` record run through `runHeal` too, so a closed story is not filed again inside 24 h, and only repairs after that record file the next story (`filingDue`, docketship#5355).
// Events drive every check: this module owns no timer.
import { escalationDue, filingDue, HEAL_WINDOW_DAYS, healEntries, healRecord, healRule, repairsSinceFiling, storyRule, testOf, type HealEntry, type HealInput, type HealRepair } from '../../../src/core/heal.ts'
import type { AutomationRecord } from '../../../src/core/model.ts'
import { runHeal, type HealOutcome } from '../../../src/launch/heal.ts'
import type { GitHubPort } from '../../../src/ports/types.ts'
import type { AutomationWriter } from './row-thread-verbs.ts'
import { ownRepo } from '../../../src/core/own-repo.ts'
import { SELF_HEAL_EPIC } from '../../../src/github-writes/story-epics.ts'
import { ensureEpic, fileStory } from '../../../src/github-writes/story-file.ts'

/** The log lines the hub keeps per invariant for the story's evidence. */
const LOG_LINES_KEPT = 20
const ID_PREFIX = 'hub:heal:'

export interface HubHealOptions {
  /** Where each heal record goes: the shared `automation` set (the journaling writer in serve.ts). */
  automation: AutomationWriter
  /** The merged ledger's automation records. The cap reads them; this module also lays over the records it wrote itself, because the ledger refreshes on its own poll. */
  records: () => readonly AutomationRecord[]
  /** Runs after a write so the merged ledger holds it before the next read (`HubLedger.settle`). */
  afterWrite?: () => Promise<void>
  /** The hub's `gh`. Absent: a repair is recorded and shown, and no story is filed. */
  gh?: Pick<GitHubPort, 'run'>
  /** The repo a story is filed in. Default `docketship/docketship`. */
  storyRepo?: string
  /** Extra log lines the hub holds for an invariant, appended to the ones `log` kept. */
  logLines?: (invariant: string) => string[]
  now: () => Date
  newId: () => string
  warn?: (message: string) => void
}

interface HubHealInput extends HealInput {
  /** False: this invariant never files a story (a repair that happens on most merges, `issue-stale`). Default true. */
  story?: boolean
}

/** What a repair learned while it ran (a profile's top functions, the file it wrote). The record written before the repair takes `key` and `value` (the reversal) from it. */
interface HealDetail {
  key?: string
  value?: string
}

export interface HubHeal {
  /** Runs `repair` once per subject and invariant per 24 h, records it, then files or comments a story when the invariant keeps breaking. A story failure is logged and never fails the repair. A repair that returns a `HealDetail` amends its record with it. */
  run(input: HubHealInput, repair: () => Promise<void | HealDetail>): Promise<HealOutcome>
  /**
   * docketship#5009: for a writer that records its own `heal:<invariant>` record outside `run` (its cap or its key differs from `run`'s). Call it once after the writer wrote `repair`'s record: it counts that record
   * (the ledger may not show it yet), then files or comments the invariant's story exactly as `run` does. It never throws: a failure is warned and the repair stands.
   */
  escalate(repair: HealRepair): Promise<void>
  /** docketship#172: `listener` runs after each repair the hub counts (one `run` made, or one `escalate` laid over the ledger), before a story is filed or commented. A listener that throws is warned and the repair stands. */
  onRepaired(listener: (repair: HealRepair) => Promise<void>): void
  /** docketship#172: writes one record to the shared automation set and to the hub's own overlay, as a repair's record is written; `all` holds it when this resolves. */
  write(record: AutomationRecord): Promise<void>
  /** One log line the story of `invariant` quotes; the line is also warned. */
  log(invariant: string, line: string): void
  /** The repairs of the last 24 h, newest first, over the merged ledger and this module's own writes. */
  entries(): HealEntry[]
  /** Every heal record the hub can see now (the merged ledger and this module's own writes). */
  all(): readonly AutomationRecord[]
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error))

export function createHubHeal(options: HubHealOptions): HubHeal {
  const warn = options.warn ?? (() => undefined)
  const repo = options.storyRepo ?? ownRepo()
  /** The records this module wrote, by command id, laid over the merged ledger. */
  const own = new Map<string, AutomationRecord>()
  const lines = new Map<string, string[]>()
  const listeners: Array<(repair: HealRepair) => Promise<void>> = []

  const all = (): readonly AutomationRecord[] => {
    const merged = options.records().filter((r) => r.commandId === undefined || !own.has(r.commandId))
    return [...merged, ...own.values()]
  }

  const deps = {
    ledger: {
      automation: all,
      async recordAutomation(record: AutomationRecord, commandId: string): Promise<void> {
        const id = `${ID_PREFIX}${commandId}`
        await options.automation.record(id, { ...record, status: 'sent' })
        own.set(id, { ...record, status: 'sent', commandId: id })
        await options.afterWrite?.().catch((error: unknown) => warn(`hub heal: the ledger was not re-read: ${errorText(error)}`))
      },
    },
    now: options.now,
    newId: options.newId,
    // A capped repair runs nothing, writes nothing and logs nothing: `record-not-final` exists to stop a repeated log line, and the first repair's record is the evidence.
    escalate: () => undefined,
  }

  const logOf = (invariant: string): string[] => [...(lines.get(invariant) ?? []), ...(options.logLines?.(invariant) ?? [])].slice(-LOG_LINES_KEPT)

  const bodyOf = (invariant: string, records: readonly AutomationRecord[]): string => {
    const since = options.now().getTime() - HEAL_WINDOW_DAYS * 86_400_000
    // docketship#5355: the repairs a filed story already listed stay on that story.
    const mine = repairsSinceFiling(records, invariant).filter((r) => Date.parse(r.at) > since).sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
    const log = logOf(invariant)
    return [
      `The hub repaired the invariant \`${invariant}\` ${mine.length} times in the last ${HEAL_WINDOW_DAYS} days, and it keeps breaking. This story was filed by the hub (reqts/self-healing.md); the repair hides the defect, and the code fix is this story.`,
      '',
      '## Subjects and records',
      ...mine.map((r) => `- ${r.threadId} at ${r.at}, key \`${r.key ?? ''}\`${r.value === null || r.value === undefined ? '' : `, reversal: ${r.value}`}`),
      '',
      '## Last log lines the hub holds',
      ...(log.length === 0 ? ['(none)'] : ['```', ...log, '```']),
      '',
      '## Done when',
      `- test: ${testOf(invariant)} breaks the invariant and sees no repair needed after the fix`,
      '',
    ].join('\n')
  }

  const titleOf = (invariant: string): string => `self-heal: ${invariant} keeps breaking`

  /** The open `self-heal` story whose title names the invariant, as `{ number, url }`; null when none is open. */
  async function openStory(gh: Pick<GitHubPort, 'run'>, invariant: string): Promise<{ number: number; url: string } | null> {
    const out = await gh.run(['issue', 'list', '--repo', repo, '--label', 'self-heal', '--state', 'open', '--search', `${invariant} in:title`, '--json', 'number,title,url', '--limit', '50'], { repo })
    const issues = JSON.parse(out.stdout) as Array<{ number: number; title: string; url: string }>
    const found = issues.find((i) => i.title === titleOf(invariant))
    return found === undefined ? null : { number: found.number, url: found.url }
  }

  /** Replaces the key and the reversal of the record this repair just wrote. */
  async function amend(input: HubHealInput, detail: HealDetail): Promise<void> {
    const rule = healRule(input.invariant)
    const found = [...own].reverse().find(([, r]) => r.rule === rule && r.threadId === input.subject)
    if (found === undefined) return
    const [id, held] = found
    const rec: AutomationRecord = { ...held, ...(detail.key === undefined ? {} : { key: detail.key }), ...(detail.value === undefined ? {} : { value: detail.value }) }
    await options.automation.record(id, rec)
    own.set(id, rec)
    await options.afterWrite?.().catch(() => undefined)
  }

  /** `input.at` is the time a writer stamped on its own record; a repair `run` made has none, and reads the clock. */
  async function escalate(input: HubHealInput & { at?: string }): Promise<void> {
    const repaired: HealRepair = { subject: input.subject, invariant: input.invariant, cause: input.cause, at: input.at ?? options.now().toISOString(), commandId: '' }
    for (const listener of listeners) await listener(repaired).catch((error: unknown) => warn(`hub heal: a reader of the ${input.invariant} repair failed: ${errorText(error)}`))
    const gh = options.gh
    if (gh === undefined || input.story === false) return
    const now = options.now()
    if (!escalationDue(all(), input.invariant, now)) return
    const open = await openStory(gh, input.invariant)
    if (open !== null) {
      const body = [`Another repair of \`${input.invariant}\`: ${input.subject}, key \`${input.cause}\`, at ${now.toISOString()}.`, ...(input.reversal === undefined ? [] : ['', `Reversal: ${input.reversal}`])].join('\n')
      await gh.run(['api', `repos/${repo}/issues/${open.number}/comments`, '-f', `body=${body}`], { repo })
      return
    }
    // docketship#5355: a new story needs a repeat after the last filing; the repairs the closed story held file nothing again.
    if (!filingDue(all(), input.invariant, now)) return
    // Read before `runHeal` writes this filing's record, which would leave every repair before it.
    const body = bodyOf(input.invariant, all())
    // The filing goes through the same cap and record as a repair, keyed on the invariant: a story closed an hour ago is not filed again until the 24 h pass.
    let failure: unknown
    const outcome = await runHeal(deps, { subject: `invariant:${input.invariant}`, invariant: `${input.invariant}:story`, cause: '' }, async () => {
      // The record is already written with an empty key; the issue URL replaces it once GitHub answers.
      try {
        // #4312: the story files through `fileStory`, under the self-heal epic, so it carries an epic and a Related section.
        const parent = await ensureEpic(gh, repo, SELF_HEAL_EPIC, { repo })
        const { url } = await fileStory(gh, { repo, parent, title: titleOf(input.invariant), body, labels: ['self-heal', 'approved'] }, now, { repo })
        const id = [...own].reverse().find(([, r]) => r.rule === storyRule(input.invariant))?.[0]
        if (id !== undefined) {
          const rec = { ...(own.get(id) as AutomationRecord), key: url }
          await options.automation.record(id, rec)
          own.set(id, rec)
          await options.afterWrite?.().catch(() => undefined)
        }
      } catch (error) {
        failure = error
        throw error
      }
    })
    if (outcome === 'failed') warn(`hub heal: the story for ${input.invariant} was not filed: ${errorText(failure)}`)
  }

  return {
    async escalate(repair) {
      // The writer's record, laid over the ledger under the id it was written with, so the count holds it before the ledger poll does and the poll's copy is not counted twice.
      own.set(repair.commandId, { ...healRecord(repair), messageId: null, status: 'sent', commandId: repair.commandId })
      try {
        await escalate(repair)
      } catch (error) {
        warn(`hub heal: the story for ${repair.invariant} was not filed or commented: ${errorText(error)}`)
      }
    },
    async run(input, repair) {
      let detail: HealDetail | undefined
      const outcome = await runHeal(deps, input, async () => {
        detail = (await repair()) ?? undefined
      })
      if (outcome === 'repaired') {
        if (detail !== undefined) await amend(input, detail).catch((error: unknown) => warn(`hub heal: the record of ${input.invariant} was not amended: ${errorText(error)}`))
        try {
          await escalate(input)
        } catch (error) {
          warn(`hub heal: the story for ${input.invariant} was not filed or commented: ${errorText(error)}`)
        }
      }
      return outcome
    },
    onRepaired(listener) {
      listeners.push(listener)
    },
    write: (record) => deps.ledger.recordAutomation(record, options.newId()),
    log(invariant, line) {
      lines.set(invariant, [...(lines.get(invariant) ?? []), line].slice(-LOG_LINES_KEPT))
      warn(line)
    },
    entries: () => healEntries(all(), options.now()),
    all,
  }
}
