// REGEX-241: the string forms of the Markdown marks the parked, owner-run, owner-input and message-step readers used regexes for.
import { describe, expect, it } from 'vitest'
import { bulletBody, codeSpans, fenceOpen, headingOf, isAnswerChild, isCommentLine, isH2Titled, labelLine, linkSpans, replaceSpans, startsFence, urlSpans, wholeCodeSpan, withoutBoldAndTicks, withoutTripleFences } from '../../../src/core/md-lines.js'

describe('md-lines', () => {
  it('reads a bullet and the text behind it', () => {
    expect(bulletBody('- keep three')).toBe('keep three')
    expect(bulletBody('*   two spaces')).toBe('two spaces')
    expect(bulletBody('-x')).toBeNull()
    expect(bulletBody('  - indented')).toBeNull()
  })

  it('reads an answer child, plain or bold, only when indented', () => {
    expect(isAnswerChild('  - Answer: a')).toBe(true)
    expect(isAnswerChild('\t* **Answer** a')).toBe(true)
    expect(isAnswerChild('- Answer: a')).toBe(false)
    expect(isAnswerChild('  - Answers: a')).toBe(false)
  })

  it('reads headings and fences', () => {
    expect(headingOf('## Parked')).toEqual({ depth: 2, text: 'Parked' })
    expect(headingOf('####### seven')).toBeNull()
    expect(isH2Titled('  ##  parked  ', 'Parked')).toBe(true)
    expect(fenceOpen('  ```sh  ')).toEqual({ mark: '```', lang: 'sh' })
    expect(fenceOpen('``` two words')).toBeNull()
    expect(startsFence('~~~')).toBe(true)
    expect(startsFence('  ```', true)).toBe(true)
    expect(startsFence('  ```')).toBe(false)
    expect(isCommentLine('<!-- docketship:park id -->')).toBe(true)
    expect(isCommentLine('<!-->')).toBe(false)
  })

  it('reads a label line with a bullet, bold marks and either colon placement', () => {
    expect(labelLine('- **Paste back:** the output', ['Paste back'])).toEqual({ name: 'Paste back', rest: 'the output' })
    expect(labelLine('**When**: now', ['When'])).toEqual({ name: 'When', rest: 'now' })
    expect(labelLine('Why this: because', [], true)?.name).toBe('Why this')
    expect(labelLine('Wheel: no', ['When'])).toBeNull()
  })

  it('reads code spans, links and URLs without a regex', () => {
    expect(wholeCodeSpan('`cmd --flag`')).toBe('cmd --flag')
    expect(wholeCodeSpan('`a` and `b`')).toBeNull()
    expect(withoutBoldAndTicks('**`x`**')).toBe('x')
    expect(codeSpans('see `a/b.ts` and `c`', true).map((s) => s.text)).toEqual(['a/b.ts', 'c'])
    expect(linkSpans('[doc](docs/a.md) and [bad](a b)', true).map((s) => s.text)).toEqual(['docs/a.md'])
    expect(replaceSpans('![i](u) text', linkSpans('![i](u) text'), '_')).toBe('_ text')
    expect(urlSpans('go to https://e.com/a, then http://x.org.').map((s) => s.text)).toEqual(['https://e.com/a', 'http://x.org'])
    expect(withoutTripleFences('a ```x``` b ```open', '_')).toBe('a _ b ```open')
  })
})
