// TEAM-4 (#45), ported by docketship#2273 from the bridge's action-route role checks: Merge, Merge now and Mark reviewed need the maintainer role; Fix needs member or above.
// `createRoleGate` is the gate the hub's verbs ask (`roleGate.refusal(op)` in packages/hub/src/row-launch-verbs.ts and row-github-verbs.ts). The hub tests inject a stub gate;
// this file runs the real one over a members file and a fake `gh auth status`.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createRoleGate } from '../../src/policy/viewer.js'
import { fakeGitHub } from '../helpers/fakes/github.js'
import { tmpDir } from '../helpers/tmp.js'

const MEMBERS = [
  { login: 'maya-maintainer', role: 'maintainer' },
  { login: 'mo-member', role: 'member' },
]

const authStatus = (login: string): string => JSON.stringify({ hosts: { 'github.com': [{ state: 'success', active: true, host: 'github.com', login }] } })

function gateFor(login: string | null, members: unknown = MEMBERS) {
  const defaultConfigPath = join(tmpDir('role-gate-unit-'), 'default-config.json')
  writeFileSync(defaultConfigPath, JSON.stringify({ policy: {}, members }))
  const gh = fakeGitHub({ run: () => (login === null ? 'not json' : authStatus(login)) })
  return createRoleGate({ defaultConfigPath, gh })
}

describe('createRoleGate', () => {
  it('refuses merge to a member by name and role, and allows a maintainer', async () => {
    expect(await gateFor('mo-member').refusal('merge')).toBe('Merge needs the maintainer role; mo-member is a member.')
    expect(await gateFor('maya-maintainer').refusal('merge')).toBeNull()
  })

  it('refuses mark-reviewed and merge-now to a member and allows a maintainer', async () => {
    expect(await gateFor('mo-member').refusal('mark-reviewed')).toBe('Mark reviewed needs the maintainer role; mo-member is a member.')
    expect(await gateFor('mo-member').refusal('merge-now')).toContain('needs the maintainer role')
    expect(await gateFor('maya-maintainer').refusal('mark-reviewed')).toBeNull()
  })

  it('refuses fix to a guest, and allows a member', async () => {
    expect(await gateFor('stranger').refusal('fix')).toBe('Fix needs the member role or above; stranger is a guest.')
    expect(await gateFor('mo-member').refusal('fix')).toBeNull()
  })

  it('refuses merge to a guest with no gh login', async () => {
    expect(await gateFor(null).refusal('merge')).toBe('Merge needs the maintainer role; The signed-out viewer is a guest.')
  })

  it('applies no role check when the default config lists no members', async () => {
    const gate = gateFor('stranger', [])
    expect(await gate.refusal('merge')).toBeNull()
    expect(await gate.refusal('fix')).toBeNull()
  })

  it('leaves an op with no role requirement open to a guest', async () => {
    expect(await gateFor('stranger').refusal('close')).toBeNull()
  })

  it('answers the synchronous overlay from the last read, null before any read', async () => {
    const gate = gateFor('mo-member')
    expect(gate.cachedRefusal('merge')).toBeNull()
    await gate.refresh()
    expect(gate.cachedRefusal('merge')).toBe('Merge needs the maintainer role; mo-member is a member.')
  })
})
