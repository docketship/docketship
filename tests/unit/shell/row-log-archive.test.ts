import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { createNodeRowLogArchive, readRowLogArchive, type ArchivedEntry } from '../../../packages/hub/src/rows/row-log-archive.js'
import { tmpDir } from '../../helpers/tmp.js'

// STL-4: the row log's daily archive. One JSON line per entry in `<UTC day of at>.jsonl`; the reader merges the day files of a range.
const entryAt = (at: string, over: Partial<ArchivedEntry> = {}): ArchivedEntry => ({ at, subject: 'acme/app#5', layer: 'core', kind: 'transition', host: 'host-a', entry: { before: null, after: { section: 'ready' } }, ...over })
const linesOf = (file: string): string[] => readFileSync(file, 'utf8').split('\n').filter((text) => text !== '')

describe('createNodeRowLogArchive', () => {
  it('appends each entry as one JSON line to the file of its UTC day, in a directory it creates', async () => {
    const dir = join(tmpDir('row-log-archive-'), 'archive')
    const archive = createNodeRowLogArchive(dir, () => undefined)
    const lateNov19 = entryAt('2026-11-19T23:59:59.999Z')
    const offsetNov19 = entryAt('2026-11-20T01:30:00+02:00', { subject: 'acme/app#6' })
    const earlyNov20 = entryAt('2026-11-20T00:00:00.000Z', { layer: 'action', kind: 'attempt', entry: { op: 'snooze', outcome: 'accepted' } })
    await archive.append(lateNov19)
    await archive.append(earlyNov20)
    await archive.append(offsetNov19)
    expect(readdirSync(dir).sort()).toEqual(['2026-11-19.jsonl', '2026-11-20.jsonl'])
    expect(linesOf(join(dir, '2026-11-19.jsonl')).map((text) => JSON.parse(text))).toEqual([lateNov19, offsetNov19])
    expect(linesOf(join(dir, '2026-11-20.jsonl')).map((text) => JSON.parse(text))).toEqual([earlyNov20])
  })

  it('keeps every line whole when appends overlap, in the order they were called', async () => {
    const dir = tmpDir('row-log-archive-')
    const archive = createNodeRowLogArchive(dir, () => undefined)
    await Promise.all(Array.from({ length: 200 }, (_, n) => archive.append(entryAt('2026-11-19T10:00:00.000Z', { entry: { n, text: 'x'.repeat(5000) } }))))
    const lines = linesOf(join(dir, '2026-11-19.jsonl'))
    expect(lines).toHaveLength(200)
    expect(lines.map((text) => JSON.parse(text).entry.n)).toEqual(Array.from({ length: 200 }, (_, n) => n))
  })

  it('rejects an entry whose time is not a time and writes nothing for it', async () => {
    const dir = tmpDir('row-log-archive-')
    const archive = createNodeRowLogArchive(dir, () => undefined)
    await expect(archive.append(entryAt('yesterday'))).rejects.toThrow(/yesterday/)
    expect(await archive.read()).toEqual([])
    expect(readdirSync(dir)).toEqual([])
  })

  it('starts a new line when the day file ends in a half-written one, so the next entry is not lost', async () => {
    const dir = tmpDir('row-log-archive-')
    const first = entryAt('2026-11-19T10:00:00.000Z')
    const second = entryAt('2026-11-19T11:00:00.000Z')
    writeFileSync(join(dir, '2026-11-19.jsonl'), `${JSON.stringify(first)}\n{"at":"2026-11-19T10:30`)
    const warn = vi.fn()
    const archive = createNodeRowLogArchive(dir, warn)
    await archive.append(second)
    expect(await archive.read()).toEqual([first, second])
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('writes the next entry once a directory it could not create exists, after a rejected append', async () => {
    const parent = tmpDir('row-log-archive-')
    const blocker = join(parent, 'blocked')
    writeFileSync(blocker, 'a file where the archive directory should go')
    const archive = createNodeRowLogArchive(join(blocker, 'archive'), () => undefined)
    await expect(archive.append(entryAt('2026-11-19T10:00:00.000Z'))).rejects.toThrow()
    rmSync(blocker)
    const kept = entryAt('2026-11-19T10:00:01.000Z')
    await archive.append(kept)
    expect(await archive.read()).toEqual([kept])
  })

  // STL-6: a completed check run is a `ci` layer, `check` kind entry under its PR's subject; the reader returns it instead of skipping it as a line that is not an archived entry.
  it('appends a ci check entry and reads it back, with no warning', async () => {
    const dir = tmpDir('row-log-archive-')
    const warn = vi.fn()
    const archive = createNodeRowLogArchive(dir, warn)
    const check = entryAt('2026-11-19T10:05:00Z', {
      subject: 'pr:acme/app#9',
      layer: 'ci',
      kind: 'check',
      entry: { name: 'build', startedAt: '2026-11-19T10:00:00Z', completedAt: '2026-11-19T10:05:00Z', conclusion: 'success', durationMs: 300_000, deliveryId: 'delivery-1', closes: ['acme/app#7'] },
    })
    await archive.append(check)
    expect(await archive.read()).toEqual([check])
    expect(await readRowLogArchive(dir, { subject: 'pr:acme/app#9' }, warn)).toEqual([check])
    expect(warn).not.toHaveBeenCalled()
  })

  it('reads through its own warn: a bad line is reported there', async () => {
    const dir = tmpDir('row-log-archive-')
    const warn = vi.fn()
    const archive = createNodeRowLogArchive(dir, warn)
    await archive.append(entryAt('2026-11-19T10:00:00.000Z'))
    appendFileSync(join(dir, '2026-11-19.jsonl'), 'not json\n')
    expect(await archive.read({ subject: 'acme/app#5' })).toHaveLength(1)
    expect(warn).toHaveBeenCalledTimes(1)
  })
})

describe('readRowLogArchive', () => {
  it('returns [] when the archive directory does not exist', async () => {
    expect(await readRowLogArchive(join(tmpDir('row-log-archive-'), 'never-made'))).toEqual([])
  })

  it('returns every day\'s entries sorted by time, filtered by since (inclusive), until (exclusive) and subject', async () => {
    const dir = tmpDir('row-log-archive-')
    const archive = createNodeRowLogArchive(dir, () => undefined)
    const a = entryAt('2026-11-18T09:00:00.000Z', { subject: 'acme/app#5' })
    const b = entryAt('2026-11-19T09:00:00.000Z', { subject: 'acme/app#6' })
    const c = entryAt('2026-11-19T12:00:00.000Z', { subject: 'acme/app#5' })
    const d = entryAt('2026-11-20T12:00:00.000Z', { subject: 'acme/app#5' })
    // Written out of order, across days, so a plain concatenation of the files would not be sorted.
    for (const written of [d, c, a, b]) await archive.append(written)
    expect(await readRowLogArchive(dir)).toEqual([a, b, c, d])
    expect(await readRowLogArchive(dir, { since: '2026-11-19T09:00:00.000Z' })).toEqual([b, c, d])
    expect(await readRowLogArchive(dir, { until: '2026-11-19T12:00:00.000Z' })).toEqual([a, b])
    expect(await readRowLogArchive(dir, { since: '2026-11-19T00:00:00.000Z', until: '2026-11-20T00:00:00.000Z' })).toEqual([b, c])
    expect(await readRowLogArchive(dir, { subject: 'acme/app#5' })).toEqual([a, c, d])
    expect(await readRowLogArchive(dir, { subject: 'acme/app#5', since: '2026-11-19T00:00:00.000Z', until: '2026-11-20T00:00:00.000Z' })).toEqual([c])
    expect(await readRowLogArchive(dir, { subject: 'acme/app' })).toEqual([])
  })

  it('throws for a since or until that is not a time, rather than returning no entries', async () => {
    const dir = tmpDir('row-log-archive-')
    await createNodeRowLogArchive(dir, () => undefined).append(entryAt('2026-11-19T10:00:00.000Z'))
    await expect(readRowLogArchive(dir, { since: 'last week' })).rejects.toThrow(/since "last week"/)
    await expect(readRowLogArchive(dir, { until: 'soon' })).rejects.toThrow(/until "soon"/)
  })

  it('opens only the day files a range can reach', async () => {
    const dir = tmpDir('row-log-archive-')
    const kept = entryAt('2026-11-19T09:00:00.000Z')
    writeFileSync(join(dir, '2026-11-19.jsonl'), `${JSON.stringify(kept)}\n`)
    // A damaged file outside the range would warn if the reader opened it.
    writeFileSync(join(dir, '2026-11-17.jsonl'), 'damaged\n')
    writeFileSync(join(dir, '2026-11-21.jsonl'), 'damaged\n')
    const warn = vi.fn()
    expect(await readRowLogArchive(dir, { since: '2026-11-19T00:00:00.000Z', until: '2026-11-20T00:00:00.000Z' }, warn)).toEqual([kept])
    expect(warn).not.toHaveBeenCalled()
    await readRowLogArchive(dir, undefined, warn)
    expect(warn).toHaveBeenCalledTimes(2)
  })

  it('keeps entries with the same time in the order they were written', async () => {
    const dir = tmpDir('row-log-archive-')
    const archive = createNodeRowLogArchive(dir, () => undefined)
    const same = '2026-11-19T10:00:00.000Z'
    const written = ['acme/app#9', 'acme/app#1', 'acme/app#5'].map((subject) => entryAt(same, { subject }))
    for (const item of written) await archive.append(item)
    expect((await readRowLogArchive(dir)).map((item) => item.subject)).toEqual(['acme/app#9', 'acme/app#1', 'acme/app#5'])
  })

  it('does not stop at a half-written last line: it returns the whole lines and warns once for the file', async () => {
    const dir = tmpDir('row-log-archive-')
    const archive = createNodeRowLogArchive(dir, () => undefined)
    const first = entryAt('2026-11-19T10:00:00.000Z')
    const second = entryAt('2026-11-19T11:00:00.000Z')
    await archive.append(first)
    await archive.append(second)
    appendFileSync(join(dir, '2026-11-19.jsonl'), '{"at":"2026-11-19T12:00:00.000Z","subject":"acme/app#5","lay')
    const warn = vi.fn()
    expect(await readRowLogArchive(dir, undefined, warn)).toEqual([first, second])
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('skips each line that is not an archived entry and warns once per file with the file name and the count', async () => {
    const dir = tmpDir('row-log-archive-')
    const good = (at: string): string => JSON.stringify(entryAt(at))
    writeFileSync(join(dir, '2026-11-19.jsonl'), [good('2026-11-19T10:00:00.000Z'), 'not json', JSON.stringify({ at: 'x' }), '', JSON.stringify(entryAt('someday')), good('2026-11-19T11:00:00.000Z'), ''].join('\n'))
    writeFileSync(join(dir, '2026-11-20.jsonl'), `${good('2026-11-20T10:00:00.000Z')}\n[]\n`)
    const warn = vi.fn()
    expect(await readRowLogArchive(dir, undefined, warn)).toHaveLength(3)
    expect(warn).toHaveBeenCalledTimes(2)
    const messages = warn.mock.calls.map((call) => String(call[0]))
    expect(messages[0]).toContain('2026-11-19.jsonl')
    expect(messages[0]).toContain('3 lines')
    expect(messages[1]).toContain('2026-11-20.jsonl')
    expect(messages[1]).toContain('1 line')
  })

  it('ignores files that are not day files', async () => {
    const dir = tmpDir('row-log-archive-')
    mkdirSync(join(dir, '2026-11-19.jsonl.d'))
    for (const name of ['notes.txt', '2026-11-19.jsonl.tmp', '2026-13-45.jsonl']) writeFileSync(join(dir, name), 'garbage\n')
    const kept = entryAt('2026-11-19T10:00:00.000Z')
    writeFileSync(join(dir, '2026-11-19.jsonl'), `${JSON.stringify(kept)}\n`)
    const warn = vi.fn()
    expect(await readRowLogArchive(dir, undefined, warn)).toEqual([kept])
    expect(warn).not.toHaveBeenCalled()
    expect(existsSync(dir)).toBe(true)
  })
})
