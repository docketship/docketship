import { readFileSync } from 'node:fs'

/** #873: the bridge's env file (`~/.config/docketship/env`): `KEY=value` lines, `#` comments, an optional `export ` and quotes around a value. */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of text.split('\n')) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*?)\s*$/.exec(line)
    if (match === null || line.trimStart().startsWith('#')) continue
    const raw = match[2] ?? ''
    out[match[1] ?? ''] = /^(["']).*\1$/.test(raw) ? raw.slice(1, -1) : raw
  }
  return out
}

/** `base` with each key the file holds filled in where `base` has none (unset or empty). A missing or unreadable file leaves `base` as it is. */
export function envFromFile(base: Record<string, string | undefined>, path: string | undefined): Record<string, string | undefined> {
  if (path === undefined) return base
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return base
  }
  const merged = { ...base }
  for (const [key, value] of Object.entries(parseEnvFile(text))) if (merged[key] === undefined || merged[key] === '') merged[key] = value
  return merged
}

