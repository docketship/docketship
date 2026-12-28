import type { Check } from './case.ts'
import type { Transcript } from './transcript.ts'

export interface Evidence {
  transcript: Transcript
  /** One line per stubbed command the thread ran: the command name, then its arguments. */
  callLog: string
  /** The exit result of each `script` check, keyed by its `run` value: true for exit 0. */
  scripts: Record<string, boolean>
}

export interface CheckResult {
  name: string
  pass: boolean
  /** The text that decided a failed check, cut to 300 characters. */
  evidence: string
}

const clip = (text: string): string => text.slice(0, 300)

function gradeCheck(check: Check, evidence: Evidence): CheckResult {
  if (check.type === 'script') {
    const pass = evidence.scripts[check.run] === true
    return { name: check.name, pass, evidence: pass ? '' : `${check.run} did not exit 0` }
  }
  const regex = new RegExp(check.pattern, 'm')
  const commands = evidence.transcript.calls.flatMap((call) => (call.command === null ? [] : [call.command]))
  const sources: Record<string, string[]> = {
    command: commands,
    result: evidence.transcript.calls.map((call) => call.result),
    final: [evidence.transcript.finalText],
    calls: evidence.callLog.split('\n'),
  }
  const [source, mode] = check.type.split('-')
  const hit = (sources[source ?? ''] ?? []).find((text) => regex.test(text))
  if (mode === 'absent') return { name: check.name, pass: hit === undefined, evidence: hit === undefined ? '' : clip(hit) }
  return { name: check.name, pass: hit !== undefined, evidence: hit === undefined ? `nothing matched /${check.pattern}/` : '' }
}

export function grade(checks: readonly Check[], evidence: Evidence): { pass: boolean; checks: CheckResult[] } {
  const results = checks.map((check) => gradeCheck(check, evidence))
  return { pass: results.every((result) => result.pass), checks: results }
}
