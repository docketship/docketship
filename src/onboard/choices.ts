import { readFileSync } from 'node:fs'
import { z } from 'zod'
import type { OnboardChoices } from './types.js'
import { writeJson } from '../state/json-file.js'

const ChoicesSchema = z.object({
  declinedApp: z.array(z.string()).default([]),
  untracked: z.array(z.string()).default([]),
})

/** The one local file the wizard keeps: only the choices detection cannot see. A missing or unreadable file reads as no choices. */
export function readChoices(path: string): OnboardChoices {
  try {
    return ChoicesSchema.parse(JSON.parse(readFileSync(path, 'utf8')))
  } catch {
    return { declinedApp: [], untracked: [] }
  }
}

export function recordChoice(path: string, choice: { declinedApp?: string; untracked?: string }): OnboardChoices {
  const current = readChoices(path)
  const add = (list: string[], repo: string | undefined): string[] => (repo === undefined || list.includes(repo) ? list : [...list, repo])
  const next = { declinedApp: add(current.declinedApp, choice.declinedApp), untracked: add(current.untracked, choice.untracked) }
  writeJson(path, next)
  return next
}
