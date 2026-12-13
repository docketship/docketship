// docketship#101: the container's health probe. It asks the hub's `GET /api/system/health` with the owner token and exits 1
// when the answer is not 200, the state store is down, or a configured relay is down. A degraded store and a relay that is off
// are healthy: the hub still serves. It prints no token. The token comes from the process environment (the compose env_file),
// else from the env file on the config volume, the same two places the hub reads it.
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const url = process.env.DOCKETSHIP_HEALTH_URL || 'http://127.0.0.1:8977/api/system/health'
const NAMES = ['DOCKETSHIP_API_TOKEN', 'DOCKETSHIP_HUB_TOKEN']

function fail(reason) {
  console.error(`unhealthy: ${reason}`)
  process.exit(1)
}

/** The first of the token names that holds a value, from the process environment, then from the config volume's env file. */
function tokenOf() {
  for (const name of NAMES) if (process.env[name]) return process.env[name]
  let text = ''
  try {
    text = readFileSync(join(process.env.HOME || homedir(), '.config', 'docketship', 'env'), 'utf8')
  } catch {
    return ''
  }
  for (const name of NAMES) {
    const line = text.split('\n').find((candidate) => candidate.startsWith(`${name}=`))
    const value = line?.slice(name.length + 1).trim().replace(/^(['"])(.*)\1$/, '$2')
    if (value) return value
  }
  return ''
}

try {
  const response = await fetch(url, { headers: { Authorization: `Bearer ${tokenOf()}` }, signal: AbortSignal.timeout(4000) })
  if (response.status !== 200) fail(`the hub answered ${response.status}`)
  const health = await response.json()
  if (health?.store?.status === 'down') fail('the state store is down')
  if (health?.relay?.status === 'down') fail('the relay is down')
} catch (error) {
  fail(error instanceof Error ? error.message : String(error))
}
