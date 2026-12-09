// docketship#1931: a launch step that throws a JavaScript exception (not a T3 error, not a git failure) records code `internal`, with the step name and the stack in its error text. Pure.

/** How many stack lines `error_text` keeps. The bridge log rotates, so the record is the only place a stack survives. */
const INTERNAL_STACK_LINES = 20

const STEP_PREFIX = /^step ([a-z0-9-]+): /

/** The error text of an `internal` launch failure: `step <name>: ` then the first lines of the stack (the message when the thrown value has none). */
export function internalFailureText(step: string, error: unknown): string {
  const stack = error instanceof Error && typeof error.stack === 'string' && error.stack !== '' ? error.stack : error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  return `step ${step}: ${stack.split('\n').slice(0, INTERNAL_STACK_LINES).join('\n')}`
}

/** The step an `internal` failure's error text names, or null for any other text. */
export function internalStepOf(text: string | null | undefined): string | null {
  const match = STEP_PREFIX.exec(text ?? '')
  return match === null ? null : match[1]!
}

/** A thrown value that is a programming error: a bug in the bridge, whatever step threw it. */
export const isProgrammingError = (error: unknown): boolean => error instanceof TypeError || error instanceof ReferenceError || error instanceof RangeError || error instanceof SyntaxError
