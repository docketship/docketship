// scripts/tool-wait.ts: the pure parts that turn a Bash command into a ranking key.
import { describe, expect, it } from 'vitest'
import { commandKey, familyOf, groupOf } from '../../scripts/tool-wait.js'

describe('commandKey', () => {
  it.each([
    ['git status --short', 'git status'],
    ['cd /tmp/x && pnpm exec vitest run a.test.ts', 'pnpm exec vitest'],
    ['cd /tmp/x\ngit -C /tmp/y push origin HEAD', 'git push'],
    ['S=$(ls -d /tmp/*/x | head -1); jq -r .a "$S"', 'jq'],
    ['FOO=1 BAR="a b" nice -n 10 pnpm test:full > log 2>&1', 'pnpm test:full'],
    ['until grep -q "^exit=" log; do sleep 5; done', 'until: sleep'],
    ['for n in 1 2; do gh pr view $n; done', 'for: gh pr view'],
    ['scripts/test.sh guards', 'test.sh guards'],
    ['/usr/bin/grep -n x file', 'grep'],
  ])('%s -> %s', (command, key) => {
    expect(commandKey(command)).toBe(key)
  })
})

describe('familyOf', () => {
  it.each([
    ['until grep -q done log; do sleep 5; done', 'sleep'],
    ['pnpm typecheck && pnpm test:affected', 'vitest'],
    ['git push -u origin HEAD', 'git-push'],
    ['gh pr checks 12 --watch', 'ci-watch'],
    ['rg -n foo src', 'search'],
    ['wc -l file', 'other'],
  ])('%s -> %s', (command, family) => {
    expect(familyOf(command)).toBe(family)
  })
})

describe('groupOf', () => {
  it('names the first group whose substring the folder name holds, else other', () => {
    const groups: [string, string][] = [['app', 'sites-app'], ['tools', 'tools']]
    expect(groupOf('-Users-me-Sites-app-web', groups)).toBe('app')
    expect(groupOf('-Users-me-tools', groups)).toBe('tools')
    expect(groupOf('-Users-me-notes', groups)).toBe('other')
  })
})
