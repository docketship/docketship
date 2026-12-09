import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import type { TemplateSource } from '../../src/templates/template-source.js'
import { renderTemplate, ruleVars } from '../../src/templates/templates.js'
import { createWakeText, wakeMessage } from '../../src/t3/wake.js'

// Ported from the deleted tests/unit/wake-watch.test.ts (BRIEF-7, BRIEF-2): the text of a Wake turn and the layers that override it.
const REPO = 'example-org/example-app'
const PR_URL = 'https://github.com/example-org/example-app/pull/7'
const option = { id: 'prediction:EP:EP-1', ladderId: 'EP-1', title: 'Login retry' }
const wakeText = (event: string) => renderTemplate('wake', { event, prUrl: PR_URL, id: 'EP-1', title: 'Login retry', ...ruleVars() })

describe('wakeMessage', () => {
  it('renders the default Wake template with the event, the PR url, the ladder id and the title', () => {
    expect(wakeMessage(option, 'checks finished: success', PR_URL, [])).toBe(wakeText('checks finished: success'))
  })

  it('names the option id when it has no ladder id', () => {
    const text = wakeMessage({ id: 'acme/app#5', title: 'Five' }, 'e', PR_URL, [{ source: 'repo', text: 'Wake {{id}}' }])
    expect(text).toBe('Wake acme/app#5')
  })
})

describe('createWakeText', () => {
  it('sends the default text for the event, with the option the store lists for the subject', async () => {
    const text = createWakeText({ optionFor: () => option, warn: () => undefined })
    expect(await text({ subject: 'story:example-org/example-app#1', pr: { repo: REPO, url: PR_URL }, event: 'checks finished: failure', title: 'unused' })).toBe(wakeText('checks finished: failure'))
  })

  it('renders from an override layer for the PR repo (BRIEF-2) and asks the template source for the wake action of that repo only', async () => {
    const seen: Array<[string, string | null]> = []
    const templates: TemplateSource = async (action, repo) => {
      seen.push([action, repo])
      return [{ source: 'repo', text: 'Wake {{id}}: {{event}} at {{prUrl}}' }]
    }
    const text = createWakeText({ optionFor: () => option, templates, warn: () => undefined })
    expect(await text({ subject: 'story:example-org/example-app#1', pr: { repo: REPO, url: PR_URL }, event: 'checks finished: success', title: 't' })).toBe(`Wake EP-1: checks finished: success at ${PR_URL}`)
    expect(seen).toEqual([['wake', REPO]])
  })

  it('falls back to the subject key and the row title when the store no longer lists the option', async () => {
    const templates: TemplateSource = async () => [{ source: 'repo', text: '{{id}} / {{title}}' }]
    const text = createWakeText({ optionFor: () => undefined, templates, warn: () => undefined })
    expect(await text({ subject: 'story:o/r#1', pr: { repo: 'o/r', url: 'u' }, event: 'e', title: 'The title' })).toBe('story:o/r#1 / The title')
  })
})

describe('Merge line (#818)', () => {
  const input = { subject: 'story:example-org/example-app#1', pr: { repo: REPO, url: PR_URL }, event: 'checks finished: success', title: 't' }

  it('puts the PR merge verdict on the second line of the default Wake', async () => {
    const text = createWakeText({ optionFor: () => option, warn: () => undefined })
    const lines = (await text({ ...input, merge: 'held (touches infra/**)' })).split('\n')
    expect(lines[1]).toBe('Merge: held (touches infra/**)')
  })

  it('adds the line to a repo override that has no {{merge}} variable', async () => {
    const templates: TemplateSource = async () => [{ source: 'repo', text: 'Wake {{id}}: {{event}}\nRead the result.' }]
    const text = createWakeText({ optionFor: () => option, templates, warn: () => undefined })
    expect(await text({ ...input, merge: 'allowed' })).toBe('Wake EP-1: checks finished: success\nMerge: allowed\nRead the result.')
  })

  it('adds no line when the caller read no verdict', async () => {
    const text = createWakeText({ optionFor: () => option, warn: () => undefined })
    expect(await text(input)).toBe(wakeText('checks finished: success'))
  })
})

describe('a wake for a thread on another machine (docketship#2977)', () => {
  const input = { subject: 'story:example-org/example-app#1', pr: { repo: REPO, url: PR_URL }, event: 'checks finished: success', title: 't' }
  const cli = fileURLToPath(new URL('../../src/cli.js', import.meta.url))
  const alphaNode = '/Users/owner/.nvm/versions/node/v22.23.3/bin/node'
  const templates: TemplateSource = async () => [{ source: 'repo', text: `Run ${alphaNode} ${cli} policy a/b --scope story, or ${alphaNode} ${cli} story related a/b 1.` }]

  it('names `node` in each picker command and holds no hub execPath, when the host\'s execPath is not the thread\'s', async () => {
    const text = createWakeText({ optionFor: () => option, templates, host: { execPath: alphaNode }, warn: () => undefined })
    const out = await text({ ...input, remote: true })
    expect(out).toBe(`Run node ${cli} policy a/b --scope story, or node ${cli} story related a/b 1.`)
    expect(out).not.toContain(alphaNode)
  })

  it('keeps the host execPath for a thread on the hub\'s own machine', async () => {
    const text = createWakeText({ optionFor: () => option, templates, host: { execPath: alphaNode }, warn: () => undefined })
    expect(await text(input)).toContain(`${alphaNode} ${cli} policy`)
    expect(await text({ ...input, remote: false })).toContain(`${alphaNode} ${cli} policy`)
  })

  it('retargets this process\'s execPath when the deps name no host', async () => {
    const own: TemplateSource = async () => [{ source: 'repo', text: `Run ${process.execPath} ${cli} policy a/b` }]
    const text = createWakeText({ optionFor: () => option, templates: own, warn: () => undefined })
    expect(await text(input)).toBe(`Run ${process.execPath} ${cli} policy a/b`)
    expect(await text({ ...input, remote: true })).toBe(`Run node ${cli} policy a/b`)
  })
})
