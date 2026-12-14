// docketship#24: the commands, absolute paths and links a thread's last message carries; prose is never parsed into steps.
import { describe, expect, it } from 'vitest'
import { messageSteps } from '../../../src/core/message-steps.js'

const FENCE = '```'

describe('messageSteps (docketship#24)', () => {
  it('takes each fenced shell block as one command block, in order', () => {
    const body = `Run these:\n\n${FENCE}bash\ngh issue edit 24 --add-label x\n${FENCE}\n\nThen:\n\n${FENCE}sh\npnpm build\npnpm test\n${FENCE}\n\nWAITING ON OWNER: run both`
    expect(messageSteps(body)?.commands).toEqual(['gh issue edit 24 --add-label x', 'pnpm build\npnpm test'])
  })

  it('ignores a fenced block in a non-shell language', () => {
    expect(messageSteps(`${FENCE}json\n{"a":1}\n${FENCE}`)).toBeNull()
  })

  it('takes each absolute file path once, from prose and from a markdown link target', () => {
    const body = 'Edit /srv/app/src/a.ts and [b](/srv/app/b.md:42), then /srv/app/src/a.ts again. Use and/or, not those.'
    expect(messageSteps(body)?.paths).toEqual(['/srv/app/src/a.ts', '/srv/app/b.md'])
  })

  it('takes each link once and leaves the trailing punctuation out', () => {
    const body = 'See https://github.com/o/r/pull/9, and (https://example.com/x). Again https://github.com/o/r/pull/9.'
    expect(messageSteps(body)?.links).toEqual(['https://github.com/o/r/pull/9', 'https://example.com/x'])
  })

  it('takes no path from a URL path', () => {
    expect(messageSteps('Open https://example.com/a/b/c now')?.paths).toEqual([])
  })

  it('returns null when the message holds no command, path or link', () => {
    expect(messageSteps('Please merge the PR when you are ready.')).toBeNull()
  })
})

describe('messageSteps drops a line that is only a path, link or code span (docketship#186)', () => {
  it('drops a bullet that holds nothing but a path', () => {
    expect(messageSteps('From the thread:\n- /api/admin/invites\n- `/api/admin/invites`\nRun `pnpm build` in /srv/app/web.')?.paths).toEqual(['/srv/app/web'])
  })

  it('drops a line that is only a link, and keeps a link inside a sentence', () => {
    const body = 'https://example.com/only\n- [https://example.com/listed](https://example.com/listed)\nOpen https://example.com/keep to mint the key.'
    expect(messageSteps(body)?.links).toEqual(['https://example.com/keep'])
  })

  it('returns null when every path and link sits on a line of its own', () => {
    expect(messageSteps('/api/admin/invites\nhttps://example.com/a')).toBeNull()
  })
})
