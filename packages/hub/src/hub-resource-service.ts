// docketship#3986: `GET /api/hub-resource/heap[?gc=true]`, the hub's own heap, after one garbage collection when `gc=true`, or after V8's last-resort collection with `collectMs` when `gc=last-resort` (docketship#4360).
import { Forbidden, NotFound, Unavailable } from '@feathersjs/errors'
import type { Params } from '@feathersjs/feathers'
import type { HeapReader, HeapReading } from './hub-resource-live.ts'

export class HubResourceService {
  constructor(private readonly heap: HeapReader | undefined) {}

  async get(id: string, params: Params): Promise<HeapReading> {
    if (id !== 'heap') throw new NotFound(`No hub-resource record ${id}`)
    if (this.heap === undefined) throw new Unavailable('This hub has no heap reader')
    const gc = (params.query as { gc?: unknown } | undefined)?.gc
    const collect = gc === 'last-resort' ? 'last-resort' : gc === 'true'
    // A collection stalls the hub's event loop, so a token that only reads (api-read, api-write, machine) reads the figures and may not trigger one. An internal call has no `provider`.
    const credential = (params as { credential?: string }).credential
    if (collect !== false && params.provider !== undefined && credential !== 'session' && credential !== 'shared') throw new Forbidden(`A ${credential ?? 'credential-less'} request may not run a garbage collection (gc=${String(gc)}); a session or the shared bearer may`)
    return this.heap.read(collect)
  }
}
