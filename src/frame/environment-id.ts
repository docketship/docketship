// The frame's environment id of a machine name: the page joins a System health tile to its activity series by it, and `buildFrame()` groups hosts by it. Free of imports, so the page bundle can take it.

/** `Studio-2.local` and `Studio` both read `studio`: the first DNS label, lower-cased, without a trailing `-<digits>` the OS adds on a name clash. */
export function environmentIdOf(name: string): string {
  return (name.trim().split('.')[0] ?? '').toLowerCase().replace(/-\d+$/, '')
}
