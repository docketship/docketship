// docketship#4362: every rows read stamps the epic prefixes, which move with a repo's develop commit. A repeat stamp over unchanged refs reads no ref file again, and a moved ref shows on the next read.
// A real hub over a memory state store, a real checkout in a temp dir, and the live wiring's prefix reader (`epicPrefixesOf`) with a counting file reader. No test spawns `gh` or T3.
import fs from 'node:fs'
import { join, relative } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { epicPrefixesOf, trackedProjectsOf } from '../../../packages/hub/src/serve-live.ts'
import { REPO, issue, keyOf, rig, stopRigs } from '../../helpers/hub-rig.js'
import { commitPrefix, developCheckoutWithPrefix } from '../../helpers/epic-prefix-checkout.ts'
import { git } from '../../helpers/git-fixture.ts'

vi.setConfig({ testTimeout: 60_000 })
afterEach(stopRigs)

const EPIC = { repo: REPO, issue: 1 }

async function hubOver(project: string) {
  const reads: string[] = []
  let prefixReads = 0
  const projects = () => [{ name: 'app', dir: project, tracker: `github ${REPO}` }]
  const read = epicPrefixesOf(projects, () => undefined, (file) => {
    reads.push(relative(join(project, '.git'), file))
    return fs.readFileSync(file, 'utf8')
  })
  const hub = await rig({
    issues: [issue(5)],
    rows: { projects: trackedProjectsOf(projects), epicPrefixes: (repo: string) => { prefixReads += 1; return read(repo) } },
  })
  const ladderId = async (): Promise<string | null> => {
    const response = await fetch(`${hub.hub.url}/api/rows/${encodeURIComponent(keyOf(5))}`, { headers: { Authorization: 'Bearer test-token' } })
    expect(response.status).toBe(200)
    return ((await response.json()) as { ladderId: string | null }).ladderId
  }
  return { ladderId, reads, prefixReads: () => prefixReads }
}

/** Where the two develop refs live, by the git commands that put them there, and the files a reader needs for that layout. */
const LAYOUTS = [
  { name: 'a loose origin/develop', arrange: (_project: string) => undefined, files: ['refs/remotes/origin/develop'] },
  { name: 'both refs packed', arrange: (project: string) => void git(project, 'pack-refs', '--all'), files: ['packed-refs'] },
  {
    name: 'no origin/develop and a packed local develop',
    arrange: (project: string) => {
      git(project, 'pack-refs', '--all')
      git(project, 'update-ref', '-d', 'refs/remotes/origin/develop')
    },
    files: ['packed-refs'],
  },
]

describe('the develop ref reads of a rows stamp (docketship#4362)', () => {
  it.each(LAYOUTS)('reads each ref file at most once over 100 rows reads: $name', async ({ arrange, files }) => {
    const project = developCheckoutWithPrefix(EPIC)
    arrange(project)
    const { ladderId, reads, prefixReads } = await hubOver(project)

    for (let stamp = 0; stamp < 100; stamp += 1) expect(await ladderId()).toMatch(/^WID-/)

    expect(prefixReads()).toBeGreaterThanOrEqual(100)
    expect(reads).toEqual(files)
  })

  const moveOrigin = (project: string): void => void git(project, 'update-ref', 'refs/remotes/origin/develop', 'HEAD')
  /** Each way git can move the develop commit the prefixes come from: where the refs sit before the first read, and the commands after the new commit. */
  const MOVES = [
    { name: 'a loose origin/develop is rewritten', arrange: (_project: string) => undefined, move: moveOrigin },
    { name: 'a packed origin/develop gains a loose file', arrange: (project: string) => void git(project, 'pack-refs', '--all'), move: moveOrigin },
    {
      name: 'the moved ref is packed again before the next read',
      arrange: (project: string) => void git(project, 'pack-refs', '--all'),
      move: (project: string) => {
        moveOrigin(project)
        git(project, 'pack-refs', '--all')
      },
    },
    { name: 'origin/develop appears over a local develop', arrange: (project: string) => void git(project, 'update-ref', '-d', 'refs/remotes/origin/develop'), detached: true, move: moveOrigin },
  ]

  it.each(MOVES)('gives the new commit’s prefix on the next rows read: $name', async ({ arrange, move, detached }) => {
    const project = developCheckoutWithPrefix(EPIC)
    arrange(project)
    // With no origin/develop, the new commit sits on a detached HEAD, so local develop stays on the old one until origin/develop appears.
    if (detached) git(project, 'checkout', '-q', '--detach')
    const { ladderId } = await hubOver(project)
    expect(await ladderId()).toMatch(/^WID-/)

    commitPrefix(project, EPIC, 'NEW')
    // The commit alone moves no prefix: the ref the prefixes come from still holds the old one.
    expect(await ladderId()).toMatch(/^WID-/)
    move(project)

    expect(await ladderId()).toMatch(/^NEW-/)
  })
})
