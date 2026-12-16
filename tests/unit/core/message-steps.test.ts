// docketship#24: the commands, absolute paths and links a thread's last message carries; prose is never parsed into steps.
import { describe, expect, it } from 'vitest'
import { messageSteps, repoPathHref } from '../../../src/core/message-steps.js'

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

  it('leaves machine-ephemeral scratch paths off the card (docketship#235)', () => {
    const body = 'Evidence: /private/tmp/claude-501/proj/7822/scratchpad/evidence.md, /tmp/out.log, /tmp and /home/ci/.claude/scratchpad/n.md. Edit /srv/app/tmpfile.ts and /srv/app/src/a.ts.'
    expect(messageSteps(body)?.paths).toEqual(['/srv/app/tmpfile.ts', '/srv/app/src/a.ts'])
    expect(messageSteps('Only /private/tmp/a/b/c.md here')).toBeNull()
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

describe('messageSteps takes repo-relative file paths (docketship#233)', () => {
  it('takes a repo-relative path from an inline code span, with the leading ./, #fragment and :line dropped', () => {
    const body = 'Walk `docs/tutorial.md` once. Then read `./docs/guide.md#top` and see `packages/hub/src/app.ts:42` and `packages/hub/src/app.ts:42:7` too.'
    expect(messageSteps(body)?.paths).toEqual(['docs/tutorial.md', 'docs/guide.md', 'packages/hub/src/app.ts'])
  })

  it('takes the target of a relative markdown link and drops its #fragment', () => {
    expect(messageSteps('Follow [the tutorial](docs/tutorial.md#step-1) to finish.')?.paths).toEqual(['docs/tutorial.md'])
  })

  it('keeps absolute paths and repo-relative paths together, each once, in appearance order', () => {
    const body = 'Edit /srv/app/a.ts after `docs/tutorial.md`, then `docs/tutorial.md` again and [t](docs/tutorial.md).'
    expect(messageSteps(body)?.paths).toEqual(['/srv/app/a.ts', 'docs/tutorial.md'])
  })

  it('takes no path from a code span that is a command, a bare name, a ~ path, a parent path or a URL', () => {
    const body = 'Run `pnpm build` then open `README.md`, `~/docs/a.md`, `../docs/a.md`, `docs/a.md/..` and `https://x.test/docs/a.md` for context.'
    expect(messageSteps(body)?.paths ?? []).toEqual([])
  })

  it('takes no path from a directory with no file extension', () => {
    expect(messageSteps('Look in `docs/architecture` for it.')).toBeNull()
  })

  it('drops a line that holds only a repo-relative code span (docketship#186 keeps holding)', () => {
    expect(messageSteps('Files:\n- `docs/tutorial.md`\n- [t](docs/other.md)')).toBeNull()
  })
})

describe('repoPathHref (docketship#233)', () => {
  it('links a bundled hub doc of the docketship repo to the hub docs page', () => {
    expect(repoPathHref('docketship/docketship', 'docs/tutorial.md')).toBe('/docs/tutorial')
    expect(repoPathHref(' Docketship/Docketship ', 'docs/architecture/README.md')).toBe('/docs/architecture/README')
  })

  it('links an unbundled doc of the docketship repo, and every doc of another repo, to GitHub', () => {
    expect(repoPathHref('docketship/docketship', 'docs/testing/guide.md')).toBe('https://github.com/docketship/docketship/blob/HEAD/docs/testing/guide.md')
    expect(repoPathHref('acme/app', 'docs/tutorial.md')).toBe('https://github.com/acme/app/blob/HEAD/docs/tutorial.md')
    expect(repoPathHref('acme/app', 'src/a.ts')).toBe('https://github.com/acme/app/blob/HEAD/src/a.ts')
  })

  it('returns null for an absolute or home path, and for a repo that is not owner/name', () => {
    expect(repoPathHref('acme/app', '/srv/app/a.ts')).toBeNull()
    expect(repoPathHref('acme/app', '~/a.ts')).toBeNull()
    expect(repoPathHref('', 'docs/a.md')).toBeNull()
    expect(repoPathHref('acme', 'docs/a.md')).toBeNull()
  })
})

// REGEX-241 follow-up: the done-check comment the hub writes opens its log fence indented under a list item and leaves the log lines at column 0.
// A CommonMark parser ends that fence at the first column-0 line and reads the log as prose; on 553 real docketship issue bodies and comments, an AST version of this reader
// returned scratch paths from 32 such logs where this reader returns null. The string reader stays until a fence rule that accepts this shape replaces it.
describe('messageSteps reads a log fence whose lines sit left of its opening (hub done-check comment)', () => {
  const comment = [
    'docketship done-check at `abc1234` (Node 24): 1 passed, 0 failed, 0 unrunnable of 1',
    '',
    '- [x] **pass**',
    '  cmd: `pnpm lint` passes.',
    '',
    '  ```',
    '[abc1234] (8 earlier lines cut)',
    '  [abc1234]  ✓ tests/unit/a.test.ts',
    '  [abc1234]    ✓ writes /private/var/folders/xx/T/picker-root-AbCd/wt ok',
    '  ```',
  ].join('\n')

  it('finds no command, path or link in the log', () => {
    expect(messageSteps(comment)).toBeNull()
  })
})
