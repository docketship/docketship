// docketship#136: `fileStory` creates each listed label the repo lacks before `gh issue create --label` names it, since gh refuses a label the repo does not have.
import { describe, expect, it } from 'vitest'
import { labelNamed } from '../../src/core/docketship-labels.js'
import { fileStory } from '../../src/github-writes/story-file.js'
import { FakeFilingGh } from '../helpers/fake-filing-gh.js'

const REPO = 'o/r'
const BODY = 'Touches `src/cli.ts`.\n\n## Done when\n\n- test: x\n\n## Won\'t\n\n- y\n'

describe('fileStory with a label the repo lacks (#136)', () => {
  it('creates the missing listed label with the list colour and description, then files the story with it', async () => {
    const gh = new FakeFilingGh(REPO, 9)
    gh.seedEpic('EPIC: Sample', 1)
    gh.absentLabels.add('approved')
    await fileStory(gh.port, { repo: REPO, parent: 1, title: 'fix: a story', body: BODY, labels: ['self-heal', 'approved'] }, new Date('2026-12-13T12:00:00Z'))
    const entry = labelNamed('approved')!
    const labelCalls = gh.calls.filter((c) => c.some((a) => /\/labels(\/|$)/.test(a)) || (c[0] === 'issue' && c[1] === 'create'))
    expect(labelCalls).toEqual([
      ['api', `repos/${REPO}/labels/self-heal`],
      ['api', `repos/${REPO}/labels/approved`],
      ['api', `repos/${REPO}/labels`, '-X', 'POST', '-f', 'name=approved', '-f', `color=${entry.color}`, '-f', `description=${entry.description}`],
      ['issue', 'create', '--repo', REPO, '--title', 'fix: a story', '--body', BODY, '--label', 'self-heal', '--label', 'approved'],
    ])
    expect(gh.issues[0]?.labels).toEqual(['self-heal', 'approved'])
  })
})
