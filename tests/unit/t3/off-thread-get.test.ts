import { describe, expect, it } from 'vitest'
import { httpWorkerMain } from '../../../src/adapters/t3-http-worker.js'
import { getOffThread } from '../../../src/t3/off-thread-get.js'
import { inlineWorkerChannel } from '../../helpers/inline-worker.js'

const BODY = {
  threads: [{ id: 'T1', name: 'first', extra: 'dropped' }, { id: 'T2', name: 'second' }],
  other: [{ kept: false }],
}

describe('getOffThread on a fake port (#1102)', () => {
  it('reads a response through the real worker program on a fake T3 port, without opening a socket', async () => {
    const fetch = async () => new Response(JSON.stringify(BODY), { status: 200 })
    const connect = () =>
      inlineWorkerChannel((port) =>
        httpWorkerMain(port, { url: 'http://t3.fake/api/threads', headers: {}, keep: { threads: ['id', 'name'] }, timeoutMs: 1_000 }, { fetch }),
      )

    const result = await getOffThread(new URL('http://t3.fake/api/threads'), {}, { threads: ['id', 'name'] }, 'GET', 1_000, connect)

    expect(result).toEqual({
      ok: true,
      status: 200,
      // The named lists are slimmed to the kept fields; everything else crosses back as it came.
      text: JSON.stringify({ threads: [{ id: 'T1', name: 'first' }, { id: 'T2', name: 'second' }], other: [{ kept: false }] }),
    })
  })

  it('reports T3 unreachable through the same port when the fetch fails', async () => {
    const fetch = async () => {
      throw new Error('connect ECONNREFUSED')
    }
    const connect = () =>
      inlineWorkerChannel((port) =>
        httpWorkerMain(port, { url: 'http://t3.fake/api/threads', headers: {}, keep: {}, timeoutMs: 1_000 }, { fetch }),
      )

    await expect(getOffThread(new URL('http://t3.fake/api/threads'), {}, {}, 'GET', 1_000, connect)).rejects.toThrow(/T3 unreachable at http:\/\/t3\.fake/)
  })
})
