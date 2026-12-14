// reqts/card-contract.md: the hub checks every needs-you card it serves against the card contract (`cardContractProblems`) and reports a failing card once.
// docketship#207: the same pass runs the card lint (`cardLintProblems`): jargon, the owner in the third person, a repeated thread ask and raw machine text.
// Reporting is a log line and a count in system health; it files nothing and changes no row.
import { createHash } from 'node:crypto'
import { cardContractProblems } from '../../../src/core/card-contract.ts'
import { cardLintProblems } from '../../../src/core/card-lint.ts'
import type { PageRow } from '../../../src/core/page-rows-types.ts'

export interface CardHealth {
  /** The needs-you cards with a decision in the last check. */
  checked: number
  /** Of those, the cards that break the contract. */
  failing: number
  /** Up to five failing cards. */
  examples: Array<{ key: string; problems: string[] }>
}

const MAX_EXAMPLES = 5

export const createCardCheck = (log?: (line: string) => void) => {
  // (key, hash of the decision's JSON) pairs already logged: a card logs again only when its decision changes.
  const reported = new Set<string>()
  let last: CardHealth = { checked: 0, failing: 0, examples: [] }
  return {
    /** Checks each needs-you row of one compute and keeps the result for `health`. */
    run(rows: readonly PageRow[]): void {
      let checked = 0
      const failing: Array<{ key: string; problems: string[] }> = []
      for (const row of rows) {
        const decision = row.presentation.section === 'needs-you' ? row.presentation.decision : undefined
        if (decision === undefined) continue
        checked += 1
        const problems = [...cardContractProblems(decision, row.presentation.actions), ...cardLintProblems(decision, { hasThread: row.threadUrl != null || row.state.kind === 'busy' || row.presentation.need === 'answer' })]
        if (problems.length === 0) continue
        failing.push({ key: row.key, problems })
        const id = `${row.key}\u0000${createHash('sha256').update(JSON.stringify(decision)).digest('hex')}`
        if (reported.has(id)) continue
        reported.add(id)
        log?.(`card contract: ${row.key}: ${problems.join('; ')}`)
      }
      last = { checked, failing: failing.length, examples: failing.slice(0, MAX_EXAMPLES) }
    },
    health: (): CardHealth => last,
  }
}
