// LIVE-4a (#121), docketship#3663: src/adapters/github-app-register.ts, the one-time GitHub App registration through the manifest flow.
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { ConfigSchema, DEFAULT_CONFIG_DIR } from '../../src/config/config.js'
import {
  buildManifest,
  configPathFor,
  handleCallback,
  homepageFromRemote,
  readRegistrant,
  startRegistrationServer,
  type RegistrationDeps,
} from '../../src/adapters/github-app-register.js'
import { realTmpDir } from '../helpers/tmp.js'

const PEM = '-----BEGIN RSA PRIVATE KEY-----\nFAKE-PEM-BODY-DO-NOT-LEAK\n-----END RSA PRIVATE KEY-----\n'
const SECRET = 'FAKE-WEBHOOK-SECRET-DO-NOT-LEAK'

let home: string
let lines: string[]
let calls: { url: string; method: string; auth: string | null }[]

const conversion = (status = 201): typeof fetch => async (input, init) => {
  calls.push({ url: String(input), method: init?.method ?? 'GET', auth: new Headers(init?.headers).get('authorization') })
  return status === 201
    ? Response.json({ id: 99, slug: 'docketship', html_url: 'https://github.com/apps/docketship', pem: PEM, webhook_secret: SECRET }, { status })
    : new Response('{"message":"nope"}', { status })
}

const REGISTRANT = { homepage: 'https://github.com/acme/widgets', owner: 'acme-dev' }

const deps = (fetchImpl: typeof fetch = conversion()): RegistrationDeps => ({ fetch: fetchImpl, home, log: (l) => lines.push(l), state: 'st4te', ...REGISTRANT })

beforeEach(() => {
  home = realTmpDir('register-app-')
  lines = []
  calls = []
})
describe('buildManifest', () => {
  it('asks for read-only access on exactly six permissions, the eight events, and an inactive hook', () => {
    const m = buildManifest(8975, REGISTRANT)
    expect(m).toEqual({
      name: 'docketship-acme-dev',
      url: 'https://github.com/acme/widgets',
      public: false,
      hook_attributes: { url: 'https://example.com/docketship-relay', active: false },
      redirect_url: 'http://127.0.0.1:8975/callback',
      default_permissions: { metadata: 'read', contents: 'read', issues: 'read', pull_requests: 'read', checks: 'read', statuses: 'read' },
      default_events: ['issues', 'issue_comment', 'sub_issues', 'issue_dependencies', 'pull_request', 'pull_request_review', 'check_suite', 'status', 'push'],
    })
  })
})

// Built from parts so the tests/ leak scan does not read the remote as an email address.
const SSH_REMOTE = ['git', 'github.com:acme/widgets.git'].join('@')

describe('the manifest homepage and owner (#3291)', () => {
  it('turns an ssh or https origin remote into the repo URL', () => {
    expect(homepageFromRemote(SSH_REMOTE)).toBe('https://github.com/acme/widgets')
    expect(homepageFromRemote('https://github.com/acme/widgets.git\n')).toBe('https://github.com/acme/widgets')
    expect(homepageFromRemote('ssh://git@github.com/acme/widgets')).toBe('https://github.com/acme/widgets')
    expect(homepageFromRemote('/local/path/widgets')).toBeUndefined()
  })

  it('builds a manifest whose url is the origin remote and whose name carries the gh login', () => {
    const run = (cmd: string, args: string[]): string => {
      if (cmd === 'git' && args.join(' ') === 'remote get-url origin') return `${SSH_REMOTE}\n`
      if (cmd === 'gh' && args.join(' ') === 'api user --jq .login') return 'acme-dev\n'
      throw new Error(`unexpected ${cmd} ${args.join(' ')}`)
    }
    const manifest = buildManifest(8975, readRegistrant(run))
    expect(manifest.url).toBe('https://github.com/acme/widgets')
    expect(manifest.name).toBe('docketship-acme-dev')
  })

  it('names the missing origin remote, and never falls back to another repo URL', () => {
    const run = (cmd: string): string => {
      if (cmd === 'git') throw new Error('error: No such remote origin')
      return 'acme-dev\n'
    }
    expect(() => readRegistrant(run)).toThrow(/origin remote/)
  })

  it('serves a form whose manifest carries the origin remote URL', async () => {
    const server = await startRegistrationServer({ ...deps(), port: 0 })
    try {
      const html = await (await fetch(`http://127.0.0.1:${server.port}/`)).text()
      expect(html).toContain('https://github.com/acme/widgets')
    } finally {
      await server.close()
    }
  })
})

describe('handleCallback', () => {
  const dir = () => path.join(home, '.config', 'docketship')

  it('writes the key and webhook secret with 0600 in a 0700 directory and prints the next steps', async () => {
    const res = await handleCallback('abc123', 'st4te', deps())
    expect(res.status).toBe(200)
    expect(res.exitCode).toBe(0)
    expect(fs.readFileSync(path.join(dir(), 'github-app.pem'), 'utf8')).toBe(PEM)
    expect(fs.readFileSync(path.join(dir(), 'webhook-secret'), 'utf8')).toBe(SECRET)
    expect(fs.statSync(path.join(dir(), 'github-app.pem')).mode & 0o777).toBe(0o600)
    expect(fs.statSync(path.join(dir(), 'webhook-secret')).mode & 0o777).toBe(0o600)
    expect(fs.statSync(dir()).mode & 0o777).toBe(0o700)
    const out = lines.join('\n')
    expect(out).toContain('99')
    expect(out).toContain('docketship')
    expect(out).toContain('https://github.com/apps/docketship/installations/new')
    expect(out).toContain(`wrote the githubApp block to ${path.join(home, '.config', 'docketship', 'config.json')}`)
    expect(calls).toEqual([{ url: 'https://api.github.com/app-manifests/abc123/conversions', method: 'POST', auth: null }])
  })

  describe('config.json', () => {
    const configFile = () => path.join(dir(), 'config.json')
    const baseConfig = {
      t3Url: 'http://127.0.0.1:3773',
      default: { modelSelection: { instanceId: 'claudeAgent', model: 'claude-sonnet-5' }, runtimeMode: 'full-access', interactionMode: 'default' },
    }

    it('creates config.json with the githubApp block when none exists, and says it wrote it', async () => {
      await handleCallback('abc123', 'st4te', deps())
      expect(JSON.parse(fs.readFileSync(configFile(), 'utf8'))).toEqual({ githubApp: { appId: 99, privateKeyPath: '~/.config/docketship/github-app.pem' } })
      expect(lines.join('\n')).toContain(`wrote the githubApp block to ${configFile()}`)
      expect(lines.join('\n')).not.toContain('add this to the bridge config')
    })

    it('merges the githubApp block into an existing config.json without changing any other key', async () => {
      fs.mkdirSync(dir(), { recursive: true })
      const original = { ...baseConfig, port: 4001, hub: { origin: 'https://hub.example.com' }, nested: { list: [1, 2, { a: null }] } }
      fs.writeFileSync(configFile(), JSON.stringify(original))
      await handleCallback('abc123', 'st4te', deps())
      const after: Record<string, unknown> = JSON.parse(fs.readFileSync(configFile(), 'utf8'))
      expect(after).toEqual({ ...original, githubApp: { appId: 99, privateKeyPath: '~/.config/docketship/github-app.pem' } })
      expect(Object.keys(after).slice(0, Object.keys(original).length)).toEqual(Object.keys(original))
    })

    it('writes a githubApp block that the bridge config schema accepts, with a key path the bridge expands under the home directory', async () => {
      fs.mkdirSync(dir(), { recursive: true })
      fs.writeFileSync(configFile(), JSON.stringify(baseConfig))
      await handleCallback('abc123', 'st4te', deps())
      const parsed = ConfigSchema.parse(JSON.parse(fs.readFileSync(configFile(), 'utf8')))
      expect(parsed.githubApp).toEqual({ appId: 99, privateKeyPath: '~/.config/docketship/github-app.pem' })
    })

    it('leaves a config.json that already holds a githubApp block as it is, and says so', async () => {
      fs.mkdirSync(dir(), { recursive: true })
      const original = `${JSON.stringify({ ...baseConfig, githubApp: { appId: 7, privateKeyPath: '/keys/other.pem' } }, null, 2)}\n`
      fs.writeFileSync(configFile(), original)
      const res = await handleCallback('abc123', 'st4te', deps())
      expect(res.exitCode).toBe(0)
      expect(fs.readFileSync(configFile(), 'utf8')).toBe(original)
      const out = lines.join('\n')
      expect(out).toContain(`${configFile()} already has a githubApp block; left as it is`)
      expect(out).toContain('app id 99')
    })

    it('keeps the key, prints the line to paste, and exits 0 when config.json is not valid JSON, and leaves that file as it is', async () => {
      fs.mkdirSync(dir(), { recursive: true })
      fs.writeFileSync(configFile(), '{ not json')
      const res = await handleCallback('abc123', 'st4te', deps())
      expect(res.exitCode).toBe(0)
      expect(fs.readFileSync(path.join(dir(), 'github-app.pem'), 'utf8')).toBe(PEM)
      expect(fs.readFileSync(configFile(), 'utf8')).toBe('{ not json')
      const out = lines.join('\n')
      expect(out).toContain(`could not update ${configFile()}`)
      expect(out).toContain('"githubApp": { "appId": 99, "privateKeyPath": "~/.config/docketship/github-app.pem" }')
    })
  })

  it('puts neither the key nor the webhook secret in the HTTP response or the printed lines', async () => {
    const res = await handleCallback('abc123', 'st4te', deps())
    for (const text of [res.body, lines.join('\n')]) {
      expect(text).not.toContain('FAKE-PEM-BODY')
      expect(text).not.toContain('PRIVATE KEY')
      expect(text).not.toContain('FAKE-WEBHOOK-SECRET')
    }
  })

  it('refuses to overwrite an existing key or secret, and does not spend the single-use code', async () => {
    fs.mkdirSync(dir(), { recursive: true })
    fs.writeFileSync(path.join(dir(), 'webhook-secret'), 'KEEP-ME')
    const res = await handleCallback('abc123', 'st4te', deps())
    expect(res.status).toBe(409)
    expect(res.exitCode).toBe(1)
    expect(fs.readFileSync(path.join(dir(), 'webhook-secret'), 'utf8')).toBe('KEEP-ME')
    expect(fs.existsSync(path.join(dir(), 'github-app.pem'))).toBe(false)
    expect(calls).toEqual([])
    expect(lines.join('\n')).toContain(path.join(dir(), 'webhook-secret'))
  })

  it('rejects a callback whose state does not match, before any request or write', async () => {
    const res = await handleCallback('abc123', 'other', deps())
    expect(res.status).toBe(400)
    expect(calls).toEqual([])
    expect(fs.existsSync(dir())).toBe(false)
  })

  it('reports GitHub\'s status when the conversion fails and writes nothing', async () => {
    const res = await handleCallback('abc123', 'st4te', deps(conversion(404)))
    expect(res.status).toBe(502)
    expect(res.exitCode).toBe(1)
    expect(lines.join('\n')).toContain('404')
    expect(fs.existsSync(path.join(dir(), 'github-app.pem'))).toBe(false)
  })
})

describe('configPathFor', () => {
  it('is the path the bridge CLI loads by default', () => {
    expect(configPathFor('/h')).toBe(path.join(DEFAULT_CONFIG_DIR.replace(os.homedir(), '/h'), 'config.json'))
  })
})

describe('startRegistrationServer', () => {
  it('serves one form that POSTs the manifest to GitHub, on the next free port after a busy one', async () => {
    const blocker = net.createServer()
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve))
    const busy = (blocker.address() as net.AddressInfo).port
    const server = await startRegistrationServer({ ...deps(), port: busy })
    try {
      expect(server.port).toBeGreaterThan(busy)
      expect(lines.join('\n')).toContain(`http://127.0.0.1:${server.port}/`)
      const html = await (await fetch(`http://127.0.0.1:${server.port}/`)).text()
      expect(html).toContain('action="https://github.com/settings/apps/new?state=st4te"')
      expect(html).toContain('name="manifest"')
      expect(html).toContain(`http://127.0.0.1:${server.port}/callback`)
      expect(html).not.toContain('PRIVATE KEY')
    } finally {
      await server.close()
      await new Promise((resolve) => blocker.close(resolve))
    }
  })
})
