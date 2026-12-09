// docketship#3871: `scripts/replica-heap-read.ts` reads a replica's heap after the row requests an open page sends, so a heap cut measured on a replica reaches the live hub. The request list is
// docketship#4017 adds an RSS read and a `vmmap -summary` read at each replica age the run is given, and page-poll load (clients sending the list every few seconds) for the whole run.
// the contract: one overall rows read and one rows read per row section, each with `$limit=5000` as the page sends it (#3340 measured +16.2 MB on a replica that answered them).
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { ROW_SECTIONS } from '../../packages/hub/src/schemas.ts'
import { HEAP_AGE_SECONDS, REQUEST_AGES_SECONDS, formatHeapLine, formatLastResortLine, formatRssLine, parseAge, parseAges, parseRssKb, replicaArgs, replicaRequests, replicaTimeline, run } from '../../scripts/replica-heap-read.ts'

const capture = (): { out: string[]; err: string[]; deps: { out: (line: string) => void; err: (line: string) => void } } => {
  const out: string[] = []
  const err: string[] = []
  return { out, err, deps: { out: (line) => out.push(line), err: (line) => err.push(line) } }
}

describe('replica-heap-read request list', () => {
  it('is the overall rows read plus one rows read per row section, every one with $limit=5000', () => {
    expect(replicaRequests()).toEqual([
      '/api/rows?$limit=5000&$skip=0',
      ...ROW_SECTIONS.map((section) => `/api/rows?section=${section}&$limit=5000`),
    ])
    expect(replicaRequests()).toHaveLength(12)
  })

  it('imports only node: builtins, so `node --experimental-strip-types scripts/replica-heap-read.ts --dry-run` runs in a checkout with no node_modules', () => {
    const source = readFileSync(new URL('../../scripts/replica-heap-read.ts', import.meta.url), 'utf8')
    const specifiers = [...source.matchAll(/^import\b[^\n]*?from '([^']+)'/gm)].map((match) => match[1] ?? '')
    expect(specifiers.length).toBeGreaterThan(0)
    expect(specifiers.filter((specifier) => !specifier.startsWith('node:'))).toEqual([])
  })

  it('--dry-run prints each request on its own line with the schedule, sends nothing and exits 0', async () => {
    const io = capture()
    const code = await run(['--dry-run'], io.deps)
    expect(code).toBe(0)
    expect(io.err).toEqual([])
    const lines = io.out.join('\n').split('\n')
    for (const path of replicaRequests()) expect(lines).toContain(`GET ${path}`)
    expect(io.out.join('\n')).toContain('age 0:40')
    expect(io.out.join('\n')).toContain('age 3:00')
    expect(io.out.join('\n')).toContain('age 10:00')
  })

  it('is the list docs/contributing/replica-heap-read.md names, one request per line', () => {
    const doc = readFileSync(new URL('../../docs/contributing/replica-heap-read.md', import.meta.url), 'utf8').split('\n')
    for (const path of replicaRequests()) expect(doc, path).toContain(`GET ${path}`)
  })

  it('sends the list at age 0:40 and 3:00 and reads the heap at age 10:00', () => {
    expect(REQUEST_AGES_SECONDS).toEqual([40, 180])
    expect(HEAP_AGE_SECONDS).toBe(600)
  })

  it('exits 2 with a usage line on an unknown flag', async () => {
    const io = capture()
    expect(await run(['--nope'], io.deps)).toBe(2)
    expect(io.err.join('\n')).toContain('usage:')
  })
})

describe('replica-heap-read heap line', () => {
  it('prints the line the story measures: heap before GC N B, after GC M B', () => {
    expect(formatHeapLine(177_120_232, 166_747_792)).toBe('heap before GC 177120232 B, after GC 166747792 B')
  })
})

describe('replica-heap-read replica arguments', () => {
  const args = replicaArgs({ nodeBinary: '/usr/bin/node', cli: '/repo/dist/cli.js', port: 18977, stateDir: '/tmp/replica/.local/state/docketship' })

  it('starts the live hub flags that set the heap shape, on the copied state store', () => {
    expect(args).toEqual(expect.arrayContaining(['--max-old-space-size=768', '--max-semi-space-size=1', '--no-sparkplug', '--incremental-derive', '--snapshot-from-store', '--threads-from-store', '--ledger-from-store']))
    expect(args).toContain('sqlite:/tmp/replica/.local/state/docketship/state.sqlite')
  })

  it('leaves out the flags that let a replica act: commands, automation, relay', () => {
    expect(args).not.toContain('--allow-commands')
    expect(args).not.toContain('--automation-classes')
    expect(args).not.toContain('--relay')
    expect(args).toContain('--no-relay')
  })
})

const dryRunLines = async (argv: string[]): Promise<{ code: number; lines: string[]; err: string[] }> => {
  const io = capture()
  const code = await run(['--dry-run', ...argv], io.deps)
  return { code, lines: io.out.join('\n').split('\n'), err: io.err }
}

describe('replica-heap-read RSS and vmmap reads (#4017)', () => {
  it('--dry-run with no flags lists an RSS read and a vmmap -summary read at age 10:00, and the page-poll load line with no clients', async () => {
    const { code, lines } = await dryRunLines([])
    expect(code).toBe(0)
    expect(lines).toContain('read at age 10:00: ps -o rss= -p <replica pid>, vmmap -summary <replica pid>')
    expect(lines.some((line) => line.startsWith('page-poll load: 0 clients, interval 5 s'))).toBe(true)
  })

  it('--read-at 10:00,25:00 lists the RSS and vmmap reads at both ages and the heap read at the first age only', async () => {
    const { lines } = await dryRunLines(['--read-at', '10:00,25:00'])
    expect(lines).toContain('read at age 10:00: ps -o rss= -p <replica pid>, vmmap -summary <replica pid>')
    expect(lines).toContain('read at age 25:00: ps -o rss= -p <replica pid>, vmmap -summary <replica pid>')
    expect(lines.filter((line) => line.startsWith('read the heap at age'))).toEqual(['read the heap at age 10:00: GET /api/hub-resource/heap, then GET /api/hub-resource/heap?gc=true'])
  })

  it('--read-at 25:00 alone moves every read to age 25:00 and still sends the list at 0:40 and 3:00', async () => {
    const { lines } = await dryRunLines(['--read-at', '25:00'])
    const text = lines.join('\n')
    expect(text).toContain('read at age 25:00: ps -o rss= -p <replica pid>')
    expect(text).toContain('read the heap at age 25:00')
    expect(text).not.toContain('age 10:00')
    expect(text).toContain('send the 12 requests at age 0:40')
    expect(text).toContain('send the 12 requests at age 3:00')
  })

  it('--clients 3 --interval 5 lists the page-poll load: each client sends the 12 requests every 5 s from age 0:40 until the last read', async () => {
    const { lines } = await dryRunLines(['--read-at', '10:00,25:00', '--clients', '3', '--interval', '5'])
    expect(lines).toContain('page-poll load: 3 clients, interval 5 s: each client sends the 12 requests every 5 s from age 0:40 until age 25:00')
  })

  it('--clients alone keeps the 5 s interval', async () => {
    const { lines } = await dryRunLines(['--clients', '2'])
    expect(lines.some((line) => line.startsWith('page-poll load: 2 clients, interval 5 s: '))).toBe(true)
  })

  it('keeps #3871 schedule when no load flag is given: the list at 0:40 and 3:00 and no per-client lines', async () => {
    const { lines } = await dryRunLines([])
    expect(lines.filter((line) => line.startsWith('send the 12 requests'))).toEqual(['send the 12 requests at age 0:40', 'send the 12 requests at age 3:00'])
    expect(lines.some((line) => line.includes('each client'))).toBe(false)
  })

  it.each([
    [['--clients', '-1']],
    [['--clients', 'x']],
    [['--clients', '1.5']],
    [['--interval', '0']],
    [['--interval', 'x']],
    [['--read-at', 'soon']],
    [['--read-at', '']],
    [['--read-at', '10:00,']],
    [['--clients']],
  ])('exits 2 with a usage line on %j', async (argv) => {
    const io = capture()
    expect(await run(['--dry-run', ...argv], io.deps)).toBe(2)
    expect(io.err.join('\n')).toContain('usage:')
  })
})

describe('replica-heap-read timeline and parsers (#4017)', () => {
  it('parses m:ss and plain seconds as replica ages', () => {
    expect(parseAge('10:00')).toBe(600)
    expect(parseAge('25:00')).toBe(1500)
    expect(parseAge('0:50')).toBe(50)
    expect(parseAge('90')).toBe(90)
    expect(parseAge('soon')).toBeUndefined()
    expect(parseAge('1:75')).toBeUndefined()
    expect(parseAge('')).toBeUndefined()
  })

  it('default timeline is #3871 schedule: sends at 40 and 180, then one read at 600 that also reads the heap', () => {
    expect(replicaTimeline([HEAP_AGE_SECONDS])).toEqual([
      { age: 40, kind: 'send' },
      { age: 180, kind: 'send' },
      { age: 600, kind: 'read', heap: true },
    ])
  })

  it('puts the heap read on the earliest read age only, and drops sends later than the last read', () => {
    expect(replicaTimeline([1500, 600])).toEqual([
      { age: 40, kind: 'send' },
      { age: 180, kind: 'send' },
      { age: 600, kind: 'read', heap: true },
      { age: 1500, kind: 'read', heap: false },
    ])
    expect(replicaTimeline([100])).toEqual([
      { age: 40, kind: 'send' },
      { age: 100, kind: 'read', heap: true },
    ])
  })

  it('parses the number `ps -o rss=` prints (KB) and formats the RSS line', () => {
    expect(parseRssKb('  412816\n')).toBe(412_816)
    expect(parseRssKb('')).toBeUndefined()
    expect(parseRssKb('RSS\n')).toBeUndefined()
    expect(formatRssLine(600, 412_816)).toBe('rss at age 10:00: 412816 KB')
  })

  it('docs/contributing/replica-heap-read.md names the three new flags', () => {
    const doc = readFileSync(new URL('../../docs/contributing/replica-heap-read.md', import.meta.url), 'utf8')
    for (const flag of ['--read-at', '--clients', '--interval']) expect(doc, flag).toContain(flag)
  })
})

// docketship#4033: two replicas of one build, one with MallocSpaceEfficient=1 in its environment, each read with `ps -o rss=` at 25:00 to 26:00 and at 40:00.
describe('replica-heap-read RSS readings and replica environment', () => {
  it('parseAges takes seconds separated by commas, ascending, and rejects anything else', () => {
    expect(parseAges('1500,1560,2400')).toEqual([1500, 1560, 2400])
    expect(parseAges('2400,1500')).toBeUndefined()
    expect(parseAges('25:00')).toBeUndefined()
    expect(parseAges('')).toBeUndefined()
  })

  it('formatRssLine prints the age as M:SS and the ps reading in KB', () => {
    expect(formatRssLine(1500, 301_232)).toBe('rss at age 25:00: 301232 KB')
    expect(formatRssLine(2400, 305_000)).toBe('rss at age 40:00: 305000 KB')
  })

  it('--dry-run lists each --rss-at age and each --env pair, and sends nothing', async () => {
    const io = capture()
    const code = await run(['--dry-run', '--rss-at', '1500,1560,2400', '--env', 'MallocSpaceEfficient=1'], io.deps)
    expect(code).toBe(0)
    expect(io.err).toEqual([])
    const text = io.out.join('\n')
    expect(text).toContain('read RSS (ps -o rss= -p <replica pid>) at age 25:00')
    expect(text).toContain('read RSS (ps -o rss= -p <replica pid>) at age 26:00')
    expect(text).toContain('read RSS (ps -o rss= -p <replica pid>) at age 40:00')
    expect(text).toContain('replica environment: MallocSpaceEfficient=1')
  })

  it('--dry-run with neither flag prints no RSS or environment line, so #3871\'s schedule is unchanged', async () => {
    const io = capture()
    await run(['--dry-run'], io.deps)
    expect(io.out.join('\n')).not.toContain('read RSS')
    expect(io.out.join('\n')).not.toContain('replica environment')
  })

  it('exits 2 with a usage line on a malformed --rss-at or --env', async () => {
    for (const argv of [['--rss-at', '40:00'], ['--rss-at', '2400,1500'], ['--env', 'NOEQUALS'], ['--env', '=1']]) {
      const io = capture()
      expect(await run(['--dry-run', ...argv], io.deps), argv.join(' ')).toBe(2)
      expect(io.err.join('\n')).toContain('usage:')
    }
  })
})

describe('replica-heap-read RSS-only reads beside --read-at (#4017 with #4033)', () => {
  it('replicaTimeline puts an RSS-only event after the read at the same age and stretches the load span to it', () => {
    expect(replicaTimeline([600], [600, 1500])).toEqual([
      { age: 40, kind: 'send' },
      { age: 180, kind: 'send' },
      { age: 600, kind: 'read', heap: true },
      { age: 600, kind: 'rss' },
      { age: 1500, kind: 'rss' },
    ])
  })

  it('--dry-run with --read-at, --rss-at and --clients lists the vmmap read, the RSS-only read and the load until the last age', async () => {
    const io = capture()
    expect(await run(['--dry-run', '--read-at', '10:00', '--rss-at', '1500', '--clients', '3', '--interval', '5'], io.deps)).toBe(0)
    const text = io.out.join('\n')
    expect(text).toContain('read at age 10:00: ps -o rss= -p <replica pid>, vmmap -summary <replica pid>')
    expect(text).toContain('read RSS (ps -o rss= -p <replica pid>) at age 25:00')
    expect(text).toContain('page-poll load: 3 clients, interval 5 s: each client sends the 12 requests every 5 s from age 0:40 until age 25:00')
  })
})

// docketship#4360: two replicas started together, one run with `--last-resort-every`, report RSS at 25:00 and the pause each last-resort collection added.
describe('replica-heap-read last-resort collection (#4360)', () => {
  it('--dry-run with --last-resort-every 60 lists the collection after the sends and every 60 s until the last read', async () => {
    const io = capture()
    expect(await run(['--dry-run', '--read-at', '25:00', '--last-resort-every', '60'], io.deps)).toBe(0)
    expect(io.out).toContain('last-resort collection: GET /api/hub-resource/heap?gc=last-resort after each send and every 60 s from age 0:40 until age 25:00')
  })

  it('--dry-run without the flag prints no last-resort line, so earlier runs keep their schedule', async () => {
    const io = capture()
    await run(['--dry-run'], io.deps)
    expect(io.out.join('\n')).not.toContain('last-resort')
  })

  it('exits 2 with a usage line when --last-resort-every is not a positive whole number', async () => {
    for (const value of ['0', 'x', '1.5']) {
      const io = capture()
      expect(await run(['--dry-run', '--last-resort-every', value], io.deps)).toBe(2)
      expect(io.err.join('\n')).toContain('--last-resort-every')
    }
  })

  it('formats the line the story reads: a count, the mean and the longest pause in ms', () => {
    expect(formatLastResortLine([30, 40, 35])).toBe('last-resort collections: 3, pause mean 35 ms, max 40 ms')
    expect(formatLastResortLine([])).toBe('last-resort collections: 0')
  })

  it('docs/contributing/replica-heap-read.md names the flag', () => {
    const doc = readFileSync(new URL('../../docs/contributing/replica-heap-read.md', import.meta.url), 'utf8')
    expect(doc).toContain('--last-resort-every')
  })
})
