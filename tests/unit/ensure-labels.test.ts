// docketship#136: a hub write that adds a listed label the repo lacks creates the label first, with the list's colour and description, and then adds it.
import { describe, expect, it } from 'vitest'
import { labelNamed } from '../../src/core/docketship-labels.js'
import { addDecisionLabel } from '../../src/github-writes/park-issue.js'
import { ensureLabels, missingLabels } from '../../src/github-writes/ensure-labels.js'
import { fakeGitHub } from '../helpers/fakes/github.js'

/** A repo that holds `present` labels: a read of an absent one fails as GitHub's 404 does, a create adds it, and every other call succeeds. */
function repoWith(present: string[]) {
  const held = new Set(present)
  const gh = fakeGitHub({
    run: (args) => {
      if (args.includes('--paginate')) return [...held].join('\n')
      const path = args[1] ?? ''
      const read = /^repos\/[^/]+\/[^/]+\/labels\/(.+)$/.exec(path)
      if (read !== null && args[2] === undefined) {
        if (!held.has(decodeURIComponent(read[1]!))) throw new Error('gh: Not Found (HTTP 404)')
        return '{}'
      }
      if (/^repos\/[^/]+\/[^/]+\/labels$/.test(path) && args.includes('POST')) {
        const name = args.find((a) => a.startsWith('name='))?.slice(5)
        if (name !== undefined) held.add(name)
      }
      return ''
    },
  })
  return { gh, held }
}

describe('ensureLabels (#136)', () => {
  it('creates a listed label the repo lacks, with the list colour and description, after reading that it is absent', async () => {
    const { gh, held } = repoWith(['bug'])
    await ensureLabels(gh, 'acme/app', ['on-hold'])
    const entry = labelNamed('on-hold')!
    expect(gh.runs).toEqual([
      ['api', 'repos/acme/app/labels/on-hold'],
      ['api', 'repos/acme/app/labels', '-X', 'POST', '-f', 'name=on-hold', '-f', `color=${entry.color}`, '-f', `description=${entry.description}`],
    ])
    expect(held.has('on-hold')).toBe(true)
  })

  it('creates nothing for a label the repo holds, a label the list lacks, or a repeated name', async () => {
    const { gh } = repoWith(['approved'])
    await ensureLabels(gh, 'acme/app', ['approved', 'approved', 'not-a-docketship-label'])
    expect(gh.runs).toEqual([['api', 'repos/acme/app/labels/approved']])
  })

  it('reads a label name with a slash or colon by its URL-encoded name', async () => {
    const { gh } = repoWith([])
    await ensureLabels(gh, 'acme/app', ['mechanical/red-check', 'tier:broken'])
    expect(gh.runs.filter((r) => r.length === 2).map((r) => r[1])).toEqual(['repos/acme/app/labels/mechanical%2Fred-check', 'repos/acme/app/labels/tier%3Abroken'])
  })

  it('treats a create that loses a race (422 already_exists) as done, and fails on any other read error', async () => {
    const raced = fakeGitHub({
      run: (args) => {
        if (args[1] === 'repos/acme/app/labels/on-hold') throw new Error('gh: Not Found (HTTP 404)')
        if (args.includes('POST')) throw new Error('gh: Validation Failed (HTTP 422) {"code":"already_exists"}')
        return ''
      },
    })
    await expect(ensureLabels(raced, 'acme/app', ['on-hold'])).resolves.toBeUndefined()
    const limited = fakeGitHub({ run: () => { throw new Error('gh: API rate limit exceeded (HTTP 403)') } })
    await expect(ensureLabels(limited, 'acme/app', ['on-hold'])).rejects.toThrow(/rate limit/)
  })
})

describe('missingLabels (#136)', () => {
  it('names each listed label the repo lacks, matching names without regard to case', async () => {
    const { gh } = repoWith(['Approved', 'bug'])
    const missing = (await missingLabels(gh, 'acme/app')).map((l) => l.name)
    expect(missing).toContain('on-hold')
    expect(missing).not.toContain('approved')
    expect(missing).not.toContain('bug')
  })
})

describe('a hub write that adds a listed label (#136)', () => {
  it('park-issue creates needs-decision first when the repo lacks it, then adds it', async () => {
    const { gh } = repoWith([])
    await addDecisionLabel(gh, 'acme/app', 7)
    const entry = labelNamed('needs-decision')!
    expect(gh.runs.map((r) => r.join(' '))).toEqual([
      'api repos/acme/app/labels/needs-decision',
      `api repos/acme/app/labels -X POST -f name=needs-decision -f color=${entry.color} -f description=${entry.description}`,
      'api repos/acme/app/issues/7/labels -X POST -f labels[]=needs-decision',
    ])
  })

  it('park-issue adds the label with no create when the repo holds it', async () => {
    const { gh } = repoWith(['needs-decision'])
    await addDecisionLabel(gh, 'acme/app', 7)
    expect(gh.runs.map((r) => r.join(' '))).toEqual(['api repos/acme/app/labels/needs-decision', 'api repos/acme/app/issues/7/labels -X POST -f labels[]=needs-decision'])
  })
})
