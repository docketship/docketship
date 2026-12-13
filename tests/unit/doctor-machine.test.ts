// #3307: `docketship doctor` prints one line per machine check, names the supported T3 Code range, and names each missing piece.
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { runDoctor } from '../../src/cli/commands/doctor-cli.js'
import type { DoctorProbes } from '../../src/cli/commands/doctor-machine.js'
import { SUPPORTED_T3, supportedT3Range } from '../../src/t3/supported.js'
import { T3_READ_SCHEMA } from '../../src/t3/read-schema.js'
import { tmpDir } from '../helpers/tmp.js'

/** A registry with no GitHub tracker, so the tracker pass makes no `gh` call. */
function registry(): string {
  const path = join(tmpDir('docketship-doctor-machine-'), 'projects.json')
  writeFileSync(path, JSON.stringify([{ name: 'local', dir: '/work/local' }]))
  return path
}

function allColumns(): Record<string, string[]> {
  return Object.fromEntries(Object.entries(T3_READ_SCHEMA).map(([table, columns]) => [table, [...columns, 'extra_column']]))
}

/** Probes for a healthy machine; a test overrides the one piece it breaks. */
function probes(over: Partial<DoctorProbes> = {}, columns: Record<string, string[]> = allColumns()): DoctorProbes {
  return {
    nodeVersion: '24.1.0',
    nodeRange: '>=24',
    run: async (file) => (file === 'tailscale' ? JSON.stringify({ Self: { DNSName: 'hub.example.test.' } }) : `${file} 1.0.0`),
    t3Environment: async () => ({ serverVersion: '0.1.8', orchestrationProtocolVersion: SUPPORTED_T3.protocol }),
    t3DbPath: '/home/u/.t3/userdata/statev2.sqlite',
    t3Columns: (table) => columns[table] ?? null,
    t3Url: 'http://127.0.0.1:3773',
    hubToken: 'set',
    config: { githubApp: true, stateStore: 'sqlite', relay: false },
    ...over,
  }
}

async function doctor(machine: DoctorProbes): Promise<{ code: number; text: string }> {
  const lines: string[] = []
  const code = await runDoctor(['--registry', registry(), '--config', join(tmpDir('docketship-doctor-noconfig-'), 'no-such-config.json')], { out: (line) => void lines.push(line), err: (line) => void lines.push(line), machine })
  return { code, text: lines.join('\n') }
}

describe('docketship doctor machine checks (#3307)', () => {
  it('fails the T3 line, names the supported range and exits 1 when T3 reports protocol 3', async () => {
    const { code, text } = await doctor(probes({ t3Environment: async () => ({ serverVersion: '0.2.0', orchestrationProtocolVersion: 3 }) }))
    expect(code).toBe(1)
    const line = text.split('\n').find((l) => l.startsWith('fail t3 '))
    expect(line).toBeDefined()
    expect(line).toContain('protocol 3')
    expect(line).toContain(supportedT3Range())
  })

  it('names the column a T3 database lacks', async () => {
    const columns = allColumns()
    columns.orchestration_v2_projection_runs = columns.orchestration_v2_projection_runs!.filter((c) => c !== 'requested_at')
    const { code, text } = await doctor(probes({}, columns))
    expect(code).toBe(1)
    expect(text).toContain('fail t3-database')
    expect(text).toContain('orchestration_v2_projection_runs.requested_at')
  })

  it('names a missing table', async () => {
    const columns = allColumns()
    delete columns.orchestration_v2_projection_subagents
    const { text } = await doctor(probes({}, columns))
    expect(text).toContain('orchestration_v2_projection_subagents (table)')
  })

  it('prints one ok line per check and exits 0 on a healthy machine, with the relay marked optional', async () => {
    const { code, text } = await doctor(probes())
    expect(code).toBe(0)
    for (const name of ['node', 'tailscale', 't3 ', 't3-database', 'claude', 'gh', 'github-app', 'state-store sqlite', 'agent-link', 'relay']) {
      expect(text.split('\n').some((l) => new RegExp(`^(ok|skip) ${name}`).test(l)), name).toBe(true)
    }
    expect(text).toContain('skip relay')
    expect(text).not.toMatch(/redis/i)
    expect(text).toContain('https://hub.example.test/')
  })

  it('docketship#3: the agent-link line names the named API token as well as the shared token', async () => {
    expect((await doctor(probes())).text).toContain('ok agent-link DOCKETSHIP_API_TOKEN or DOCKETSHIP_HUB_TOKEN is set')
    expect((await doctor(probes({ hubToken: 'unset' }))).text).toContain('skip agent-link: neither DOCKETSHIP_API_TOKEN nor DOCKETSHIP_HUB_TOKEN is set')
  })

  it('names the fix on each failing line and never prints the store URL', async () => {
    const { code, text } = await doctor(
      probes({
        nodeVersion: '22.1.0',
        run: async (file) => {
          throw new Error(`${file}: command not found`)
        },
        config: { githubApp: false, stateStore: undefined, relay: false },
      }),
    )
    expect(code).toBe(1)
    for (const name of ['node', 'tailscale', 'claude', 'gh', 'github-app', 'state-store']) {
      expect(text, name).toMatch(new RegExp(`fail ${name}[^\\n]*fix: `))
    }
  })

  it('fails the state-store line, without naming the scheme, when the config points at a store the hub cannot open', async () => {
    const { code, text } = await doctor(probes({ config: { githubApp: true, stateStore: 'postgres', relay: false } }))
    expect(code).toBe(1)
    expect(text).toMatch(/fail state-store[^\n]*fix: [^\n]*sqlite:<path>/)
    expect(text).not.toContain('postgres')
  })

  it('docs/t3-code.md states the supported range', () => {
    expect(readFileSync(join(import.meta.dirname, '../../docs/t3-code.md'), 'utf8')).toContain(supportedT3Range())
  })
})
