import { mkdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { t3LinksMain, type T3LinksPorts } from '../../src/cli/commands/t3-links-cli.js'
import { T3_LINKS_LABEL, t3LinksInstallMain } from '../../src/cli/commands/t3-links-install.js'
import { tmpDir } from '../helpers/tmp.js'

// docketship#2603: a LaunchAgent runs `docketship t3-links --notify` every day on Alpha and on Beta. When the check exits 1 (a link expires
// within 7 days) or 3 (the list cannot be read), `--notify` posts a macOS notification, so the exit code reaches James instead of an unread log.

const BETA = {
  environmentId: '3987b81e-654b-422f-9bf5-9cadbf4c22ee',
  label: 'Beta',
  urls: ['https://beta.tailnet-example.ts.net:3778', 'https://prod-0eecc8c1cd95879b.t3coderelay.com'],
  access: 'approval-required',
  expiresAt: '2026-12-08T23:24:29.301Z',
  status: 'reachable',
}

interface Posted {
  title: string
  message: string
}

async function run(args: string[], list: unknown[] | { throws: string }, now: string, notifyThrows = false) {
  const out: string[] = []
  const err: string[] = []
  const posted: Posted[] = []
  const ports: T3LinksPorts = {
    async listEnvironments() {
      if (!Array.isArray(list)) throw new Error(list.throws)
      return JSON.stringify(list)
    },
    now: () => new Date(now),
    async notify(title, message) {
      if (notifyThrows) throw new Error('osascript is not installed')
      posted.push({ title, message })
    },
  }
  const exit = await t3LinksMain(args, { out: (line) => out.push(line), err: (line) => err.push(line) }, ports)
  return { exit, out: out.join('\n'), err: err.join('\n'), posted }
}

describe('docketship t3-links --notify', () => {
  it('posts one notification naming the link and its days left when a link is 3 days from expiry, and still exits 1', async () => {
    const { exit, posted, out } = await run(['--notify'], [BETA], '2026-12-05T23:24:29.301Z')
    expect(exit).toBe(1)
    expect(posted).toHaveLength(1)
    expect(posted[0]?.title).toBe('T3 link expires in 3 days')
    expect(posted[0]?.message).toContain('Beta')
    expect(posted[0]?.message).toContain('2026-12-08')
    expect(posted[0]?.message).toContain('t3 auth pairing create')
    expect(out).toContain('Beta: expires 2026-12-08T23:24:29.301Z (3 days) EXPIRING')
  })

  it('titles the notification with the soonest expiry when two links are inside the window', async () => {
    const alpha = { ...BETA, label: 'Alpha', expiresAt: '2026-12-07T23:24:29.301Z' }
    const { posted } = await run(['--notify'], [BETA, alpha], '2026-12-05T23:24:29.301Z')
    expect(posted[0]?.title).toBe('T3 link expires in 2 days')
    expect(posted[0]?.message).toContain('Beta')
    expect(posted[0]?.message).toContain('Alpha')
  })

  it('titles an expired link as expired', async () => {
    const { exit, posted } = await run(['--notify'], [BETA], '2026-12-10T00:00:00Z')
    expect(exit).toBe(1)
    expect(posted[0]?.title).toBe('T3 link expired')
  })

  it('posts nothing when no link is within 7 days', async () => {
    const { exit, posted } = await run(['--notify'], [BETA], '2026-11-09T00:00:00Z')
    expect(exit).toBe(0)
    expect(posted).toEqual([])
  })

  it('posts nothing without --notify, even 3 days from expiry', async () => {
    const { exit, posted } = await run([], [BETA], '2026-12-05T23:24:29.301Z')
    expect(exit).toBe(1)
    expect(posted).toEqual([])
  })

  it('posts a notification when the environment list cannot be read, and exits 3', async () => {
    const { exit, posted } = await run(['--notify'], { throws: 'spawn t3 ENOENT' }, '2026-12-05T00:00:00Z')
    expect(exit).toBe(3)
    expect(posted).toHaveLength(1)
    expect(posted[0]?.title).toBe('T3 link check failed')
    expect(posted[0]?.message).toContain('spawn t3 ENOENT')
  })

  it('keeps exit 1 and prints the notify error when the notification cannot be posted', async () => {
    const { exit, err } = await run(['--notify'], [BETA], '2026-12-05T23:24:29.301Z', true)
    expect(exit).toBe(1)
    expect(err).toContain('cannot post notification: osascript is not installed')
  })
})

function installFixture() {
  const home = tmpDir('t3-links-install-')
  const lines: string[] = []
  const deps = { home, nodePath: '/opt/node/bin/node', cliPath: '/work/docketship/dist/cli.js', log: (line: string) => void lines.push(line) }
  return { home, deps, lines, plist: join(home, 'Library', 'LaunchAgents', `${T3_LINKS_LABEL}.plist`) }
}

describe('docketship t3-links install', () => {
  it('writes a daily LaunchAgent that runs t3-links --notify and logs to ~/Library/Logs', () => {
    const f = installFixture()
    expect(t3LinksInstallMain([], f.deps)).toBe(0)
    const plist = readFileSync(f.plist, 'utf8')
    expect(plist).toContain(`<string>${T3_LINKS_LABEL}</string>`)
    for (const arg of ['/opt/node/bin/node', '/work/docketship/dist/cli.js', 't3-links', '--notify']) expect(plist).toContain(`<string>${arg}</string>`)
    expect(plist).toMatch(/<key>StartCalendarInterval<\/key>\s*<dict>\s*<key>Hour<\/key>\s*<integer>9<\/integer>\s*<key>Minute<\/key>\s*<integer>0<\/integer>/)
    expect(plist).toMatch(/<key>RunAtLoad<\/key>\s*<true\/>/)
    expect(plist).not.toContain('KeepAlive')
    expect(plist).toContain(`<string>${f.home}/Library/Logs/docketship-t3-links.log</string>`)
    expect(statSync(f.plist).mode & 0o777).toBe(0o600)
  })

  it('passes --t3 and --hour through to the job', () => {
    const f = installFixture()
    expect(t3LinksInstallMain(['--t3', '/Applications/T3 Code (Nightly).app/Contents/MacOS/t3', '--hour', '18'], f.deps)).toBe(0)
    const plist = readFileSync(f.plist, 'utf8')
    expect(plist).toContain('<string>--t3</string>')
    expect(plist).toContain('<string>/Applications/T3 Code (Nightly).app/Contents/MacOS/t3</string>')
    expect(plist).toMatch(/<key>Hour<\/key>\s*<integer>18<\/integer>/)
  })

  it('leaves the plist as it is on a second run', () => {
    const f = installFixture()
    t3LinksInstallMain([], f.deps)
    const first = statSync(f.plist).mtimeMs
    f.lines.length = 0
    expect(t3LinksInstallMain([], f.deps)).toBe(0)
    expect(statSync(f.plist).mtimeMs).toBe(first)
    expect(f.lines.join('\n')).toContain('unchanged')
  })

  it('prints the launchctl commands and does not load the job', () => {
    const f = installFixture()
    t3LinksInstallMain([], f.deps)
    const text = f.lines.join('\n')
    expect(text).toContain(`launchctl bootstrap gui/$(id -u) ${f.plist}`)
    expect(text).toContain('did not load')
  })

  it('rejects an hour outside 0 to 23 and writes nothing', () => {
    const f = installFixture()
    mkdirSync(join(f.home, 'Library', 'LaunchAgents'), { recursive: true })
    expect(t3LinksInstallMain(['--hour', '24'], f.deps)).toBe(1)
    expect(f.lines.join('\n')).toContain('usage: docketship t3-links install')
    expect(() => readFileSync(f.plist, 'utf8')).toThrow()
  })
})
