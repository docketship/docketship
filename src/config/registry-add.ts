// docketship#2416: the setup page's Go adds each chosen GitHub repo the registry does not list. An entry is a name and a `github owner/repo` tracker; the repo's checkout is the bridge's own clone.
import { readFileSync } from 'node:fs'
import { writeJson } from '../state/json-file.js'
import { parseGithubRepo } from '../producer/picker/tracker.js'

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null

function readEntries(registryPath: string): unknown[] {
  let raw: string
  try {
    raw = readFileSync(registryPath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const data: unknown = JSON.parse(raw)
  if (!Array.isArray(data)) throw new TypeError(`${registryPath}: expected a JSON array`)
  return data
}

/**
 * Appends one `{ name, tracker }` entry per repo the registry does not already track (compared without case), through temp+rename, and returns the repos it added.
 * A file that does not exist is created with its directory. A file that is not a JSON array is left as it is and the call throws. The entry's name is the repo's own name, or `owner-repo` when another entry holds it.
 */
export function addRegistryRepos(registryPath: string, repos: readonly string[]): string[] {
  const entries = readEntries(registryPath)
  const tracked = new Set(entries.flatMap((entry) => (isRecord(entry) && typeof entry.tracker === 'string' ? (parseGithubRepo(entry.tracker) ?? []) : [])).map((repo) => repo.toLowerCase()))
  const names = new Set(entries.flatMap((entry) => (isRecord(entry) && typeof entry.name === 'string' ? [entry.name] : [])))
  const added: string[] = []
  for (const repo of repos) {
    if (tracked.has(repo.toLowerCase())) continue
    const [owner, short] = repo.split('/')
    if (owner === undefined || short === undefined || owner === '' || short === '') throw new TypeError(`${repo} is not an owner/repo name`)
    const name = names.has(short) ? `${owner}-${short}` : short
    names.add(name)
    tracked.add(repo.toLowerCase())
    entries.push({ name, tracker: `github ${repo}` })
    added.push(repo)
  }
  if (added.length > 0) writeJson(registryPath, entries)
  return added
}
