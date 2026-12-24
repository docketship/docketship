// docketship#360: hooks/find-node.sh picks the newest Node with shell parameter expansion, not dirname or basename forks.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const FIND_NODE = path.resolve(__dirname, '../../../hooks/find-node.sh')
const SYSTEM = ['sort', 'tail', 'cut']

let home: string
let bin: string
let forks: string

function executable(file: string, body = '#!/bin/sh\n'): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, body, { mode: 0o755 })
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'find-node-'))
  bin = path.join(home, 'path-bin')
  forks = path.join(home, 'forks.log')
  fs.mkdirSync(bin)
  for (const tool of SYSTEM) {
    const real = spawnSync('/bin/sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).stdout.trim()
    fs.symlinkSync(real, path.join(bin, tool))
  }
  for (const tool of ['dirname', 'basename']) executable(path.join(bin, tool), `#!/bin/sh\necho ${tool} >> '${forks}'\nexit 1\n`)
})

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true })
})

function pick(): string {
  const result = spawnSync('/bin/sh', ['-c', `. '${FIND_NODE}'; printf %s "$node_bin"`], {
    encoding: 'utf8',
    env: { PATH: bin, HOME: home },
  })
  return result.stdout
}

describe('hooks/find-node.sh', () => {
  it('selects the highest semver Node across the vite-plus and nvm directories without dirname or basename', () => {
    const vite = (v: string) => path.join(home, '.local/share/vite-plus/js_runtime/node', v, 'bin/node')
    const nvm = (v: string) => path.join(home, '.nvm/versions/node', `v${v}`, 'bin/node')
    executable(vite('24.9.0'))
    executable(vite('24.24.0'))
    executable(nvm('24.10.1'))
    executable(nvm('25.2.0'))
    executable(nvm('22.1.0'))
    expect(pick()).toBe(nvm('25.2.0'))
    expect(fs.existsSync(forks)).toBe(false)
  })

  it('orders versions as semver, so 24.24.0 beats 24.9.0', () => {
    const vite = (v: string) => path.join(home, '.local/share/vite-plus/js_runtime/node', v, 'bin/node')
    executable(vite('24.9.0'))
    executable(vite('24.24.0'))
    expect(pick()).toBe(vite('24.24.0'))
    expect(fs.existsSync(forks)).toBe(false)
  })

  it('keeps the DOCKETSHIP_NODE override', () => {
    const result = spawnSync('/bin/sh', ['-c', `. '${FIND_NODE}'; printf %s "$node_bin"`], {
      encoding: 'utf8',
      env: { PATH: bin, HOME: home, DOCKETSHIP_NODE: '/x/node' },
    })
    expect(result.stdout).toBe('/x/node')
  })
})
