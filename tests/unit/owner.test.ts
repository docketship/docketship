import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ConfigSchema, loadConfig } from '../../src/config/config.js'
import { currentOwner, ownerFromGhUser, ownerName, resolveOwner, setOwner, type Owner } from '../../src/core/owner.js'
import { bootOwner, localLabelFromConfigFile, ownerFromConfigFile, readAskGateConfig } from '../../src/config/owner-boot.js'
import { renderTemplate } from '../../src/templates/templates.js'
import { tmpDir } from '../helpers/tmp.js'
import { TEST_OWNER } from '../helpers/test-owner.js'

// docketship#3293: the owner comes from config; a config with none reads `gh api user` at boot.
const BASE = { t3Url: 'http://127.0.0.1:3773', default: { modelSelection: { instanceId: 'claudeAgent', model: 'claude-sonnet-5' }, runtimeMode: 'full-access', interactionMode: 'default' } }

let before: Owner
beforeEach(() => {
  before = currentOwner()
})
afterEach(() => {
  setOwner(before ?? TEST_OWNER)
})

describe('ownerFromGhUser', () => {
  it('reads the display name when the account has one', () => {
    expect(ownerFromGhUser({ login: 'ada', name: 'Ada Lovelace' })).toEqual({ login: 'ada', name: 'Ada Lovelace' })
  })
  it('falls back to the login when the account has no display name', () => {
    expect(ownerFromGhUser({ login: 'ada', name: null })).toEqual({ login: 'ada', name: 'ada' })
    expect(ownerFromGhUser({ login: 'ada', name: '  ' })).toEqual({ login: 'ada', name: 'ada' })
  })
  it('is null for a body with no login', () => {
    expect(ownerFromGhUser({ name: 'Ada' })).toBeNull()
    expect(ownerFromGhUser('nope')).toBeNull()
  })
})

describe('resolveOwner', () => {
  it('returns the configured owner without calling gh', async () => {
    let calls = 0
    const owner = await resolveOwner({ login: 'ada', name: 'Ada' }, async () => {
      calls += 1
      return { login: 'someone-else' }
    })
    expect(owner).toEqual({ login: 'ada', name: 'Ada' })
    expect(calls).toBe(0)
  })
  it('reads the login from gh api user when the config names none', async () => {
    expect(await resolveOwner(undefined, async () => ({ login: 'ada', name: null }))).toEqual({ login: 'ada', name: 'ada' })
  })
  it('is null when gh fails', async () => {
    expect(await resolveOwner(undefined, async () => { throw new Error('gh: not logged in') })).toBeNull()
  })
})

describe('bootOwner', () => {
  const gh = (stdout: string) => ({ run: async () => ({ stdout, stderr: '' }) })
  it('installs the owner gh api user names when the config has none', async () => {
    const owner = await bootOwner(undefined, gh(JSON.stringify({ login: 'ada', name: 'Ada' })))
    expect(owner).toEqual({ login: 'ada', name: 'Ada' })
    expect(ownerName()).toBe('Ada')
  })
  it('keeps the configured owner and never asks gh', async () => {
    const owner = await bootOwner({ login: 'grace', name: 'Grace' }, { run: async () => { throw new Error('gh must not run') } })
    expect(owner.name).toBe('Grace')
    expect(ownerName()).toBe('Grace')
  })
  it('keeps the default owner and logs when gh does not answer', async () => {
    setOwner({ login: 'owner', name: 'the owner' })
    const logs: string[] = []
    await bootOwner(undefined, gh('not json'), (message) => logs.push(message))
    expect(ownerName()).toBe('the owner')
    expect(logs[0]).toContain('gh api user did not answer')
  })
})

describe('config owner', () => {
  it('parses `owner` and `askGate.triggers`', () => {
    const parsed = ConfigSchema.parse({ ...BASE, owner: { login: 'ada', name: 'Ada' }, askGate: { triggers: ['pulumi up', 'prod'] } })
    expect(parsed.owner).toEqual({ login: 'ada', name: 'Ada' })
    expect(parsed.askGate?.triggers).toEqual(['pulumi up', 'prod'])
  })
  it('parses a config with neither key', () => {
    const parsed = ConfigSchema.parse(BASE)
    expect(parsed.owner).toBeUndefined()
    expect(parsed.askGate).toBeUndefined()
  })
  it('loadConfig installs the configured owner, so a brief template names it', () => {
    const dir = tmpDir('owner-config-')
    const file = join(dir, 'config.json')
    writeFileSync(file, JSON.stringify({ ...BASE, owner: { login: 'ada', name: 'Ada' } }))
    loadConfig(file)
    const rendered = renderTemplate('_owner-only', {})
    expect(rendered).toContain('Ada')
    // The `James:` Done-when tag is #3294's to rename.
    expect(rendered.replaceAll('`James:`', '')).not.toContain('James')
  })
  it('a config with no owner leaves the process owner alone', () => {
    const dir = tmpDir('owner-config-')
    const file = join(dir, 'config.json')
    writeFileSync(file, JSON.stringify(BASE))
    setOwner({ login: 'grace', name: 'Grace' })
    loadConfig(file)
    expect(ownerName()).toBe('Grace')
  })
})

describe('config file readers for a hook process', () => {
  it('ownerFromConfigFile reads the owner key of a config loadConfig would reject', () => {
    const dir = tmpDir('owner-config-')
    const file = join(dir, 'config.json')
    writeFileSync(file, JSON.stringify({ owner: { login: 'ada', name: 'Ada' } }))
    expect(ownerFromConfigFile(file)).toEqual({ login: 'ada', name: 'Ada' })
  })
  it('localLabelFromConfigFile reads the hub machine name (docketship#3410) and answers nothing for a missing, malformed or label-less file', () => {
    const dir = tmpDir('owner-config-')
    const file = join(dir, 'config.json')
    writeFileSync(file, JSON.stringify({ localLabel: 'Beta' }))
    expect(localLabelFromConfigFile(file)).toBe('Beta')
    writeFileSync(file, JSON.stringify({ owner: { login: 'ada', name: 'Ada' } }))
    expect(localLabelFromConfigFile(file)).toBeUndefined()
    expect(localLabelFromConfigFile(join(dir, 'absent.json'))).toBeUndefined()
    writeFileSync(file, '{not json')
    expect(localLabelFromConfigFile(file)).toBeUndefined()
  })
  it('both readers answer nothing for a missing or malformed file', () => {
    const dir = tmpDir('owner-config-')
    expect(ownerFromConfigFile(join(dir, 'absent.json'))).toBeUndefined()
    expect(readAskGateConfig(join(dir, 'absent.json'))).toEqual({})
    const bad = join(dir, 'bad.json')
    writeFileSync(bad, '{not json')
    expect(ownerFromConfigFile(bad)).toBeUndefined()
    expect(readAskGateConfig(bad)).toEqual({})
  })
  it('readAskGateConfig reads the owner and the triggers', () => {
    const dir = tmpDir('owner-config-')
    const file = join(dir, 'config.json')
    writeFileSync(file, JSON.stringify({ owner: { login: 'ada', name: 'Ada' }, askGate: { triggers: ['prod'] } }))
    expect(readAskGateConfig(file)).toEqual({ owner: { login: 'ada', name: 'Ada' }, triggers: ['prod'] })
  })
})
