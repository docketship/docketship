// Story #248: a T3 started from a Dock icon carries no --remote-debugging-port, so the picker finds no DevTools port on 9333 to read T3's theme from. T3 Debug.app starts T3 with the flag.
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { realTmpDir } from '../helpers/tmp.js'

const repoRoot = resolve(import.meta.dirname, '../..')
const installer = join(repoRoot, 'launchd/install-t3-debug-launcher.sh')

interface Installed {
  home: string
  bundle: string
  launcher: string
  infoPlist: string
  stdout: string
}

function install(extraEnv: Record<string, string> = {}): Installed {
  const home = realTmpDir('install-t3-debug-launcher-')
  const env: Record<string, string | undefined> = { ...process.env, HOME: home, ...extraEnv }
  if (!('T3_APP_NAME' in extraEnv)) delete env.T3_APP_NAME
  const stdout = execFileSync('bash', [installer], { encoding: 'utf8', env })
  const bundle = join(home, 'Applications/T3 Debug.app')
  return {
    home,
    bundle,
    launcher: join(bundle, 'Contents/MacOS/t3-debug'),
    infoPlist: join(bundle, 'Contents/Info.plist'),
    stdout,
  }
}

interface Run {
  openCalls: string[][]
  notifications: string[]
}

/** Runs the launcher with `open`, `pgrep` and `osascript` stubbed on PATH, so no test touches a real T3 or shows a real notification. */
function runLauncher(launcher: string, t3Running: boolean): Run {
  const sandbox = realTmpDir('t3-debug-launcher-run-')
  const binDir = join(sandbox, 'bin')
  mkdirSync(binDir)
  const openLog = join(sandbox, 'open.log')
  const osascriptLog = join(sandbox, 'osascript.log')
  const stub = (name: string, body: string): void => {
    const path = join(binDir, name)
    writeFileSync(path, `#!/bin/bash\n${body}\n`)
    chmodSync(path, 0o755)
  }
  stub('open', `printf '%s\\0' "$@" >> '${openLog}'; printf '\\n' >> '${openLog}'`)
  stub('pgrep', t3Running ? 'exit 0' : 'exit 1')
  stub('osascript', `printf '%s\\n' "$*" >> '${osascriptLog}'`)
  execFileSync(launcher, [], { encoding: 'utf8', env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ''}` } })
  const read = (path: string): string => (existsSync(path) ? readFileSync(path, 'utf8') : '')
  const openCalls = read(openLog)
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => line.split('\0').filter((arg) => arg.length > 0))
  const notifications = read(osascriptLog).split('\n').filter((line) => line.length > 0)
  return { openCalls, notifications }
}

describe('launchd/install-t3-debug-launcher.sh', () => {
  it('writes ~/Applications/T3 Debug.app with an Info.plist naming t3-debug as its executable', () => {
    const { infoPlist, launcher } = install()
    const plist = readFileSync(infoPlist, 'utf8')
    expect(/<key>CFBundleExecutable<\/key>\s*<string>(.*?)<\/string>/.exec(plist)?.[1]).toBe('t3-debug')
    expect(/<key>CFBundleIdentifier<\/key>\s*<string>(.*?)<\/string>/.exec(plist)?.[1]).toBe(
      'com.docketship.t3-debug-launcher',
    )
    expect(statSync(launcher).mode & 0o111).not.toBe(0)
  })

  it('leaves no placeholder in the rendered Info.plist or launcher', () => {
    const { infoPlist, launcher } = install()
    expect(readFileSync(infoPlist, 'utf8')).not.toMatch(/__[A-Z_]+__/)
    expect(readFileSync(launcher, 'utf8')).not.toMatch(/__[A-Z_]+__/)
  })

  // plutil ships with macOS only; the Linux CI runners skip this one.
  it.skipIf(!existsSync('/usr/bin/plutil'))('produces an Info.plist that plutil accepts', () => {
    const { infoPlist } = install()
    expect(execFileSync('/usr/bin/plutil', ['-lint', infoPlist], { encoding: 'utf8' })).toContain('OK')
  })

  it('starts T3 Code (Nightly) with --remote-debugging-port=9333 when T3 is not running', () => {
    const { launcher } = install()
    const { openCalls, notifications } = runLauncher(launcher, false)
    expect(openCalls).toEqual([['-a', 'T3 Code (Nightly)', '--args', '--remote-debugging-port=9333']])
    expect(notifications).toEqual([])
  })

  it('brings a running T3 forward without --args and says the port flag was not applied', () => {
    const { launcher } = install()
    const { openCalls, notifications } = runLauncher(launcher, true)
    expect(openCalls).toEqual([['-a', 'T3 Code (Nightly)']])
    expect(notifications).toHaveLength(1)
    expect(notifications[0]).toContain('already running')
    expect(notifications[0]).toContain('9333')
  })

  it('launches the app named by T3_APP_NAME at install time', () => {
    const { launcher } = install({ T3_APP_NAME: 'T3 Code' })
    const { openCalls } = runLauncher(launcher, false)
    expect(openCalls).toEqual([['-a', 'T3 Code', '--args', '--remote-debugging-port=9333']])
  })

  it('prints how to open the app and never opens it itself', () => {
    const { stdout, bundle } = install()
    expect(stdout).toContain(`open "${bundle}"`)
    expect(stdout).toContain('curl -s http://127.0.0.1:9333/json/list')
  })
})
