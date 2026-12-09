// docketship#2346: the agent service a joined machine runs. launchd on macOS, a systemd user unit on Linux; both run `<node> <docketship cli> agent run --hub <url>` and name no person's path or machine.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { AGENT_NODE_FLAGS, planAgentService, renderLaunchdPlist, renderSystemdUnit, type AgentServiceInput } from '../../src/onboard/agent-service.js'

const INPUT: AgentServiceInput = { nodePath: '/usr/local/bin/node', cliPath: '/opt/docketship/dist/cli.js', hubUrl: 'https://hub.example.com', home: '/home/sam', uid: 1000 }

describe('renderLaunchdPlist', () => {
  it('runs the agent against the hub URL with the node and CLI paths given', () => {
    const plist = renderLaunchdPlist(INPUT)
    expect(plist).toContain('<string>com.docketship.docketship-agent</string>')
    for (const arg of ['/usr/local/bin/node', '/opt/docketship/dist/cli.js', 'agent', 'run', '--hub', 'https://hub.example.com']) expect(plist).toContain(`<string>${arg}</string>`)
    expect(plist).toContain('<key>KeepAlive</key>')
  })

  // docketship#4020: a replica agent reads 302 MB at 25 minutes; with MallocSpaceEfficient=1 it reads 223 MB, because macOS malloc then returns freed pages instead of keeping them resident.
  it('sets MallocSpaceEfficient=1 in the job environment', () => {
    expect(renderLaunchdPlist(INPUT)).toMatch(/<key>MallocSpaceEfficient<\/key>\s*<string>1<\/string>/)
  })

  it('escapes XML in a hub URL', () => {
    expect(renderLaunchdPlist({ ...INPUT, hubUrl: 'https://hub.example.com/?a=1&b=<2>' })).toContain('<string>https://hub.example.com/?a=1&amp;b=&lt;2&gt;</string>')
  })

  it('names no personal path or host', () => {
    expect(renderLaunchdPlist(INPUT)).not.toMatch(/james|owner|alpha|beta|conductor-state/i)
  })
})

describe('renderSystemdUnit', () => {
  it('starts the agent against the hub URL and restarts it', () => {
    const unit = renderSystemdUnit(INPUT)
    expect(unit).toContain('ExecStart="/usr/local/bin/node" "--max-old-space-size=192" "--max-semi-space-size=1" "--expose-gc" "/opt/docketship/dist/cli.js" "agent" "run" "--hub" "https://hub.example.com"')
    expect(unit).toContain('Restart=always')
    expect(unit).toContain('WantedBy=default.target')
  })

  it('quotes a path with a space and doubles a percent sign', () => {
    expect(renderSystemdUnit({ ...INPUT, cliPath: '/opt/my docketship/100%/cli.js' })).toContain('"/opt/my docketship/100%%/cli.js"')
  })
})

describe('planAgentService', () => {
  it('on macOS writes the plist and reloads the job', () => {
    const plan = planAgentService('darwin', INPUT)
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    expect(plan.files.map((f) => f.path)).toEqual(['/home/sam/Library/LaunchAgents/com.docketship.docketship-agent.plist'])
    expect(plan.commands.map((c) => c.args.join(' '))).toEqual([
      'bootout gui/1000 /home/sam/Library/LaunchAgents/com.docketship.docketship-agent.plist',
      'bootstrap gui/1000 /home/sam/Library/LaunchAgents/com.docketship.docketship-agent.plist',
    ])
    expect(plan.commands[0]?.ignoreFailure).toBe(true)
    expect(plan.commands[1]?.ignoreFailure).toBeUndefined()
  })

  it('on Linux writes the user unit, enables it and restarts it so a running agent picks up a rewritten file (#5178)', () => {
    const plan = planAgentService('linux', INPUT)
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    expect(plan.files.map((f) => f.path)).toEqual(['/home/sam/.config/systemd/user/docketship-agent.service'])
    expect(plan.commands.map((c) => `${c.file} ${c.args.join(' ')}`)).toEqual(['systemctl --user daemon-reload', 'systemctl --user enable docketship-agent.service', 'systemctl --user restart docketship-agent.service'])
  })

  it('refuses Windows, which the epic leaves out', () => {
    const plan = planAgentService('win32', INPUT)
    expect(plan).toEqual({ ok: false, message: expect.stringContaining('macOS and Linux') })
  })
})

// docketship#4034: install-agent.sh renders launchd/com.docketship.docketship-agent.plist.template, which starts node with three flags. The join path must start it with the same three.
describe('node flags of the agent service', () => {
  const TEMPLATE = readFileSync(new URL('../../launchd/com.docketship.docketship-agent.plist.template', import.meta.url), 'utf8')
  // The flags are the ProgramArguments strings between the node path and the CLI path.
  const templateStrings = [...TEMPLATE.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1] ?? '')
  const templateFlags = templateStrings.slice(templateStrings.findIndex((x) => x.endsWith('/node')) + 1, templateStrings.findIndex((x) => x.endsWith('/dist/cli.js')))

  it('the template that install-agent.sh renders carries the same flags as the join path', () => {
    expect(templateFlags).toEqual([...AGENT_NODE_FLAGS])
    expect(AGENT_NODE_FLAGS).toEqual(['--max-old-space-size=192', '--max-semi-space-size=1', '--expose-gc'])
  })

  it('the launchd plist passes the flags after node and before the CLI path', () => {
    const plist = renderLaunchdPlist(INPUT)
    const strings = [...plist.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1])
    const start = strings.indexOf('/usr/local/bin/node')
    expect(strings.slice(start, start + 6)).toEqual(['/usr/local/bin/node', ...AGENT_NODE_FLAGS, '/opt/docketship/dist/cli.js', 'agent'])
  })

  it('the systemd unit passes the flags after node and before the CLI path', () => {
    expect(renderSystemdUnit(INPUT)).toContain('ExecStart="/usr/local/bin/node" "--max-old-space-size=192" "--max-semi-space-size=1" "--expose-gc" "/opt/docketship/dist/cli.js" "agent" "run"')
  })
})
