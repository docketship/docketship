// docketship#2958 (reqts/picker-home-redesign.md, piece 3): the hub's half of the typed `docketship_ask`.
// A thread leaves a `docketship_ask` block in a message and calls AskUserQuestion; the agent reports the block as the thread's `openAsk` and the question as `openUserInput`.
// The hub checks the block (`checkAsk`). A failed check answers the pending request with `Restate: ...`; a passed check lists the ask for the picker's card. The owner's tap sends an `answer` command.
// A thread with a valid ask skips the answer pass (`answer-pass.ts` returns early on any `openAsk`).
import { BadRequest, NotFound } from '@feathersjs/errors'
import type { Params } from '@feathersjs/feathers'
import { checkAsk, restateText, type Ask } from '../../../src/core/ask.ts'
import { askSubjectOf, OWNER_ONLY_DEFAULT } from '../../../src/core/answer-pass.ts'
import { releaseAsk } from '../../../src/core/release-ready.ts'
import type { AgentLinkThread } from '@docketship/contracts'
import type { Journal } from './journal.ts'
import type { Releases } from './release.ts'
import { serviceSchemas } from './schemas.ts'
import { ownerName } from '../../../src/core/owner.ts'

/** One open ask as the picker's card reads it. */
export interface AskCard {
  threadId: string
  /** `owner/repo` of the thread's story, or an empty string for a thread bound to no story. */
  repo: string
  ask: Ask
  /** The stories the question holds up: `ask.blocks.length`. The queue sorts by it. */
  frees: number
  /** When T3 opened the pending request this ask came with. */
  askedAt: string
  /** docketship#2997: true on the card for a question with no typed block that the answer pass left to the owner. `ask` then holds the question text, no options and an empty class. */
  untyped?: true
  /** docketship#3446: true on the card of a thread the hub parked: its run was interrupted after the question waited past `parkAfterMinutes`, and the owner's answer resumes the session. */
  parked?: true
}

/** What the hub sent the thread for an answer. `delivered` is `message` when the thread's question had closed. */
export interface AskAnswered {
  threadId: string
  text: string
  delivered?: 'message'
}

interface AskAnswerInput {
  /** The label of an option the owner tapped. */
  label?: string | undefined
  /** The text the owner typed under Ask more. */
  more?: string | undefined
}

export interface AsksOptions {
  /** Every thread the agents hold. */
  threads: () => Promise<readonly AgentLinkThread[]>
  held: (threadId: string) => Promise<AgentLinkThread | undefined>
  /** The repo's owner-only list (`answer_pass.owner_only`), or undefined for the default list. */
  ownerOnly: (repo: string) => readonly string[] | undefined
  /** The story, PR or epic key a thread is bound to (`story:owner/repo#N`), or undefined. */
  subjectOf: (threadId: string) => string | undefined
  /** docketship#2997: whether the answer pass handled this thread's question (`askedAt`) and left it to James: an owner-only question, a decline, or a model or GitHub failure. False while a pass runs and for a question the pass answered. Absent: no untyped card. */
  leftToJames?: ((threadId: string, askedAt: string) => boolean) | undefined
  /** docketship#3834: whether the answer pass left this question with the owner because its thread offered no recommended option. The card then says the thread broke the brief. */
  brokeBrief?: ((threadId: string, askedAt: string) => boolean) | undefined
  /** docketship#3446: whether the thread is parked (`ParkWaiting.isParked`). Absent: no card is marked parked. */
  isParked?: ((thread: AgentLinkThread) => boolean) | undefined
  /** docketship#3834: the answer pass's `backfill`. */
  backfill?: (() => Promise<{ answered: number; remaining: number }>) | undefined
  /** Answers the thread's pending request with text (`ThreadsPort.command(threadId, 'answer', text)`). */
  reply: (threadId: string, text: string) => Promise<unknown>
  /** docketship#3453: sends text to a thread with no pending request as a user message, which starts a new run in the same session (`ThreadsPort.command(threadId, 'message', text)`). */
  message: (threadId: string, text: string) => Promise<unknown>
  journal?: Pick<Journal, 'append'> | undefined
  /** docketship#2956: the repos ready to release; each becomes a `Release` card. Absent: no release card. */
  releases?: Releases | undefined
  now: () => Date
  /** Runs after a verb changed what the picker reads. */
  onChange: () => void
  log: (message: string) => void
}

export interface Asks {
  /** The agent link's `onThreadChange`: checks a thread's new `openAsk`. Never throws. */
  onThreadChange(machineId: string, held: AgentLinkThread | undefined, next: AgentLinkThread): Promise<void>
  /** The threads a machine's snapshot carried, or the hub held across its restart: each pending typed ask is checked once. Never throws. */
  scan(machineId: string, threads: readonly AgentLinkThread[]): Promise<void>
  /** The valid open asks and the untyped cards, most stories freed first. */
  list(): Promise<AskCard[]>
  /** Sends the owner's answer to the thread. A thread whose question closed after the card loaded gets the answer as a `message` (`delivered: 'message'`). Throws NotFound when the thread is unknown, settled, or still holds a request that has no valid card, and BadRequest when the input names no option. */
  answer(threadId: string, input: AskAnswerInput): Promise<AskAnswered>
  /** docketship#3834: runs the answer pass's recommended-option rule over the open questions the hub holds, and counts them. Absent: nothing answered. */
  backfill(): Promise<{ answered: number; remaining: number }>
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error))
const closed = (t: AgentLinkThread): boolean => t.settledAt !== null || t.archivedAt !== null || t.deletedAt !== null

/** The id of a Release card: `release:owner/repo`. The card has no thread; the id names the repo. */
const RELEASE_PREFIX = 'release:'
const RELEASE_OPTIONS = ['Release', 'Not yet']

/** docketship#3834: the card's why line for a question outside the owner-only list that came with no option marked (Recommended). */
const BROKE_BRIEF_WHY = 'The thread broke the brief: this question is not on the owner-only list and none of its options is marked (Recommended). The hub recorded a brief-defect.'

/** The text a tap on Ask more sends. The thread reads it in the pending request, answers, and asks again. */
const askMoreText = (more: string): string => `${ownerName()} asks: ${more}. Answer, then ask again with docketship_ask.`

export function createAsks(options: AsksOptions): Asks {
  const handled = new Set<string>()
  /** The requests whose Restate is sent and not yet answered by the agent. */
  const restating = new Set<string>()
  const repoOf = (threadId: string): string => askSubjectOf(options.subjectOf(threadId))?.repo ?? ''
  const listFor = (threadId: string): readonly string[] => options.ownerOnly(repoOf(threadId)) ?? OWNER_ONLY_DEFAULT

  const journal = async (threadId: string, kind: string, outcome: string, facts: Record<string, unknown>): Promise<void> => {
    if (options.journal === undefined) return
    try {
      await options.journal.append({ threadId, subject: options.subjectOf(threadId) ?? threadId, kind, source: 'ask', at: options.now().toISOString(), durationMs: 0, inputs: facts, output: {}, outcome })
    } catch (error) {
      options.log(`ask: the ${kind} event for ${threadId} was not written: ${errorText(error)}`)
    }
  }

  const parkedMark = (thread: AgentLinkThread): { parked?: true } => (options.isParked?.(thread) === true ? { parked: true } : {})

  /** The valid card a thread holds now, or null: a typed ask, a pending T3 request, a thread still open, and a check that passes. */
  const cardOf = (thread: AgentLinkThread): AskCard | null => {
    const ask = thread.openAsk
    if (ask === undefined || ask === null || thread.openUserInput === null || thread.openUserInput === undefined || closed(thread)) return null
    if (!checkAsk(ask, listFor(thread.threadId)).ok) return null
    return { threadId: thread.threadId, repo: repoOf(thread.threadId), ask, frees: ask.blocks.length, askedAt: thread.openUserInput.askedAt, ...parkedMark(thread) }
  }

  /** docketship#2997: the card for a thread whose pending question has no typed block and that the answer pass left to the owner, or null. A thread the pass never takes has none. */
  const untypedCardOf = (thread: AgentLinkThread): AskCard | null => {
    const request = thread.openUserInput
    if (thread.openAsk !== undefined && thread.openAsk !== null) return null
    if (request === null || request === undefined || closed(thread)) return null
    if (options.leftToJames?.(thread.threadId, request.askedAt) !== true) return null
    const why = options.brokeBrief?.(thread.threadId, request.askedAt) === true ? BROKE_BRIEF_WHY : ''
    const ask: Ask = { class: '', question: request.text, why, blocks: [], options: [], pick: '' }
    return { threadId: thread.threadId, repo: repoOf(thread.threadId), ask, frees: 0, askedAt: request.askedAt, untyped: true, ...parkedMark(thread) }
  }

  /**
   * Sends the Restate and records it once the agent answered. Never throws. docketship#5541: no caller awaits it. The link applies one socket's messages one at a time, and both hooks run inside
   * such a message, so the agent's reply is applied only after the hook returned.
   */
  async function restate(threadId: string, key: string, askedAt: string, missing: string, text: string): Promise<void> {
    restating.add(key)
    try {
      await options.reply(threadId, text)
      // Marked after the send, so a send that failed is tried again on the thread's next report.
      handled.add(key)
      options.log(`ask: ${threadId} asked with ${missing}; sent Restate`)
      await journal(threadId, 'ask.restate', `restate: ${missing}`, { missing, askedAt })
    } catch (error) {
      options.log(`ask: ${errorText(error)}`)
    } finally {
      restating.delete(key)
    }
  }

  /** A thread whose pending request came with a typed ask: restate it once when the check fails. */
  function checkRequest(thread: AgentLinkThread): void {
    const ask = thread.openAsk
    const request = thread.openUserInput
    if (ask === undefined || ask === null || request === null || request === undefined) return
    const key = `${thread.threadId}|${request.askedAt}`
    if (handled.has(key) || restating.has(key)) return
    const list = listFor(thread.threadId)
    const check = checkAsk(ask, list)
    if (check.ok) return void handled.add(key)
    void restate(thread.threadId, key, request.askedAt, check.missing, restateText(check.missing, list))
  }

  /** One `Release` card per repo that is ready to release. It has no thread, so it carries no pending request. */
  const releaseCards = async (): Promise<AskCard[]> => {
    const now = options.now()
    const states = (await options.releases?.states()) ?? []
    return states.flatMap((state) => (state.verdict.ready ? [{ threadId: `${RELEASE_PREFIX}${state.facts.repo}`, repo: state.facts.repo, ask: releaseAsk(state.facts, now.getTime()), frees: 0, askedAt: now.toISOString() }] : []))
  }

  /** The owner's answer to a Release card. `Release` opens the promotion PR and merges nothing; `Not yet` hides the card until develop has a new head. */
  async function answerRelease(threadId: string, input: AskAnswerInput): Promise<AskAnswered> {
    const releases = options.releases
    const repo = threadId.slice(RELEASE_PREFIX.length)
    const state = (await releases?.states())?.find((s) => s.verdict.ready && s.facts.repo.toLowerCase() === repo.toLowerCase())
    if (releases === undefined || state === undefined) throw new NotFound(`Repo ${repo} holds no Release question`)
    const label = input.label
    if (label === undefined) throw new BadRequest('A Release question has no thread to ask: answer with a label')
    if (!RELEASE_OPTIONS.includes(label)) throw new BadRequest(`label names no option of the ask: ${label}`)
    if (label === 'Release') {
      await releases.open(state.facts.repo)
      options.log(`release: the promotion PR for ${state.facts.repo} was requested`)
      await journal(threadId, 'release.open', 'promotion PR requested', { repo: state.facts.repo, headSha: state.facts.headSha, mergesAhead: state.facts.mergesAhead })
    } else {
      await journal(threadId, 'release.not-yet', 'not yet', { repo: state.facts.repo, headSha: state.facts.headSha })
    }
    releases.hold(state.facts.repo, state.facts.headSha)
    options.onChange()
    return { threadId, text: label }
  }

  const same = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

  return {
    async onThreadChange(_machineId, held, next) {
      try {
        const ask = next.openAsk
        if (ask === undefined || ask === null) return
        if (next.openUserInput === null || next.openUserInput === undefined) {
          // A block with no pending request: no card. Journaled when the block is new in this report, so an answered ask's block (still in the message window) writes nothing.
          if (!same(held?.openAsk, ask)) await journal(next.threadId, 'ask.dropped', 'ask without request', { class: ask.class, pick: ask.pick })
          return
        }
        checkRequest(next)
      } catch (error) {
        options.log(`ask: ${errorText(error)}`)
      } finally {
        options.onChange()
      }
    },
    async scan(_machineId, threads) {
      try {
        for (const thread of threads) checkRequest(thread)
      } catch (error) {
        options.log(`ask: ${errorText(error)}`)
      } finally {
        options.onChange()
      }
    },
    async list() {
      const cards = [...(await options.threads()).flatMap((thread) => cardOf(thread) ?? untypedCardOf(thread) ?? []), ...(await releaseCards())]
      return cards.sort((a, b) => b.frees - a.frees || (a.askedAt < b.askedAt ? -1 : a.askedAt > b.askedAt ? 1 : 0) || (a.threadId < b.threadId ? -1 : 1))
    },
    backfill: async () => (await options.backfill?.()) ?? { answered: 0, remaining: 0 },
    async answer(threadId, input) {
      if (threadId.startsWith(RELEASE_PREFIX)) return answerRelease(threadId, input)
      const thread = await options.held(threadId)
      const card = thread === undefined ? null : cardOf(thread)
      const label = input.label
      const more = input.more?.trim()
      const shape = (): void => {
        if ((label === undefined) === (more === undefined || more === '')) throw new BadRequest('answer needs exactly one of label (an option) or more (text for Ask more)')
      }
      if (card === null) {
        // docketship#3453: the card the page held outlived its question. A thread still open with no pending request takes the answer as a message; any other thread has nothing to answer.
        if (thread === undefined || closed(thread) || (thread.openUserInput !== null && thread.openUserInput !== undefined)) throw new NotFound(`Thread ${threadId} holds no open ask`)
        shape()
        const sent = label ?? askMoreText(more ?? '')
        await options.message(threadId, sent)
        await journal(threadId, 'ask.message', 'answer sent as a message: the question had closed', { label: label ?? null })
        options.onChange()
        return { threadId, text: sent, delivered: 'message' }
      }
      shape()
      if (label !== undefined && !card.ask.options.some((option) => option.label === label)) throw new BadRequest(`label names no option of the ask: ${label}`)
      const text = label ?? askMoreText(more ?? '')
      await options.reply(threadId, text)
      options.onChange()
      return { threadId, text }
    },
  }
}

const recordId = (params: Params): string => {
  const id: unknown = 'recordId' in params ? params.recordId : undefined
  if (typeof id !== 'string' || id === '') throw new BadRequest('This method needs a thread id: POST /api/asks/{id}:answer')
  return id
}

/** The `asks` service: `GET /api/asks` lists the open typed asks; `POST /api/asks/{threadId}:answer` answers one. */
export class AsksService {
  constructor(private readonly asks: Asks) {}

  async find(): Promise<AskCard[]> {
    return this.asks.list()
  }

  async answer(data: unknown, params: Params): Promise<AskAnswered> {
    const parsed = serviceSchemas.asks.answer.data.safeParse(data)
    if (!parsed.success) throw new BadRequest('answer needs exactly one of label or more', { issues: parsed.error.issues })
    return this.asks.answer(recordId(params), parsed.data)
  }

  /** `POST /api/asks:backfill`: the recommended-option rule over every open question the hub holds. */
  async backfill(): Promise<{ answered: number; remaining: number }> {
    return this.asks.backfill()
  }
}
