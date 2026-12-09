// #2348: the defaults and service templates a new user receives name no person's machines, paths, owners or tool chain.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ConfigSchema } from '../../src/config/config.js'
import { readRegistry } from '../../src/config/registry.js'
import { realTmpDir } from '../helpers/tmp.js'

const root = resolve(import.meta.dirname, '../..')
// The owner's own names live in the private denylist (#3288, tests/unit/tests-leak-scan.test.ts); this guard checks the shapes.
const PERSONAL = /\/Users\/[A-Za-z0-9._-]+\/|Sites\/system/i

/** Files and directories that ship defaults or templates to a new user. Fixtures, tests and docs history are not listed. */
const SCANNED = [
  'launchd',
  'src/templates',
  'config.example.json',
  'default-config.example.json',
  'README.md',
  'docs/contributing/maintainer-runbook.md',
  'src/config/config.ts',
  'src/core/tailnet-recover.ts',
  'src/frame/page/view.ts',
  'src/model-select',
  'src/page/settings-limits-card.tsx',
  'src/hooks/install.ts',
  'src/onboard/uninstall.ts',
  'packages/hub/src/serve-live.ts',
  'packages/hub/openapi.yaml',
  'packages/hub/scripts/gen-openapi.ts',
]
function filesUnder(path: string): string[] {
  const full = join(root, path)
  if (!statSync(full).isDirectory()) return [path]
  return readdirSync(full).flatMap((name) => filesUnder(join(path, name)))
}

const scanned = SCANNED.flatMap(filesUnder)

describe('defaults and templates name no person (#2348)', () => {
  it('scans the launchd templates, the config examples and the code that holds a default', () => {
    expect(scanned.length).toBeGreaterThan(30)
    expect(scanned).toContain('launchd/com.docketship.docketship-hub.plist.template')
    expect(scanned).toContain('src/model-select/table.ts')
    expect(scanned).toContain('launchd/t3-health.ts')
    expect(scanned).toContain('src/core/tailnet-recover.ts')
    expect(scanned).toContain('src/hooks/install.ts')
    expect(PERSONAL.test('CLAUDE_HOOKS_REPO=${CLAUDE_HOOKS_REPO:-$HOME/Sites/system/claude-hooks}')).toBe(true)
  })

  for (const file of scanned) {
    it(`${file} holds no personal owner, path or machine name`, () => {
      const hits = readFileSync(join(root, file), 'utf8')
        .split('\n')
        .flatMap((line, index) => (PERSONAL.test(line) ? [`${file}:${index + 1}: ${line.trim().slice(0, 120)}`] : []))
      expect(hits).toEqual([])
    })
  }

  it('gives every launchd template a com.docketship label and a PATH with no home directory of a person', () => {
    const templates = readdirSync(join(root, 'launchd')).filter((name) => name.endsWith('plist.template'))
    expect(templates.length).toBeGreaterThan(8)
    for (const name of templates) {
      const text = readFileSync(join(root, 'launchd', name), 'utf8')
      expect(name, name).toMatch(/^(com\.docketship\.|t3-debug-launcher)/)
      const label = /<key>Label<\/key>\s*<string>(.*?)<\/string>/.exec(text)?.[1] ?? /<key>CFBundleIdentifier<\/key>\s*<string>(.*?)<\/string>/.exec(text)?.[1]
      expect(label, name).toMatch(/^com\.docketship\./)
      expect(text, name).not.toMatch(/\/Users\//)
    }
  })

  it('names the GitHub owner of the runbook clone URL as docketship', () => {
    const runbook = readFileSync(join(root, 'docs/contributing/maintainer-runbook.md'), 'utf8')
    expect(runbook).toContain('git clone https://github.com/docketship/docketship.git')
  })
})

describe('registryPath (#2348)', () => {
  const base = {
    t3Url: 'http://127.0.0.1:3773',
    default: { modelSelection: { instanceId: 'claudeAgent', model: 'claude-sonnet-5' }, runtimeMode: 'full-access', interactionMode: 'default' },
  }

  it('has no default path', () => {
    expect(ConfigSchema.parse(base).registryPath).toBeUndefined()
  })

  it('keeps a configured path', () => {
    expect(ConfigSchema.parse({ ...base, registryPath: '/srv/projects.json' }).registryPath).toBe('/srv/projects.json')
  })

  it('reads no registry as no projects, whether the path is unset or the file is missing', () => {
    expect(readRegistry(undefined)).toEqual([])
    expect(readRegistry(join(realTmpDir('registry-missing-'), 'projects.json'))).toEqual([])
  })
})
