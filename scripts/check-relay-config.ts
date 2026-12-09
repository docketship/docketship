#!/usr/bin/env node
/**
 * scripts/check-relay-config.ts
 *
 * LIVE-7 (#138): the pre-deploy guard behind `pnpm relay:deploy`. relay/wrangler.jsonc ships with
 * `vars.GITHUB_CLIENT_ID` empty; a deploy with it empty succeeds and then fails at the first bridge sign-in.
 * This exits 1 naming the file and the var until a client ID is filled in, and otherwise prints the relay version
 * (`RELAY_VERSION` in relay/src/index.ts) that `GET /health` reports. Run with
 * `node scripts/check-relay-config.ts [path]` (Node 24 strips the types itself, so this file sticks to
 * erasable TS syntax and node: builtins).
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const RELAY_SOURCE = fileURLToPath(new URL('../relay/src/index.ts', import.meta.url))
const DEFAULT_CONFIG = fileURLToPath(new URL('../relay/wrangler.jsonc', import.meta.url))

/** Drops `//` and block comments that sit outside string literals. */
function stripJsonComments(text: string): string {
  let out = ''
  let i = 0
  while (i < text.length) {
    const c = text[i]
    if (c === '"') {
      let j = i + 1
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1
      out += text.slice(i, j + 1)
      i = j + 1
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2)
      i = end === -1 ? text.length : end + 2
    } else {
      out += c
      i++
    }
  }
  return out
}

export function clientIdOf(jsonc: string): string {
  const parsed: unknown = JSON.parse(stripJsonComments(jsonc).replace(/,(\s*[}\]])/g, '$1'))
  const vars = (parsed as { vars?: Record<string, unknown> } | null)?.vars
  const value = vars?.GITHUB_CLIENT_ID
  return typeof value === 'string' ? value.trim() : ''
}

/** #5124: the `RELAY_VERSION` line of relay/src/index.ts (a text match, because that file imports `cloudflare:workers`). */
export function relayVersionOf(source: string): string | undefined {
  return /^const RELAY_VERSION = '([^']+)'$/m.exec(source)?.[1]
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const path = process.argv[2] ?? DEFAULT_CONFIG
  if (clientIdOf(readFileSync(path, 'utf8')) === '') {
    console.error(
      `${path}: vars.GITHUB_CLIENT_ID is empty. Set it to the docketship App's client ID (App settings > General), then rerun pnpm relay:deploy.`,
    )
    process.exit(1)
  }
  console.log(`relay version ${relayVersionOf(readFileSync(RELAY_SOURCE, 'utf8')) ?? 'unknown'} (GET /health reports it)`)
}
