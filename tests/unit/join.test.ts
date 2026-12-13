// docketship#2346: `npx docketship join <code>`. It mints this machine's T3 token first (so a missing T3 CLI does not burn the code), redeems the code for the hub's agent token,
// writes both to the env file, and installs the agent service. Every outside effect is injected.
import { describe, expect, it } from 'vitest'
import { parseIssuedSession, redeemPairing } from '../../src/adapters/join-live.js'
import { planAgentService } from '../../src/onboard/agent-service.js'
import { encodePairingCode } from '../../src/core/pairing-code.js'
import type { FixedInstallStore } from '../../src/onboard/fixed-install.js'
import { joinMachine, type JoinDeps } from '../../src/onboard/join.js'
import { READINESS_IDS, type ReadinessExpect, type ReadinessReport } from '../../src/readiness/checks.js'

const HUB = 'https://hub.example.com'
const CODE = encodePairingCode(HUB, 'secret1')

/** docketship#5178: a fixed-install store that records each copy; a global-install run never calls it. */
function fakeStore(log: string[] = []): FixedInstallStore {
  return { root: '/home/sam/.local/share/docketship', versionOf: () => '1.2.3', exists: () => false, copy: (from, dir) => { log.push(`copy ${from} ${dir}`); return { ok: true } }, list: () => [], remove: () => {} }
}

interface Rig {
  deps: JoinDeps
  calls: string[]
  out: string[]
  err: string[]
  written: Array<Record<string, string>>
}

function rig(over: Partial<JoinDeps> = {}): Rig {
  const calls: string[] = []
  const out: string[] = []
  const err: string[] = []
  const written: Array<Record<string, string>> = []
  const deps: JoinDeps = {
    platform: 'linux',
    existingEnv: () => ({}),
    mintT3Token: async () => { calls.push('mint'); return { ok: true, token: 't3-session', sessionId: 'sess-1' } },
    revokeT3Session: async (sessionId) => { calls.push(`revoke ${sessionId}`); return { ok: true } },
    machineName: () => 'mac-mini',
    redeem: async (hubUrl, code, machineName) => { calls.push(`redeem ${hubUrl} ${code} as ${machineName}`); return { ok: true, apiToken: 'hub-secret' } },
    writeEnv: (entries) => { calls.push('write'); written.push(entries) },
    writeConfig: () => { calls.push('config'); return { path: '/home/sam/.config/docketship/config.json', written: true } },
    installAgent: async (hubUrl) => { calls.push(`install ${hubUrl}`); return { ok: true, detail: 'enabled docketship-agent.service' } },
    cliPath: '/opt/docketship/dist/cli.js',
    fixedInstall: fakeStore(),
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    ...over,
  }
  return { deps, calls, out, err, written }
}

describe('joinMachine', () => {
  it('mints the T3 token, redeems the code at the hub in the code, writes the env file and config.json and installs the agent, in that order', async () => {
    const r = rig()
    expect(await joinMachine(CODE, r.deps)).toBe(0)
    expect(r.calls).toEqual(['mint', `redeem ${HUB} ${CODE} as mac-mini`, 'write', 'config', `install ${HUB}`])
    expect(r.written).toEqual([{ DOCKETSHIP_HUB_URL: HUB, DOCKETSHIP_API_TOKEN: 'hub-secret', DOCKETSHIP_TOKEN: 't3-session' }])
    expect(r.out.join('\n')).toContain(HUB)
    expect(r.out.join('\n')).toContain('(This machine section)')
    expect(r.out.join('\n')).not.toContain('Machines step')
  })

  it.each([
    ['a LAN address', 'http://192.168.1.20:8977'],
    ['a tailnet name', 'https://alpha.tailnet-example.ts.net:8977'],
    ['public HTTPS', 'https://hub.example.com'],
  ])('redeems at the hub URL of %s', async (_name, hubUrl) => {
    const r = rig()
    expect(await joinMachine(encodePairingCode(hubUrl, 's'), r.deps)).toBe(0)
    expect(r.calls).toContain(`install ${hubUrl}`)
  })

  it('keeps a T3 token the env file already holds', async () => {
    const r = rig({ existingEnv: () => ({ DOCKETSHIP_TOKEN: 'already' }) })
    expect(await joinMachine(CODE, r.deps)).toBe(0)
    expect(r.calls).not.toContain('mint')
    expect(r.written).toEqual([{ DOCKETSHIP_HUB_URL: HUB, DOCKETSHIP_API_TOKEN: 'hub-secret' }])
  })

  it('exits 1 on a refused code, prints the hub\'s message and writes and installs nothing', async () => {
    const message = 'That pairing code was already used. Open the hub\'s setup page, go to the This machine section and press Issue a code for a new code.'
    const r = rig({ redeem: async () => ({ ok: false, message }) })
    expect(await joinMachine(CODE, r.deps)).toBe(1)
    expect(r.err).toContain(message)
    expect(r.calls).toEqual(['mint', 'revoke sess-1'])
  })

  it('revokes the T3 session it minted when the hub refuses the code, and does not revoke after a successful redeem', async () => {
    const refused = rig({ redeem: async () => ({ ok: false, message: 'refused' }) })
    await joinMachine(CODE, refused.deps)
    expect(refused.calls.filter((c) => c.startsWith('revoke'))).toEqual(['revoke sess-1'])
    const accepted = rig()
    await joinMachine(CODE, accepted.deps)
    expect(accepted.calls.filter((c) => c.startsWith('revoke'))).toEqual([])
  })

  it('does not revoke a token the env file already held when the hub refuses the code', async () => {
    const r = rig({ existingEnv: () => ({ DOCKETSHIP_TOKEN: 'already' }), redeem: async () => ({ ok: false, message: 'refused' }) })
    expect(await joinMachine(CODE, r.deps)).toBe(1)
    expect(r.calls).toEqual([])
  })

  it('still exits 1 with the hub\'s message, and names the revoke command, when the revoke itself fails', async () => {
    const r = rig({
      redeem: async () => ({ ok: false, message: 'refused' }),
      revokeT3Session: async () => ({ ok: false, message: 'T3 is not running' }),
    })
    expect(await joinMachine(CODE, r.deps)).toBe(1)
    expect(r.err).toContain('refused')
    expect(r.err.join('\n')).toContain('T3 is not running')
    expect(r.err.join('\n')).toContain('t3 auth session revoke sess-1')
    expect(r.err.join('\n')).not.toContain('t3-session')
  })

  it('exits 1 on a code that does not parse, before it contacts anything', async () => {
    const r = rig()
    expect(await joinMachine('nonsense', r.deps)).toBe(1)
    expect(r.calls).toEqual([])
    const err = r.err.join('\n')
    expect(err).toContain('Issue a code')
    expect(err).toContain('This machine')
    expect(err).not.toContain('Add a machine')
  })

  it('exits 1 when the T3 token cannot be minted, and leaves the code unredeemed', async () => {
    const r = rig({ mintT3Token: async () => ({ ok: false, message: 'the t3 CLI is not on PATH' }) })
    expect(await joinMachine(CODE, r.deps)).toBe(1)
    expect(r.calls).toEqual([])
    expect(r.err.join('\n')).toContain('the t3 CLI is not on PATH')
  })

  it('exits 1 on Windows before it contacts anything', async () => {
    const r = rig({ platform: 'win32' })
    expect(await joinMachine(CODE, r.deps)).toBe(1)
    expect(r.calls).toEqual([])
    expect(r.err.join('\n')).toContain('macOS and Linux')
  })

  it('exits 1 and names the env file step when the service install fails, after the code is spent', async () => {
    const r = rig({ installAgent: async () => ({ ok: false, message: 'systemctl: no user session' }) })
    expect(await joinMachine(CODE, r.deps)).toBe(1)
    expect(r.err.join('\n')).toContain('systemctl: no user session')
    expect(r.err.join('\n')).toContain('agent run --hub')
  })

  it('#5178: run from the npx cache, installs the agent from the fixed copy instead of warning about the cache', async () => {
    const copies: string[] = []
    const services: string[] = []
    const r = rig({
      cliPath: '/home/sam/.npm/_npx/abc123/node_modules/docketship/dist/cli.js',
      fixedInstall: fakeStore(copies),
      installAgent: async (_hubUrl, cliPath) => { services.push(cliPath); return { ok: true, detail: 'enabled' } },
    })
    expect(await joinMachine(CODE, r.deps)).toBe(0)
    expect(copies).toEqual(['copy /home/sam/.npm/_npx/abc123/node_modules /home/sam/.local/share/docketship/1.2.3'])
    expect(services).toEqual(['/home/sam/.local/share/docketship/1.2.3/node_modules/docketship/dist/cli.js'])
    expect(r.out.join('\n')).not.toContain("npm's npx cache")
  })

  it('installs the skills with --yes semantics from the package root of the running cli, after the agent service', async () => {
    const calls: string[] = []
    const r = rig({
      installAgent: async () => { calls.push('install-agent'); return { ok: true, detail: 'enabled' } },
      installSkills: async (yes, packageRoot) => { calls.push(`skills ${yes} ${packageRoot}`); return 0 },
    })
    expect(await joinMachine(CODE, r.deps)).toBe(0)
    expect(calls).toEqual(['install-agent', 'skills true /opt/docketship'])
  })

  it('installs the skills from the fixed copy when run from the npx cache', async () => {
    const roots: string[] = []
    const r = rig({
      cliPath: '/home/sam/.npm/_npx/abc123/node_modules/docketship/dist/cli.js',
      installSkills: async (_yes, packageRoot) => { roots.push(packageRoot); return 0 },
    })
    expect(await joinMachine(CODE, r.deps)).toBe(0)
    expect(roots).toEqual(['/home/sam/.local/share/docketship/1.2.3/node_modules/docketship'])
  })

  it('joins with exit 0 and prints the fix command when the skills step answers non-zero', async () => {
    const r = rig({ installSkills: async () => 1 })
    expect(await joinMachine(CODE, r.deps)).toBe(0)
    expect(r.out.join('\n')).toContain('The docketship skills were not installed. Run: docketship skills install')
  })

  it('does not install skills when the agent service fails or the hub refuses the code', async () => {
    const skills: string[] = []
    const installSkills = async (): Promise<number> => { skills.push('skills'); return 0 }
    expect(await joinMachine(CODE, rig({ installSkills, installAgent: async () => ({ ok: false, message: 'no systemd' }) }).deps)).toBe(1)
    expect(await joinMachine(CODE, rig({ installSkills, redeem: async () => ({ ok: false, message: 'refused' }) }).deps)).toBe(1)
    expect(skills).toEqual([])
  })

  it('never prints a token', async () => {
    const r = rig()
    await joinMachine(CODE, r.deps)
    expect([...r.out, ...r.err].join('\n')).not.toMatch(/hub-secret|t3-session/)
  })
})

describe('parseIssuedSession', () => {
  it('reads the token and the session id from the t3 CLI JSON', () => {
    expect(parseIssuedSession(JSON.stringify({ sessionId: 'sess-9', token: 'tok', method: 'bearer-access-token' }))).toEqual({ ok: true, token: 'tok', sessionId: 'sess-9' })
  })

  it.each([
    ['output that is not JSON', 'secret-tok-9'],
    ['JSON with no token', JSON.stringify({ sessionId: 'sess-9' })],
    ['JSON with no session id', JSON.stringify({ token: 'secret-tok-9' })],
  ])('fails on %s without echoing the output', (_name, stdout) => {
    const parsed = parseIssuedSession(stdout)
    expect(parsed.ok).toBe(false)
    expect(JSON.stringify(parsed)).not.toContain('secret-tok-9')
  })

  it('docketship#3: a hub that answers the older hubToken still joins, and the token goes to DOCKETSHIP_HUB_TOKEN', async () => {
    const r = rig({ redeem: (hubUrl, code, machineName) => redeemPairing(hubUrl, code, machineName, async () => new Response(JSON.stringify({ hubToken: 'old-hub-secret' }), { status: 200 })) })
    expect(await joinMachine(CODE, r.deps)).toBe(0)
    expect(r.written).toEqual([{ DOCKETSHIP_HUB_URL: HUB, DOCKETSHIP_HUB_TOKEN: 'old-hub-secret', DOCKETSHIP_TOKEN: 't3-session' }])
  })

  it('#3305: against a fake hub redeems the code and writes the agent plist under $HOME/Library/LaunchAgents', async () => {
    const requests: Array<{ url: string; body: unknown }> = []
    const fakeHub: typeof fetch = async (url, init) => {
      requests.push({ url: String(url), body: JSON.parse(String(init?.body)) })
      return new Response(JSON.stringify({ apiToken: 'hub-secret' }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    const files: Array<{ path: string; content: string }> = []
    const r = rig({
      platform: 'darwin',
      redeem: (hubUrl, code, machineName) => redeemPairing(hubUrl, code, machineName, fakeHub),
      installAgent: async (hubUrl) => {
        const plan = planAgentService('darwin', { nodePath: '/usr/local/bin/node', cliPath: '/usr/local/lib/node_modules/docketship/dist/cli.js', hubUrl, home: '/home/u', uid: 501 })
        if (!plan.ok) return plan
        files.push(...plan.files)
        return { ok: true, detail: 'loaded the launchd job com.docketship.docketship-agent' }
      },
    })
    expect(await joinMachine(CODE, r.deps)).toBe(0)
    expect(requests).toEqual([{ url: `${HUB}/pair/redeem`, body: { code: CODE, machineName: 'mac-mini' } }])
    expect(files.map((file) => file.path)).toEqual(['/home/u/Library/LaunchAgents/com.docketship.docketship-agent.plist'])
    expect(files[0]?.content).toContain('<string>agent</string>')
    expect(files[0]?.content).toContain('/home/u/Library/Logs/docketship/agent.stdout.log')
  })
})

describe('joinMachine: the readiness check list (docketship#133)', () => {
  const report = (failing: Record<string, { summary: string; fix: string }> = {}): ReadinessReport => ({
    checkedAt: '2026-12-13T10:00:00.000Z',
    results: Object.fromEntries(READINESS_IDS.map((id) => [id, failing[id] === undefined ? { status: 'ok' as const, summary: `${id} fine`, fix: null } : { status: 'fail' as const, ...failing[id] }])) as ReadinessReport['results'],
  })

  it('ends by running the list against the joined hub and exits 0 when every check passes', async () => {
    const asked: Array<{ hubUrl: string; expect: Partial<ReadinessExpect> }> = []
    const r = rig({ readiness: async (request) => { asked.push(request); return report() } })
    expect(await joinMachine(CODE, r.deps)).toBe(0)
    expect(asked).toEqual([{ hubUrl: HUB, expect: { t3: true, claude: true, tailscale: false, githubApp: false, stateStore: false } }])
    expect(r.err).toEqual([])
  })

  it('exits 1 and names each failed check with its fix, after the agent service is installed', async () => {
    const r = rig({ readiness: async () => report({ claude: { summary: 'claude: command not found', fix: 'install Claude Code (https://claude.com/claude-code)' } }) })
    expect(await joinMachine(CODE, r.deps)).toBe(1)
    expect(r.calls).toContain(`install ${HUB}`)
    const text = r.err.join('\n')
    expect(text).toContain('1 readiness check failed')
    expect(text).toContain('claude: command not found; fix: install Claude Code (https://claude.com/claude-code)')
  })

  it('expects no T3 Code under the claude-code harness', async () => {
    const asked: Array<Partial<ReadinessExpect>> = []
    const r = rig({ readiness: async (request) => { asked.push(request.expect); return report() } })
    expect(await joinMachine(CODE, r.deps, { harness: 'claude-code' })).toBe(0)
    expect(asked[0]).toMatchObject({ t3: false, claude: true })
  })

  it('does not run the list when the code was refused', async () => {
    let runs = 0
    const r = rig({ redeem: async () => ({ ok: false, message: 'the hub refused the code' }), readiness: async () => { runs += 1; return report() } })
    expect(await joinMachine(CODE, r.deps)).toBe(1)
    expect(runs).toBe(0)
  })
})
