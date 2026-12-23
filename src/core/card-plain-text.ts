// docketship#212: a needs-you card as plain text, wrapped at 76 columns. It follows `src/page/v2/needs-v2.tsx` region by region (header, headline, What it changes, Claude's recommendation, Risk, After this,
// the thread's question, Why it's yours, the Run or Steps block, then the buttons), so a golden file reads as the card a phone reader sees. Pure: the hub's card check attaches the text to a failing card.
import { isPick, withoutRunOption } from './brief-options.js'
import { cardQuestions, cardRecommendation, choicesPicked, type CardRec } from './card-contract.js'
import { afterRepeats, repeatsWords, CI_WORDS, doThisCaption, headlineOf, keyNumber, OP_LABEL, offeredVerbs, rowButtons, sameSentence, sentencesOf, shortRef, shortSha, stripLinks, capital, firstSentence, HEADLINE_MAX, withSubject } from './card-headline.js'
import { secondPersonDecision } from './card-lint.js'
import { DONE_LABEL, SEND_VIA_T3_LABEL } from './decision.js'
import { lessonExplainText } from './lesson-explain.js'
import { repoPathHref } from './message-steps.js'
import { ACTION_OPS, type ActionOp, type Decision } from './model.js'
import { bindOption } from './option-binding.js'
import type { PageRow } from './page-rows-types.js'
import { isSecretOwnerInput } from './owner-inputs.js'

/** The row fields the card reads. */
export type CardTextRow = Pick<PageRow, 'key' | 'kind' | 'repo' | 'number' | 'title' | 'url' | 'threadUrl' | 'state' | 'presentation'>

const WIDTH = 76
const PICK = "CLAUDE'S PICK"

const isOp = (op: string): op is ActionOp => (ACTION_OPS as readonly string[]).includes(op)
const textOpOf = (rowOps: readonly string[]): ActionOp | null => (['answer-with-text', 'reply', 'thread-on-this'] as const).find((op) => rowOps.includes(op)) ?? null
const placeholderFor = (d: Decision, textOp: ActionOp): string => (d.task !== undefined ? 'Or tell the thread what happened' : textOp === 'answer-with-text' ? 'Or answer in your own words' : textOp === 'thread-on-this' ? 'Or tell a new thread what to do' : 'Reply to the thread')
const pickFirst = <T,>(items: readonly T[], isPicked: (item: T) => boolean): T[] => [...items.filter(isPicked), ...items.filter((item) => !isPicked(item))]
const calm = (text: string): string => text.replace(/<\/?code>/g, '`').replace(/\s+/g, ' ').trim()

/** The text wrapped at `width` columns on word breaks; `first` prefixes the first line and `indent` the rest. A word longer than the line keeps its own line. */
function wrap(text: string, width: number, indent = '', first = indent): string[] {
  const words = calm(text).split(' ').filter((w) => w !== '')
  const out: string[] = []
  let line = first
  let fresh = true
  for (const word of words) {
    if (!fresh && line.length + 1 + word.length > width) {
      out.push(line)
      line = indent
      fresh = true
    }
    line += fresh ? word : ` ${word}`
    fresh = false
  }
  if (!fresh) out.push(line)
  return out
}

/** A block of commands: each line kept as written under a 4-space indent. A line longer than `width` breaks at a space, its rest indented two more spaces; a word longer than the line breaks at the line's end. */
function codeLines(text: string, width: number): string[] {
  return text.split('\n').flatMap((line) => {
    const trimmed = line.replace(/\s+$/, '')
    if (trimmed === '') return []
    const lead = /^\s*/.exec(trimmed)?.[0] ?? ''
    const out: string[] = []
    let rest = trimmed
    let prefix = '    '
    while (prefix.length + rest.length > width) {
      const room = width - prefix.length
      const at = rest.lastIndexOf(' ', room)
      const cut = at > lead.length ? at : room
      out.push(`${prefix}${rest.slice(0, cut).replace(/\s+$/, '')}`)
      rest = rest.slice(cut).replace(/^ +/, '')
      prefix = `      ${lead}`
    }
    out.push(`${prefix}${rest}`)
    return out
  })
}

/** The card's words as the reader sees them: one block of lines per region, blank lines between regions. */
class Page {
  private readonly regions: string[][] = []
  constructor(readonly width: number) {}
  region(lines: readonly string[]): void {
    if (lines.length > 0) this.regions.push([...lines])
  }
  caption(title: string, body: readonly string[]): void {
    if (body.length > 0) this.region([title, ...body])
  }
  prose(title: string, text: string): void {
    this.caption(title, wrap(text, this.width, '  '))
  }
  render(): string {
    return `${this.regions.map((r) => r.join('\n')).join('\n\n')}\n`
  }
}

/**
 * The card of `row` as plain text. `ownerNames` writes those names as "you", as the page does; `width` (default 76) is the line length.
 * A row whose presentation holds no decision prints its label as the question and offers no buttons.
 */
export function renderNeedsCardText(row: CardTextRow, opts?: { ownerNames?: readonly string[]; width?: number }): string {
  const width = opts?.width ?? WIDTH
  const page = new Page(width)
  const raw = row.presentation.decision
  const rowOps = (row.presentation.actions ?? []).map((a) => a.op).filter(isOp)
  const num = keyNumber(row.key)
  if (raw === undefined) {
    page.region([`${row.kind.toUpperCase()}${num === null ? '' : ` #${num}`} · ${row.repo}`])
    page.region(wrap(withSubject(capital((row.presentation.label ?? row.title).trim()), row), width))
    return page.render()
  }
  const d = opts?.ownerNames === undefined ? secondPersonDecision(raw) : secondPersonDecision(raw, opts.ownerNames)
  const approved = d.approved
  const lesson = d.lesson
  const textOp = textOpOf(rowOps)
  const hasRun = d.run !== undefined || d.ownerRun !== undefined
  // docketship#279: a task card with a how-to (an owner run) draws like any card with a Run block; one with no how-to keeps the bare Done button.
  const taskOnly = d.task !== undefined && !hasRun
  const questions = taskOnly ? [] : cardQuestions(d)
  const rec: CardRec | null = cardRecommendation(d)
  const instead = hasRun ? (questions.length === 1 ? withoutRunOption(questions) : questions) : []
  const runIsPick = hasRun && instead !== questions
  const offered = offeredVerbs(rowOps, d.options)
  const { hasChoices, rest } = d.task !== undefined ? { hasChoices: false, rest: d.options.filter((o) => o.label !== DONE_LABEL && (o.op !== 'reply' || o.label === SEND_VIA_T3_LABEL)) } : rowButtons(d, questions, textOp)
  const rawHeadline = d.task !== undefined ? `Do: ${headlineOf(d.task.step)}` : approved !== undefined || lesson !== undefined || d.ownerRun?.gate?.open === true ? d.question : headlineOf(d.question, d.brief?.what)
  const headline = withSubject(rawHeadline, row)
  const brief = d.brief
  const whatLead = brief === undefined ? '' : capital(firstSentence(stripLinks(brief.what)))
  const whatRest = brief === undefined ? '' : rawHeadline === whatLead ? brief.what.trim().slice(firstSentence(brief.what).length).trim() : brief.what.trim()
  const why = brief === undefined ? [] : sentencesOf(brief.why.replace(/^Owner-only:\s*[\w-]+\.\s+/i, ''))
  const facts = d.facts
  // docketship#235: a start that failed has no thread to ask anything, so its card prints no THE THREAD’S QUESTION.
  const failedStart = row.state.kind === 'busy' && row.state.work.kind === 'failed' && /^The start failed\b/.test(d.question)
  const noThread = failedStart || (row.threadUrl == null && row.state.kind === 'idle' && d.threadAsk === undefined)
  const askShown = !noThread && approved === undefined && lesson === undefined && (brief !== undefined ? d.question.length > HEADLINE_MAX : !sameSentence(stripLinks(d.question), headlineOf(d.question))) && !sameSentence(d.question, row.title)
  const pickOp = rec === null || choicesPicked(questions, rec) ? null : (rest.find((o) => o.op === d.pick) ?? rest.find((o) => isPick(o.label, rec.lead)))?.op ?? null
  const recShown = lesson === undefined && rec !== null
  // docketship#274: a task or an approved card prints no question choices, so its recommendation has no option to name.
  const recNamed = d.task !== undefined || approved !== undefined || choicesPicked(questions, rec) || pickOp !== null || runIsPick

  // Header and headline.
  const kind = (approved?.head ?? lesson?.id ?? row.kind).toUpperCase()
  page.region([`${kind}${num === null || kind.includes('#') ? '' : ` #${num}`} · ${row.repo}${d.tag === undefined ? '' : ` · ${d.tag.toUpperCase()}`}`])
  page.region(wrap(headline, width))
  if (taskOnly) page.region(wrap('Press “Done, continue the thread” after you have done this step yourself. The thread is told it is done and carries on.', width))
  // A title that What it changes restates is printed once, under WHAT IT CHANGES. A card with a Run block keeps it: the title names the thread its output goes to (audit V9).
  const changes = d.changes ?? (whatRest === '' ? undefined : whatRest)
  if (row.title.trim() !== '' && !d.question.includes(row.title) && !(!hasRun && changes !== undefined && repeatsWords(changes, row.title))) page.prose('TITLE', row.title)

  // The PR's own facts.
  if (facts !== undefined) {
    const parts = [`CI ${(CI_WORDS[facts.ci.state] ?? facts.ci.state).toUpperCase()} ${shortSha(facts.ci.sha)}`, `${facts.size.files}${facts.size.truncated ? '+' : ''} file${facts.size.files === 1 ? '' : 's'}${facts.size.added === null || facts.size.removed === null ? '' : ` +${facts.size.added} -${facts.size.removed}`}`]
    if (facts.checks !== undefined) parts.push(`CHECKS ${facts.checks.passing} pass${facts.checks.failing === 0 ? '' : `, ${facts.checks.failing} fail`}${facts.checks.pending === 0 ? '' : `, ${facts.checks.pending} pending`}`)
    if (facts.closes.length > 0) parts.push(`CLOSES ${facts.closes.map(shortRef).join(' ')}`)
    page.region([...(facts.summary === undefined ? [] : wrap(facts.summary, width)), ...wrap(parts.join(' · '), width)])
  }

  // What it changes, Claude's recommendation, Risk, After this.
  if (changes !== undefined) page.prose('WHAT IT CHANGES', changes)
  if (recShown) {
    const label = rec.drafted !== undefined ? `Claude recommends (${rec.drafted}):` : questions.length > 0 && !recNamed ? 'Claude’s recommendation names no option:' : 'Claude recommends:'
    page.region(wrap(`${label} ${rec.lead}${rec.rest !== '' && !/[.?!:]$/.test(rec.lead) ? '.' : ''}${rec.rest === '' ? '' : ` ${rec.rest}`}`, width))
  }
  if (d.risk !== undefined) page.prose('RISK', `${d.risk.level} · ${d.risk.reversible ? 'reversible' : 'not reversible'}  ${d.risk.reason}`)
  // After this that restates an option's outcome or the recommendation is not printed again.
  if (d.after !== undefined && !afterRepeats(d.after, [...d.options, ...questions.flatMap((q) => q.choices)], rec === null ? '' : `${rec.lead} ${rec.rest}`)) page.prose('AFTER THIS', d.after)
  if (askShown) page.prose('THE THREAD’S QUESTION', stripLinks(d.question))

  // Why it's yours.
  const whyLines: string[] = []
  if (d.why !== '') whyLines.push(...wrap(d.why, width, '  '))
  for (const t of why) whyLines.push(...wrap(t, width, '    ', '  - '))
  if (approved !== undefined) {
    if (approved.chips.length > 0) whyLines.push(...wrap(approved.chips.map((c) => c.text).join(' · '), width, '  '))
    approved.steps.forEach((s, i) => whyLines.push(...wrap(s, width, '     ', `  ${i + 1}. `)))
  }
  if (d.noBrief !== undefined) whyLines.push(...wrap(d.noBrief, width, '  '))
  for (const h of facts?.holds ?? []) whyLines.push(...wrap(`${h.rule}: ${h.reason}`, width, '    ', '  - '))
  if ((facts?.releases?.length ?? 0) > 0) {
    whyLines.push(`  PUBLISHES ${facts!.releases!.length} CHANGE${facts!.releases!.length === 1 ? '' : 'S'}`)
    for (const r of facts!.releases!) whyLines.push(...wrap(r, width, '    ', '  - '))
  }
  page.caption('WHY IT’S YOURS', whyLines)
  // The page folds its evidence and held paths shut; the line names each fold and its size.
  const evidence = brief === undefined ? [] : sentencesOf(brief.evidence)
  const points = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 'S'}`
  page.region([...(evidence.length === 0 ? [] : [`▸ EVIDENCE · ${points(evidence.length, 'POINT')}`]), ...(facts === undefined || facts.heldFiles.length === 0 ? [] : [`▸ HELD PATHS · ${points(facts.heldFiles.length, 'FILE')}`])])

  // The lesson's own facts.
  if (lesson !== undefined) {
    page.region([
      ...wrap(`repo ${lesson.repo} · paths ${lesson.paths.length === 0 ? 'any' : lesson.paths.join(', ')} · first seen ${lesson.firstSeen.on} from ${lesson.firstSeen.from}`, width),
      `${lesson.helped} HELPED · ${lesson.harmed} HARMED · ${lesson.stories} STORIES`,
      ...wrap(`The rule: ${lesson.text}`, width),
      ...wrap(lessonExplainText(lesson), width),
      ...wrap(lesson.stalePr !== undefined ? `Rule PR #${lesson.stalePr.number} has been open for 14 days. Promote keeps it for 14 more; Retire closes it.` : `The rule PR adds ${lesson.rulePath}. Briefs stop carrying ${lesson.id} once it merges.`, width),
    ])
  }

  // Owner inputs, Run and Steps blocks, the thread's last message.
  if (d.inputs !== undefined && d.inputs.length > 0) {
    const lines: string[] = []
    for (const input of d.inputs) {
      lines.push(...wrap(input.text, width, '    ', '  - '))
      if (isSecretOwnerInput(input.text)) lines.push(...wrap('This one is a secret. Supply it through the secret card; it never goes in an answer box.', width, '    '))
      else if (input.command !== undefined) lines.push(...codeLines(input.command, width), '    [ Send the output ]')
      else lines.push('    [ Your answer ]')
    }
    page.caption(d.inputs.length === 1 ? 'THE INPUT WAITING ON YOU' : 'INPUTS WAITING ON YOU', lines)
  }
  if (d.run !== undefined) {
    const { step, gate, block } = d.run
    const where = `Run on ${step.where.machine}, in ${step.where.repo} at ${step.where.ref}${step.where.dir === '.' ? '' : `, in ${step.where.dir}`}${step.where.awsProfile === undefined ? '' : `, as AWS profile ${step.where.awsProfile}`}`
    page.region([`RUN THIS${runIsPick ? `  ${PICK}` : ''}`, ...wrap(gate.label, width, '  '), ...wrap(where, width, '  '), ...codeLines(block, width), ...wrap(`Changes: ${step.changes}`, width, '  '), '  [ Send output ]'])
  }
  if (d.ownerRun !== undefined) {
    const run = d.ownerRun
    const secret = run.pasteBack !== null && isSecretOwnerInput(run.pasteBack)
    const head = run.steps !== undefined ? `STEPS${runIsPick ? `  ${PICK}` : ''}` : `RUN THIS${runIsPick ? `  ${PICK}` : ''}`
    const lines: string[] = [head]
    if (run.gate !== undefined) lines.push(...wrap(run.gate.text, width, '  '))
    else if (run.when !== null) lines.push(...wrap(`When: ${run.when}`, width, '  '))
    if (run.where !== null) lines.push(...wrap(`Where: ${run.where}`, width, '  '))
    if (run.steps !== undefined) run.steps.forEach((s, i) => lines.push(...wrap(s, width, '     ', `  ${i + 1}. `)))
    // docketship#279: numbered steps and a command block draw together, the steps first.
    if (run.steps === undefined || run.commands.length > 0) lines.push(...codeLines(run.commands.join('\n'), width))
    if (run.changes !== null) lines.push(...wrap(`Changes: ${run.changes}`, width, '  '))
    if (secret) lines.push(...wrap(`The thread needs: ${run.pasteBack!.replace(/\.+$/, '')}. That value is a secret. Press I did this, and the thread asks for it in a secret card.`, width, '  '))
    else if (run.pasteBack !== null) lines.push(...wrap(`Paste back: ${run.pasteBack}`, width, '  '))
    lines.push(run.steps !== undefined ? (run.pasteBack !== null && !secret ? '  [ Send result ]' : '  [ I did this ]') : '  [ Send output ]')
    page.region(lines)
  }
  if (d.lastMessage !== undefined) {
    const m = d.lastMessage
    page.region(['FROM THE THREAD’S LAST MESSAGE', ...m.commands.flatMap((c) => [...codeLines(c, width), '']).slice(0, -1), ...m.paths.flatMap((p) => { const href = repoPathHref(row.repo, p); return href === null ? [`  ${p}`] : wrap(`${p} (${href})`, width, '    ', '  ') }), ...m.links.map((l) => `  ${l}`)])
  }

  // The buttons.
  const buttons: string[] = []
  const button = (label: string, tags: readonly string[], outcome: string | undefined, held?: string): void => {
    buttons.push(...wrap([`[ ${label} ]`, ...tags].join('  '), width, '      ', '  '))
    if (outcome !== undefined && outcome.trim() !== '') buttons.push(...wrap(outcome, width, '    '))
    if (held !== undefined) buttons.push(...wrap(`Not available: ${held}`, width, '    '))
  }
  // docketship#272: a group of two or more choices is one radio group and one confirm button naming the selected action, as the page draws it. `( )` is an unselected radio and `(•)` the selected one.
  const radioGroup = (items: Array<{ label: string; tags: readonly string[]; outcome: string | undefined; held: string | undefined; pick: boolean; confirm: string }>): void => {
    const selected = items.find((i) => i.pick && i.held === undefined)
    for (const i of items) {
      buttons.push(...wrap(`${i === selected ? '(•)' : '( )'} ${[i.label, ...i.tags].join('  ')}`, width, '      ', '  '))
      if (i.outcome !== undefined && i.outcome.trim() !== '') buttons.push(...wrap(i.outcome, width, '    '))
      if (i.held !== undefined) buttons.push(...wrap(`Not available: ${i.held}`, width, '    '))
    }
    buttons.push(`  [ ${selected?.confirm ?? 'Send answer'} ]`)
  }
  const list = (qs: typeof questions, afterRun: boolean): void => {
    qs.forEach((q, qi) => {
      const marked = q.choices.some((c) => c.recommended === true)
      const single = qs.length === 1 && q.multi !== true
      const isCardPick = (o: (typeof q.choices)[number]): boolean => (marked ? o.recommended === true : single && !afterRun && rec !== null && isPick(o.label, rec.lead))
      if (!single) buttons.push(...wrap(`${qi + 1}  ${q.question ?? q.header ?? ''}${q.multi === true ? '  (pick any)' : ''}`, width, '     ', '  '))
      const ordered = single ? pickFirst(q.choices, isCardPick) : q.choices
      if (single && textOp !== null && ordered.length > 1) {
        radioGroup(ordered.map((o) => {
          const bound = bindOption(o, offered)
          return { label: o.label, tags: [...(isCardPick(o) ? [PICK] : []), ...(bound.kind === 'verb' ? [`(${bound.op})`] : [])], outcome: rec !== null && rec.rest !== '' && isCardPick(o) && sameSentence(o.outcome, rec.rest) ? '' : o.outcome, held: bound.kind === 'verb' ? bound.disabled : undefined, pick: isCardPick(o), confirm: bound.kind === 'verb' ? OP_LABEL[bound.op] ?? o.label : 'Send answer' }
        }))
        return
      }
      for (const o of ordered) {
        const bound = bindOption(o, offered)
        button(o.label, [...(isCardPick(o) ? [PICK] : []), ...(bound.kind === 'verb' ? [`(${bound.op})`] : [])], o.outcome, bound.kind === 'verb' ? bound.disabled : undefined)
      }
    })
  }
  if (taskOnly) {
    button(d.options.find((o) => o.label === DONE_LABEL)?.label ?? 'I did this', [], undefined)
    for (const o of rest.filter((x) => x.op !== 'settle')) button(o.label, [], o.outcome, o.disabled)
  } else if (d.task !== undefined) {
    // docketship#279: a task card with a how-to draws its completion button on the STEPS / RUN THIS block above and keeps Settle under OR ACT NOW.
  } else if (approved !== undefined) {
    const outcomeOf = (o: (typeof approved.options)[number]): string | undefined => (o.op === undefined ? undefined : d.options.find((x) => x.op === o.op)?.outcome)
    if (approved.options.length > 1) radioGroup(approved.options.map((o, i) => { const op = o.op !== undefined && isOp(o.op) && rowOps.includes(o.op) ? o.op : null; return { label: o.label, tags: i === 0 ? [PICK] : [], outcome: outcomeOf(o), held: op !== null || textOp !== null ? undefined : 'This card takes no reply', pick: i === 0, confirm: op !== null ? o.label : 'Send answer' } }))
    else approved.options.forEach((o, i) => button(o.label, i === 0 ? [PICK] : [], outcomeOf(o)))
  } else if (lesson !== undefined) {
    for (const a of row.presentation.actions ?? []) button(OP_LABEL[a.op] ?? a.op, [], undefined)
  } else {
    if (!hasRun && questions.length > 0) list(questions, false)
    if (instead.length > 0) {
      buttons.push('  OR, INSTEAD')
      list(instead, runIsPick)
    }
    if (!hasChoices && !hasRun && rest.length > 0) {
      // docketship#272: each accept-item is a sign-off of its own and keeps its Accept button; the other options are one radio group.
      for (const o of rest.filter((x) => x.op === 'accept-item')) button(o.label, [], o.outcome, o.disabled)
      const others = pickFirst(rest.filter((x) => x.op !== 'accept-item'), (x) => pickOp === x.op)
      if (others.length > 1) radioGroup(others.map((o) => ({ label: o.label, tags: pickOp === o.op ? [PICK] : [], outcome: o.outcome, held: o.disabled, pick: pickOp === o.op, confirm: o.label })))
      else for (const o of others) button(o.label, pickOp === o.op ? [PICK] : [], o.outcome, o.disabled)
    }
  }
  if (textOp !== null) buttons.push(...wrap(`[ Reply box ]  ${placeholderFor(d, textOp)}`, width, '      ', '  '))
  page.caption(`DO THIS · ${doThisCaption({ d, questions, instead, hasRun, hasChoices, rest, textOp })}`, buttons)

  // The story's own regions: what it does, then its shut folds.
  if (d.story !== undefined && d.story.outcome !== '') page.prose('WHAT IT DOES', d.story.outcome)
  const progressed = d.progress !== undefined && d.progress.doneWhen.length > 0
  const doneItems = progressed ? d.progress!.doneWhen : d.story?.doneWhen ?? []
  const linkedPrs = d.progress?.prs ?? []
  page.region([
    ...(doneItems.length === 0 ? [] : [`▸ DONE WHEN · ${progressed ? `${doneItems.filter((line) => 'met' in line && line.met === true).length} OF ${doneItems.length} MET` : points(doneItems.length, 'ITEM')}`]),
    ...(linkedPrs.length === 0 ? [] : [`▸ LINKED PRS · ${linkedPrs.length}`]),
    ...(d.threadQuestion === undefined ? [] : ['▸ THE THREAD’S WORDS']),
    ...(d.history === undefined || d.history.length === 0 ? [] : [`▸ HISTORY · ${d.history.length}`]),
  ])

  // Buttons that act on the card as a whole.
  const act: string[] = []
  if (hasChoices || d.task !== undefined || hasRun) for (const o of (taskOnly ? rest.filter((x) => x.op === 'settle') : rest)) act.push(`[ ${o.label} ]`)
  if (rowOps.includes('discuss')) act.push('[ Discuss in T3 ]')
  if (row.url !== '') act.push(row.kind === 'pr' ? '[ Open PR ]' : '[ Open issue ]')
  page.caption('OR ACT NOW', act.length === 0 ? [] : wrap(act.join('  '), width, '  '))
  return page.render()
}
