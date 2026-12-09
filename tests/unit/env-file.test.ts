// #1087: the bridge reads missing environment variables from ~/.config/docketship/env, so a root-owned daemon plist need not carry each token.
import { writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { hubSettings, hubTargetOf, readEnv, withEnvFile } from '../../src/config/env-file.js'
import { tmpDir } from '../helpers/tmp.js'

function fileWith(text: string): string {
  const path = join(tmpDir('env-file-'), 'env')
  writeFileSync(path, text)
  return path
}

describe('the env file parse (#1087)', () => {
  it('parses KEY=VALUE lines, skips comments and blanks, and strips surrounding quotes', () => {
    const path = fileWith('# a comment\n\nALPHA_T3_TOKEN=abc123\nQUOTED="with space"\nSINGLE=\'x\'\nEMPTY=\nnot a line\n')
    expect(withEnvFile({}, path)).toEqual({ ALPHA_T3_TOKEN: 'abc123', QUOTED: 'with space', SINGLE: 'x', EMPTY: '' })
  })

  it('reads a missing file as empty', () => {
    expect(withEnvFile({}, join(tmpdir(), 'no-such-env-file-1087'))).toEqual({})
  })
})

describe('withEnvFile (#1087)', () => {
  it('fills variables that are unset or empty and keeps those already set', () => {
    const path = fileWith('A=from-file\nB=from-file\nC=from-file\n')
    const merged = withEnvFile({ A: 'from-process', B: '' }, path)
    expect(merged).toEqual({ A: 'from-process', B: 'from-file', C: 'from-file' })
  })
})

describe('readEnv (#1490)', () => {
  it('reads DOCKETSHIP_<suffix> and nothing else', () => {
    expect(readEnv({ DOCKETSHIP_TOKEN: 'new' }, 'TOKEN')).toBe('new')
    expect(readEnv({ T3_WORK_PICKER_TOKEN: 'old' }, 'TOKEN')).toBeUndefined()
    expect(readEnv({ DOCKETSHIP_TOKEN: 'new', T3_WORK_PICKER_TOKEN: 'old' }, 'TOKEN')).toBe('new')
  })

  it('reads an empty value as unset', () => {
    expect(readEnv({ DOCKETSHIP_TOKEN: '' }, 'TOKEN')).toBeUndefined()
    expect(readEnv({}, 'TOKEN')).toBeUndefined()
  })
})

describe('the API token a script sends to the hub (#3300)', () => {
  const url = 'http://hub.example:8977'

  it('sends DOCKETSHIP_API_TOKEN when both tokens are set', () => {
    const path = fileWith('')
    expect(hubSettings({ DOCKETSHIP_HUB_URL: url, DOCKETSHIP_API_TOKEN: 'dsk_named', DOCKETSHIP_HUB_TOKEN: 'shared' }, path)).toEqual({ url, token: 'dsk_named', source: 'api-token' })
  })

  it('reads DOCKETSHIP_API_TOKEN from the env file, which is where Settings tells the owner to put it', () => {
    const path = fileWith(`DOCKETSHIP_HUB_URL=${url}\nDOCKETSHIP_API_TOKEN=dsk_from_file\n`)
    expect(hubSettings({}, path)).toEqual({ url, token: 'dsk_from_file', source: 'api-token' })
  })

  it('falls back to the shared DOCKETSHIP_HUB_TOKEN and marks it', () => {
    expect(hubSettings({ DOCKETSHIP_HUB_URL: url, DOCKETSHIP_HUB_TOKEN: 'shared' }, fileWith(''))).toEqual({ url, token: 'shared', source: 'shared-token' })
  })

  it('prints one deprecation line naming the replacement when a CLI falls back to the shared token', () => {
    const lines: string[] = []
    const hub = hubTargetOf({ env: { DOCKETSHIP_HUB_URL: url, DOCKETSHIP_HUB_TOKEN: 'shared' }, envFile: fileWith(''), err: (text) => lines.push(text) }, () => ({}))
    expect(hub?.token).toBe('shared')
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('DOCKETSHIP_HUB_TOKEN is deprecated')
    expect(lines[0]).toContain('DOCKETSHIP_API_TOKEN')
    expect(lines[0]).not.toContain('shared"')
  })

  it('prints nothing when the CLI sends an API token', () => {
    const lines: string[] = []
    hubTargetOf({ env: { DOCKETSHIP_HUB_URL: url, DOCKETSHIP_API_TOKEN: 'dsk_named' }, envFile: fileWith(''), err: (text) => lines.push(text) }, () => ({}))
    expect(lines).toEqual([])
  })
})
