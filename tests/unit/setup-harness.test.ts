import { describe, expect, it } from 'vitest'
import { encodePairingCode } from '../../src/core/pairing-code.js'
import { agentServiceDrift, planAgentService } from '../../src/onboard/agent-service.js'
import { joinMachine, type JoinDeps } from '../../src/onboard/join.js'
import { runPreflight, type Probe } from '../../src/onboard/preflight.js'
import { planServiceRefresh } from '../../src/onboard/service-refresh.js'
import { setupMachine, type AgentSpec, type SetupDeps } from '../../src/onboard/setup.js'

const TAILSCALE_OK = JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'box.tail0000' + '.ts' + '.net.' } })

function probeWithoutT3(): { probe: Probe; calls: string[] } {
  const calls: string[] = []
  const probe: Probe = async (file, args) => {
    calls.push(`${file} ${args.join(' ')}`)
    if (file === 't3') return { ok: false, stdout: '' }
    if (file === 'tailscale' && args[0] === 'status') return { ok: true, stdout: TAILSCALE_OK }
    if (file === 'gh' && args[0] === 'api') return { ok: true, stdout: 'alice\n' }
    return { ok: true, stdout: 'v24.1.0\n' }
  }
  return { probe, calls }
}

describe('--harness claude-code onboarding', () => {
  it('skips the t3 preflight probe while still requiring claude', async () => {
    const { probe, calls } = probeWithoutT3()
    const res = await runPreflight('darwin', probe, { agent: true, harness: 'claude-code' })
    expect(res.missing).toEqual([])
    expect(calls.some((c) => c.startsWith('t3 '))).toBe(false)
    expect(calls.some((c) => c.startsWith('claude '))).toBe(true)

    const missingClaude = await runPreflight('darwin', async (file, args) => (file === 'claude' ? { ok: false, stdout: '' } : probe(file, args)), { agent: true, harness: 'claude-code' })
    expect(missingClaude.agentMissing).toHaveLength(1)
    expect(missingClaude.agentMissing[0]).toContain('Claude Code')
  })

  it('renders --harness claude-code in launchd and systemd agent services and detects harness drift', () => {
    const base = { nodePath: '/usr/local/bin/node', cliPath: '/opt/docketship/dist/cli.js', hubUrl: 'http://127.0.0.1:8977', home: '/tmp/home', uid: 501 }
    for (const platform of ['darwin', 'linux'] as const) {
      const t3Plan = planAgentService(platform, base)
      const ccPlan = planAgentService(platform, { ...base, harness: 'claude-code' })
      expect(t3Plan.ok && ccPlan.ok).toBe(true)
      if (!t3Plan.ok || !ccPlan.ok) continue
      expect(ccPlan.files[0]!.content).toContain('--harness')
      expect(ccPlan.files[0]!.content).toContain('claude-code')
      expect(t3Plan.files[0]!.content).not.toContain('--harness')
      expect(agentServiceDrift(t3Plan.files[0]!.content, ccPlan.files[0]!.content)).toContain('harness')
      expect(agentServiceDrift(ccPlan.files[0]!.content, ccPlan.files[0]!.content)).toEqual([])
    }
  })

  it('setup --harness claude-code skips T3 token minting and installs the claude-code agent service', async () => {
    const { probe } = probeWithoutT3()
    const out: string[] = []
    const err: string[] = []
    const envWrites: Record<string, string>[] = []
    const installedSpecs: AgentSpec[] = []
    let t3Minted = 0

    const deps: SetupDeps = {
      platform: 'darwin',
      probe,
      planHub: () => ({ ok: true, files: [], commands: [], dirs: [] }),
      planAgent: (spec) => ({ ok: true, files: [], commands: [], dirs: [], runs: `docketship agent run --hub ${spec.hubUrl}${spec.harness === 'claude-code' ? ' --harness claude-code' : ''}` }),
      locate: () => undefined,
      lanAddress: () => undefined,
      userName: () => 'alice',
      paths: { env: '/tmp/env', config: '/tmp/config.json', hubLog: '/tmp/hub.log' },
      portBusy: async () => false,
      hubServicePort: () => undefined,
      answersAsHub: async () => false,
      generatePassword: () => 'pw-123',
      hubAnswers: async () => true,
      now: () => 1000,
      sleep: async () => undefined,
      readText: () => undefined,
      mintApiToken: async () => ({ ok: true, token: 'dsk_test' }),
      setOwnerPassword: async () => ({ ok: true }),
      confirm: async () => true,
      openUrl: () => undefined,
      installSkills: async () => 0,
      repointHooks: () => ({ ok: true }),
      existingEnv: () => ({}),
      servicesInstalled: () => ({ hub: false, agent: false }),
      hubServiceStale: () => [],
      agentServiceStale: () => false,
      configPresent: () => false,
      githubAppConfigured: () => false,
      hubOnlyMarked: () => false,
      markHubOnly: () => undefined,
      writeMachineConfig: () => undefined,
      generateHubToken: () => 'hub-tok',
      stateStoreUrl: () => 'sqlite:/tmp/hub.sqlite',
      mintT3Token: async () => {
        t3Minted += 1
        return { ok: false, message: 't3 not installed' }
      },
      writeEnv: (entries) => void envWrites.push(entries),
      installHub: async () => ({ ok: true, detail: 'hub loaded' }),
      installAgent: async (spec) => {
        installedSpecs.push(spec)
        return { ok: true, detail: 'agent loaded' }
      },
      cliPath: '/opt/docketship/dist/cli.js',
      fixedInstall: { root: '/tmp/fixed', versionOf: () => undefined, exists: () => false, list: () => [], copy: () => ({ ok: true }), remove: () => undefined },
      out: (l) => void out.push(l),
      err: (l) => void err.push(l),
    }

    expect(await setupMachine(['--harness', 'invalid'], deps)).toBe(2)

    out.length = 0
    expect(await setupMachine(['--harness', 'claude-code', '--dry-run'], deps)).toBe(0)
    expect(out.join('\n')).toContain('Harness: claude-code')
    expect(out.find((l) => l.startsWith('Checks passed:'))).not.toContain('T3 Code')
    expect(out.join('\n')).not.toContain('the T3 token')

    out.length = 0
    err.length = 0
    expect(await setupMachine(['--harness', 'claude-code', '--yes'], deps)).toBe(0)
    expect(err).toEqual([])
    expect(t3Minted).toBe(0)
    expect(installedSpecs).toHaveLength(1)
    expect(installedSpecs[0]?.harness).toBe('claude-code')
    expect(envWrites.some((e) => 'DOCKETSHIP_TOKEN' in e)).toBe(false)
  })

  it('join --harness claude-code skips T3 token minting and forwards harness to installAgent', async () => {
    const code = encodePairingCode('https://hub.example.com:8977', 'tok-123')
    let t3Minted = 0
    let seenHarness: string | undefined
    const deps: JoinDeps = {
      platform: 'darwin',
      existingEnv: () => ({}),
      mintT3Token: async () => {
        t3Minted += 1
        return { ok: false, message: 'no t3' }
      },
      revokeT3Session: async () => ({ ok: true }),
      machineName: () => 'laptop',
      redeem: async () => ({ ok: true, apiToken: 'dsk_joined' }),
      writeEnv: () => undefined,
      writeConfig: () => ({ path: '/tmp/config.json', written: false }),
      installAgent: async (_hubUrl, _cliPath, harness) => {
        seenHarness = harness
        return { ok: true, detail: 'agent loaded' }
      },
      cliPath: '/opt/docketship/dist/cli.js',
      fixedInstall: { root: '/tmp/fixed', versionOf: () => undefined, exists: () => false, list: () => [], copy: () => ({ ok: true }), remove: () => undefined },
      out: () => undefined,
      err: () => undefined,
    }

    expect(await joinMachine(code, deps, { harness: 'claude-code' })).toBe(0)
    expect(t3Minted).toBe(0)
    expect(seenHarness).toBe('claude-code')
  })

  it('planServiceRefresh preserves --harness claude-code across node-flag rewrites', () => {
    const planned = planAgentService('darwin', {
      nodePath: '/opt/node',
      cliPath: '/opt/docketship/dist/cli.js',
      hubUrl: 'https://hub.example.com:8977',
      home: '/home/dev',
      uid: 501,
      harness: 'claude-code',
    })
    expect(planned.ok).toBe(true)
    if (!planned.ok) return
    const file = planned.files[0]!
    // Strip the node heap flag so planServiceRefresh decides to rewrite the plist.
    const oldContent = file.content.replace(/\s*<string>--max-old-space-size=\d+<\/string>/, '')
    const refreshed = planServiceRefresh({
      platform: 'darwin',
      home: '/home/dev',
      uid: 501,
      services: { hub: false, agent: true },
      read: (p) => (p === file.path ? oldContent : undefined),
    })
    expect(refreshed.rewrites).toHaveLength(1)
    expect(refreshed.rewrites[0]?.content).toContain('<string>--harness</string>')
    expect(refreshed.rewrites[0]?.content).toContain('<string>claude-code</string>')
  })
})
