/**
 * docketship#1896: `docketship request-times --log <file> --now <epoch ms>` prints the longest Settings first-card API time in the hour before `--now`,
 * read from the bridge's `request:` lines (src/shell/request-timer.ts). It exits 1 when the window holds no such line.
 */
import fs from 'node:fs'
import { longestSettingsTime } from '../../core/request-timing.js'

interface RequestTimesIo {
  out(line: string): void
  err(line: string): void
}

const USAGE = 'usage: docketship request-times --log <file> --now <epoch ms>'
const HOUR_MS = 3_600_000

function flag(args: string[], name: string): string | undefined {
  const at = args.lastIndexOf(name)
  return at === -1 ? undefined : args[at + 1]
}

export function requestTimesMain(args: string[], io: RequestTimesIo): number {
  const log = flag(args, '--log')
  const now = Number(flag(args, '--now'))
  if (log === undefined || !Number.isFinite(now)) {
    io.err(USAGE)
    return 1
  }
  const longest = longestSettingsTime(fs.readFileSync(log, 'utf8').split('\n'), now, HOUR_MS)
  if (longest === null) {
    io.err(`no Settings first-card \`request:\` line in the hour before ${new Date(now).toISOString()}: the bridge writes one per /api/* response once this build runs, and the Settings page has to have been opened`)
    return 1
  }
  io.out(`longest Settings first-card API time in the last hour: ${longest.ms} ms (${longest.path}), ${longest.calls} call${longest.calls === 1 ? '' : 's'}`)
  return 0
}
