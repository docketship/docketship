import { z } from 'zod'
import { readJsonOrQuarantine, writeJson } from '../state/json-file.js'
import type { WeekBaselineStore } from './openrouter-key.js'

const BaselineSchema = z.object({ weekStart: z.string().min(1), usage: z.number() })

/** #3316: the key's `usage` at the week's start, kept in one JSON file beside the prefs file. A missing or unreadable file reads as no baseline. */
export function weekBaselineFile(path: string, warn: (message: string) => void = () => undefined): WeekBaselineStore {
  return {
    read: () => readJsonOrQuarantine(path, (raw) => BaselineSchema.parse(raw), null, warn),
    write: (baseline) => writeJson(path, baseline),
  }
}
