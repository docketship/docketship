// docketship#408: the real sources behind the four non-GitHub audit scores. A fake process runner stands in for `aws`, `rg` and `knip`; the transcript reader runs over a temp directory the test writes.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { awsBilling, slopRgArgs, slopSource, transcriptFiles, type RunProgram } from '../../../packages/hub/src/audit-sources-live.ts'
import { auditSourcedReposOf } from '../../../packages/hub/src/serve-live.ts'
import { knipFindingCount, repoOfCwd, SLOP_CATALOG, sumRgCounts } from '../../../src/core/audit-sources.ts'
import { RunError } from '../../../src/ports/types.ts'

const NOW = new Date('2026-12-30T09:00:00Z')

describe('awsBilling', () => {
  it('asks Cost Explorer for the month so far under the named profile and sums the unblended cost', async () => {
    const calls: Array<{ file: string; args: readonly string[] }> = []
    const run: RunProgram = async (file, args) => {
      calls.push({ file, args })
      return { stdout: JSON.stringify({ ResultsByTime: [{ Total: { UnblendedCost: { Amount: '100.25' } } }, { Total: { UnblendedCost: { Amount: '20.5' } } }] }), stderr: '' }
    }
    expect(await awsBilling(run, () => NOW).monthToDateUsd('acme-prod')).toBeCloseTo(120.75)
    expect(calls[0]?.file).toBe('aws')
    expect(calls[0]?.args).toEqual(['ce', 'get-cost-and-usage', '--profile', 'acme-prod', '--time-period', 'Start=2026-12-01,End=2026-12-31', '--granularity', 'MONTHLY', '--metrics', 'UnblendedCost', '--output', 'json'])
  })

  it('rejects an answer with no periods, so the night writes no row', async () => {
    await expect(awsBilling(async () => ({ stdout: '{}', stderr: '' }), () => NOW).monthToDateUsd('p')).rejects.toThrow('ResultsByTime')
  })
})

describe('slop source', () => {
  it('counts the catalog with one rg run in the checkout, reading the counts of a run that exits 1 for no match as zero', async () => {
    const calls: Array<{ args: readonly string[]; cwd: string | undefined }> = []
    const run: RunProgram = async (_file, args, opts) => {
      calls.push({ args, cwd: opts?.cwd })
      throw new RunError('rg exited 1', { code: 1, stdout: '' })
    }
    expect(await slopSource(run, () => true).catalogMatches('/work/app')).toBe(0)
    expect(calls[0]?.cwd).toBe('/work/app')
    expect(calls[0]?.args).toEqual(slopRgArgs())
    expect(slopRgArgs().filter((arg) => arg === '-e')).toHaveLength(SLOP_CATALOG.length)
  })

  it('sums the per-file counts rg prints', async () => {
    const run: RunProgram = async () => ({ stdout: './src/a.ts:3\n./src/b.ts:4\n', stderr: '' })
    expect(await slopSource(run, () => true).catalogMatches('/work/app')).toBe(7)
  })

  it('answers null for a checkout that is not on this machine, and rethrows a failed rg', async () => {
    expect(await slopSource(async () => ({ stdout: '', stderr: '' }), () => false).catalogMatches('/gone')).toBeNull()
    const broken: RunProgram = async () => {
      throw new RunError('spawn rg ENOENT', { code: 'ENOENT' })
    }
    await expect(slopSource(broken, () => true).catalogMatches('/work/app')).rejects.toThrow('ENOENT')
  })

  it('runs knip in a checkout that configures it and counts its findings from a run that exits 1', async () => {
    const report = JSON.stringify({ files: ['a.ts'], issues: [{ file: 'b.ts', exports: [{ name: 'x' }, { name: 'y' }], types: [], dependencies: [{ name: 'z' }] }] })
    const calls: Array<{ file: string; args: readonly string[]; cwd: string | undefined }> = []
    const run: RunProgram = async (file, args, opts) => {
      calls.push({ file, args, cwd: opts?.cwd })
      throw new RunError('knip exited 1', { code: 1, stdout: report })
    }
    expect(await slopSource(run, (path) => path === '/work/app/knip.json').knipFindings('/work/app')).toBe(4)
    expect(calls[0]).toEqual({ file: 'pnpm', args: ['exec', 'knip', '--reporter', 'json'], cwd: '/work/app' })
  })

  it('answers null without running knip for a checkout that does not configure it, and fails on output that is no report', async () => {
    let ran = false
    const run: RunProgram = async () => {
      ran = true
      return { stdout: 'not json', stderr: '' }
    }
    expect(await slopSource(run, () => false, () => false).knipFindings('/work/app')).toBeNull()
    expect(ran).toBe(false)
    await expect(slopSource(run, () => true).knipFindings('/work/app')).rejects.toThrow('no JSON report')
  })
})

describe('pure readers', () => {
  it('counts knip files and every list under an issue entry, and reads a non-report as null', () => {
    expect(knipFindingCount(JSON.stringify({ files: ['a'], issues: [{ file: 'x', exports: [1, 2], types: [3] }] }))).toBe(4)
    expect(knipFindingCount('[]')).toBeNull()
    expect(knipFindingCount('oops')).toBeNull()
  })

  it('ignores rg lines that carry no count', () => {
    expect(sumRgCounts('./a.ts:2\nwarning: x\n./b.ts:0\n')).toBe(2)
  })

  it('picks the checkout with the longest directory and recognises a T3 worktree by the checkout’s name', () => {
    const repos = [{ repo: 'acme/app', dir: '/work/app' }, { repo: 'acme/app-docs', dir: '/work/app-docs' }, { repo: 'acme/remote' }]
    expect(repoOfCwd('/work/app-docs/src', repos)).toBe('acme/app-docs')
    expect(repoOfCwd('/work/app/.worktrees/x', repos)).toBe('acme/app')
    expect(repoOfCwd('/home/me/.t3/worktrees/app/t3-1', repos)).toBe('acme/app')
    expect(repoOfCwd('/elsewhere', repos)).toBeNull()
  })
})

describe('transcriptFiles', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('lists session and subagent transcripts under each root and reads a file from a byte offset', async () => {
    const root = mkdtempSync(join(tmpdir(), 'audit-transcripts-'))
    dirs.push(root)
    mkdirSync(join(root, '-work-app', 'sess-1', 'subagents'), { recursive: true })
    writeFileSync(join(root, '-work-app', 'sess-1.jsonl'), 'one\ntwo\n')
    writeFileSync(join(root, '-work-app', 'sess-1', 'subagents', 'agent-a.jsonl'), 'sub\n')
    writeFileSync(join(root, '-work-app', 'notes.txt'), 'ignored')
    const source = transcriptFiles(() => [root, join(root, 'missing')])
    const listed = await source.list()
    expect(listed.map((f) => f.path).sort()).toEqual([join(root, '-work-app', 'sess-1', 'subagents', 'agent-a.jsonl'), join(root, '-work-app', 'sess-1.jsonl')].sort())
    expect(listed.find((f) => f.path.endsWith('sess-1.jsonl'))?.size).toBe(8)
    expect(await source.read(join(root, '-work-app', 'sess-1.jsonl'), 4)).toBe('two\n')
  })
})

describe('auditSourcedReposOf', () => {
  const projects = () => [
    { name: 'app', dir: '/work/app', tracker: 'github acme/app', cloud_profile: 'acme-prod' },
    { name: 'site', dir: '/work/site', tracker: 'github acme/site' },
    { name: 'local', dir: '/work/local' },
  ]

  it('lists each GitHub-tracked registry project with its checkout and the cloud profile its entry names, and leaves out a project with no tracker', () => {
    expect(auditSourcedReposOf(projects, () => false).repos()).toEqual([
      { repo: 'acme/app', dir: '/work/app', cloudProfile: 'acme-prod' },
      { repo: 'acme/site', dir: '/work/site' },
    ])
  })

  it('names as eval repos only the projects whose checkout holds evals/run.ts', () => {
    expect(auditSourcedReposOf(projects, (dir) => dir === '/work/site').evalRepos()).toEqual(['acme/site'])
  })
})
