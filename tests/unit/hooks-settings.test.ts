// docketship#3306: the pure settings edits behind `hooks install` and `hooks uninstall`.
import { describe, expect, it } from 'vitest'
import { planHooksInstall, planHooksUninstall, unifiedDiff, type HookEntry } from '../../src/core/hooks-settings.js'

const STOP: HookEntry = { event: 'Stop', command: '~/.claude/hooks/goal-stop-cap.sh', timeout: 15 }
const ASK: HookEntry = { event: 'PreToolUse', matcher: 'AskUserQuestion', command: '~/.claude/hooks/ask-gate.sh', timeout: 15 }
const P = '/h/.claude/settings.json'

/** Install both entries, check the result parses, then uninstall what was added: the original bytes come back. */
function roundTrip(original: string): void {
  const install = planHooksInstall(original, P, [STOP, ASK])
  if (!install.ok) throw new Error(install.message)
  expect(install.added).toEqual([STOP, ASK])
  const parsed = JSON.parse(install.next)
  expect(JSON.stringify(parsed.hooks.Stop).includes('goal-stop-cap.sh')).toBe(true)
  expect(JSON.stringify(parsed.hooks.PreToolUse).includes('ask-gate.sh')).toBe(true)
  const uninstall = planHooksUninstall(install.next, P, install.added, install.createdKeys)
  if (!uninstall.ok) throw new Error(uninstall.message)
  expect(uninstall.next).toBe(original)
}

describe('planHooksInstall and planHooksUninstall', () => {
  it('round-trips byte for byte over each layout of the hooks key', () => {
    roundTrip('{}\n')
    roundTrip('{\n  "model": "x"\n}\n')
    roundTrip('{\n  "hooks": {}\n}\n')
    roundTrip('{\n  "hooks": {\n    "Stop": []\n  }\n}\n')
    roundTrip('{\n  "hooks": {\n    "Stop": [\n      { "hooks": [{ "type": "command", "command": "a.sh" }] }\n    ],\n    "PreToolUse": [\n      { "matcher": "Bash", "hooks": [{ "type": "command", "command": "b.sh" }] }\n    ]\n  },\n  "model": "x"\n}\n')
    roundTrip('{\t"a": 1,\n\t"hooks": {"Stop": [{"hooks": [{"command": "a.sh"}]}]}}')
    roundTrip('{\n\t"hooks": {\n\t\t"SessionEnd": [{ "hooks": [] }]\n\t}\n}')
  })

  it('treats an empty or missing file as an empty object', () => {
    for (const text of [undefined, '', '  \n']) {
      const r = planHooksInstall(text, P, [STOP])
      expect(r.ok && JSON.parse(r.next)).toEqual({ hooks: { Stop: [{ hooks: [{ type: 'command', command: STOP.command, timeout: 15 }] }] } })
    }
  })

  it('adds nothing for an entry that is already registered, with any timeout', () => {
    const text = '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"~/.claude/hooks/goal-stop-cap.sh","timeout":99}]}]}}'
    const r = planHooksInstall(text, P, [STOP])
    expect(r).toEqual({ ok: true, next: text, added: [], createdKeys: [] })
  })

  it('does not count a hook with the same command under a different matcher as registered', () => {
    const text = '{"hooks":{"PreToolUse":[{"matcher":"Bash","hooks":[{"type":"command","command":"~/.claude/hooks/ask-gate.sh"}]}]}}'
    const r = planHooksInstall(text, P, [ASK])
    expect(r.ok && r.added).toEqual([ASK])
  })

  it('refuses a file that is not a settings object, naming the path', () => {
    for (const text of ['{ nope', '[]', '{"hooks": []}', '{"hooks": {"Stop": {}}}']) {
      const r = planHooksInstall(text, P, [STOP])
      expect(r.ok).toBe(false)
      expect(!r.ok && r.message).toContain(P)
    }
  })

  it('uninstall removes one hook from a group that holds others and keeps the group', () => {
    const text = '{\n  "hooks": {\n    "Stop": [\n      { "hooks": [{ "command": "a.sh" }, { "command": "~/.claude/hooks/goal-stop-cap.sh" }] }\n    ]\n  }\n}\n'
    const r = planHooksUninstall(text, P, [STOP], [])
    expect(r.ok && JSON.parse(r.next).hooks.Stop).toEqual([{ hooks: [{ command: 'a.sh' }] }])
  })

  it('uninstall leaves an empty array when the install did not create the key', () => {
    const text = '{\n  "hooks": {\n    "Stop": [\n      { "hooks": [{ "command": "~/.claude/hooks/goal-stop-cap.sh" }] }\n    ]\n  }\n}\n'
    const r = planHooksUninstall(text, P, [STOP], [])
    expect(r.ok && JSON.parse(r.next)).toEqual({ hooks: { Stop: [] } })
  })
})

describe('unifiedDiff', () => {
  it('is empty for equal texts', () => {
    expect(unifiedDiff('f', 'a\nb\n', 'a\nb\n')).toBe('')
  })

  it('prints one hunk with three lines of context and the line numbers of both sides', () => {
    const before = ['1', '2', '3', '4', '5', '6', '7', '8', '9'].join('\n') + '\n'
    const after = ['1', '2', '3', '4', 'five', '6', '7', '8', '9'].join('\n') + '\n'
    expect(unifiedDiff('f', before, after)).toBe(['--- f', '+++ f', '@@ -2,7 +2,7 @@', ' 2', ' 3', ' 4', '-5', '+five', ' 6', ' 7', ' 8'].join('\n'))
  })

  it('splits distant changes into two hunks and handles a whole-file addition and deletion', () => {
    const lines = Array.from({ length: 30 }, (_, i) => `l${i}`)
    const changed = lines.map((line, i) => (i === 2 || i === 27 ? `${line}!` : line))
    expect(unifiedDiff('f', lines.join('\n'), changed.join('\n')).split('\n').filter((line) => line.startsWith('@@'))).toHaveLength(2)
    expect(unifiedDiff('f', '', 'a\n')).toBe('--- f\n+++ f\n@@ -1,0 +1,1 @@\n+a')
    expect(unifiedDiff('f', 'a\n', '')).toBe('--- f\n+++ f\n@@ -1,1 +1,0 @@\n-a')
  })
})
