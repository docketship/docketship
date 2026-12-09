// docketship#3410: the machine a Run step names when its comment names none. It is the hub's own machine (config `localLabel`), never a fixed host name.

/** The name a process uses before its config has named the hub's machine. */
const DEFAULT_STEP_MACHINE = 'the hub machine'

let current = DEFAULT_STEP_MACHINE

export const stepMachineName = (): string => current

/** Installs the machine a Run step without one runs on. `undefined` or a blank name restores the default. Returns the name it replaced. */
export function setStepMachine(name: string | undefined): string {
  const previous = current
  const trimmed = name?.trim()
  current = trimmed === undefined || trimmed === '' ? DEFAULT_STEP_MACHINE : trimmed
  return previous
}
