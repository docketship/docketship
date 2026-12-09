// docketship#4171: flux's read-only journeys, as `verify-daily` records them. `scripts/flux-ctl journey --env develop --read-only` runs every journey a flux
// feature file marks `(read-only)` against the deployed develop host and prints one JSON object. This file only reads that output; the run is in daily-observe.ts.
import { z } from 'zod'

/** The checkout-relative script and the arguments `verify-daily` runs it with. flux-ctl refuses any `--env` but `develop`. */
export const FLUX_CTL = 'scripts/flux-ctl'
export const FLUX_JOURNEY_ARGS = ['journey', '--env', 'develop', '--read-only'] as const

/** The two variables a signed-in journey signs in with; `sign-in/public` needs neither. */
export const FLUX_JOURNEY_ENV_KEYS = ['FLUX_JOURNEY_EMAIL', 'FLUX_JOURNEY_PASSWORD'] as const

/** One journey's result. flux's `error` (a journey that did not run) reads as `fail`, with its reason in `detail`. */
interface JourneyOutcome {
  journey: string
  result: 'pass' | 'fail'
  detail: string
}

/** What one run of the command produced: each journey, or the one reason it produced none. */
export type FluxJourneyRun = { journeys: JourneyOutcome[] } | { error: string }

const asText = (value: unknown): string | null => {
  if (value === undefined || value === null || value === '') return null
  return typeof value === 'string' ? value : JSON.stringify(value)
}

const PrintedSchema = z.object({
  result: z.string().optional(),
  reason: z.unknown().optional(),
  /** What flux-ctl prints when the command itself failed (`"result":"error"`), such as an argument it does not know. */
  error: z.unknown().optional(),
  journeys: z
    .array(z.object({ journey: z.string(), result: z.string(), failedStep: z.unknown().optional(), reason: z.unknown().optional() }))
    .optional(),
})

/** The JSON object the command printed: the whole output, else the last line that parses as an object (a script may log before it prints). */
function printedObject(stdout: string): z.infer<typeof PrintedSchema> | null {
  const lines = stdout.split('\n').map((line) => line.trim()).filter((line) => line.startsWith('{'))
  for (const text of [stdout.trim(), ...lines.reverse()]) {
    try {
      const found = PrintedSchema.safeParse(JSON.parse(text))
      if (found.success) return found.data
    } catch {
      continue
    }
  }
  return null
}

const lastLines = (text: string, count: number): string => text.trim().split('\n').slice(-count).join(' / ')

/** `code` is the exit status (null when the child ended on a signal or its timeout). The command exits 1 when any journey fails, so a JSON `journeys` array decides over the exit code. */
export function parseFluxJourneys(output: { stdout: string; stderr: string; code: number | null }): FluxJourneyRun {
  const printed = printedObject(output.stdout)
  if (printed?.journeys !== undefined) {
    return {
      journeys: printed.journeys.map((j): JourneyOutcome => {
        const step = asText(j.failedStep)
        const detail = [step === null ? null : `failed at step: ${step}`, asText(j.reason)].filter((part): part is string => part !== null).join('; ')
        return { journey: j.journey, result: j.result === 'pass' ? 'pass' : 'fail', detail }
      }),
    }
  }
  const exited = output.code === null ? 'ended by signal or timeout' : `exited ${output.code}`
  const why = asText(printed?.error) ?? asText(printed?.reason) ?? lastLines(output.stderr, 2)
  return { error: `${FLUX_CTL} journey ${exited}${why === '' ? ' and printed no journeys' : `: ${why}`}` }
}

/** The line `verify-daily` prints for one journey. */
export const journeyLine = (outcome: JourneyOutcome): string => `journey ${outcome.journey}: ${outcome.result}${outcome.detail === '' ? '' : ` (${outcome.detail})`}`

/** The line `verify-daily` prints when the command produced no journeys. */
export const journeysErrorLine = (error: string): string => `journeys: fail (${error})`
