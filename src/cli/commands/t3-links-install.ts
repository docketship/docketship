// docketship#2603: `docketship t3-links install` writes the LaunchAgent that runs `docketship t3-links --notify` once a day, so a T3 link that
// expires within 7 days reaches the owner as a notification on the machine that holds the link. Run it on Studio and on Mini.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const T3_LINKS_LABEL = 'com.docketship.t3-links'
const DEFAULT_HOUR = 9
const USAGE = 'usage: docketship t3-links install [--hour <0-23>] [--t3 <path>]'

interface T3LinksInstallDeps {
  home: string
  /** The node binary that runs the job (`process.execPath`). */
  nodePath: string
  /** The `dist/cli.js` that runs the job. */
  cliPath: string
  log(line: string): void
}

function escapeXml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** Writes `plist` to `dest` unless the file already holds it; returns the line to log. */
function writePlist(dest: string, plist: string, home: string): string {
  if (existsSync(dest) && readFileSync(dest, 'utf8') === plist) return `${dest} is unchanged`
  mkdirSync(dirname(dest), { recursive: true })
  mkdirSync(join(home, 'Library', 'Logs'), { recursive: true })
  writeFileSync(dest, plist, { mode: 0o600 })
  chmodSync(dest, 0o600)
  return `Wrote ${dest}`
}

function flagOf(args: readonly string[], name: string): string | undefined {
  const at = args.indexOf(name)
  return at === -1 ? undefined : args[at + 1]
}

/** The plist: one run at the chosen hour each day and one at load (no KeepAlive: each run exits, 1 meaning a link is expiring). */
function renderPlist(opts: { home: string; nodePath: string; cliPath: string; hour: number; t3Path: string | undefined }): string {
  const arg = (value: string): string => `\t\t<string>${escapeXml(value)}</string>`
  const logPath = join(opts.home, 'Library', 'Logs', 'docketship-t3-links.log')
  const args = [opts.nodePath, opts.cliPath, 't3-links', '--notify', ...(opts.t3Path === undefined ? [] : ['--t3', opts.t3Path])]
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '\t<key>Label</key>',
    `\t<string>${T3_LINKS_LABEL}</string>`,
    '\t<key>ProgramArguments</key>',
    '\t<array>',
    ...args.map(arg),
    '\t</array>',
    '\t<key>WorkingDirectory</key>',
    arg(dirname(dirname(opts.cliPath))),
    '\t<key>EnvironmentVariables</key>',
    '\t<dict>',
    '\t\t<key>HOME</key>',
    arg(opts.home),
    '\t\t<key>PATH</key>',
    arg(`${dirname(opts.nodePath)}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`),
    '\t</dict>',
    '\t<key>RunAtLoad</key>',
    '\t<true/>',
    '\t<key>StartCalendarInterval</key>',
    '\t<dict>',
    '\t\t<key>Hour</key>',
    `\t\t<integer>${opts.hour}</integer>`,
    '\t\t<key>Minute</key>',
    '\t\t<integer>0</integer>',
    '\t</dict>',
    '\t<key>StandardOutPath</key>',
    arg(logPath),
    '\t<key>StandardErrorPath</key>',
    arg(logPath),
    '</dict>',
    '</plist>',
    '',
  ].join('\n')
}

/** Writes ~/Library/LaunchAgents/com.docketship.t3-links.plist and prints the launchctl commands. It never loads the job; a second run with the same inputs leaves the file as it is. */
export function t3LinksInstallMain(args: string[], deps: T3LinksInstallDeps): number {
  const hourText = flagOf(args, '--hour')
  const hour = hourText === undefined ? DEFAULT_HOUR : /^\d{1,2}$/.test(hourText) ? Number(hourText) : -1
  const t3Path = flagOf(args, '--t3')
  if (hour < 0 || hour > 23 || (args.includes('--t3') && (t3Path === undefined || t3Path === ''))) {
    deps.log(USAGE)
    return 1
  }
  const dest = join(deps.home, 'Library', 'LaunchAgents', `${T3_LINKS_LABEL}.plist`)
  deps.log(writePlist(dest, renderPlist({ home: deps.home, nodePath: deps.nodePath, cliPath: deps.cliPath, hour, t3Path }), deps.home))
  deps.log('This command did not load the job. To load (or reload after an edit):')
  deps.log(`  launchctl bootout gui/$(id -u) ${dest} 2>/dev/null || true`)
  deps.log(`  launchctl bootstrap gui/$(id -u) ${dest}`)
  deps.log(`To confirm it ran: launchctl list | grep ${T3_LINKS_LABEL}`)
  return 0
}
