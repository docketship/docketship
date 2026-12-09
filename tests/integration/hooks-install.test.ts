// docketship#3306: `docketship hooks install` and `hooks uninstall` against a temp home, through the command's main function with the real file adapters.
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { realHooksDeps } from '../../src/adapters/hooks-install-live.js'
import { hooksMain } from '../../src/hooks/install.js'
import { tmpDir } from '../helpers/tmp.js'

const ROOT = path.resolve(import.meta.dirname, '../..')
const NOW = new Date('2026-11-13T10:20:30.000Z')

/** Another tool's settings: 4-space indent, no trailing newline, and entries named for the retired claude-conductor. */
const STRANGER = `{
    "model": "x",
    "hooks": {
        "PreToolUse": [
            {
                "matcher": "Bash",
                "hooks": [{ "type": "command", "command": "~/.claude/hooks/rtk-rewrite.sh", "timeout": 8000 }]
            },
            {
                "hooks": [{ "type": "command", "command": "~/.claude/hooks/conductor-pretool.sh" }]
            }
        ],
        "Stop": [{ "hooks": [{ "type": "command", "command": "other-stop.sh" }] }]
    }
}`

function setup(settings?: string) {
  const home = tmpDir('hooks-install-home-')
  const settingsPath = path.join(home, '.claude', 'settings.json')
  if (settings !== undefined) {
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true })
    fs.writeFileSync(settingsPath, settings)
  }
  return { home, settingsPath, hooksDir: path.join(home, '.claude', 'hooks') }
}

interface Run {
  code: number
  out: string
  err: string
  asked: string[]
}

async function run(home: string, argv: string[], opts: { answer?: boolean; interactive?: boolean } = {}): Promise<Run> {
  const out: string[] = []
  const err: string[] = []
  const asked: string[] = []
  const deps = realHooksDeps({
    home,
    packageRoot: ROOT,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    now: () => NOW,
    interactive: opts.interactive ?? true,
    confirm: async (question) => {
      asked.push(question)
      return opts.answer ?? true
    },
  })
  const code = await hooksMain(argv, deps)
  return { code, out: out.join('\n'), err: err.join('\n'), asked }
}

const backups = (settingsPath: string): string[] => fs.readdirSync(path.dirname(settingsPath)).filter((name) => name.startsWith('settings.json.bak-'))
const commands = (settingsPath: string, event: string): string[] => {
  const groups = JSON.parse(fs.readFileSync(settingsPath, 'utf8')).hooks?.[event] ?? []
  return groups.flatMap((group: { hooks: { command: string }[] }) => group.hooks.map((hook) => hook.command))
}

describe('docketship hooks install', () => {
  it('shows the diff, asks, adds goal-stop-cap and gh-app-write to a stranger\'s settings, and backs the file up first', async () => {
    const f = setup(STRANGER)
    const r = await run(f.home, ['install'])
    expect(r.code).toBe(0)
    expect(r.asked).toEqual(['Write these changes?'])
    expect(r.out).toContain('+++ ' + f.settingsPath)
    // The file keeps `"Stop"` on one line, so appending to it rewrites that one line; no other line changes.
    expect(r.out.split('\n').filter((line) => line.startsWith('-') && !line.startsWith('---'))).toEqual(['-        "Stop": [{ "hooks": [{ "type": "command", "command": "other-stop.sh" }] }]'])
    const added = r.out.split('\n').filter((line) => line.startsWith('+') && !line.startsWith('+++')).join('\n')
    expect(added).toContain('~/.claude/hooks/goal-stop-cap.sh')
    expect(added).toContain('~/.claude/hooks/gh-app-write.sh')

    const before = JSON.parse(STRANGER)
    const after = JSON.parse(fs.readFileSync(f.settingsPath, 'utf8'))
    expect(after.model).toBe('x')
    expect(after.hooks.PreToolUse.slice(0, 2)).toEqual(before.hooks.PreToolUse)
    expect(after.hooks.Stop.slice(0, 1)).toEqual(before.hooks.Stop)
    expect(commands(f.settingsPath, 'Stop')).toEqual(['other-stop.sh', '~/.claude/hooks/goal-stop-cap.sh'])
    expect(commands(f.settingsPath, 'PreToolUse')).toEqual(['~/.claude/hooks/rtk-rewrite.sh', '~/.claude/hooks/conductor-pretool.sh', '~/.claude/hooks/gh-app-write.sh'])
    expect(fs.readlinkSync(path.join(f.hooksDir, 'goal-stop-cap.sh'))).toBe(path.join(ROOT, 'hooks', 'goal-stop-cap.sh'))
    expect(fs.readlinkSync(path.join(f.hooksDir, 'gh-app-write.sh'))).toBe(path.join(ROOT, 'hooks', 'gh-app-write.sh'))
    expect(fs.existsSync(path.join(f.hooksDir, 'ask-gate.sh'))).toBe(false)
    expect(backups(f.settingsPath)).toEqual(['settings.json.bak-20261113-102030'])
    expect(fs.readFileSync(path.join(path.dirname(f.settingsPath), 'settings.json.bak-20261113-102030'), 'utf8')).toBe(STRANGER)
  })

  it('removes no entry it did not add: the conductor-named entry stays', async () => {
    const f = setup(STRANGER)
    await run(f.home, ['install', '--yes'])
    expect(commands(f.settingsPath, 'PreToolUse')).toEqual(['~/.claude/hooks/rtk-rewrite.sh', '~/.claude/hooks/conductor-pretool.sh', '~/.claude/hooks/gh-app-write.sh'])
  })

  it('adds ask-gate only with --with-ask-gate', async () => {
    const f = setup(STRANGER)
    await run(f.home, ['install', '--with-ask-gate', '--yes'])
    const groups = JSON.parse(fs.readFileSync(f.settingsPath, 'utf8')).hooks.PreToolUse
    expect(groups).toContainEqual({ matcher: 'AskUserQuestion', hooks: [{ type: 'command', command: '~/.claude/hooks/ask-gate.sh', timeout: 15 }] })
    expect(fs.readlinkSync(path.join(f.hooksDir, 'ask-gate.sh'))).toBe(path.join(ROOT, 'hooks', 'ask-gate.sh'))
  })

  it('writes nothing when the answer is no', async () => {
    const f = setup(STRANGER)
    const r = await run(f.home, ['install'], { answer: false })
    expect(r.code).toBe(0)
    expect(r.out).toContain('Nothing was changed.')
    expect(fs.readFileSync(f.settingsPath, 'utf8')).toBe(STRANGER)
    expect(backups(f.settingsPath)).toEqual([])
    expect(fs.existsSync(f.hooksDir)).toBe(false)
  })

  it('prints the diff and exits 1 without --yes when no terminal can answer', async () => {
    const f = setup(STRANGER)
    const r = await run(f.home, ['install'], { interactive: false })
    expect(r.code).toBe(1)
    expect(r.out).toContain('goal-stop-cap.sh')
    expect(r.err).toContain('--yes')
    expect(fs.readFileSync(f.settingsPath, 'utf8')).toBe(STRANGER)
  })

  it('--dry-run prints the diff and changes nothing', async () => {
    const f = setup(STRANGER)
    const r = await run(f.home, ['install', '--dry-run'])
    expect(r.code).toBe(0)
    expect(r.asked).toEqual([])
    expect(r.out).toContain('Dry run: nothing was changed.')
    expect(fs.readFileSync(f.settingsPath, 'utf8')).toBe(STRANGER)
    expect(fs.existsSync(f.hooksDir)).toBe(false)
  })

  it('a second run changes nothing and writes no second backup', async () => {
    const f = setup(STRANGER)
    await run(f.home, ['install', '--yes'])
    const written = fs.readFileSync(f.settingsPath, 'utf8')
    const r = await run(f.home, ['install', '--yes'])
    expect(r.code).toBe(0)
    expect(r.out).toContain('already installed')
    expect(fs.readFileSync(f.settingsPath, 'utf8')).toBe(written)
    expect(backups(f.settingsPath)).toHaveLength(1)
  })

  it('creates a missing settings file and refuses to overwrite a different file at the link path', async () => {
    const f = setup()
    expect((await run(f.home, ['install', '--yes'])).code).toBe(0)
    expect(commands(f.settingsPath, 'Stop')).toEqual(['~/.claude/hooks/goal-stop-cap.sh'])

    const g = setup(STRANGER)
    fs.mkdirSync(g.hooksDir, { recursive: true })
    fs.writeFileSync(path.join(g.hooksDir, 'goal-stop-cap.sh'), '#!/bin/sh\n# the user\'s own hook\n')
    const r = await run(g.home, ['install', '--yes'])
    expect(r.code).toBe(1)
    expect(r.err).toContain('removes nothing it did not add')
    expect(fs.readFileSync(g.settingsPath, 'utf8')).toBe(STRANGER)
    expect(fs.readFileSync(path.join(g.hooksDir, 'goal-stop-cap.sh'), 'utf8')).toContain("user's own hook")
  })

  it('exits 1 naming the file when settings.json is not JSON, and changes nothing', async () => {
    const f = setup('{ not json')
    const r = await run(f.home, ['install', '--yes'])
    expect(r.code).toBe(1)
    expect(r.err).toContain('not valid JSON')
    expect(fs.readFileSync(f.settingsPath, 'utf8')).toBe('{ not json')
  })
})

describe('docketship hooks uninstall', () => {
  it('restores the original bytes after an install, and removes the links and the manifest', async () => {
    const f = setup(STRANGER)
    await run(f.home, ['install', '--yes'])
    await run(f.home, ['install', '--with-ask-gate', '--yes'])
    expect(fs.readFileSync(f.settingsPath, 'utf8')).not.toBe(STRANGER)
    const r = await run(f.home, ['uninstall'])
    expect(r.code).toBe(0)
    expect(fs.readFileSync(f.settingsPath, 'utf8')).toBe(STRANGER)
    expect(fs.readdirSync(f.hooksDir)).toEqual([])
    expect(fs.existsSync(path.join(f.home, '.local', 'state', 'docketship', 'hooks-install.json'))).toBe(false)
  })

  it('deletes a settings file the install created', async () => {
    const f = setup()
    await run(f.home, ['install', '--yes'])
    await run(f.home, ['uninstall', '--yes'])
    expect(fs.existsSync(f.settingsPath)).toBe(false)
  })

  it('keeps the user\'s later edits: it removes its own entries and leaves the rest', async () => {
    const f = setup(STRANGER)
    await run(f.home, ['install', '--yes'])
    const edited = JSON.parse(fs.readFileSync(f.settingsPath, 'utf8'))
    edited.model = 'edited-after-install'
    fs.writeFileSync(f.settingsPath, JSON.stringify(edited, null, 4))
    const r = await run(f.home, ['uninstall', '--yes'])
    expect(r.code).toBe(0)
    const after = JSON.parse(fs.readFileSync(f.settingsPath, 'utf8'))
    expect(after.model).toBe('edited-after-install')
    expect(commands(f.settingsPath, 'Stop')).toEqual(['other-stop.sh'])
    expect(commands(f.settingsPath, 'PreToolUse')).toEqual(['~/.claude/hooks/rtk-rewrite.sh', '~/.claude/hooks/conductor-pretool.sh'])
    expect(fs.existsSync(path.join(f.hooksDir, 'goal-stop-cap.sh'))).toBe(false)
  })

  it('writes nothing when the answer is no, and with --dry-run', async () => {
    const f = setup(STRANGER)
    await run(f.home, ['install', '--yes'])
    const installed = fs.readFileSync(f.settingsPath, 'utf8')
    expect((await run(f.home, ['uninstall'], { answer: false })).out).toContain('Nothing was changed.')
    expect((await run(f.home, ['uninstall', '--dry-run'])).out).toContain('Dry run: nothing was changed.')
    expect(fs.readFileSync(f.settingsPath, 'utf8')).toBe(installed)
    expect(fs.lstatSync(path.join(f.hooksDir, 'goal-stop-cap.sh')).isSymbolicLink()).toBe(true)
  })

  it('removes an install the retired install-hooks.sh made, which has no manifest, and keeps the neighbours', async () => {
    const f = setup(STRANGER)
    const old = JSON.parse(STRANGER)
    old.hooks.Stop.push({ hooks: [{ type: 'command', command: '~/.claude/hooks/goal-stop-cap.sh', timeout: 15 }] })
    old.hooks.PreToolUse.push({ matcher: 'AskUserQuestion', hooks: [{ type: 'command', command: '~/.claude/hooks/ask-gate.sh', timeout: 15 }] })
    fs.writeFileSync(f.settingsPath, JSON.stringify(old, null, 2))
    fs.mkdirSync(f.hooksDir, { recursive: true })
    for (const name of ['goal-stop-cap', 'ask-gate']) fs.symlinkSync(`/somewhere/picker-live/hooks/${name}.sh`, path.join(f.hooksDir, `${name}.sh`))
    const r = await run(f.home, ['uninstall', '--yes'])
    expect(r.code).toBe(0)
    expect(commands(f.settingsPath, 'Stop')).toEqual(['other-stop.sh'])
    expect(commands(f.settingsPath, 'PreToolUse')).toEqual(['~/.claude/hooks/rtk-rewrite.sh', '~/.claude/hooks/conductor-pretool.sh'])
    expect(fs.readdirSync(f.hooksDir)).toEqual([])
  })

  it('says nothing is installed on a clean home', async () => {
    const f = setup(STRANGER)
    const r = await run(f.home, ['uninstall', '--yes'])
    expect(r.code).toBe(0)
    expect(r.out).toContain('No docketship hooks are installed.')
    expect(fs.readFileSync(f.settingsPath, 'utf8')).toBe(STRANGER)
  })
})
