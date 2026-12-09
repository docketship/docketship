// The managed block `docketship skills install` writes into `~/.claude/CLAUDE.md`: create, replace in place, append after user text, remove, and leave everything else alone.
import { describe, expect, it } from 'vitest'
import { AGENT_INSTRUCTIONS_BODY, CLAUDE_MD_END, CLAUDE_MD_START, hasManagedBlock, removeManagedBlock, renderManagedBlock, upsertManagedBlock } from '../../src/skills/claude-instructions.js'

const USER_TEXT = '# My rules\n\nAlways use pnpm.\n'

describe('renderManagedBlock', () => {
  it('wraps the body in the start and end markers and ends with a newline', () => {
    const block = renderManagedBlock()
    expect(block.startsWith(`${CLAUDE_MD_START}\n`)).toBe(true)
    expect(block.endsWith(`${CLAUDE_MD_END}\n`)).toBe(true)
    expect(block).toContain(AGENT_INSTRUCTIONS_BODY)
  })

  it('names the skill, the story command, the lint command and the policy command', () => {
    for (const needle of ['docketship', 'docketship story file', '--parent', 'docketship done-check --lint', 'docketship policy', '## Done when', '## Won\'t']) {
      expect(AGENT_INSTRUCTIONS_BODY).toContain(needle)
    }
  })

  it('stays compact', () => {
    expect(AGENT_INSTRUCTIONS_BODY.trim().split('\n').length).toBeLessThanOrEqual(16)
  })
})

describe('hasManagedBlock', () => {
  it('is false for undefined, empty text and user text', () => {
    expect(hasManagedBlock(undefined)).toBe(false)
    expect(hasManagedBlock('')).toBe(false)
    expect(hasManagedBlock(USER_TEXT)).toBe(false)
  })

  it('is false when only the start marker is present', () => {
    expect(hasManagedBlock(`${CLAUDE_MD_START}\nhalf`)).toBe(false)
  })

  it('is true for a rendered block', () => {
    expect(hasManagedBlock(renderManagedBlock())).toBe(true)
  })
})

describe('upsertManagedBlock', () => {
  it('creates the block when there is no file', () => {
    expect(upsertManagedBlock(undefined)).toEqual({ next: renderManagedBlock(), changed: true })
  })

  it('creates the block in an empty file', () => {
    expect(upsertManagedBlock('')).toEqual({ next: renderManagedBlock(), changed: true })
  })

  it('appends after existing user text, separated by one blank line', () => {
    const { next, changed } = upsertManagedBlock(USER_TEXT)
    expect(changed).toBe(true)
    expect(next).toBe(`${USER_TEXT}\n${renderManagedBlock()}`)
  })

  it('adds the missing newline when the user text has none at the end', () => {
    expect(upsertManagedBlock('no newline').next).toBe(`no newline\n\n${renderManagedBlock()}`)
  })

  it('changes nothing on a second run', () => {
    const first = upsertManagedBlock(USER_TEXT).next
    expect(upsertManagedBlock(first)).toEqual({ next: first, changed: false })
  })

  it('replaces a stale block in place and keeps the text before and after it', () => {
    const stale = `before\n\n${CLAUDE_MD_START}\nold wording\n${CLAUDE_MD_END}\n\nafter\n`
    const { next, changed } = upsertManagedBlock(stale)
    expect(changed).toBe(true)
    expect(next).toBe(`before\n\n${renderManagedBlock()}\nafter\n`)
    expect(next).not.toContain('old wording')
  })
})

describe('removeManagedBlock', () => {
  it('reports no change for undefined, empty text and user text', () => {
    expect(removeManagedBlock(undefined)).toEqual({ next: undefined, changed: false, deleteFile: false })
    expect(removeManagedBlock(USER_TEXT)).toEqual({ next: USER_TEXT, changed: false, deleteFile: false })
  })

  it('deletes the file when the block is all it held', () => {
    expect(removeManagedBlock(renderManagedBlock())).toEqual({ next: undefined, changed: true, deleteFile: true })
  })

  it('restores the user text byte for byte after an upsert', () => {
    const upserted = upsertManagedBlock(USER_TEXT).next
    expect(removeManagedBlock(upserted)).toEqual({ next: USER_TEXT, changed: true, deleteFile: false })
  })

  it('keeps text on both sides of the block, joined by one blank line', () => {
    const text = `before\n\n${renderManagedBlock()}\nafter\n`
    expect(removeManagedBlock(text).next).toBe('before\n\nafter\n')
  })

  it('keeps text after the block when the block comes first', () => {
    expect(removeManagedBlock(`${renderManagedBlock()}\nafter\n`).next).toBe('after\n')
  })
})
