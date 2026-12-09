// docketship#952: the repro brief names the feature file a defect belongs to, so the repro thread drives that feature instead of guessing one.
// A file matches when a row action or CLI subcommand on its `## Covers` lines appears in the defect's title as whole words, hyphens read as spaces.
// The match with the most words wins, so `start-new` outranks `start`. The caller reads the files; this module only compares text.
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseCovers } from './feature-map.js'

/**
 * docketship#4144, #4453: the repos whose feature map is `.ai/skills/verify-flux/features/` and whose journeys run through their own `scripts/flux-ctl`; every other repo's run on the picker sandbox.
 * Empty until the process names its repos (reqts/portable-loop.md O15: policy key `journeys.flux_ctl_repos`): a caller adds `owner/name` at startup, a test adds and clears its own.
 * No repo name is built in, so an install that has no such repo runs every journey on the picker sandbox.
 */
export const FLUX_JOURNEY_REPOS: Set<string> = new Set()

const words = (text: string): string[] => text.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w !== '')

/**
 * docketship#4794: the directory of `repo`'s feature map, from the repo root. `repo` matches in any case, as GitHub reads it.
 * reqts/approvals-policy.md: a repo's `journeys.features_dir` (`journeys.featuresDir` on `RepoPolicy`) wins; then `FLUX_JOURNEY_REPOS`; then `verify/features`.
 */
export const featureMapPathOf = (repo: string, journeys?: { featuresDir?: string }): string =>
  journeys?.featuresDir ?? ([...FLUX_JOURNEY_REPOS].some((flux) => flux.toLowerCase() === repo.toLowerCase()) ? '.ai/skills/verify-flux/features' : 'verify/features')

/** True when `entry`'s words appear in `title` as one run of whole words. */
function appearsIn(entry: string, title: readonly string[]): boolean {
  const run = words(entry)
  if (run.length === 0) return false
  return title.some((_, start) => run.every((word, i) => title[start + i] === word))
}

/** The `file` of the feature file whose Covers entry best matches `title`, or null when none does. */
export function featureEntryFor(title: string, files: readonly { file: string; text: string }[]): string | null {
  const titleWords = words(title)
  let best: { file: string; size: number } | null = null
  for (const file of files) {
    const covers = parseCovers([file])
    for (const entry of [...covers.actions, ...covers.subcommands]) {
      const size = words(entry).length
      if (appearsIn(entry, titleWords) && (best === null || size > best.size)) best = { file: file.file, size }
    }
  }
  return best === null ? null : best.file
}

/** The feature files under `<project>/verify/features/` (the README and the allowlist excluded); empty when the project has none. */
export function readFeatureFiles(project: string): { file: string; text: string }[] {
  const dir = join(project, 'verify', 'features')
  try {
    return readdirSync(dir)
      .filter((name) => name.endsWith('.md') && name !== 'README.md')
      .sort()
      .map((file) => ({ file, text: readFileSync(join(dir, file), 'utf8') }))
  } catch {
    return []
  }
}
