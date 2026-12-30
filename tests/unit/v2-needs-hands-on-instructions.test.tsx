// @vitest-environment jsdom
// docketship#279: a hands-on card tells the owner how to do the step. The page draws numbered steps and a copyable command block together, keeps one completion control,
// and (for a task card the model has not read yet) puts its Done button inside DO THIS with the other row buttons that are not Settle.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AttentionRow } from '../../src/core/attention.js'
import { renderNeedsCardText } from '../../src/core/card-plain-text.js'
import { NeedsV2 } from '../../src/page/v2/needs-v2.js'
import { forgetReads } from '../../src/page/v2/read-cache.js'
import { memoryStorage } from '../helpers/memory-storage.js'

afterEach(cleanup)
beforeEach(() => { forgetReads(); history.replaceState(null, '', '/needs') })

const KEY = 'story:acme/app#279'
const STEP = 'Provide a network path and a read-only login to the private database'
const priority = { repos: async () => [], load: async () => { throw new Error('none') }, save: async () => { throw new Error('none') } }
const DONE = { op: 'reply', label: 'Done, continue the thread', outcome: 'tell the thread you did the step; it carries on', text: `Done: ${STEP}` }
const T3 = { op: 'reply', label: 'Send it through T3', outcome: 'tell the thread which value you will send; it asks for it in T3\'s private card', text: 'Send it through T3: ask me with request_secret' }
const SETTLE = { op: 'settle', label: 'Settle thread', outcome: 'mark the thread settled; the story and any PR stay as they are' }
const COMMAND = 'cd services/api && python scripts/data_parity.py --dry-run'
const OWNER_RUN = {
  commands: [COMMAND],
  steps: ['Open a shell on a host inside the VPC.', 'Point DATABASE_URL at the RDS endpoint.'],
  where: 'a terminal inside the VPC, AWS account 123456789012',
  when: null,
  changes: null,
  pasteBack: 'the last 20 lines of the dry run output',
}
const card = (decision: Record<string, unknown> = {}): AttentionRow => ({
  key: KEY, kind: 'story', repo: 'acme/app', title: 'Check the data parity', url: 'https://github.com/acme/app/issues/279', updatedAt: '2026-12-09T08:00:00Z', checkedAt: '2026-12-10T11:59:00Z', threadUrl: null,
  presentation: {
    need: 'answer', label: 'Waiting on owner', primary: 'settle',
    actions: [{ op: 'settle' }, { op: 'reply' }, { op: 'discuss' }],
    decision: { question: `${STEP}?`, why: 'The sandbox cannot reach the database.', options: [DONE, T3, SETTLE], task: { step: STEP }, ...decision },
  },
} as unknown as AttentionRow)
const taskOnly = (): AttentionRow => card()
const taskWithRun = (): AttentionRow => card({ options: [T3, SETTLE], ownerRun: OWNER_RUN })
const show = (row: AttentionRow, act = vi.fn(async (..._a: unknown[]) => ({ ok: true, status: 200, result: {} }))) => {
  render(<NeedsV2 loadAttention={async () => [row]} loadCleared={async () => []} priority={priority} act={act} askWhy={vi.fn(async () => ({ threadId: 't' }))} open={vi.fn()} pollMs={5} timeoutMs={40} undoMs={30} storage={memoryStorage()} />)
  return act
}
const region = (name: string): HTMLElement => document.querySelector(`[data-region="${name}"]`) as HTMLElement

describe('numbered steps and a command block draw together (docketship#279)', () => {
  it('tags the steps as Claude\'s pick when the card has a recommendation and no question beside the run (reqts/needs-card-visual-audit.md V6)', async () => {
    show(card({ options: [T3, SETTLE], ownerRun: OWNER_RUN, recommendation: 'Run the dry run now, because the cutover window needs its count.' }))
    await screen.findByText('Open a shell on a host inside the VPC.')
    expect(document.querySelector('[data-run] [data-run-pick]')?.textContent).toBe("CLAUDE'S PICK")
  })

  it('leaves the steps untagged when the card has no recommendation', async () => {
    show(taskWithRun())
    await screen.findByText('Open a shell on a host inside the VPC.')
    expect(document.querySelector('[data-run-pick]')).toBeNull()
  })

  it('lists the steps under a Steps subheading (never repeating DO THIS) and shows the command in a copyable block under them', async () => {
    show(taskWithRun())
    await screen.findByText('Open a shell on a host inside the VPC.')
    expect(within(region('do')).queryByText('Do this')).toBeNull()
    expect(within(region('do')).getByText('Steps')).toBeTruthy()
    expect([...document.querySelectorAll('[data-run-steps] li')].map((li) => li.textContent)).toEqual(['Open a shell on a host inside the VPC.', 'Point DATABASE_URL at the RDS endpoint.'])
    const block = document.querySelector('[data-run-block]') as HTMLElement
    expect(block.textContent).toBe(COMMAND)
    expect(screen.getByRole('button', { name: 'Copy' })).toBeTruthy()
    const steps = document.querySelector('[data-run-steps]') as HTMLElement
    expect(steps.compareDocumentPosition(block) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('shows the where line and the paste-back box, and sends the steps with the result', async () => {
    const act = show(taskWithRun())
    expect(await screen.findByText('Where: a terminal inside the VPC, AWS account 123456789012')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Result of the steps'), { target: { value: 'parity ok' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send result' }))
    await waitFor(() => expect(act).toHaveBeenCalledWith(KEY, 'reply', { text: expect.stringContaining('Result:\n\nparity ok') }))
  })

  it('steps with no command draw no command block', async () => {
    show(card({ options: [SETTLE], ownerRun: { ...OWNER_RUN, commands: [] } }))
    await screen.findByText('Open a shell on a host inside the VPC.')
    expect(document.querySelector('[data-run-block]')).toBeNull()
  })
})

describe('a task card with a how-to has one completion control (docketship#279)', () => {
  it('prints no "Press Done" note, no Done button and no bare task button', async () => {
    show(taskWithRun())
    await screen.findByText('Open a shell on a host inside the VPC.')
    expect(document.querySelector('[data-task-note]')).toBeNull()
    expect(document.querySelector('[data-task-done]')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Done, continue the thread' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'I did this' })).toBeNull()
  })

  it('keeps the headline Do: step and puts secondary row options (Send it through T3, Settle) under OR ACT NOW so DO THIS stays focused on the how-to', async () => {
    show(taskWithRun())
    await screen.findByText('Open a shell on a host inside the VPC.')
    expect(document.querySelector('.v2-nd-headline')?.textContent).toBe(`Do: ${STEP}`)
    expect(within(region('do')).queryAllByRole('radio')).toHaveLength(0)
    expect(region('do').textContent).not.toContain('Settle thread')
    const actText = document.querySelector('.v2-nd-act-buttons')?.textContent ?? ''
    expect(actText).toContain('Send it through T3')
    expect(actText).toContain('Settle thread')
  })
})

describe('a task card with no how-to yet keeps its Done button inside DO THIS (docketship#279)', () => {
  it('puts Done and Send it through T3 in DO THIS and only Settle, Discuss and Open under OR ACT NOW', async () => {
    show(taskOnly())
    await screen.findByText('DO THIS')
    const done = document.querySelector('[data-task-actions]') as HTMLElement
    expect(done).not.toBeNull()
    expect(region('do').contains(done)).toBe(true)
    expect([...done.querySelectorAll('button')].map((b) => b.textContent)).toEqual(['Done, continue the thread', 'Send it through T3'])
    expect(document.querySelectorAll('[data-task-done]')).toHaveLength(1)
    const act = [...document.querySelectorAll('.v2-nd-act-buttons button, .v2-nd-act-buttons a')].map((b) => b.textContent)
    expect(act).toContain('Settle thread')
    expect(act).toContain('Discuss in T3')
    expect(act).not.toContain('Done, continue the thread')
    expect(act).not.toContain('Send it through T3')
  })

  it('still prints the Press Done note, and Done sends the step to the thread', async () => {
    const act = show(taskOnly())
    await screen.findByText('DO THIS')
    expect(document.querySelector('[data-task-note]')).not.toBeNull()
    fireEvent.click(document.querySelector('[data-task-done]') as HTMLElement)
    await waitFor(() => expect(act).toHaveBeenCalledWith(KEY, 'reply', { text: `Done: ${STEP}` }))
  })

  it('disables Done on a row that takes no text', async () => {
    const row = taskOnly()
    row.presentation.actions = [{ op: 'settle' }] as never
    show(row)
    await screen.findByText('DO THIS')
    expect((document.querySelector('[data-task-done]') as HTMLButtonElement).disabled).toBe(true)
  })
})

describe('the plain-text card matches the page (docketship#279)', () => {
  const text = (row: AttentionRow): string => renderNeedsCardText({ ...row, state: { kind: 'idle', facts: { kind: 'ready' }, t3: 'ok' } } as never, { width: 76 })

  it('prints the numbered steps and then the command block', () => {
    const out = text(taskWithRun())
    const steps = out.indexOf('1. Open a shell on a host inside the VPC.')
    expect(steps).toBeGreaterThan(-1)
    expect(out.indexOf(COMMAND)).toBeGreaterThan(steps)
    expect(out).toContain('Paste back: the last 20 lines of the dry run output')
  })

  it('prints no Press Done note and no bare Done button for a task card with a how-to', () => {
    const out = text(taskWithRun())
    expect(out).not.toContain('Press “Done, continue the thread”')
    expect(out).not.toContain('[ Done, continue the thread ]')
    expect(out).toContain('[ Send result ]')
  })

  it('still prints the note and the Done button for a task card with no how-to', () => {
    const out = text(taskOnly())
    expect(out).toContain('Press “Done, continue the thread”')
    expect(out).toContain('[ Done, continue the thread ]')
  })
})

// docketship#284: a card with a run or an owner run and no questions keeps its other row buttons (Settle thread) under OR ACT NOW, as a task card with a how-to does, not in a DO THIS radio group.
describe('a run card with no questions puts Settle thread under OR ACT NOW (docketship#284)', () => {
  const runCard = (over: Record<string, unknown> = {}): AttentionRow => card({ task: undefined, options: [SETTLE], ownerRun: OWNER_RUN, ...over })
  const text = (row: AttentionRow): string => renderNeedsCardText({ ...row, state: { kind: 'idle', facts: { kind: 'ready' }, t3: 'ok' } } as never, { width: 76 })

  it('draws no options group in DO THIS and one Settle thread button in OR ACT NOW', async () => {
    show(runCard())
    await screen.findByText('Open a shell on a host inside the VPC.')
    expect(document.querySelector('[data-options]')).toBeNull()
    expect(within(region('do')).queryByText('Settle thread')).toBeNull()
    const act = document.querySelector('.v2-nd-act') as HTMLElement
    expect(within(act).getByText('OR ACT NOW')).toBeTruthy()
    expect(within(act).getAllByRole('button', { name: 'Settle thread' })).toHaveLength(1)
  })

  it('prints [ Settle thread ] under OR ACT NOW in the plain text and not under DO THIS', () => {
    const out = text(runCard())
    const [before, after] = out.split('OR ACT NOW') as [string, string]
    expect(before).not.toContain('[ Settle thread ]')
    expect(after).toContain('[ Settle thread ]')
  })

  it('does the same for a run card (RUN THIS block)', () => {
    const run = { step: { where: { machine: 'host-a', repo: 'acme/app', ref: 'main', dir: '.' }, changes: 'nothing' }, gate: { label: 'Run it when the PR merges', open: true }, block: 'make deploy' }
    const out = text(runCard({ ownerRun: undefined, run }))
    const [before, after] = out.split('OR ACT NOW') as [string, string]
    expect(before).not.toContain('[ Settle thread ]')
    expect(after).toContain('[ Settle thread ]')
  })
})

describe('a paste-back that ends in a full stop prints no double stop (docketship#284)', () => {
  const SECRET_BACK = 'the DATABASE_PASSWORD secret value.'
  const secretRun = (): AttentionRow => card({ options: [SETTLE], ownerRun: { ...OWNER_RUN, commands: [], pasteBack: SECRET_BACK } })

  it('the page prints The thread needs: without the trailing stop', async () => {
    show(secretRun())
    const line = await screen.findByText(/^The thread needs:/)
    expect(line.textContent).toBe('The thread needs: the DATABASE_PASSWORD secret value')
  })

  it('the plain text prints the same line, then That value is a secret', () => {
    const out = renderNeedsCardText({ ...secretRun(), state: { kind: 'idle', facts: { kind: 'ready' }, t3: 'ok' } } as never, { width: 200 })
    expect(out).toContain('The thread needs: the DATABASE_PASSWORD secret value. That value is a secret.')
    expect(out).not.toContain('..')
  })
})

// docketship#419: a card offers one click that copies a prompt a fresh T3 thread can act on with no other context.
describe('Copy for T3 (docketship#419)', () => {
  const stub = (): ReturnType<typeof vi.fn> => {
    const writeText = vi.fn(async (_text: string) => undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    return writeText
  }

  it('copies a self-contained prompt (question, why, the step, the commands, the issue link) and reads Copied', async () => {
    const writeText = stub()
    show(taskWithRun())
    await screen.findByText('Open a shell on a host inside the VPC.')
    fireEvent.click(screen.getByRole('button', { name: 'Copy for T3' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1))
    const prompt = String(writeText.mock.calls[0]![0])
    expect(prompt).toContain(STEP)
    expect(prompt).toContain('The sandbox cannot reach the database.')
    expect(prompt).toContain(COMMAND)
    expect(prompt).toContain('https://github.com/acme/app/issues/279')
    expect(prompt).toContain('Open a shell on a host inside the VPC.')
    expect(await screen.findByRole('button', { name: 'Copied' })).toBeTruthy()
  })

  it('reads Copy failed when the clipboard refuses, and goes back to Copy for T3', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn(async () => { throw new Error('blocked') }) }, configurable: true })
    show(taskWithRun())
    fireEvent.click(await screen.findByRole('button', { name: 'Copy for T3' }))
    expect(await screen.findByRole('button', { name: 'Copy failed' })).toBeTruthy()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Copy for T3' })).toBeTruthy(), { timeout: 3_500 })
  })

  it('shows Copy for T3 beside Discuss in T3 on a card with no run', async () => {
    stub()
    show(card({ options: [DONE, T3, SETTLE] }))
    await screen.findByRole('button', { name: 'Copy for T3' })
    expect(screen.getByRole('button', { name: 'Discuss in T3' })).toBeTruthy()
  })
})
