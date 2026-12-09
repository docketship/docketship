// #3654: the one place the agent and the bridge run `claude-swap list`.
// `claude-swap list` refreshes any backup whose access token expired, by POSTing that backup's refresh token. Anthropic accepts a refresh token once,
// so a refresh that spends a token a live Claude session still holds logs that session out. With `CLAUDE_SECURESTORAGE_CONFIG_DIR` set, claude-swap
// refuses every refresh and still reads usage while a token is valid. `CLAUDE_CONFIG_DIR` points at the same empty directory, so the Claude desktop
// app's login (inherited from the domain-wide `launchctl setenv`, claude-account-lock#20) is not treated as the active account.
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { ports } from '../ports/index.js'

/** The empty directory both config variables name, under the home directory. */
function noRefreshDir(home: string): string {
  return join(home, '.local', 'state', 'cswap-no-refresh')
}

/** Stdout of `claude-swap list`, run so that it cannot refresh a login. Rejects as `ports().env.run` does (ENOENT when claude-swap is absent). */
export async function runCswapList(): Promise<string> {
  const { env } = ports()
  const dir = noRefreshDir(env.home())
  mkdirSync(dir, { recursive: true })
  const result = await env.run('claude-swap', ['list'], {
    timeoutMs: 15_000,
    env: { ...env.all(), CLAUDE_CONFIG_DIR: dir, CLAUDE_SECURESTORAGE_CONFIG_DIR: dir },
  })
  return result.stdout
}
