#!/usr/bin/env node
/**
 * scripts/leak-denylist-compare.ts
 *
 * #4723: each Mac keeps its own owner denylist (`~/.config/docketship/leak-denylist.txt`, read by `scripts/leak-scan.ts --denylist`),
 * and an edit on one Mac left the other's copy unchanged, so a line failed the scan on one Mac and passed on the other (#4710, #4715).
 *
 * `node scripts/leak-denylist-compare.ts <name>=<source> <name>=<source>` reads two lists and prints, for each,
 * `<name> sha256 <hex> terms <n>`, then `match <hex>` (exit 0) or `split <name> <hex> <name> <hex>` (exit 1). Exit 2 on a usage or read error.
 * A source is a file path, or `ssh:<host>` for the denylist on another Mac (`ssh -o BatchMode=yes <host> cat ~/.config/docketship/leak-denylist.txt`).
 * The hash covers the terms as `scripts/leak-scan.ts` reads them (trimmed, lower-cased, no blank or `#` lines), de-duplicated and sorted,
 * so the order and case of a list do not change it. No output line holds a term.
 * Example: `node scripts/leak-denylist-compare.ts mac-a=$HOME/.config/docketship/leak-denylist.txt mac-b=ssh:<other-mac>`.
 */
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { digestDenylist, peerDenylistSshArgs } from '../src/core/leak-denylist.ts'

function readSource(name: string, source: string): string {
  if (source.startsWith('ssh:')) {
    const host = source.slice('ssh:'.length)
    const run = spawnSync('ssh', peerDenylistSshArgs(host), { encoding: 'utf8' })
    // stderr is not printed: a remote `cat` error could echo a line of the file in some shells, and the exit code says enough.
    if (run.error !== undefined || run.status !== 0) throw new Error(`cannot read ${name}'s denylist over ssh from ${host} (exit ${run.status ?? 'none'})`)
    return run.stdout
  }
  try {
    return readFileSync(source, 'utf8')
  } catch {
    throw new Error(`cannot read ${name}'s denylist file ${source}`)
  }
}

function main(argv: string[]): number {
  const pairs = argv.map((a) => /^([^=\s]+)=(.+)$/.exec(a))
  if (pairs.length !== 2 || pairs.some((m) => m === null)) {
    console.error('usage: leak-denylist-compare.ts <name>=<file|ssh:host> <name>=<file|ssh:host>')
    return 2
  }
  try {
    const digests = pairs.map((m) => ({ name: m![1]!, ...digestDenylist(readSource(m![1]!, m![2]!)) }))
    for (const d of digests) console.log(`${d.name} sha256 ${d.sha256} terms ${d.terms}`)
    const [a, b] = digests as [(typeof digests)[0], (typeof digests)[0]]
    if (a.sha256 === b.sha256) {
      console.log(`match ${a.sha256}`)
      return 0
    }
    console.log(`split ${a.name} ${a.sha256} ${b.name} ${b.sha256}`)
    return 1
  } catch (err) {
    console.error(`leak-denylist-compare: ${(err as Error).message}`)
    return 2
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2))
