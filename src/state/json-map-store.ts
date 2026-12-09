import { z } from 'zod'
import { readJsonOrQuarantine, writeJson } from './json-file.js'

/**
 * #1409: a string-keyed map kept in one JSON file. The constructor reads it through `readJsonOrQuarantine`
 * (a missing file is empty, an unreadable one is set aside and warned about), and every change writes the file
 * back through `writeJson`. `PrefsStore` and `ReviewedStore` hold one each.
 */
export class JsonMapStore<V> {
  private readonly entries: Map<string, V>

  constructor(
    private readonly path: string,
    valueSchema: z.ZodType<V>,
    warn: (message: string) => void,
  ) {
    const fileSchema = z.record(z.string(), valueSchema)
    this.entries = new Map(Object.entries(readJsonOrQuarantine(path, (raw) => fileSchema.parse(raw), {} as Record<string, V>, warn)))
  }

  get(key: string): V | undefined {
    return this.entries.get(key)
  }

  all(): Record<string, V> {
    return Object.fromEntries(this.entries)
  }

  set(key: string, value: V): void {
    this.entries.set(key, value)
    this.save()
  }

  /** Writes the file only when `key` was present. */
  delete(key: string): boolean {
    const had = this.entries.delete(key)
    if (had) this.save()
    return had
  }

  /** Drops every entry whose key `keep` rejects, and writes the file only when one was dropped. */
  retain(keep: (key: string) => boolean): void {
    let dropped = false
    for (const key of [...this.entries.keys()]) {
      if (keep(key)) continue
      this.entries.delete(key)
      dropped = true
    }
    if (dropped) this.save()
  }

  private save(): void {
    writeJson(this.path, Object.fromEntries(this.entries))
  }
}
