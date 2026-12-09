// docketship#824: one table per repo and window; a value past its target prints `over` after the value.
import type { AuditWindow, Measure } from './types.js'

const day = (iso: string): string => iso.slice(0, 10)

export function renderAudit(repo: string, window: AuditWindow, measures: readonly Measure[]): string {
  const cells = measures.map((m) => [m.label, m.over ? `${m.value} over` : m.value, m.target])
  const widths = [0, 1, 2].map((col) => Math.max(...cells.map((row) => row[col]!.length)))
  const line = (row: string[]): string => row.map((cell, col) => cell.padEnd(widths[col]!)).join('  ').trimEnd()
  return [`${repo}  ${day(window.since)} to ${day(window.until)}`, '', line(['measure', 'value', 'target']), ...cells.map(line)].join('\n')
}
