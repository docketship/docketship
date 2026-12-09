// LIVE-7 (#138): builds relay/src/index.ts into the single ES module the Workers API takes.
// Options match tests/helpers/relay-harness.ts, which runs the same bundle in Miniflare.
// hono and zod resolve from the repo root's node_modules, so run `pnpm install` there first.

import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const entry = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/index.ts')

export async function bundleRelay(): Promise<string> {
  const result = await build({
    entryPoints: [entry],
    outfile: 'relay.mjs',
    write: false,
    bundle: true,
    format: 'esm',
    target: 'es2022',
    conditions: ['workerd', 'worker', 'browser'],
    external: ['cloudflare:*'],
    logLevel: 'silent',
  })
  const text = result.outputFiles[0]?.text
  if (text === undefined) throw new Error(`esbuild produced no output for ${entry}`)
  return text
}
