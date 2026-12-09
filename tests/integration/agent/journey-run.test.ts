// docketship#4012 at the agent boundary: a hub `journey-run` command runs one journey at one sha through the agent's journey host and replies with the run (`docketship swarm` sends it
// over the agent link; the per-machine `POST /journey/run` HTTP route it replaces is deleted). A ref the feature map at the sha does not hold fails `not-found` and builds nothing.
import { describe, expect, it } from 'vitest'
import { createT3Commands, type T3CommandClient } from '../../../packages/agent/src/index.js'

const SHA = 'b'.repeat(40)
const REF = 'start-thread/start-offered'
const run = { ref: REF, sha: SHA, ok: true, detail: 'rows >= 1', ms: 120, buildMs: 50 }

function rig(over: { withHost?: boolean; outcome?: Awaited<ReturnType<NonNullable<Parameters<typeof createT3Commands>[0]['journeys']>['run']>> | Error } = {}) {
  const seen: Array<{ ref: string; sha: string }> = []
  const commands = createT3Commands({
    client: {} as unknown as T3CommandClient,
    newId: () => 'gen',
    openThread: async () => {},
    environmentId: () => null,
    ...(over.withHost === false
      ? {}
      : {
          journeys: {
            run: async (request) => {
              seen.push(request)
              const outcome = over.outcome ?? { kind: 'result' as const, ...run }
              if (outcome instanceof Error) throw outcome
              return outcome
            },
          },
        }),
  })
  const send = (extra: Record<string, unknown> = {}) => commands.run({ v: 1, kind: 'journey-run', requestId: 'req-j', ref: REF, sha: SHA, ...extra } as never, new Map())
  return { commands, seen, send }
}

describe('journey-run command', () => {
  it('runs the journey at the sha and replies with the run', async () => {
    const r = rig()
    await expect(r.send()).resolves.toEqual({ journey: run })
    expect(r.seen).toEqual([{ ref: REF, sha: SHA }])
  })

  it('fails not-found with the feature map\'s detail for a ref it does not hold', async () => {
    const r = rig({ outcome: { kind: 'unknown-ref', detail: 'the feature map has no journey nope/none' } })
    await expect(r.send({ ref: 'nope/none' })).rejects.toMatchObject({ code: 'not-found', message: 'the feature map has no journey nope/none' })
  })

  it('fails internal when the checkout, build or page read fails', async () => {
    const r = rig({ outcome: new Error('pnpm build failed') })
    await expect(r.send()).rejects.toMatchObject({ code: 'internal', message: expect.stringContaining('pnpm build failed') })
  })

  it('names its kind in the hello only when the agent has a journey host', () => {
    expect(rig().commands.kinds).toContain('journey-run')
    expect(rig({ withHost: false }).commands.kinds).not.toContain('journey-run')
  })

  it('fails invalid when the agent has no journey host', async () => {
    await expect(rig({ withHost: false }).send()).rejects.toMatchObject({ code: 'invalid' })
  })
})
