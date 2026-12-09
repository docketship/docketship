import { mkdirSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { parseArgs } from '../../src/cli.js'
import { runThreads } from '../../src/cli/commands/threads-cli.js'
import type { T3Thread } from '../../src/producer/common/t3db.js'
import { tmpDir } from '../helpers/tmp.js'

// ALIVE-237 (#237): `docketship threads` is the production caller of buildRows. Each thread is flagged against the
// `stall_limit` its repo's registry entry resolves to (CONFIG-5, #199).

let dir: string
let transcripts: string
const now = new Date('2026-10-08T13:00:00Z')

beforeEach(() => {
  dir = tmpDir('threads-cli-')
  transcripts = join(dir, 'transcripts')
  mkdirSync(join(transcripts, 'proj'), { recursive: true })
})
function quietFor(sessionId: string, minutes: number): void {
  const file = join(transcripts, 'proj', `${sessionId}.jsonl`)
  writeFileSync(file, '')
  const at = new Date(now.getTime() - minutes * 60000)
  utimesSync(file, at, at)
}

const thread = (over: Partial<T3Thread>): T3Thread => ({
  threadId: 't1', title: 'one', branch: null, worktreePath: null, projectTitle: 'demo', workspaceRoot: '/repo',
  sessionStatus: 'running', lastError: null, createdAt: '2026-10-08T10:00:00Z', updatedAt: '2026-10-08T12:00:00Z',
  pendingInput: 0, pendingApproval: 0, claudeSessionId: null, prs: [], ...over,
})

function configFor(registry: unknown[], localConfig?: unknown): string {
  const registryPath = join(dir, 'projects.json')
  writeFileSync(registryPath, JSON.stringify(registry))
  // Point at a file under the test dir so a test never reads this machine's local.json.
  const localConfigPath = join(dir, 'local.json')
  if (localConfig !== undefined) writeFileSync(localConfigPath, JSON.stringify(localConfig))
  const configPath = join(dir, 'config.json')
  writeFileSync(configPath, JSON.stringify({
    t3Url: 'http://127.0.0.1:3773',
    registryPath,
    localConfigPath,
    default: { modelSelection: { instanceId: 'claudeAgent', model: 'm' }, runtimeMode: 'full-access', interactionMode: 'default' },
  }))
  return configPath
}

async function run(argv: string[], threads: T3Thread[]): Promise<{ code: number; out: string; err: string }> {
  let out = ''
  let err = ''
  const code = await runThreads(argv, { out: (t) => (out += t), err: (t) => (err += t), readThreads: () => threads, roots: [transcripts], now })
  return { code, out, err }
}

describe('docketship threads', () => {
  it('is a CLI command', () => {
    expect(parseArgs(['threads', '--config', '/c.json'])).toEqual({ command: 'threads', args: ['--config', '/c.json'] })
  })

  it('flags each thread against its own repo stall_limit', async () => {
    // The layout resolves a dir that does not exist on this machine to the bridge clone, so the checkouts are real dirs.
    const fast = join(dir, 'fast')
    const slow = join(dir, 'slow')
    mkdirSync(fast)
    mkdirSync(slow)
    const configPath = configFor([
      { name: 'fast', dir: fast, stall_limit: '20m' },
      { name: 'slow', dir: slow, stall_limit: '90m' },
    ])
    quietFor('s-fast', 45)
    quietFor('s-slow', 45)
    const { code, out } = await run(['--config', configPath], [
      thread({ threadId: 'a', title: 'fast thread', workspaceRoot: fast, claudeSessionId: 's-fast' }),
      thread({ threadId: 'b', title: 'slow thread', workspaceRoot: slow, claudeSessionId: 's-slow' }),
    ])
    expect(code).toBe(0)
    const rows = out.split('\n')
    expect(rows.find((r) => r.includes('fast thread'))).toContain('likely stalled')
    expect(rows.find((r) => r.includes('slow thread'))).toContain('quiet 45m')
  })

  it('reads the default 30m for a thread whose workspace is in no registry entry', async () => {
    const configPath = configFor([{ name: 'fast', dir: '/fast', stall_limit: '90m' }])
    quietFor('s1', 31)
    const { out } = await run(['--config', configPath], [thread({ title: 'stray', workspaceRoot: '/elsewhere', claudeSessionId: 's1' })])
    expect(out).toContain('likely stalled')
  })

  it('says so when no thread is live', async () => {
    const configPath = configFor([])
    const { code, out } = await run(['--config', configPath], [])
    expect(code).toBe(0)
    expect(out).toContain('No live T3 threads')
  })

  // #678: a registry entry carries no `dir` once CONFIG-3 moves it to local.json; readRegistry needs the layout to accept it.
  it('reads a dir-less registry entry through the bridge layout and applies its stall_limit to the checkout local.json names', async () => {
    const checkout = join(dir, 'checkout')
    mkdirSync(checkout)
    const configPath = configFor([{ name: 'slow', stall_limit: '90m' }], { projects: { slow: { dir: checkout } } })
    quietFor('s1', 45)
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      const { code, out } = await run(['--config', configPath], [thread({ title: 'slow thread', workspaceRoot: checkout, claudeSessionId: 's1' })])
      expect(code).toBe(0)
      expect(out).toContain('quiet 45m')
      expect(out).not.toContain('likely stalled')
      expect(stderr.mock.calls.map(([text]) => String(text)).filter((text) => text.includes('skipped'))).toEqual([])
    } finally {
      stderr.mockRestore()
    }
  })
})
