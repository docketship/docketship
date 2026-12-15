// What the Approve card tells the owner about a story: its outcome sentence and its Done-when lines, each marked build or owner.
import { describe, expect, it } from 'vitest'
import { storyAskFacts } from '../../../src/core/story-ask.js'

describe('storyAskFacts', () => {
  it('takes the first paragraph before the first ## heading as the outcome, with links and backticks stripped', () => {
    const body = 'The [picker](https://example.com/p) shows `Approve` cards that name the story.\nSecond line of the same paragraph.\n\nA later paragraph.\n\n## Done when\n- test: it renders\n'
    const facts = storyAskFacts(body)
    expect(facts?.outcome).toBe('The picker shows Approve cards that name the story. Second line of the same paragraph.')
  })

  it('cuts a long outcome at 300 characters on a word boundary', () => {
    const body = `${'word '.repeat(100)}\n\n## Done when\n- test: x\n`
    const outcome = storyAskFacts(body)?.outcome ?? ''
    expect(outcome.length).toBeLessThanOrEqual(301)
    expect(outcome.endsWith('…')).toBe(true)
    expect(outcome.slice(0, -1).endsWith('word')).toBe(true)
  })

  // docketship#233: migrated stories write the owner tag as "the owner:", in backticks or bare.
  it('reads `the owner:` and the owner: as an owner item', () => {
    const body = 'Outcome.\n\n## Done when\n- `the owner:` the tutorial takes a new user to one finished sample story\n- the owner: sign off the page\n- `test:` it renders\n'
    expect(storyAskFacts(body)?.doneWhen).toEqual([
      { tag: 'the owner', text: 'the tutorial takes a new user to one finished sample story', kind: 'owner' },
      { tag: 'the owner', text: 'sign off the page', kind: 'owner' },
      { tag: 'test', text: 'it renders', kind: 'build' },
    ])
  })

  it('reads the Done-when bullets: test, cmd and journey are build, anything else is owner', () => {
    const body = 'Outcome.\n\n## Done when\n- `test:` the card names the story\n- cmd: `pnpm typecheck` exits 0\n- `journey:` open the page\n- `Sam:` record the result\n- owner: sign off\n\n## Won\'t\n- cmd: not this\n'
    expect(storyAskFacts(body)?.doneWhen).toEqual([
      { tag: 'test', text: 'the card names the story', kind: 'build' },
      { tag: 'cmd', text: 'pnpm typecheck exits 0', kind: 'build' },
      { tag: 'journey', text: 'open the page', kind: 'build' },
      { tag: 'Sam', text: 'record the result', kind: 'owner' },
      { tag: 'owner', text: 'sign off', kind: 'owner' },
    ])
  })

  it('reads a checkbox bullet', () => {
    expect(storyAskFacts('## Done when\n- [ ] cmd: `pnpm lint` exits 0\n')?.doneWhen).toEqual([{ tag: 'cmd', text: 'pnpm lint exits 0', kind: 'build', unticked: true }])
  })

  it('returns an empty outcome when the body opens with a heading', () => {
    expect(storyAskFacts('## Done when\n- test: x\n')).toEqual({ outcome: '', doneWhen: [{ tag: 'test', text: 'x', kind: 'build' }] })
  })

  it('returns null when the body has neither an outcome paragraph nor a Done-when bullet', () => {
    expect(storyAskFacts('## Notes\nnothing here\n')).toBeNull()
    expect(storyAskFacts('')).toBeNull()
  })

  it('ends the Done-when section at a bold or setext Won\'t line (#4310)', () => {
    const tail = ['**Won\'t:**', 'Won\'t\n-----']
    for (const wont of tail) {
      expect(storyAskFacts(`## Done when\n- test: x\n\n${wont}\n- cmd: \`pnpm lint\`\n`)?.doneWhen).toEqual([{ tag: 'test', text: 'x', kind: 'build' }])
    }
  })
})
