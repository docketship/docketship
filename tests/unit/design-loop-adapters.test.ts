// docketship#2760: the loop's checkout adapters. The workspace runs on a temp directory; no test spawns a program: `run` is injected.
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createLoopAdapters } from '../../src/adapters/design-loop.ts'
import { FRAME_TARGET } from '../../src/core/design-loop.ts'
import { RunError } from '../../src/ports/types.ts'

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'design-loop-adapters-'))
  mkdirSync(join(root, 'src/frame/page'), { recursive: true })
  writeFileSync(join(root, 'src/frame/page/app.css'), 'a { color: red }\n')
  writeFileSync(join(root, 'src/frame/page/view.ts'), 'export const x = 1\n')
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

type Call = { file: string; args: readonly string[]; opts: { cwd?: string; input?: string; timeoutMs?: number } }

describe('workspace', () => {
  const dir = () => join(root, 'src/frame/page')

  it('reads no change when no file differs', async () => {
    const ws = createLoopAdapters({ root }).workspace(FRAME_TARGET)
    await ws.snapshot()
    expect(await ws.changed()).toBe(false)
  })

  it('sees an edited file, a new file and a deleted file as a change', async () => {
    const ws = createLoopAdapters({ root }).workspace(FRAME_TARGET)
    await ws.snapshot()
    writeFileSync(join(dir(), 'app.css'), 'a { color: blue }\n')
    expect(await ws.changed()).toBe(true)
    await ws.restore()
    expect(await ws.changed()).toBe(false)
    writeFileSync(join(dir(), 'new.ts'), 'x')
    expect(await ws.changed()).toBe(true)
    await ws.restore()
    rmSync(join(dir(), 'view.ts'))
    expect(await ws.changed()).toBe(true)
  })

  it('restores edited and deleted files and removes files a change added', async () => {
    const ws = createLoopAdapters({ root }).workspace(FRAME_TARGET)
    await ws.snapshot()
    writeFileSync(join(dir(), 'app.css'), 'a { color: blue }\n')
    rmSync(join(dir(), 'view.ts'))
    mkdirSync(join(dir(), 'extra'))
    writeFileSync(join(dir(), 'extra/new.ts'), 'x')
    await ws.restore()
    expect(readFileSync(join(dir(), 'app.css'), 'utf8')).toBe('a { color: red }\n')
    expect(readFileSync(join(dir(), 'view.ts'), 'utf8')).toBe('export const x = 1\n')
    expect(existsSync(join(dir(), 'extra/new.ts'))).toBe(false)
    expect(readdirSync(dir()).sort()).toEqual(['app.css', 'extra', 'view.ts'])
  })
})

describe('steps', () => {
  const run = (fail?: RunError) => {
    const calls: Call[] = []
    return { calls, run: async (file: string, args: readonly string[], opts: Call['opts'] = {}) => { calls.push({ file, args, opts }); if (fail) throw fail; return { stdout: '', stderr: '' } } }
  }

  it('runs the change command in the checkout with the brief on stdin', async () => {
    const r = run()
    await createLoopAdapters({ root, command: ['my-model', '-p'], run: r.run }).change('the brief')
    expect(r.calls).toEqual([{ file: 'my-model', args: ['-p'], opts: expect.objectContaining({ cwd: root, input: 'the brief' }) }])
  })

  it('runs claude with edit permission when no command is configured', async () => {
    const r = run()
    await createLoopAdapters({ root, run: r.run }).change('b')
    expect(r.calls[0]?.file).toBe('claude')
    expect(r.calls[0]?.args).toContain('acceptEdits')
  })

  it('builds with pnpm build and runs the guard tests at low priority, both in the checkout', async () => {
    const r = run()
    const adapters = createLoopAdapters({ root, run: r.run })
    await adapters.build()
    await adapters.guard(FRAME_TARGET)
    expect(r.calls[0]).toMatchObject({ file: 'pnpm', args: ['build'], opts: { cwd: root } })
    expect(r.calls[1]).toMatchObject({ file: 'nice', args: ['-n', '10', ...FRAME_TARGET.guard], opts: { cwd: root } })
  })

  it('names the program, its exit code and the end of its output when a step fails', async () => {
    const r = run(new RunError('x', { code: 1, stdout: `${'noise '.repeat(500)}\n1 failed: frame-page.test.tsx`, stderr: '' }))
    await expect(createLoopAdapters({ root, run: r.run }).guard(FRAME_TARGET)).rejects.toThrow(/nice exited 1: [\s\S]*1 failed: frame-page.test.tsx/)
  })

  it('puts the required elements a failed guard names ahead of the output tail, so the round\'s reason names the hidden element (#2904)', async () => {
    const stdout = [
      ' FAIL  tests/unit/frame-page.test.tsx > the top bar > shows the heartbeat dot',
      '+   "required element .topbar .heartbeat is hidden (display: none)",',
      '+   "required element .topbar .heartbeat is hidden (display: none)",',
      'noise '.repeat(500),
      ' Tests  1 failed | 93 passed (94)',
    ].join('\n')
    const r = run(new RunError('x', { code: 1, stdout, stderr: '' }))
    await expect(createLoopAdapters({ root, run: r.run }).guard(FRAME_TARGET)).rejects.toThrow(
      /^nice exited 1 \(required element \.topbar \.heartbeat is hidden \(display: none\)\): [\s\S]*1 failed \| 93 passed/,
    )
  })

  it('says a step timed out', async () => {
    const r = run(new RunError('x', { killed: true }))
    await expect(createLoopAdapters({ root, run: r.run }).build()).rejects.toThrow('pnpm timed out')
  })
})
