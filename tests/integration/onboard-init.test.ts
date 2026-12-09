import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { ports } from '../../src/ports/index.js'
import { installPorts } from '../helpers/install-ports.js'
import { initMain, type InitSeams } from '../../src/onboard/init-cli.js'
import { writeMachineConfig } from '../../src/onboard/steps.js'
import { parseArgs } from '../../src/cli.js'
import { onboardFixture, type OnboardFixture } from '../helpers/onboard-fixture.js'

function run(fx: OnboardFixture, over: Partial<InitSeams> = {}) {
  const lines: string[] = []
  const seams: InitSeams = { log: (line) => lines.push(line), ...over }
  return { lines, exit: () => initMain(fx.ctx, seams) }
}

describe('docketship init', () => {
  it('parses the init command and its flags', () => {
    expect(parseArgs(['init'])).toEqual({ command: 'init', args: [] })
    expect(parseArgs(['init', '--checkouts', '/code'])).toEqual({ command: 'init', args: ['--checkouts', '/code'] })
  })

  it('runs Who and This machine, writes the config and an empty registry, then names the hub command', async () => {
    const fx = onboardFixture()
    const r = run(fx)
    expect(await r.exit()).toBe(0)
    const config = JSON.parse(readFileSync(fx.ctx.configPath, 'utf8')) as { t3Url: string; registryPath: string }
    expect(config).toMatchObject({ t3Url: 'http://127.0.0.1:3773', registryPath: fx.ctx.registryPath })
    expect(JSON.parse(readFileSync(fx.ctx.registryPath, 'utf8'))).toEqual([])
    expect(r.lines.join('\n')).toContain('docketship hub serve')
    expect(r.lines.join('\n')).toContain('open its /v2/setup page') // docketship#5215
  })

  it('writes a config with no relay key when neither relay variable is set (#3291)', () => {
    const fx = onboardFixture()
    writeMachineConfig(fx.ctx, {})
    const config = JSON.parse(readFileSync(fx.ctx.configPath, 'utf8')) as Record<string, unknown>
    expect(config).not.toHaveProperty('relay')
  })

  // docketship#3293: setup writes the owner `gh api user` names, so briefs and page strings name that person.
  it('writes the owner that gh api user names into the config', () => {
    const fx = onboardFixture()
    const real = { ...ports() }
    const previous = installPorts({ ...real, github: { ...real.github, runSync: () => ({ stdout: JSON.stringify({ login: 'ada', name: 'Ada' }), stderr: '' }) } })
    try {
      writeMachineConfig(fx.ctx, {})
    } finally {
      installPorts(previous)
    }
    expect(JSON.parse(readFileSync(fx.ctx.configPath, 'utf8'))).toMatchObject({ owner: { login: 'ada', name: 'Ada' } })
  })

  it('writes no owner when gh api user does not answer, so the hub reads it at boot', () => {
    const fx = onboardFixture()
    writeMachineConfig(fx.ctx, {})
    expect(JSON.parse(readFileSync(fx.ctx.configPath, 'utf8'))).not.toHaveProperty('owner')
  })

  it('writes the relay url and client id from the variables when both are set', () => {
    const fx = onboardFixture()
    writeMachineConfig(fx.ctx, { DOCKETSHIP_RELAY_URL: 'https://relay.example', DOCKETSHIP_RELAY_CLIENT_ID: 'Iv1.mine' })
    const config = JSON.parse(readFileSync(fx.ctx.configPath, 'utf8')) as { relay?: unknown }
    expect(config.relay).toEqual({ url: 'https://relay.example', clientId: 'Iv1.mine' })
  })

  it('ignores a lone relay variable, because a relay needs its own client id, and writes no relay key', () => {
    const fx = onboardFixture()
    writeMachineConfig(fx.ctx, { DOCKETSHIP_RELAY_URL: 'https://relay.example' })
    const config = JSON.parse(readFileSync(fx.ctx.configPath, 'utf8')) as Record<string, unknown>
    expect(config).not.toHaveProperty('relay')
  })

  it('skips each step whose piece is in place: an existing config is left alone', async () => {
    const fx = onboardFixture({ withConfig: true })
    writeFileSync(fx.ctx.configPath, readFileSync(fx.ctx.configPath, 'utf8') + '\n')
    const before = statSync(fx.ctx.configPath).mtimeMs
    const r = run(fx)
    expect(await r.exit()).toBe(0)
    expect(statSync(fx.ctx.configPath).mtimeMs).toBe(before)
    expect(r.lines.join('\n')).not.toContain('wrote')
    expect(r.lines.join('\n')).toContain('docketship hub serve')
  })

  it('stops at step 1 and prints gh auth login when gh is not signed in', async () => {
    const fx = onboardFixture()
    fx.signedIn.value = false
    const r = run(fx)
    expect(await r.exit()).toBe(1)
    expect(r.lines.join('\n')).toContain('gh auth login')
    expect(r.lines.join('\n')).not.toContain('docketship hub serve')
  })

  it('stops at step 1 and prints the gh auth refresh command for a missing scope', async () => {
    const fx = onboardFixture()
    fx.scopes.value = 'gist'
    const r = run(fx)
    expect(await r.exit()).toBe(1)
    expect(r.lines.join('\n')).toContain('gh auth refresh -s repo')
  })

  it('resumes after the developer fixes the scope: the next run re-detects and proceeds', async () => {
    const fx = onboardFixture()
    fx.scopes.value = 'gist'
    expect(await run(fx).exit()).toBe(1)
    fx.scopes.value = 'gist, repo'
    const second = run(fx)
    expect(await second.exit()).toBe(0)
    expect(second.lines.join('\n')).toContain('docketship hub serve')
  })

  it('stops at step 2 and prints the URL it tried when T3 Code does not answer', async () => {
    const fx = onboardFixture()
    fx.t3Up.value = false
    const r = run(fx)
    expect(await r.exit()).toBe(1)
    expect(r.lines.join('\n')).toContain('http://127.0.0.1:3773')
  })

  it('stops at step 2 and prints the token command when DOCKETSHIP_TOKEN is unset', async () => {
    const fx = onboardFixture({ token: undefined })
    const r = run(fx)
    expect(await r.exit()).toBe(1)
    expect(r.lines.join('\n')).toContain('t3 auth session issue --token-only')
  })
})

describe('docketship init prompts (ONBOARD-14, #223)', () => {
  const answers = (...given: string[]): { asked: string[]; ask: NonNullable<InitSeams['ask']> } => {
    const asked: string[] = []
    const queue = [...given]
    return { asked, ask: async (question, fallback) => { asked.push(question); return queue.shift() || fallback } }
  }
  const readConfig = (fx: OnboardFixture) =>
    JSON.parse(readFileSync(fx.ctx.configPath, 'utf8')) as { checkoutRoots?: string[]; maxThreads?: number; default: { modelSelection: { instanceId: string; model: string } } }

  it('on a TTY with no config asks checkouts root, provider and thread cap, in that order, and writes the answers', async () => {
    const fx = onboardFixture()
    const { asked, ask } = answers('/work/code', 'codex / gpt-5', '5')
    expect(await run(fx, { ask }).exit()).toBe(0)
    expect(asked).toEqual(['Where do your checkouts live?', 'Default provider for new threads', 'Max threads running at once'])
    const config = readConfig(fx)
    expect(config.checkoutRoots).toEqual(['/work/code'])
    expect(config.default.modelSelection).toEqual({ instanceId: 'codex', model: 'gpt-5' })
    expect(config.maxThreads).toBe(5)
  })

  it('writes the mockup defaults when each prompt is answered with Enter', async () => {
    const fx = onboardFixture()
    const { ask } = answers()
    expect(await run(fx, { ask }).exit()).toBe(0)
    const config = readConfig(fx)
    expect(config.default.modelSelection).toEqual({ instanceId: 'claudeAgent', model: 'claude-sonnet-5-5' })
    expect(config.maxThreads).toBe(4)
    expect(config.checkoutRoots).toHaveLength(1)
  })

  it('--checkouts skips the checkouts prompt and is the value written', async () => {
    const fx = onboardFixture()
    const { asked, ask } = answers()
    expect(await run(fx, { ask, checkoutsFlagged: true }).exit()).toBe(0)
    expect(asked).toEqual(['Default provider for new threads', 'Max threads running at once'])
    expect(readConfig(fx).checkoutRoots).toEqual(fx.ctx.checkoutRoots)
  })

  it('re-asks a provider answer that is not "instance / model" and a thread cap that is not a positive integer', async () => {
    const fx = onboardFixture()
    const { asked, ask } = answers('/work/code', 'nonsense', 'codex / gpt-5', 'many', '0', '4')
    const r = run(fx, { ask })
    expect(await r.exit()).toBe(0)
    expect(asked.filter((q) => q.startsWith('Default provider'))).toHaveLength(2)
    expect(asked.filter((q) => q.startsWith('Max threads'))).toHaveLength(3)
    expect(readConfig(fx).maxThreads).toBe(4)
  })

  it('without a TTY (no ask seam) asks nothing and keeps today\'s defaults', async () => {
    const fx = onboardFixture()
    expect(await run(fx).exit()).toBe(0)
    const config = readConfig(fx)
    expect(config.default.modelSelection).toEqual({ instanceId: 'claudeAgent', model: 'claude-sonnet-5' })
    expect(config).not.toHaveProperty('maxThreads')
    expect(config).not.toHaveProperty('checkoutRoots')
  })

  it('with an existing config asks nothing', async () => {
    const fx = onboardFixture({ withConfig: true })
    const { asked, ask } = answers()
    expect(await run(fx, { ask }).exit()).toBe(0)
    expect(asked).toEqual([])
  })

  it('the checkouts root written to config.json feeds step 3 repo detection on the next run', async () => {
    const fx = onboardFixture()
    const elsewhere = fx.ctx.checkoutRoots
    fx.ctx.checkoutRoots = []
    const { ask } = answers(elsewhere[0] ?? '', '', '')
    expect(await run(fx, { ask }).exit()).toBe(0)
    const { buildOnboardContext } = await import('../../src/onboard/context.js')
    const next = buildOnboardContext({ configPath: fx.ctx.configPath, env: { ...process.env, DOCKETSHIP_CHECKOUTS: '' } })
    expect(next.checkoutRoots).toEqual(elsewhere)
  })

  it('promptsFor asks over a terminal: prints the question and default, returns the typed line, Enter gives the default', async () => {
    const { PassThrough } = await import('node:stream')
    const { promptsFor } = await import('../../src/onboard/init-cli.js')
    const input = new PassThrough()
    const output = new PassThrough()
    let printed = ''
    output.on('data', (chunk: Buffer) => { printed += chunk.toString() })
    const { ask, close } = promptsFor(input, output)
    const first = ask('Max threads running at once', '3')
    input.write('7\n')
    expect(await first).toBe('7')
    const second = ask('Max threads running at once', '3')
    input.write('\n')
    expect(await second).toBe('3')
    close()
    expect(printed).toContain('? Max threads running at once [3]')
  })
})
