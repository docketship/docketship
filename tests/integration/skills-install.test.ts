// docketship#3422: `docketship skills install` against a temp home, through the command's main function with the real file adapters, and `docketship uninstall` reading back what it wrote.
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { realHooksDeps } from '../../src/adapters/hooks-install-live.js'
import { realSkillsDeps } from '../../src/adapters/skills-install-live.js'
import { sha256 } from '../../src/core/hooks-settings.js'
import { realUninstallDeps } from '../../src/adapters/uninstall-live.js'
import { AGENT_INSTRUCTIONS_BODY, CLAUDE_MD_END, CLAUDE_MD_START } from '../../src/skills/claude-instructions.js'
import { skillsMain } from '../../src/skills/install.js'
import { uninstallMachine } from '../../src/onboard/uninstall.js'
import { tmpDir } from '../helpers/tmp.js'

const ROOT = path.resolve(import.meta.dirname, '../..')
const SKILLS = ['docketship']
const LEGACY_SKILLS = ['docketship-issue-loop', 'docketship-conductor']
const COMMANDS = ['dag', 'next', 'status']

interface Run {
  code: number
  out: string
  err: string
  /** Output lines and each question, in the order they happened. */
  events: string[]
}

async function install(home: string, argv: string[], opts: { answer?: boolean; interactive?: boolean; packageRoot?: string } = {}): Promise<Run> {
  const events: string[] = []
  const err: string[] = []
  const deps = realSkillsDeps({
    home,
    packageRoot: opts.packageRoot ?? ROOT,
    out: (line) => events.push(line),
    err: (line) => err.push(line),
    interactive: opts.interactive ?? true,
    confirm: async (question) => {
      events.push(`ASK ${question}`)
      return opts.answer ?? true
    },
  })
  const code = await skillsMain(['install', ...argv], deps)
  return { code, out: events.join('\n'), err: err.join('\n'), events }
}

/** Every file and symlink under `dir`, as a path mapped to what a change would alter: a link's target, or a file's text and mtime. Symlinks are not followed. */
function snapshot(dir: string): Map<string, string> {
  const found = new Map<string, string>()
  const walk = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name)
      if (entry.isSymbolicLink()) found.set(full, `-> ${fs.readlinkSync(full)}`)
      else if (entry.isDirectory()) walk(full)
      else found.set(full, `${fs.readFileSync(full, 'utf8')}@${fs.statSync(full).mtimeMs}`)
    }
  }
  if (fs.existsSync(dir)) walk(dir)
  return found
}

const homeFiles = (home: string): string[] => [...snapshot(home).keys()].sort()
const skillPath = (home: string, name: string): string => path.join(home, '.claude', 'skills', name)
const claudeMdPath = (home: string): string => path.join(home, '.claude', 'CLAUDE.md')
const commandPath = (home: string, name: string): string => path.join(home, '.claude', 'commands', `${name}.md`)
const manifestPath = (home: string): string => path.join(home, '.local', 'state', 'docketship', 'skills-install.json')

/** What an older docketship's `skills install --with-commands` left behind: the three command files and their manifest entries. `docketship uninstall` still removes them. */
function seedOlderCommandCopies(home: string): void {
  const manifest = JSON.parse(fs.readFileSync(manifestPath(home), 'utf8')) as { commands: Array<{ path: string; sha256: string }> }
  fs.mkdirSync(path.dirname(commandPath(home, 'dag')), { recursive: true })
  for (const name of COMMANDS) {
    const text = `# the ${name} command an older docketship copied\n`
    fs.writeFileSync(commandPath(home, name), text)
    manifest.commands.push({ path: commandPath(home, name), sha256: sha256(text) })
  }
  fs.writeFileSync(manifestPath(home), `${JSON.stringify(manifest, null, 2)}\n`)
}

async function uninstall(home: string, argv: string[]) {
  const out: string[] = []
  const err: string[] = []
  const hooks = realHooksDeps({ home, packageRoot: ROOT, out: (l) => out.push(l), err: (l) => err.push(l), interactive: false })
  const deps = realUninstallDeps({
    platform: 'darwin',
    home,
    uid: 501,
    hooks,
    configDir: path.join(home, '.config', 'docketship'),
    run: async () => '',
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    interactive: false,
  })
  const code = await uninstallMachine(argv, deps)
  return { code, lines: out, out: out.join('\n'), err: err.join('\n') }
}

describe('docketship skills install', () => {
  it('prints every path, asks, then links the shipped skill and writes the instructions block', async () => {
    const home = tmpDir('skills-install-home-')
    const r = await install(home, [])
    expect(r.code).toBe(0)
    const ask = r.events.findIndex((event) => event.startsWith('ASK '))
    expect(ask).toBeGreaterThan(-1)
    for (const name of SKILLS) {
      const printed = r.events.findIndex((event) => event.includes(skillPath(home, name)))
      expect(printed, `${name} printed before the question`).toBeGreaterThan(-1)
      expect(printed).toBeLessThan(ask)
      expect(fs.readlinkSync(skillPath(home, name))).toBe(path.join(ROOT, 'skills', name))
    }
    const mdPrinted = r.events.findIndex((event) => event.includes(`Update ${claudeMdPath(home)}`))
    expect(mdPrinted).toBeGreaterThan(-1)
    expect(mdPrinted).toBeLessThan(ask)
    const md = fs.readFileSync(claudeMdPath(home), 'utf8')
    expect(md).toBe(`${CLAUDE_MD_START}\n${AGENT_INSTRUCTIONS_BODY}\n${CLAUDE_MD_END}\n`)
    expect(fs.existsSync(path.join(home, '.claude', 'commands'))).toBe(false)
  })

  it('keeps the text already in CLAUDE.md and adds the block after it once', async () => {
    const home = tmpDir('skills-install-home-')
    fs.mkdirSync(path.dirname(claudeMdPath(home)), { recursive: true })
    fs.writeFileSync(claudeMdPath(home), '# My rules\n\nAlways use pnpm.\n')
    expect((await install(home, ['--yes'])).code).toBe(0)
    const md = fs.readFileSync(claudeMdPath(home), 'utf8')
    expect(md.startsWith('# My rules\n\nAlways use pnpm.\n\n')).toBe(true)
    expect(md.split(CLAUDE_MD_START)).toHaveLength(2)
    // A second run finds the block current and changes nothing.
    const before = snapshot(home)
    const again = await install(home, ['--yes'])
    expect(again.out).toContain('Nothing changed.')
    expect(snapshot(home)).toEqual(before)
  })

  it('rewrites a stale block in place and reports only that change', async () => {
    const home = tmpDir('skills-install-home-')
    await install(home, ['--yes'])
    fs.writeFileSync(claudeMdPath(home), `top\n\n${CLAUDE_MD_START}\nold wording\n${CLAUDE_MD_END}\n\nbottom\n`)
    const r = await install(home, ['--yes'])
    expect(r.out).toContain(`Update ${claudeMdPath(home)}`)
    expect(r.out).not.toContain('Link ')
    const md = fs.readFileSync(claudeMdPath(home), 'utf8')
    expect(md).not.toContain('old wording')
    expect(md.startsWith('top\n\n')).toBe(true)
    expect(md.endsWith('\nbottom\n')).toBe(true)
  })

  it('removes the links an older install recorded for the two retired skills, and only those', async () => {
    const home = tmpDir('skills-install-home-')
    const [recordedName, strangerName] = LEGACY_SKILLS as [string, string]
    fs.mkdirSync(path.join(home, '.claude', 'skills'), { recursive: true })
    fs.symlinkSync('/old/package/skills/' + recordedName, skillPath(home, recordedName))
    fs.symlinkSync('/somewhere/else', skillPath(home, strangerName))
    fs.mkdirSync(path.dirname(manifestPath(home)), { recursive: true })
    fs.writeFileSync(manifestPath(home), JSON.stringify({ version: 1, links: [{ path: skillPath(home, recordedName), target: '/old/package/skills/' + recordedName }], commands: [] }))
    const r = await install(home, ['--yes'])
    expect(r.code).toBe(0)
    expect(r.out).toContain(`Remove legacy link ${skillPath(home, recordedName)}`)
    expect(fs.lstatSync(skillPath(home, recordedName), { throwIfNoEntry: false })).toBeUndefined()
    // This one is not in the manifest, so it is not docketship's to remove.
    expect(fs.readlinkSync(skillPath(home, strangerName))).toBe('/somewhere/else')
    const manifest = JSON.parse(fs.readFileSync(manifestPath(home), 'utf8')) as { links: Array<{ path: string }> }
    expect(manifest.links.map((link) => link.path)).toEqual([skillPath(home, 'docketship')])
  })

  it('--dry-run previews the legacy removal and the CLAUDE.md update and changes nothing', async () => {
    const home = tmpDir('skills-install-home-')
    fs.mkdirSync(path.join(home, '.claude', 'skills'), { recursive: true })
    fs.symlinkSync('/old/package', skillPath(home, 'docketship-conductor'))
    fs.mkdirSync(path.dirname(manifestPath(home)), { recursive: true })
    fs.writeFileSync(manifestPath(home), JSON.stringify({ version: 1, links: [{ path: skillPath(home, 'docketship-conductor'), target: '/old/package' }], commands: [] }))
    const before = snapshot(home)
    const r = await install(home, ['--dry-run'])
    expect(r.out).toContain('Remove legacy link')
    expect(r.out).toContain('Update ')
    expect(snapshot(home)).toEqual(before)
  })

  it('a second run asks nothing and changes nothing', async () => {
    const home = tmpDir('skills-install-home-')
    await install(home, [])
    const before = snapshot(home)
    const r = await install(home, [])
    expect(r.code).toBe(0)
    expect(r.events.some((event) => event.startsWith('ASK '))).toBe(false)
    expect(r.out).toContain('Nothing changed.')
    expect(snapshot(home)).toEqual(before)
  })

  it('answering no, --dry-run and a missing terminal without --yes each write nothing', async () => {
    const home = tmpDir('skills-install-home-')
    expect((await install(home, [], { answer: false })).out).toContain('Nothing was changed.')
    const dry = await install(home, ['--dry-run'])
    expect(dry.code).toBe(0)
    expect(dry.events.some((event) => event.startsWith('ASK '))).toBe(false)
    const headless = await install(home, [], { interactive: false })
    expect(headless.code).toBe(1)
    expect(headless.err).toContain('--yes')
    expect(homeFiles(home)).toEqual([])
  })

  it('--yes applies without asking', async () => {
    const home = tmpDir('skills-install-home-')
    const r = await install(home, ['--yes'], { interactive: false })
    expect(r.code).toBe(0)
    expect(r.events.some((event) => event.startsWith('ASK '))).toBe(false)
    expect(fs.lstatSync(skillPath(home, 'docketship')).isSymbolicLink()).toBe(true)
  })

  it('refuses to replace a skill directory or a link to elsewhere, and writes nothing', async () => {
    const home = tmpDir('skills-install-home-')
    fs.mkdirSync(skillPath(home, 'docketship'), { recursive: true })
    fs.writeFileSync(path.join(skillPath(home, 'docketship'), 'SKILL.md'), 'mine')
    const dir = await install(home, ['--yes'])
    expect(dir.code).toBe(1)
    expect(dir.err).toContain(skillPath(home, 'docketship'))
    expect(fs.existsSync(claudeMdPath(home))).toBe(false)

    fs.rmSync(skillPath(home, 'docketship'), { recursive: true })
    fs.symlinkSync('/somewhere/else', skillPath(home, 'docketship'))
    expect((await install(home, ['--yes'])).code).toBe(1)
    expect(fs.readlinkSync(skillPath(home, 'docketship'))).toBe('/somewhere/else')

    expect(fs.existsSync(claudeMdPath(home))).toBe(false)
  })

  it('#5178: repoints a link it recorded when the package moved (a newer fixed copy, or a pruned old one), and still refuses a link it did not make', async () => {
    const home = tmpDir('skills-install-home-')
    const copyOf = (version: string): string => {
      const root = path.join(tmpDir('skills-package-'), version, 'node_modules', 'docketship')
      for (const name of SKILLS) {
        fs.mkdirSync(path.join(root, 'skills', name), { recursive: true })
        fs.writeFileSync(path.join(root, 'skills', name, 'SKILL.md'), name)
      }
      return root
    }
    const old = copyOf('1.0.0')
    const next = copyOf('1.1.0')
    expect((await install(home, ['--yes'], { packageRoot: old })).code).toBe(0)
    // setup removes the old copy after the services move, so one link dangles.
    fs.rmSync(path.join(old, 'skills', 'docketship'), { recursive: true })
    const moved = await install(home, ['--yes'], { packageRoot: next })
    expect(moved.err).toBe('')
    expect(moved.code).toBe(0)
    for (const name of SKILLS) expect(fs.readlinkSync(skillPath(home, name))).toBe(path.join(next, 'skills', name))
    const manifest = JSON.parse(fs.readFileSync(manifestPath(home), 'utf8')) as { links: Array<{ path: string; target: string }> }
    expect(manifest.links.map((link) => link.target).sort()).toEqual(SKILLS.map((name) => path.join(next, 'skills', name)).sort())

    fs.unlinkSync(skillPath(home, 'docketship'))
    fs.symlinkSync('/somewhere/else', skillPath(home, 'docketship'))
    const manifestText = fs.readFileSync(manifestPath(home), 'utf8')
    // The manifest no longer records this path, so the link is someone else's.
    fs.writeFileSync(manifestPath(home), manifestText.replace(JSON.stringify(skillPath(home, 'docketship')), JSON.stringify(path.join(home, 'not-this-path'))))
    expect((await install(home, ['--yes'], { packageRoot: next })).code).toBe(1)
    expect(fs.readlinkSync(skillPath(home, 'docketship'))).toBe('/somewhere/else')
  })

  it('refuses an unknown flag with the usage line', async () => {
    const home = tmpDir('skills-install-home-')
    const r = await install(home, ['--everything'])
    expect(r.code).toBe(2)
    expect(r.err).toContain('usage: docketship skills install [--dry-run] [--yes]')
  })

  it('refuses --with-commands, a flag the command no longer has, and writes nothing', async () => {
    const home = tmpDir('skills-install-home-')
    const r = await install(home, ['--yes', '--with-commands'])
    expect(r.code).toBe(2)
    expect(r.err).toContain('usage: docketship skills install [--dry-run] [--yes]')
    expect(homeFiles(home)).toEqual([])
  })
})

describe('docketship skills instructions', () => {
  it('prints the instruction block body, exits 0 and writes nothing', async () => {
    const home = tmpDir('skills-install-home-')
    const out: string[] = []
    const deps = realSkillsDeps({ home, packageRoot: ROOT, out: (line) => out.push(line), err: (line) => out.push(`ERR ${line}`), interactive: false })
    expect(await skillsMain(['instructions'], deps)).toBe(0)
    expect(out.join('\n')).toBe(AGENT_INSTRUCTIONS_BODY)
    expect(out.join('\n')).not.toContain(CLAUDE_MD_START)
    expect(homeFiles(home)).toEqual([])
  })

  it('refuses an argument after instructions with the usage line', async () => {
    const home = tmpDir('skills-install-home-')
    const err: string[] = []
    const deps = realSkillsDeps({ home, packageRoot: ROOT, out: () => {}, err: (line) => err.push(line), interactive: false })
    expect(await skillsMain(['instructions', '--yes'], deps)).toBe(2)
    expect(err.join('\n')).toContain('skills instructions')
  })
})

describe('docketship uninstall after skills install', () => {
  it('--dry-run lists exactly the paths skills install and an older --with-commands install wrote, and uninstall removes them and no other skill or command', async () => {
    const home = tmpDir('skills-install-home-')
    // Another tool's skill and command sit beside the installed ones.
    fs.mkdirSync(path.join(home, '.claude', 'skills', 'someone-elses-skill'), { recursive: true })
    fs.writeFileSync(path.join(home, '.claude', 'skills', 'someone-elses-skill', 'SKILL.md'), 'keep')
    fs.mkdirSync(path.join(home, '.claude', 'commands'), { recursive: true })
    fs.writeFileSync(commandPath(home, 'deploy'), 'keep')
    const before = new Set(snapshot(home).keys())

    expect((await install(home, ['--yes'])).code).toBe(0)
    seedOlderCommandCopies(home)
    const written = [...snapshot(home).keys()].filter((file) => !before.has(file) && file !== manifestPath(home) && file !== claudeMdPath(home)).sort()
    expect(written).toHaveLength(SKILLS.length + COMMANDS.length)
    expect(fs.existsSync(claudeMdPath(home))).toBe(true)

    const dry = await uninstall(home, ['--dry-run'])
    expect(dry.code).toBe(0)
    const listed = dry.lines.slice(dry.lines.indexOf('skills:') + 1, dry.lines.indexOf('tailscale serve:')).filter((line) => line.startsWith('  /')).map((line) => line.trim().split('  ')[0]!)
    expect(listed.sort()).toEqual(written)
    expect(dry.out).toContain(`remove docketship block from ${claudeMdPath(home)}`)
    expect(homeFiles(home)).toContain(manifestPath(home))
    expect(homeFiles(home)).toContain(claudeMdPath(home))

    const real = await uninstall(home, ['--yes'])
    expect(real.code).toBe(0)
    for (const file of written) expect(fs.existsSync(file) || fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined, file).toBe(false)
    expect(fs.existsSync(manifestPath(home))).toBe(false)
    // The block was all CLAUDE.md held, so the file goes too.
    expect(fs.existsSync(claudeMdPath(home))).toBe(false)
    expect(fs.readFileSync(path.join(home, '.claude', 'skills', 'someone-elses-skill', 'SKILL.md'), 'utf8')).toBe('keep')
    expect(fs.readFileSync(commandPath(home, 'deploy'), 'utf8')).toBe('keep')
  })

  it('removes only the docketship block from a CLAUDE.md that holds other text', async () => {
    const home = tmpDir('skills-install-home-')
    fs.mkdirSync(path.dirname(claudeMdPath(home)), { recursive: true })
    fs.writeFileSync(claudeMdPath(home), '# My rules\n\nAlways use pnpm.\n')
    await install(home, ['--yes'])
    expect((await uninstall(home, ['--yes'])).code).toBe(0)
    expect(fs.readFileSync(claudeMdPath(home), 'utf8')).toBe('# My rules\n\nAlways use pnpm.\n')
  })

  it('removes the two retired skill links an older install left, with no manifest', async () => {
    const home = tmpDir('skills-install-home-')
    fs.mkdirSync(path.join(home, '.claude', 'skills'), { recursive: true })
    for (const name of LEGACY_SKILLS) fs.symlinkSync('/old/package/skills/' + name, skillPath(home, name))
    expect((await uninstall(home, ['--yes'])).code).toBe(0)
    for (const name of LEGACY_SKILLS) expect(fs.lstatSync(skillPath(home, name), { throwIfNoEntry: false })).toBeUndefined()
  })

  it('keeps a command copy the owner edited after the install', async () => {
    const home = tmpDir('skills-install-home-')
    await install(home, ['--yes'])
    seedOlderCommandCopies(home)
    fs.writeFileSync(commandPath(home, 'dag'), 'edited by the owner')
    const dry = await uninstall(home, ['--dry-run'])
    expect(dry.out).not.toMatch(new RegExp(`^  ${commandPath(home, 'dag')}`, 'm'))
    expect(dry.out).toContain(`Kept, edited since install: ${commandPath(home, 'dag')}`)
    await uninstall(home, ['--yes'])
    expect(fs.readFileSync(commandPath(home, 'dag'), 'utf8')).toBe('edited by the owner')
    expect(fs.existsSync(commandPath(home, 'next'))).toBe(false)
  })
})
