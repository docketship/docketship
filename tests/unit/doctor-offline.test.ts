// #3310: `docketship doctor --offline` checks the installed package without a network call or a config file, so CI can run it
// from a packed tarball in a fresh home.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { runDoctor } from '../../src/cli/commands/doctor-cli.js'
import { tmpDir } from '../helpers/tmp.js'

function packageDir(files: string[], present: string[], engines = '>=24'): string {
  const dir = tmpDir('docketship-offline-')
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'docketship', files, engines: { node: engines } }))
  for (const path of present) {
    mkdirSync(join(dir, path, '..'), { recursive: true })
    writeFileSync(join(dir, path), '')
  }
  return dir
}

function run(packageRoot: string, nodeVersion = '24.1.0') {
  const lines: string[] = []
  const gh = { run: async () => { throw new Error('gh was called') } }
  const io = { out: (l: string) => void lines.push(l), err: (l: string) => void lines.push(l), gh, packageRoot, nodeVersion }
  return { lines, code: runDoctor(['--offline', '--config', join(packageRoot, 'no-such-config.json')], io) }
}

describe('docketship doctor --offline (#3310)', () => {
  it('exits 0 for a package whose files entries exist, with no config file and no gh call', async () => {
    const root = packageDir(['dist', 'launchd/*.template', 'LICENSE', '!docs/analysis/'], ['dist/cli.js', 'launchd/a.template', 'LICENSE'])
    const { lines, code } = run(root)
    expect(await code).toBe(0)
    expect(lines.join('\n')).toContain('ok node 24.1.0')
    expect(lines.join('\n')).toContain('ok files 3 of 3')
  })

  it('exits 1 and names a files entry the package lacks', async () => {
    const root = packageDir(['dist', 'hooks/'], ['dist/cli.js'])
    const { lines, code } = run(root)
    expect(await code).toBe(1)
    expect(lines.join('\n')).toContain('missing hooks')
  })

  it('exits 1 when the running Node is older than engines.node', async () => {
    const root = packageDir(['dist'], ['dist/cli.js'])
    const { lines, code } = run(root, '22.1.0')
    expect(await code).toBe(1)
    expect(lines.join('\n')).toContain('node 22.1.0 is older than >=24')
  })
})
