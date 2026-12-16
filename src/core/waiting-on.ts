// REGEX-243: what a thread's message says it waits for: the last `docketship:waiting-on` marker or legacy `WAITING ON` line, as a typed payload. Pure; plain Node loads it from packages/core.
import { isWaitingOnMarker, payloadFromMarker, type WaitingOnPayload } from '../../packages/contracts/src/index.ts'
import { isLegacyWaitingLine, legacyWaitOf } from './legacy-waiting-on.ts'

/** The last line that is a waiting-on marker or a legacy `WAITING ON` line, trailing space cut; '' when none is. */
export function waitingOnLine(text: string): string {
  const lines = text.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i] ?? ''
    if (isWaitingOnMarker(line) || isLegacyWaitingLine(line)) return line.trimEnd()
  }
  return ''
}

export interface WaitingOnRead {
  payload: WaitingOnPayload
  /** The line the payload came from, so a reader can take it out of the message body. */
  line: string
}

/** The wait the message states, or null for no waiting line, a line of no known kind, a marker that fails its schema, or a wait on nothing. */
export function readWaitingOn(text: string): WaitingOnRead | null {
  const line = waitingOnLine(text)
  if (line === '') return null
  const payload = isWaitingOnMarker(line) ? payloadFromMarker(line) : legacyWaitOf(line)
  return payload === null ? null : { payload, line }
}
