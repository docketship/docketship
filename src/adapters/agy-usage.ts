// Runs `agy usage --json` through the env port so machines with Antigravity CLI installed can report their quota pools to the hub.
import { ports } from '../ports/index.js'

/** Stdout of `agy usage --json`. Rejects as `ports().env.run` does (ENOENT when `agy` is absent). */
export async function runAgyUsage(): Promise<string> {
  const result = await ports().env.run('agy', ['usage', '--json'], { timeoutMs: 15_000 })
  return result.stdout
}
