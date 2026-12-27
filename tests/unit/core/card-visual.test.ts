import { describe, expect, it } from 'vitest'
import { cardVisualProblems, type CardDom, type CardElement } from '../../../src/core/card-visual.js'

// reqts/needs-card-visual-audit.md, rubric V1 to V4, V6, V8 and V10 on a card's rendered DOM record.

const el = (over: Partial<CardElement> & Pick<CardElement, 'text' | 'role'>): CardElement => ({
  box: { x: 16, y: 0, w: 300, h: 20 }, fontSize: 13, fontWeight: 400, color: 'rgb(0, 0, 0)', ...over,
})
const at = (y: number, x = 16, w = 300): CardElement['box'] => ({ x, y, w, h: 20 })

/** A card that passes every check: headline first and large, headers above bodies, a recommendation, the recommended button first, an absolute `cd`, nothing past 390 px. */
const clean = (): CardDom => ({
  viewport: { w: 390 },
  elements: [
    el({ role: 'headline', text: 'Merge the retry PR for Dana Okafor?', box: at(0), fontSize: 18, fontWeight: 600 }),
    el({ role: 'header', text: 'WHAT IT CHANGES', box: at(40), fontSize: 11 }),
    el({ role: 'body', text: 'Adds a backoff to failed webhook deliveries, three attempts.', box: at(60) }),
    el({ role: 'header', text: 'WHY IT IS YOURS', box: at(100), fontSize: 11 }),
    el({ role: 'body', text: 'The repo holds infra paths for you to look at first.', box: at(120) }),
    el({ role: 'recommendation', text: 'Merge. CI is green at the head commit.', box: at(160) }),
    el({ role: 'run-block', text: 'cd ~/work/widgets\npnpm test', box: at(200) }),
    el({ role: 'button', text: 'Merge', box: at(260, 16, 100), recommended: true }),
    el({ role: 'button', text: 'Close PR', box: at(260, 130, 100) }),
  ],
})

const ids = (dom: CardDom): string[] => cardVisualProblems(dom).map((p) => p.id)
const withEl = (dom: CardDom, text: string, over: Partial<CardElement>): CardDom => ({ ...dom, elements: dom.elements.map((e) => (e.text === text ? { ...e, ...over } : e)) })

describe('cardVisualProblems', () => {
  it('passes a clean card on every check', () => {
    expect(cardVisualProblems(clean())).toEqual([])
  })

  it('V1 fails when the buttons sit above the recommendation', () => {
    const dom = withEl(clean(), 'Merge. CI is green at the head commit.', { box: at(400) })
    const problems = cardVisualProblems(dom)
    expect(problems.map((p) => p.id)).toEqual(['V1'])
    expect(problems[0]!.detail).toContain('Merge. CI is green')
  })

  it('V1 fails when the headline is not first', () => {
    const dom = withEl(clean(), 'Merge the retry PR for Dana Okafor?', { box: at(300) })
    expect(ids(dom)).toContain('V1')
  })

  it('V1 reads a two-column row by x when the y values are close', () => {
    const dom = withEl(withEl(clean(), 'Merge. CI is green at the head commit.', { box: at(260, 16, 100) }), 'Merge', { box: at(262, 130, 100) })
    expect(ids(dom)).not.toContain('V1')
  })

  it('V1 lets a right-hand column of buttons start above the headline', () => {
    const dom = clean()
    const columns = dom.elements.map((e) => (e.role === 'button' ? { ...e, box: { ...e.box, x: 700, y: 10 + (e.recommended === true ? 0 : 40) } } : e))
    expect(cardVisualProblems({ viewport: { w: 1280 }, elements: columns })).toEqual([])
  })

  it('V2 fails a body block with no header above it', () => {
    const dom = clean()
    const body = el({ role: 'body', text: 'A block that follows nothing and has no label above it.', box: at(5) })
    expect(ids({ ...dom, elements: [dom.elements[0]!, body, ...dom.elements.slice(1)] })).toContain('V2')
  })

  it('V3 fails two elements that share 60 percent of their words', () => {
    const dom = withEl(clean(), 'Merge. CI is green at the head commit.', { text: 'Adds a backoff to failed webhook deliveries, three attempts today.' })
    const problems = cardVisualProblems(dom)
    expect(problems.map((p) => p.id)).toEqual(['V3'])
    expect(problems[0]!.detail).toContain('backoff')
  })

  it('V3 ignores short elements', () => {
    const dom = clean()
    const twin = el({ role: 'other', text: 'Merge the PR', box: at(300) })
    expect(ids({ ...dom, elements: [...dom.elements, twin, { ...twin, box: at(320) }] })).not.toContain('V3')
  })

  // Forks page rec-vs-pick (2026-12-27): the box names the action under the question and the picked option keeps its label by the button.
  const recCard = (pick: string): CardDom => {
    const rest = clean().elements.filter((e) => e.role !== 'recommendation' && e.role !== 'button')
    return { ...clean(), elements: [...rest,
      el({ role: 'recommendation', text: 'Claude recommends: Close the story as done by the merged PR. Every item the dry run could run passed at that commit.', box: at(160) }),
      el({ role: 'button', text: pick, box: at(260), recommended: true }),
      el({ role: 'button', text: 'Leave the story open', box: at(300) }),
    ] }
  }

  it('V3 passes a recommendation box whose lead is the picked option label', () => {
    expect(ids(recCard("Close the story as done by the merged PR\nCLAUDE'S PICK"))).not.toContain('V3')
  })

  it('V3 still fails a picked option whose outcome restates the recommendation reason', () => {
    expect(ids(recCard("Close the story as done by the merged PR\nCLAUDE'S PICK\nEvery item the dry run could run passed at that commit, so it closes."))).toContain('V3')
  })

  it('V3 still fails an unpicked option that repeats the recommendation lead', () => {
    const dom = recCard("Leave it\nCLAUDE'S PICK")
    const copy = el({ role: 'button', text: 'Close the story as done by the merged PR now', box: at(340) })
    expect(ids({ ...dom, elements: [...dom.elements, copy] })).toContain('V3')
  })

  it('V4 fails a headline styled like the body', () => {
    const dom = withEl(clean(), 'Merge the retry PR for Dana Okafor?', { fontSize: 13, fontWeight: 400 })
    expect(ids(dom)).toEqual(['V4'])
  })

  it('V4 passes a bold headline at body size', () => {
    const dom = withEl(clean(), 'Merge the retry PR for Dana Okafor?', { fontSize: 13, fontWeight: 600 })
    expect(ids(dom)).toEqual([])
  })

  it('V6 fails a card with no recommendation', () => {
    const dom = clean()
    expect(ids({ ...dom, elements: dom.elements.filter((e) => e.role !== 'recommendation') })).toEqual(['V6'])
  })

  it('V6 fails when the first button is not the recommended one', () => {
    const dom = clean()
    const swapped = dom.elements.map((e) => (e.role === 'button' ? { ...e, recommended: e.text === 'Close PR' } : e))
    const problems = cardVisualProblems({ ...dom, elements: swapped })
    expect(problems.map((p) => p.id)).toEqual(['V6'])
    expect(problems[0]!.detail).toContain('Merge')
  })

  it('V6 skips act buttons (Settle thread, Discuss in T3) when it finds the first choice', () => {
    const dom = clean()
    const settle = el({ role: 'button', text: 'Settle thread', box: at(230, 16, 100), act: true })
    const elements = [...dom.elements.slice(0, -2), settle, ...dom.elements.slice(-2)]
    expect(ids({ ...dom, elements })).toEqual([])
  })

  it('V6 passes a card whose only buttons are act buttons, when it has a recommendation', () => {
    const dom = clean()
    const elements = dom.elements.map((e) => (e.role === 'button' ? { ...e, recommended: false, act: true } : e))
    expect(ids({ ...dom, elements })).toEqual([])
  })

  it.each([
    ['a relative cd', 'cd infra/platform\npulumi up', 'cd infra/platform'],
    ['cd -', 'cd -\npulumi up', 'cd -'],
    ['no cd', 'pulumi up --stack prod', 'pulumi up'],
    ['a repo tool with no cd', 'pnpm vitest run tests/spend', 'pnpm vitest'],
    ['gh with no --repo', 'gh pr view 12', 'gh pr view'],
    ['a relative path argument', 'cat config/app.yml', 'cat config'],
    ['a repo tool after a cwd-free line', 'nano ~/.config/widgets/env\npnpm test', 'pnpm test'],
  ])('V8 fails %s', (_name, text, line) => {
    const dom = withEl(clean(), 'cd ~/work/widgets\npnpm test', { text })
    const problems = cardVisualProblems(dom)
    expect(problems.map((p) => p.id)).toEqual(['V8'])
    expect(problems[0]!.detail).toContain(line)
  })

  it.each([
    ['an absolute cd', 'cd /srv/widgets\nls'],
    ['cd ~/', 'cd ~/widgets\nls'],
    ['cd "$HOME/', 'cd "$HOME/widgets"\nls'],
    ['a comment, then an absolute cd', '# apply\ncd /srv/widgets\nls'],
    ['the clone block', "bash -uo pipefail <<'EOF'\nls\nEOF"],
    ['the subshell block', '(\n  set -uo pipefail\n  git clone x\n)'],
    ['an editor on a home path', 'nano ~/.config/spend-master/env'],
    ['a system tool on an absolute path', 'tmutil listlocalsnapshots /System/Volumes/Data'],
    ['gh auth', 'gh auth status'],
    ['gh with --repo', 'gh secret set DEPLOY_TOKEN --repo acme/widgets'],
    ['a global CLI', 'docketship doctor'],
    ['aws with a placeholder and a bucket URL', 'aws s3 sync <local-projects-path> s3://bucket/projects'],
  ])('V8 passes %s', (_name, text) => {
    expect(ids(withEl(clean(), 'cd ~/work/widgets\npnpm test', { text }))).toEqual([])
  })

  it('V10 fails an element that extends past the viewport', () => {
    const dom = withEl(clean(), 'Close PR', { box: at(260, 330, 100) })
    const problems = cardVisualProblems(dom)
    expect(problems.map((p) => p.id)).toEqual(['V10'])
    expect(problems[0]!.detail).toContain('Close PR')
  })

  it('V10 fails two runs of text drawn on top of each other', () => {
    const ink = [
      { text: 'DO THIS', box: { x: 16, y: 880, w: 60, h: 14 } },
      { text: 'docketship 0.1.6', box: { x: 50, y: 878, w: 140, h: 16 } },
    ]
    const problems = cardVisualProblems({ ...clean(), ink })
    expect(problems.map((p) => p.id)).toEqual(['V10'])
    expect(problems[0]!.detail).toContain('DO THIS')
    expect(problems[0]!.detail).toContain('docketship 0.1.6')
  })

  it('V10 passes text runs that touch by a line-height sliver', () => {
    const ink = [
      { text: 'first line', box: { x: 16, y: 100, w: 200, h: 18 } },
      { text: 'second line', box: { x: 16, y: 116, w: 200, h: 18 } },
    ]
    expect(ids({ ...clean(), ink })).toEqual([])
  })
})
