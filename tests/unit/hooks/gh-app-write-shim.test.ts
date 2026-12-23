// docketship#360: hooks/gh-app-write.sh answers a command that cannot name `gh` without starting Node.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const SHIM = path.resolve(__dirname, '../../../hooks/gh-app-write.sh')

let dir: string
let log: string

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-app-write-shim-'))
  log = path.join(dir, 'node-calls.log')
  fs.writeFileSync(path.join(dir, 'cli.js'), '')
  fs.writeFileSync(path.join(dir, 'node'), `#!/bin/sh\necho "$@" >> '${log}'\ncat > /dev/null\n`, { mode: 0o755 })
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

/** Runs the shim with the recording Node stub; returns how many times the stub started. */
function run(command: string): { calls: number; status: number | null } {
  const payload = JSON.stringify({ tool_name: 'Bash', tool_input: { command } })
  const result = spawnSync('/bin/sh', [SHIM], {
    input: payload,
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', HOME: dir, DOCKETSHIP_NODE: path.join(dir, 'node'), DOCKETSHIP_CLI: path.join(dir, 'cli.js') },
  })
  const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter((l) => l !== '').length : 0
  return { calls, status: result.status }
}

describe('hooks/gh-app-write.sh', () => {
  it('starts Node 0 times for a command that never names gh', () => {
    expect(run('git status --short')).toEqual({ calls: 0, status: 0 })
  })

  it('starts Node once for a command that names gh', () => {
    expect(run('gh pr comment 1 -b hi')).toEqual({ calls: 1, status: 0 })
  })

  it('starts Node once for a command that spells gh with a JSON escape', () => {
    // JSON.stringify leaves the backslash as `\\u0067h`; write the raw escape the way a hook payload carries it.
    const payload = '{"tool_name":"Bash","tool_input":{"command":"\\u0067h pr comment 1 -b hi"}}'
    const result = spawnSync('/bin/sh', [SHIM], {
      input: payload,
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', HOME: dir, DOCKETSHIP_NODE: path.join(dir, 'node'), DOCKETSHIP_CLI: path.join(dir, 'cli.js') },
    })
    expect(result.status).toBe(0)
    expect(fs.readFileSync(log, 'utf8').split('\n').filter((l) => l !== '')).toHaveLength(1)
  })

  it('matches gh in any letter case, as the rule does', () => {
    expect(run('GH pr comment 1 -b hi').calls).toBe(1)
  })

  it('forwards the payload to Node unchanged', () => {
    const payload = '{"tool_name":"Bash","tool_input":{"command":"gh pr comment 1 -b hi"}}\n'
    fs.writeFileSync(path.join(dir, 'node'), `#!/bin/sh\ncat > '${path.join(dir, 'stdin.txt')}'\n`, { mode: 0o755 })
    spawnSync('/bin/sh', [SHIM], {
      input: payload,
      env: { PATH: process.env.PATH ?? '', HOME: dir, DOCKETSHIP_NODE: path.join(dir, 'node'), DOCKETSHIP_CLI: path.join(dir, 'cli.js') },
    })
    expect(fs.readFileSync(path.join(dir, 'stdin.txt'), 'utf8').trim()).toBe(payload.trim())
  })
})
