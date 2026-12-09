// docketship#3838: a story's `## Owner inputs` section lists what only the owner can supply. The approve card lists each input, and the hub starts the story only after each is answered.
import { afterEach, describe, expect, it } from 'vitest'
import { REPO, auth, issue, keyOf, rig, stopRigs, verb } from '../../helpers/hub-rig.js'

afterEach(stopRigs)

const withBody = (number: number, owner: string) => ({ ...issue(number), body: `${issue(number).body}\n${owner}` })
const TWO = '## Owner inputs\n- STRIPE_KEY: the live Stripe secret\n- Apply the DNS change:\n  ```sh\n  pulumi up --stack prod\n  ```\n'
const ANSWERED_ONE = TWO.replace('- STRIPE_KEY: the live Stripe secret', '- STRIPE_KEY: the live Stripe secret\n  - Answer: supplied through the secret card')
const ANSWERS_SECTION = `${TWO}\n## Answers\n- STRIPE_KEY: supplied through the secret card\n- Apply the DNS change: applied 2026-11-19\n`

type RowJson = { state: { facts: Record<string, unknown> }; presentation: { label: string; decision?: { inputs?: Array<{ text: string; command?: string }> } } }
const rowOf = async (r: Awaited<ReturnType<typeof rig>>, n: number): Promise<RowJson> => (await (await fetch(`${r.hub.url}/api/rows/${encodeURIComponent(keyOf(n))}`, { headers: auth })).json()) as RowJson

describe('a story with an ## Owner inputs section', () => {
  it('shows an approve card listing both inputs, the second with its command', async () => {
    const r = await rig({ issues: [withBody(7, TWO)] })
    const row = await rowOf(r, 7)
    expect(row.state.facts).toMatchObject({ kind: 'needs-owner', need: 'approve' })
    expect(row.presentation.decision?.inputs).toEqual([
      { text: 'STRIPE_KEY: the live Stripe secret' },
      { text: 'Apply the DNS change:', command: 'pulumi up --stack prod' },
    ])
  })

  it('refuses Start with 409, launches nothing, and the row names the input it waits on', async () => {
    const r = await rig({ issues: [withBody(7, TWO)] })
    const res = await verb(r, 7, 'start')
    expect(res.status).toBe(409)
    expect(r.machines.beta?.launches).toEqual([])
    expect((await rowOf(r, 7)).presentation.label).toBe('Waiting on owner input: STRIPE_KEY')
  })

  it('names the next input once an Answer child records the first', async () => {
    const r = await rig({ issues: [withBody(7, ANSWERED_ONE)] })
    expect((await rowOf(r, 7)).presentation.label).toBe('Waiting on owner input: Apply the DNS change')
  })

  it('is ready when a ## Answers line records every input', async () => {
    const r = await rig({ issues: [withBody(7, ANSWERS_SECTION)] })
    const row = await rowOf(r, 7)
    expect(row.state.facts).toMatchObject({ kind: 'ready' })
    expect((await verb(r, 7, 'start')).status).not.toBe(409)
  })

  it('is ready when an owner comment answers an input', async () => {
    const r = await rig({ issues: [{ ...withBody(7, TWO.split('\n').slice(0, 2).join('\n') + '\n'), comments: [{ id: 1, body: '**Answer:** STRIPE_KEY supplied' }] }] })
    expect((await rowOf(r, 7)).state.facts).toMatchObject({ kind: 'ready' })
  })
})
void REPO
