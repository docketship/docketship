// docketship#3306: `docketship uninstall` against a temp home, through the command's main function with the real file adapters and a recorded `launchctl` / `tailscale`.
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { realHooksDeps } from '../../src/adapters/hooks-install-live.js'
import { realUninstallDeps } from '../../src/adapters/uninstall-live.js'
import { hooksMain } from '../../src/hooks/install.js'
import { uninstallMachine } from '../../src/onboard/uninstall.js'
import { CLAUDE_MD_START, renderManagedBlock } from '../../src/skills/claude-instructions.js'
import { tmpDir } from '../helpers/tmp.js'

const ROOT = path.resolve(import.meta.dirname, '../..')
const SETTINGS = '{\n  "model": "x",\n  "hooks": {\n    "Stop": [\n      { "hooks": [{ "type": "command", "command": "other-stop.sh" }] }\n    ]\n  }\n}\n'
const SERVE_8977 = JSON.stringify({ TCP: { '8977': { HTTPS: true } }, Web: { 'mac.example.net:8977': { Handlers: { '/': { Proxy: 'http://localhost:8977' } } } } })
const SERVE_OTHER = JSON.stringify({ TCP: { '8977': { HTTPS: true } }, Web: { 'mac.example.net:8977': { Handlers: { '/': { Proxy: 'http://localhost:9000' } } } } })
const CLAUDE_MD_USER_TEXT = '# My rules\n\nAlways use pnpm.\n'
const put = (file: string, text: string): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

/** A home with the hub, the agent and a verify-daily job loaded, the hooks installed, two skills, a config dir and a state dir. */
async function machine(serve = SERVE_8977) {
  const home = tmpDir('uninstall-home-')
  const agents = path.join(home, 'Library', 'LaunchAgents')
  for (const label of ['docketship-hub', 'docketship-agent', 'verify-daily']) put(path.join(agents, `com.docketship.${label}.plist`), '<plist/>')
  put(path.join(agents, 'com.other.tool.plist'), '<plist/>')
  const settings = path.join(home, '.claude', 'settings.json')
  put(settings, SETTINGS)
  fs.mkdirSync(path.join(home, '.claude', 'skills', 'docketship-conductor'), { recursive: true })
  put(path.join(home, '.claude', 'skills', 'docketship-conductor', 'SKILL.md'), 'skill')
  fs.symlinkSync('/somewhere/skills/docketship-issue-loop', path.join(home, '.claude', 'skills', 'docketship-issue-loop'))
  fs.symlinkSync('/somewhere/skills/docketship', path.join(home, '.claude', 'skills', 'docketship'))
  put(path.join(home, '.claude', 'skills', 'someone-elses-skill', 'SKILL.md'), 'keep')
  put(path.join(home, '.claude', 'CLAUDE.md'), `${CLAUDE_MD_USER_TEXT}\n${renderManagedBlock()}`)
  put(path.join(home, '.config', 'docketship', 'env'), 'DOCKETSHIP_HUB_TOKEN=secret\nDOCKETSHIP_HUB_URL=http://127.0.0.1:8977\n')
  put(path.join(home, '.local', 'state', 'docketship', 'hub-state.sqlite'), 'rows')
  put(path.join(home, 'Library', 'Logs', 'docketship', 'hub.stdout.log'), 'log line')
  const hooks = (out: string[]) => realHooksDeps({ home, packageRoot: ROOT, out: (l) => out.push(l), err: (l) => out.push(l), interactive: false, now: () => new Date('2026-11-13T10:20:30Z') })
  await hooksMain(['install', '--with-ask-gate', '--yes'], hooks([]))
  return { home, settings, agents, serve }
}

async function uninstall(m: Awaited<ReturnType<typeof machine>>, argv: string[], opts: { answer?: boolean; interactive?: boolean; platform?: NodeJS.Platform } = {}) {
  const out: string[] = []
  const err: string[] = []
  const calls: string[] = []
  const hooks = realHooksDeps({ home: m.home, packageRoot: ROOT, out: (l) => out.push(l), err: (l) => err.push(l), interactive: false })
  const deps = realUninstallDeps({
    platform: opts.platform ?? 'darwin',
    home: m.home,
    uid: 501,
    hooks,
    configDir: path.join(m.home, '.config', 'docketship'),
    run: async (file, args) => {
      calls.push([file, ...args].join(' '))
      return file === 'tailscale' && args[0] === 'serve' && args[1] === 'status' ? m.serve : ''
    },
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    interactive: opts.interactive ?? true,
    confirm: async () => opts.answer ?? true,
  })
  const code = await uninstallMachine(argv, deps)
  return { code, out: out.join('\n'), lines: out, err: err.join('\n'), calls }
}

const exists = (...parts: string[]): boolean => {
  try {
    fs.lstatSync(path.join(...parts))
    return true
  } catch {
    return false
  }
}

describe('docketship uninstall --dry-run', () => {
  it('lists every launchd job, hook and skill, lists nothing under the config directory, and changes nothing', async () => {
    const m = await machine()
    const before = fs.readFileSync(m.settings, 'utf8')
    const r = await uninstall(m, ['--dry-run'])
    expect(r.code).toBe(0)
    expect(r.calls.filter((c) => !c.startsWith('tailscale serve status'))).toEqual([])
    for (const label of ['docketship-hub', 'docketship-agent', 'verify-daily']) expect(r.out).toContain(`com.docketship.${label}`)
    expect(r.out).not.toContain('com.other.tool')
    expect(r.out).toContain('goal-stop-cap.sh')
    expect(r.out).toContain('ask-gate.sh')
    expect(r.out).toContain(path.join(m.home, '.claude', 'skills', 'docketship-issue-loop'))
    expect(r.out).toContain(path.join(m.home, '.claude', 'skills', 'docketship-conductor'))
    expect(r.out).toContain(path.join(m.home, '.claude', 'skills', 'docketship'))
    expect(r.out).toContain('CLAUDE.md instructions:')
    expect(r.out).toContain(`remove docketship block from ${path.join(m.home, '.claude', 'CLAUDE.md')}`)
    expect(r.out).not.toContain('someone-elses-skill')
    expect(r.out).toContain('the https mapping on port 8977')
    // Listed items are the indented lines; the config directory is named only on the "Kept" line.
    expect(r.lines.filter((line) => line.startsWith('  ') && line.includes(`${path.sep}.config${path.sep}docketship`))).toEqual([])
    expect(r.out).toContain('Kept (pass --purge to remove)')
    expect(fs.readFileSync(m.settings, 'utf8')).toBe(before)
    expect(fs.readFileSync(path.join(m.home, '.claude', 'CLAUDE.md'), 'utf8')).toContain(CLAUDE_MD_START)
    expect(exists(m.agents, 'com.docketship.docketship-hub.plist')).toBe(true)
    expect(exists(m.home, '.claude', 'hooks', 'goal-stop-cap.sh')).toBe(true)
  })

  it('lists the hooks of an install the retired shell script made, which has no manifest', async () => {
    const m = await machine()
    fs.rmSync(path.join(m.home, '.local', 'state', 'docketship', 'hooks-install.json'))
    const r = await uninstall(m, ['--dry-run'])
    expect(r.out).toContain('link ' + path.join(m.home, '.claude', 'hooks', 'goal-stop-cap.sh'))
  })
})

describe('docketship uninstall', () => {
  it('unloads and removes each job, the hooks, the skills and the serve mapping; keeps the config and state directories and other tools', async () => {
    const m = await machine()
    const r = await uninstall(m, ['--yes'])
    expect(r.code).toBe(0)
    for (const label of ['docketship-hub', 'docketship-agent', 'verify-daily']) {
      expect(r.calls).toContain(`launchctl bootout gui/501 ${path.join(m.agents, `com.docketship.${label}.plist`)}`)
      expect(exists(m.agents, `com.docketship.${label}.plist`)).toBe(false)
    }
    expect(exists(m.agents, 'com.other.tool.plist')).toBe(true)
    expect(r.calls).toContain('tailscale serve --https=8977 off')
    expect(fs.readFileSync(m.settings, 'utf8')).toBe(SETTINGS)
    expect(fs.readdirSync(path.join(m.home, '.claude', 'hooks'))).toEqual([])
    expect(exists(m.home, '.claude', 'skills', 'docketship-issue-loop')).toBe(false)
    expect(exists(m.home, '.claude', 'skills', 'docketship-conductor')).toBe(false)
    expect(exists(m.home, '.claude', 'skills', 'docketship')).toBe(false)
    expect(r.out).toContain(`removed docketship instructions from ${path.join(m.home, '.claude', 'CLAUDE.md')}`)
    expect(fs.readFileSync(path.join(m.home, '.claude', 'CLAUDE.md'), 'utf8')).toBe(CLAUDE_MD_USER_TEXT)
    expect(exists(m.home, '.claude', 'skills', 'someone-elses-skill', 'SKILL.md')).toBe(true)
    expect(exists(m.home, '.config', 'docketship', 'env')).toBe(true)
    expect(exists(m.home, '.local', 'state', 'docketship', 'hub-state.sqlite')).toBe(true)
  })

  it('#5178: lists and removes the copy setup installed under ~/.local/share/docketship, without --purge', async () => {
    const m = await machine()
    put(path.join(m.home, '.local', 'share', 'docketship', '1.0.0', 'node_modules', 'docketship', 'dist', 'cli.js'), '// cli')
    put(path.join(m.home, '.local', 'share', 'other-tool', 'keep.txt'), 'keep')
    const dry = await uninstall(m, ['--dry-run'])
    expect(dry.lines).toContain(`  ${path.join(m.home, '.local', 'share', 'docketship')}`)
    expect(exists(m.home, '.local', 'share', 'docketship', '1.0.0')).toBe(true)
    const r = await uninstall(m, ['--yes'])
    expect(r.code).toBe(0)
    expect(exists(m.home, '.local', 'share', 'docketship')).toBe(false)
    expect(exists(m.home, '.local', 'share', 'other-tool', 'keep.txt')).toBe(true)
  })

  it('--purge also removes the config and state directories', async () => {
    const m = await machine()
    const r = await uninstall(m, ['--yes', '--purge'])
    expect(r.code).toBe(0)
    expect(exists(m.home, '.config', 'docketship')).toBe(false)
    expect(exists(m.home, '.local', 'state', 'docketship')).toBe(false)
    expect(exists(m.home, 'Library', 'Logs', 'docketship')).toBe(false)
    expect(exists(m.home, '.claude', 'settings.json')).toBe(true)
  })

  it('#3305: without --purge keeps the launchd log directory and names it', async () => {
    const m = await machine()
    const r = await uninstall(m, ['--yes'])
    expect(r.code).toBe(0)
    expect(exists(m.home, 'Library', 'Logs', 'docketship', 'hub.stdout.log')).toBe(true)
    expect(r.out).toContain(path.join(m.home, 'Library', 'Logs', 'docketship'))
  })

  it.each([
    ['--dry-run', ['--dry-run']],
    ['--yes', ['--yes']],
    ['--yes --purge', ['--yes', '--purge']],
  ])('#5215: on Linux, %s names the journal and no Library/Logs path', async (_name, argv) => {
    const home = tmpDir('uninstall-linux-')
    put(path.join(home, '.config', 'systemd', 'user', 'docketship-hub.service'), '[Unit]')
    put(path.join(home, '.config', 'docketship', 'env'), 'DOCKETSHIP_HUB_URL=http://127.0.0.1:8977\n')
    const m = { home, settings: path.join(home, '.claude', 'settings.json'), agents: path.join(home, 'Library', 'LaunchAgents'), serve: '' }
    const r = await uninstall(m, argv, { platform: 'linux' })
    expect(r.code).toBe(0)
    expect(`${r.out}\n${r.err}`).not.toContain('Library/Logs')
    expect(r.out).toContain('journalctl --user -u docketship-hub')
  })

  it('leaves a tailscale serve mapping that proxies to another local port', async () => {
    const m = await machine(SERVE_OTHER)
    const r = await uninstall(m, ['--yes'])
    expect(r.calls.some((c) => c.startsWith('tailscale serve --https'))).toBe(false)
  })

  it('removes nothing when the answer is no, or when no terminal can answer without --yes', async () => {
    const m = await machine()
    expect((await uninstall(m, [], { answer: false })).out).toContain('Nothing was changed.')
    const r = await uninstall(m, [], { interactive: false })
    expect(r.code).toBe(1)
    expect(r.err).toContain('--yes')
    expect(exists(m.agents, 'com.docketship.docketship-hub.plist')).toBe(true)
    expect(exists(m.home, '.claude', 'hooks', 'goal-stop-cap.sh')).toBe(true)
  })

  it('on a clean home prints empty sections and exits 0', async () => {
    const home = tmpDir('uninstall-clean-')
    const m = { home, settings: path.join(home, '.claude', 'settings.json'), agents: path.join(home, 'Library', 'LaunchAgents'), serve: '' }
    const r = await uninstall(m, ['--yes'])
    expect(r.code).toBe(0)
    expect(r.out).toContain('docketship is uninstalled.')
  })

  it('refuses an unknown flag with the usage line', async () => {
    const m = await machine()
    const r = await uninstall(m, ['--everything'])
    expect(r.code).toBe(2)
    expect(r.err).toContain('usage: docketship uninstall [--dry-run] [--purge] [--yes]')
  })
})
