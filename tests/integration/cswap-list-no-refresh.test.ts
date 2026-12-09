// #3654: `claude-swap list` refreshes any backup whose access token expired, which spends a refresh token that a live Claude session still holds.
// The fake `claude-swap` below refreshes (writes `refreshed` to a marker file and exits 1) unless `CLAUDE_SECURESTORAGE_CONFIG_DIR` and
// `CLAUDE_CONFIG_DIR` name the same existing, empty directory, which is the state real cswap treats as "refuse every refresh".
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createPorts, type Env, type Ports } from '../../src/ports/index.js'
import { installPorts } from '../helpers/install-ports.js'
import { selectModel, realSwapList } from '../../src/model-select/index.js'
import { realCswapList } from '../../src/tokens/sampler.js'
import { cswapListIfPresent } from '../../packages/agent/src/samplers.js'

const LIST = readFileSync(new URL('../fixtures/cswap-list.txt', import.meta.url), 'utf8')

let root: string
let previous: Ports
let previousPath: string | undefined

function fakeSwap(bin: string, marker: string): void {
  mkdirSync(bin, { recursive: true })
  const script = `#!/bin/sh
secure="$CLAUDE_SECURESTORAGE_CONFIG_DIR"
if [ -z "$secure" ] || [ ! -d "$secure" ] || [ "$CLAUDE_CONFIG_DIR" != "$secure" ] || [ -n "$(ls -A "$secure")" ]; then
  echo refreshed >> '${marker}'
  echo "token refresh sent for a backup" >&2
  exit 1
fi
cat <<'EOF'
${LIST}
EOF
`
  writeFileSync(join(bin, 'claude-swap'), script)
  chmodSync(join(bin, 'claude-swap'), 0o755)
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cswap-no-refresh-'))
  const bin = join(root, 'bin')
  const home = join(root, 'home')
  mkdirSync(home)
  fakeSwap(bin, join(root, 'marker'))
  // A run that passes no `env` resolves the program through this process's PATH, so the fake must sit there too: the real `claude-swap` on a developer machine refreshes real logins.
  previousPath = process.env.PATH
  process.env.PATH = `${bin}:${previousPath ?? ''}`
  const real = createPorts()
  // The agent inherits the desktop app's config dir from `launchctl setenv` (claude-account-lock#20); the fake sees that value unless the runner replaces it.
  const env: Env = {
    ...real.env,
    all: () => ({ ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}`, CLAUDE_CONFIG_DIR: join(home, '.claude-desktop') }),
    home: () => home,
  }
  previous = installPorts({ ...real, env })
})

afterEach(() => {
  installPorts(previous)
  if (previousPath === undefined) delete process.env.PATH
  else process.env.PATH = previousPath
  rmSync(root, { recursive: true, force: true })
})

const refreshed = (): boolean => existsSync(join(root, 'marker'))

describe('the agent runs `claude-swap list` without refreshing a login (#3654)', () => {
  it('the agent sampler path reads the same list and sends no refresh', async () => {
    expect(await cswapListIfPresent(realCswapList)).toContain('7d:')
    expect(refreshed()).toBe(false)
  })

  it('the model-select read returns usage and sends no refresh', async () => {
    const picked = await selectModel(
      { env: {}, fetch: (() => Promise.reject(new Error('no fetch'))) as unknown as typeof fetch, runSwap: realSwapList, issueText: async () => ({ title: 't', body: 'Triage: Standard' }) },
      { repo: 'a/b', number: 1, title: 't' },
    )
    expect(refreshed()).toBe(false)
    expect(picked.notes.join('\n')).not.toMatch(/claude-swap failed/)
    expect(picked.percents.length).toBeGreaterThan(0)
  })

  it('leaves the refuse-refresh directory empty and under the home directory', async () => {
    await realCswapList()
    const dir = join(root, 'home', '.local', 'state', 'cswap-no-refresh')
    expect(readdirSync(dir)).toEqual([])
  })
})
