// docketship#263: measures what the Haiku `card-extract` fallback costs on the newest ended threads, so the owner can name each frozen legacy reader (legacy-owner-only.ts,
// legacy-ask-gate-patterns.ts, legacy-fix-note.ts) keep or delete.
//   0. Bundle (node cannot run this file directly: the src/ imports name .js for .ts files):  pnpm exec esbuild scripts/measure-card-extract.ts --bundle --platform=node --format=esm --outfile=measure.mjs
//   1. Save the hub's rows:  curl -s -H "Authorization: Bearer <hub token>" "<hub-url>/api/rows?\$limit=2000" > rows.json      (an object whose `data` is the rows array, or the array itself; the hub pages 10 rows without $limit)
//   2. Dry run (no API call, no spend):  node measure.mjs --rows rows.json [--limit 50]
//   3. The measured run (calls the Anthropic API once per distinct ask, one after another; the owner approves the spend first):
//        ANTHROPIC_API_KEY=<key> node measure.mjs --rows rows.json --run \
//          --input-rate <usd/MTok> --output-rate <usd/MTok> --cache-read-rate <usd/MTok> --cache-write-rate <usd/MTok>
//      The rates come from the current Haiku price list; the script holds none. The report lands in docs/analysis/haiku-card-extract-<date>.md.
// Exit 0 on success, 2 on bad usage (a missing flag, rates or key). The key is read from the environment and never printed.
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { createCardReasonCall } from '../src/adapters/card-reason-model.ts'
import type { CardExtractRequest } from '../src/core/card-extract.ts'
import { measureTargets, pickEndedTargets, renderMeasureReport, summarizeSamples, type Rates } from '../src/core/card-extract-measure.ts'
import { extractRequest } from '../src/core/card-extract.ts'

export interface MeasureIo {
  readFile: (path: string) => Promise<string>
  writeFile: (path: string, text: string) => Promise<void>
  call: (body: CardExtractRequest) => Promise<unknown>
  now: () => number
  today: () => string
  hasKey: () => boolean
  stdout: (text: string) => void
  stderr: (text: string) => void
}

// docs/analysis/ does not exist in a fresh checkout, so the measured run created no report after its API call returned.
export async function writeReportFile(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, text)
}

const flag = (args: readonly string[], name: string): string | undefined => {
  const at = args.indexOf(name)
  return at === -1 ? undefined : args[at + 1]
}

const RATE_FLAGS = [['--input-rate', 'inputPerMTok'], ['--output-rate', 'outputPerMTok'], ['--cache-read-rate', 'cacheReadPerMTok'], ['--cache-write-rate', 'cacheWritePerMTok']] as const

function ratesOf(args: readonly string[]): Rates | string {
  const rates: Partial<Rates> = {}
  for (const [name, field] of RATE_FLAGS) {
    const value = Number(flag(args, name))
    if (flag(args, name) === undefined || !Number.isFinite(value) || value < 0) return `${name} <usd per million tokens> is required with --run`
    rates[field] = value
  }
  return rates as Rates
}

/** The rows of a saved `GET /api/rows` body: an array, or an object whose `data` is one. */
function rowsOf(text: string): unknown[] {
  const parsed: unknown = JSON.parse(text)
  const list = Array.isArray(parsed) ? parsed : (parsed as { data?: unknown } | null)?.data
  if (!Array.isArray(list)) throw new Error('the rows file holds neither an array nor an object with a `data` array')
  return list
}

export async function measureCardExtract(args: readonly string[], io: MeasureIo): Promise<number> {
  const rowsPath = flag(args, '--rows')
  if (rowsPath === undefined) {
    io.stderr('usage: measure-card-extract.ts --rows <rows.json> [--limit 50] [--run --input-rate N --output-rate N --cache-read-rate N --cache-write-rate N] [--out <file>]\n')
    return 2
  }
  const limit = Number(flag(args, '--limit') ?? 50)
  const targets = pickEndedTargets(rowsOf(await io.readFile(rowsPath)) as never, limit)
  const distinct = new Set(targets.map((t) => t.key)).size
  if (!args.includes('--run')) {
    const chars = targets.reduce((n, t) => n + extractRequest(t.target).messages[0].content.length, 0)
    io.stdout(`${targets.length} ended threads reach card-extract (${distinct} distinct asks); about ${Math.round(chars / 4)} input tokens of user text, estimated at 4 characters a token; no API call made.\n`)
    return 0
  }
  const rates = ratesOf(args)
  if (typeof rates === 'string') {
    io.stderr(`${rates}\n`)
    return 2
  }
  if (!io.hasKey()) {
    io.stderr('ANTHROPIC_API_KEY is unset; no API call made\n')
    return 2
  }
  const samples = await measureTargets(targets, { call: io.call, now: io.now })
  const date = io.today()
  const out = flag(args, '--out') ?? `docs/analysis/haiku-card-extract-${date}.md`
  await io.writeFile(out, renderMeasureReport(summarizeSamples(samples, rates, { targets: targets.length, distinctKeys: distinct }), { date, rates }))
  io.stdout(`${samples.length} calls (${samples.filter((s) => !s.ok).length} failed); report written to ${out}\n`)
  return 0
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const io: MeasureIo = {
    readFile: (path) => readFile(path, 'utf8'),
    writeFile: writeReportFile,
    call: createCardReasonCall<CardExtractRequest>(() => process.env.ANTHROPIC_API_KEY),
    now: () => performance.now(),
    today: () => new Date().toISOString().slice(0, 10),
    hasKey: () => (process.env.ANTHROPIC_API_KEY ?? '') !== '',
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  }
  measureCardExtract(process.argv.slice(2), io).then((code) => process.exit(code), (error: unknown) => {
    process.stderr.write(`measure-card-extract: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  })
}
