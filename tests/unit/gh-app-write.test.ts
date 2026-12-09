// `docketship hook gh-app-write`: a PreToolUse hook on Bash that denies a `gh` write that would post on
// the signed-in person's login instead of the GitHub App. src/templates/_work-rules.md's GitHub access
// rule names the App token; since it landed, 223 of 233 reviews in one registered repo still carried the
// person's login, so the rule becomes a check.
import { describe, expect, it, vi } from 'vitest'
import { evaluateGhAppWrite, ghAppWriteMain } from '../../src/hooks/gh-app-write.js'

const SNIPPET = 'app_token=$(docketship gh-token acme/widgets) && [ -n "$app_token" ] && GH_TOKEN="$app_token" gh'

describe('evaluateGhAppWrite', () => {
  it('denies a PR comment with no App token', () => {
    const decision = evaluateGhAppWrite('gh pr comment 12 --body "done"')
    expect(decision.kind).toBe('deny')
    expect(decision.kind === 'deny' && decision.reason).toContain('docketship gh-token')
  })

  it('allows the documented two-step form', () => {
    expect(evaluateGhAppWrite(`${SNIPPET} pr comment 12 --body "done"`)).toEqual({ kind: 'allow' })
  })

  it('allows a read', () => {
    expect(evaluateGhAppWrite('gh pr view 12')).toEqual({ kind: 'allow' })
  })

  it('allows a merge and an approval, which stay on the person login', () => {
    expect(evaluateGhAppWrite('gh pr merge 12 --squash')).toEqual({ kind: 'allow' })
    expect(evaluateGhAppWrite('gh pr review 12 --approve')).toEqual({ kind: 'allow' })
  })

  it('denies a review comment and an api write', () => {
    expect(evaluateGhAppWrite('gh pr review 12 --comment --body "nic"').kind).toBe('deny')
    expect(evaluateGhAppWrite('gh api repos/o/r/issues/1/comments -f body=hi').kind).toBe('deny')
    expect(evaluateGhAppWrite('gh api -X PATCH repos/o/r/issues/1 -f title=x').kind).toBe('deny')
  })

  it('denies an issue edit and a create', () => {
    expect(evaluateGhAppWrite('gh issue edit 4 --add-label bug').kind).toBe('deny')
    expect(evaluateGhAppWrite('gh pr create --title x --body y').kind).toBe('deny')
  })

  it('allows a repo with no App installation through the documented override', () => {
    expect(evaluateGhAppWrite('DOCKETSHIP_GH_NO_APP=1 gh issue comment 5 --body hi')).toEqual({ kind: 'allow' })
  })

  it('allows a command that names no gh write', () => {
    expect(evaluateGhAppWrite('pnpm exec vitest run tests/unit/x.test.ts')).toEqual({ kind: 'allow' })
  })

  it('allows every write when the Settings switch is off', () => {
    expect(evaluateGhAppWrite('gh pr comment 12 --body "done"', { enabled: false })).toEqual({ kind: 'allow' })
  })
})

describe('ghAppWriteMain', () => {
  const run = async (stdin: string, prefs: Record<string, string> = {}) => {
    const out: string[] = []
    const err: string[] = []
    const code = await ghAppWriteMain([], { readStdin: () => stdin, readPrefs: () => prefs, out: (line) => out.push(line), err: (line) => err.push(line) })
    return { code, out, err }
  }

  it('allows a write when the prefs key reads off', async () => {
    const result = await run(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'gh pr comment 3 --body x' } }), { 'hooks:gh-app-write': 'off' })
    expect(result.out).toEqual([])
  })

  it('denies a write when the prefs key reads on', async () => {
    const result = await run(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'gh pr comment 3 --body x' } }), { 'hooks:gh-app-write': 'on' })
    expect(result.out.join('\n')).toContain('permissionDecision')
  })

  it('reads no prefs for a command that would not be denied', async () => {
    const readPrefs = vi.fn(() => ({}))
    const out: string[] = []
    await ghAppWriteMain([], { readStdin: () => JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'gh pr view 3' } }), readPrefs, out: (line) => out.push(line), err: () => undefined })
    expect(readPrefs).not.toHaveBeenCalled()
    expect(out).toEqual([])
  })

  it('prints a deny decision for a Bash write without the token', async () => {
    const result = await run(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'gh pr comment 3 --body x' } }))
    expect(result.code).toBe(0)
    const printed = JSON.parse(result.out[0] ?? '{}') as { hookSpecificOutput?: { permissionDecision?: string } }
    expect(printed.hookSpecificOutput?.permissionDecision).toBe('deny')
  })

  it('prints nothing for an allowed command', async () => {
    const result = await run(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'gh pr view 3' } }))
    expect(result.code).toBe(0)
    expect(result.out).toEqual([])
  })

  it('allows on malformed input, and says so on stderr', async () => {
    const result = await run('not json')
    expect(result.code).toBe(0)
    expect(result.out).toEqual([])
    expect(result.err.join('\n')).toContain('gh-app-write')
  })
})
