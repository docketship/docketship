// docketship#948: the feature-map guard's engine. It collects the row actions (the keys of `ACTION_SPEC` in src/core/action-spec.ts)
// and the CLI subcommands (the `Command` union in src/cli.ts, read from its source text), so a new action or subcommand
// fails the guard until a feature file under verify/features/ covers it or the allowlist (which only shrinks) names it.
// A unit test drives this module with fixtures; the repo-level run lives in tests/unit/feature-map-guard.test.ts.

export interface Covers {
  actions: string[]
  subcommands: string[]
}

/** The keys of the `ACTION_SPEC` literal in a checkout's src/core/action-spec.ts, read as text: `verify-daily` reads a scratch checkout, not the running code. */
export function parseActionOps(source: string): string[] {
  const block = source.match(/export const ACTION_SPEC = \{\n([\s\S]*?)\n\} as const/)
  if (block === null || block[1] === undefined) throw new Error('ACTION_SPEC not found in src/core/action-spec.ts')
  return [...block[1].matchAll(/^ {2}'?([a-z-]+)'?: \{/gm)].map((m) => m[1] ?? '')
}

/** The `name` of each `COMMANDS` row in src/cli/commands.ts, plus `version` and `help`, which `main` in src/cli.ts answers without a row. */
export function parseSubcommands(source: string): string[] {
  const commands: string[] = []
  for (const line of source.split('\n')) {
    const command = line.match(/^\s*name: '([a-z0-9-]+)',$/)
    if (command !== null) commands.push(command[1] ?? '')
  }
  return [...commands, 'version', 'help']
}

/** The `## Covers` lines of the feature files: `- actions: a, b` and `- subcommands: c, d`. */
export function parseCovers(files: readonly { file: string; text: string }[]): Covers {
  const covers: Covers = { actions: [], subcommands: [] }
  for (const { text } of files) {
    for (const line of text.split('\n')) {
      const entry = line.match(/^- (actions|subcommands): (.+)$/)
      if (entry === null) continue
      const list = (entry[2] ?? '').split(',').map((s) => s.trim()).filter((s) => s !== '')
      if (entry[1] === 'actions') covers.actions.push(...list)
      else covers.subcommands.push(...list)
    }
  }
  return covers
}
