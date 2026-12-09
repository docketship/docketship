// docketship#3663: `docketship github-app register` ships in the npm package: it serves the manifest page, trades the callback code for the App's key and secret, and writes them with mode 0600.
import fs from 'node:fs'
import path from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { githubAppMain, type GithubAppDeps } from '../../src/adapters/github-app-register.js'
import { COMMANDS } from '../../src/cli/commands.js'
import { realTmpDir } from '../helpers/tmp.js'

// Built from parts so the tests/ leak scan does not read the fixture as a private key.
const PEM = ['-----BEGIN RSA', 'PRIVATE KEY-----\nFAKE-PEM-BODY-DO-NOT-LEAK\n-----END RSA', 'PRIVATE KEY-----\n'].join(' ')
const SECRET = 'FAKE-WEBHOOK-SECRET-DO-NOT-LEAK'
// Built from parts so the tests/ leak scan does not read the remote as an email address.
const SSH_REMOTE = ['git', 'github.com:acme/widgets.git'].join('@')

let home: string
let out: string[]
let err: string[]
let fetched: string[]

function rig(over: Partial<GithubAppDeps> = {}): GithubAppDeps {
  return {
    run: (cmd, args) => {
      if (cmd === 'git' && args.join(' ') === 'remote get-url origin') return `${SSH_REMOTE}\n`
      if (cmd === 'gh' && args.join(' ') === 'api user --jq .login') return 'acme-dev\n'
      throw new Error(`unexpected ${cmd} ${args.join(' ')}`)
    },
    fetch: async (input) => {
      fetched.push(String(input))
      return Response.json({ id: 99, slug: 'docketship-acme-dev', html_url: 'https://github.com/apps/docketship-acme-dev', pem: PEM, webhook_secret: SECRET }, { status: 201 })
    },
    home,
    newState: () => 'st4te',
    port: 0,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    ...over,
  }
}

/** Starts `github-app register`, reads the port from the printed line, and returns the promise of the exit code. */
async function start(args: string[], over: Partial<GithubAppDeps> = {}): Promise<{ port: number; exit: Promise<number> }> {
  const exit = githubAppMain(args, rig(over))
  for (let i = 0; i < 200 && !out.some((l) => /127\.0\.0\.1:\d+/.test(l)); i++) await new Promise((r) => setTimeout(r, 5))
  const port = Number(/127\.0\.0\.1:(\d+)/.exec(out.join('\n'))?.[1])
  return { port, exit }
}

beforeEach(() => {
  home = realTmpDir('github-app-cmd-')
  out = []
  err = []
  fetched = []
})

describe('docketship github-app register', () => {
  it('is a listed command', () => {
    const command = COMMANDS.find((c) => c.name === 'github-app')
    expect(command?.usage).toContain('github-app register')
  })

  it('serves the manifest page, trades the callback code, writes the key and secret with 0600, and prints neither', async () => {
    const { port, exit } = await start(['register'])
    const html = await (await fetch(`http://127.0.0.1:${port}/`)).text()
    expect(html).toContain('name="manifest"')
    expect(html).toContain('https://github.com/acme/widgets')
    const callback = await fetch(`http://127.0.0.1:${port}/callback?code=abc123&state=st4te`)
    expect(callback.status).toBe(200)
    expect(await exit).toBe(0)
    const dir = path.join(home, '.config', 'docketship')
    expect(fs.readFileSync(path.join(dir, 'github-app.pem'), 'utf8')).toBe(PEM)
    expect(fs.readFileSync(path.join(dir, 'webhook-secret'), 'utf8')).toBe(SECRET)
    expect(fs.statSync(path.join(dir, 'github-app.pem')).mode & 0o777).toBe(0o600)
    expect(fs.statSync(path.join(dir, 'webhook-secret')).mode & 0o777).toBe(0o600)
    expect(fetched).toEqual(['https://api.github.com/app-manifests/abc123/conversions'])
    const printed = [...out, ...err, await callback.text()].join('\n')
    for (const leak of ['FAKE-PEM-BODY', 'PRIVATE KEY', 'FAKE-WEBHOOK-SECRET']) expect(printed).not.toContain(leak)
    expect(printed).not.toContain('"githubApp": {')
    expect(printed).toContain('wrote the githubApp block')
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'))).toEqual({ githubApp: { appId: 99, privateKeyPath: '~/.config/docketship/github-app.pem' } })
  })

  it('exits 1 when the callback carries another run\'s state, and writes nothing', async () => {
    const { port, exit } = await start(['register'])
    await fetch(`http://127.0.0.1:${port}/callback?code=abc123&state=other`)
    expect(await exit).toBe(1)
    expect(fs.existsSync(path.join(home, '.config', 'docketship'))).toBe(false)
    expect(fetched).toEqual([])
  })

  it('exits 2 and names the missing origin remote when run outside a GitHub checkout', async () => {
    const run = (cmd: string): string => {
      if (cmd === 'git') throw new Error('fatal: not a git repository')
      return 'acme-dev\n'
    }
    expect(await githubAppMain(['register'], rig({ run }))).toBe(2)
    expect(err.join('\n')).toMatch(/origin remote/)
    expect(err.join('\n')).toContain('--homepage')
  })

  it('takes the homepage from --homepage when there is no checkout', async () => {
    const run = (cmd: string, args: string[]): string => {
      if (cmd === 'gh' && args[0] === 'api') return 'acme-dev\n'
      throw new Error('fatal: not a git repository')
    }
    const { port, exit } = await start(['register', '--homepage', 'https://github.com/acme/widgets'], { run })
    const html = await (await fetch(`http://127.0.0.1:${port}/`)).text()
    expect(html).toContain('https://github.com/acme/widgets')
    await fetch(`http://127.0.0.1:${port}/callback?code=abc123&state=st4te`)
    expect(await exit).toBe(0)
  })

  it('rejects a --homepage that is not a github.com repo URL, before it starts a server', async () => {
    expect(await githubAppMain(['register', '--homepage', 'https://example.com/x'], rig())).toBe(2)
    expect(out).toEqual([])
  })

  it.each([[[]], [['bogus']], [['register', '--bogus']]])('prints the usage and exits 2 for %j', async (args) => {
    expect(await githubAppMain(args, rig())).toBe(2)
    expect(err.join('\n')).toContain('usage: docketship github-app register')
  })
})
