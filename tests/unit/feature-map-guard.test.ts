// docketship#948: the feature-map guard. Every row action (the keys of `ACTION_SPEC` in src/core/action-spec.ts) and every CLI
// subcommand (the `COMMANDS` table in src/cli/commands.ts) must be covered by a file under verify/features/ or named in the
// allowlist (verify/features/unmapped.json), which only shrinks. A fixture action with no map entry fails the guard.
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { parseActionOps, parseCovers, parseSubcommands } from '../../src/verify/feature-map.js'
import { actionOps, checkFeatureMap, readAllowlist } from '../helpers/feature-map-check.js'

const repoRoot = fileURLToPath(new URL('../..', import.meta.url))
const read = (path: string): string => readFileSync(`${repoRoot}${path}`, 'utf8')

describe('the feature-map guard', () => {
  it('lists every row action from ACTION_SPEC', () => {
    const ops = actionOps()
    expect(ops.length).toBeGreaterThan(30)
    for (const op of ['start', 'stop', 'merge-now', 'file-follow-up']) expect(ops).toContain(op)
  })

  it('parses the ACTION_SPEC keys out of a checkout\'s action-spec.ts text, as verify-daily reads a scratch checkout', () => {
    expect(parseActionOps(read('src/core/action-spec.ts'))).toEqual(actionOps())
  })

  it('parses every CLI subcommand out of src/cli/commands.ts', () => {
    const commands = parseSubcommands(read('src/cli/commands.ts'))
    expect(commands.length).toBeGreaterThan(20)
    for (const command of ['sandbox', 'drive', 'verify-live']) expect(commands).toContain(command)
  })

  it('fails on a fixture action with no map entry', () => {
    const covers = parseCovers([{ file: 'start.md', text: '## Covers\n\n- actions: start\n- subcommands: drive\n' }])
    const verdict = checkFeatureMap({ actions: ['start', 'teleport'], subcommands: ['drive'], covers, allowlist: { actions: [], subcommands: [] } })
    expect(verdict.ok).toBe(false)
    expect(verdict.unmappedActions).toEqual(['teleport'])
    expect(verdict.unmappedSubcommands).toEqual([])
  })

  it('fails on an allowlist entry that names nothing real, so the allowlist only shrinks', () => {
    const covers = parseCovers([{ file: 'start.md', text: '## Covers\n\n- actions: start\n- subcommands: drive\n' }])
    const verdict = checkFeatureMap({ actions: ['start'], subcommands: ['drive'], covers, allowlist: { actions: ['teleport'], subcommands: [] } })
    expect(verdict.ok).toBe(false)
    expect(verdict.staleAllowlist).toEqual(['action teleport'])
  })

  it('passes on the repo: every real action and subcommand is mapped or allowlisted', () => {
    const files = readdirSync(`${repoRoot}verify/features`).filter((f) => f.endsWith('.md')).map((f) => ({ file: f, text: read(`verify/features/${f}`) }))
    const verdict = checkFeatureMap({
      actions: actionOps(),
      subcommands: parseSubcommands(read('src/cli/commands.ts')),
      covers: parseCovers(files),
      allowlist: readAllowlist(read('verify/features/unmapped.json')),
    })
    expect(verdict.ok).toBe(true)
    expect(verdict.unmappedActions).toEqual([])
    expect(verdict.unmappedSubcommands).toEqual([])
    expect(verdict.staleAllowlist).toEqual([])
  })

  // docketship#4070: `docketship lesson <id>` has no allowlist entry; verify/features/lessons.md covers it.
  it('maps the lesson subcommand through verify/features/lessons.md, and fails when that file is absent', () => {
    const files = readdirSync(`${repoRoot}verify/features`).filter((f) => f.endsWith('.md')).map((f) => ({ file: f, text: read(`verify/features/${f}`) }))
    const subcommands = parseSubcommands(read('src/cli/commands.ts'))
    expect(subcommands).toContain('lesson')
    const verdictFor = (list: typeof files) => checkFeatureMap({ actions: actionOps(), subcommands, covers: parseCovers(list), allowlist: readAllowlist(read('verify/features/unmapped.json')) })
    expect(read('verify/features/lessons.md')).toContain('- subcommands: lesson')
    expect(verdictFor(files).ok).toBe(true)
    const without = verdictFor(files.filter((f) => f.file !== 'lessons.md'))
    expect(without.ok).toBe(false)
    expect(without.unmappedSubcommands).toEqual(['lesson'])
  })
})
