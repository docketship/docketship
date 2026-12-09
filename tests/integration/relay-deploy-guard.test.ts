import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { tmpDir } from '../helpers/tmp.js'

const SCRIPT = join(import.meta.dirname, '../../scripts/check-relay-config.ts')

function run(config: string) {
  const dir = tmpDir('relay-guard-')
  const path = join(dir, 'wrangler.jsonc')
  writeFileSync(path, config)
  return spawnSync(process.execPath, ['--experimental-strip-types', SCRIPT, path], { encoding: 'utf8' })
}

describe('scripts/check-relay-config.ts (the pre-deploy guard behind `pnpm relay:deploy`)', () => {
  it('exits 1 and names GITHUB_CLIENT_ID when the var is an empty string', () => {
    const r = run('{\n  // set before deploy\n  "vars": { "GITHUB_CLIENT_ID": "" }\n}\n')
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('GITHUB_CLIENT_ID')
    expect(r.stderr).toContain('wrangler.jsonc')
  })

  it('exits 1 when the var is missing', () => {
    expect(run('{ "vars": {} }').status).toBe(1)
  })

  it('exits 0 when the var holds a client id', () => {
    const r = run('{ "vars": { "GITHUB_CLIENT_ID": "Iv23liAbCdEf" } }')
    expect(r.status).toBe(0)
  })

  it('reads a config whose strings contain // and whose comments hold quotes', () => {
    const r = run('{\n  // the "client" id\n  "name": "https://relay.example", "vars": { "GITHUB_CLIENT_ID": "Iv23li" }\n}')
    expect(r.status).toBe(0)
  })

  it('prints the RELAY_VERSION that relay/src/index.ts holds, so a deploy log names what it shipped', () => {
    const source = readFileSync(join(import.meta.dirname, '../../relay/src/index.ts'), 'utf8')
    const version = /^const RELAY_VERSION = '([^']+)'$/m.exec(source)?.[1]
    expect(version).toBeTruthy()
    const r = run('{ "vars": { "GITHUB_CLIENT_ID": "Iv23li" } }')
    expect(r.status).toBe(0)
    expect(r.stdout).toContain(`relay version ${version}`)
  })

  it('runs before wrangler in the relay:deploy script', () => {
    const pkg = JSON.parse(readFileSync(join(import.meta.dirname, '../../package.json'), 'utf8')) as { scripts: Record<string, string> }
    expect(pkg.scripts['relay:deploy']).toMatch(/^node scripts\/check-relay-config\.ts && wrangler deploy /)
  })
})
