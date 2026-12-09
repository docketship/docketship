// docketship#3677: Node 24.11.1's fs.rmSync returns without an error and leaves a symlink whose target is gone; Node 24.21.0 removes it. This file swaps in an rmSync that acts like 24.11.1, so the uninstall commands' link removal is checked on every Node.
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { realHooksDeps } from '../../src/adapters/hooks-install-live.js'
import { realUninstallDeps } from '../../src/adapters/uninstall-live.js'
import { hooksMain } from '../../src/hooks/install.js'
import { uninstallMachine } from '../../src/onboard/uninstall.js'
import { tmpDir } from '../helpers/tmp.js'

vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>()
  const rmSync: typeof real.rmSync = (target, options) => {
    if (real.lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink() === true && !real.existsSync(target)) return
    real.rmSync(target, options)
  }
  return { ...real, rmSync, default: { ...real, rmSync } }
})

const ROOT = path.resolve(import.meta.dirname, '../..')
const present = (file: string): boolean => fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined

function hooksDeps(home: string) {
  return realHooksDeps({ home, packageRoot: ROOT, out: () => {}, err: () => {}, interactive: false })
}

describe('link removal under an rmSync that keeps dangling links (Node 24.11.1)', () => {
  it('the stand-in rmSync keeps a dangling link, as Node 24.11.1 does', () => {
    const link = path.join(tmpDir('dangling-links-'), 'gone')
    fs.symlinkSync('/somewhere/else', link)
    fs.rmSync(link, { force: true })
    expect(present(link)).toBe(true)
  })

  it('hooks uninstall removes the hook links whose targets are gone', async () => {
    const home = tmpDir('dangling-links-home-')
    const settings = { hooks: { Stop: [{ hooks: [{ type: 'command', command: '~/.claude/hooks/goal-stop-cap.sh', timeout: 15 }] }] } }
    fs.mkdirSync(path.join(home, '.claude', 'hooks'), { recursive: true })
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify(settings, null, 2))
    for (const name of ['goal-stop-cap', 'ask-gate']) fs.symlinkSync(`/somewhere/picker-live/hooks/${name}.sh`, path.join(home, '.claude', 'hooks', `${name}.sh`))
    expect(await hooksMain(['uninstall', '--yes'], hooksDeps(home))).toBe(0)
    expect(fs.readdirSync(path.join(home, '.claude', 'hooks'))).toEqual([])
  })

  it.each(['docketship', 'docketship-issue-loop', 'docketship-conductor'])('docketship uninstall removes the %s skill link whose target is gone', async (name) => {
    const home = tmpDir('dangling-links-home-')
    const skill = path.join(home, '.claude', 'skills', name)
    fs.mkdirSync(path.dirname(skill), { recursive: true })
    fs.symlinkSync(`/somewhere/skills/${name}`, skill)
    const out: string[] = []
    const deps = realUninstallDeps({
      platform: 'darwin',
      home,
      uid: 501,
      hooks: hooksDeps(home),
      configDir: path.join(home, '.config', 'docketship'),
      run: async () => '',
      out: (line) => out.push(line),
      err: (line) => out.push(line),
      interactive: false,
    })
    expect(await uninstallMachine(['--yes'], deps)).toBe(0)
    expect(out).toContain(`removed ${skill}`)
    expect(present(skill)).toBe(false)
  })
})
