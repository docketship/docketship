// docketship#279: the parking brief asks for a `- Run:` part on every hands-on step, so the card tells the owner HOW to do the step and not only what outcome the thread wants.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const BRIEF = readFileSync(new URL('../../src/templates/rules/parking-brief.md', import.meta.url), 'utf8')
const RUN_PARAGRAPH = BRIEF.split('\n').find((line) => line.startsWith('A brief that asks')) ?? ''

describe('the parking brief requires a Run part for every hands-on step (docketship#279)', () => {
  it('names each kind of hands-on step, not only the deploy and migration cases', () => {
    for (const kind of ['command', 'database or VPC access', 'secret', 'service restart', 'console change', 'browser or device']) expect(RUN_PARAGRAPH, kind).toContain(kind)
  })

  it('asks for Where with the exact machine, directory, AWS account, endpoint or URL', () => {
    expect(RUN_PARAGRAPH).toContain('`Where:`')
    for (const part of ['machine', 'directory', 'AWS account', 'endpoint', 'URL']) expect(RUN_PARAGRAPH, part).toContain(part)
  })

  it('accepts either a cd-prefixed fenced bash block or numbered how-to steps', () => {
    expect(RUN_PARAGRAPH).toMatch(/`cd`-prefixed fenced `bash`/)
    expect(RUN_PARAGRAPH).toContain('numbered `1. / 2. / 3.`')
  })

  it('writes no em-dash or en-dash', () => {
    expect(BRIEF).not.toMatch(/[\u2014\u2013]/)
  })
})
