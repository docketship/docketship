// docketship#350: the hub's `server-stop` service. `find` answers the two limits (`settings:server-stop`, in the shared prefs) after which a thread's preview servers stop; `save` writes them.
// The hub stops no process: `docketship server-stop` on the thread's own machine reads these limits each minute.
import { BadRequest } from '@feathersjs/errors'
import type { Params } from '@feathersjs/feathers'
import type { z } from 'zod'
import { DEFAULT_SERVER_STOP, readServerStopSetting, SERVER_STOP_KEY } from '../../../src/core/server-stop.ts'
import { requireWriter, saving, type CardDeps } from './settings-card-services.ts'
import { serviceSchemas } from './schemas.ts'

type ServerStopView = z.infer<typeof serviceSchemas['server-stop']['find']['result']>

export class ServerStopService {
  constructor(private readonly deps: CardDeps) {}

  async find(_params: Params): Promise<ServerStopView> {
    return { ...readServerStopSetting((await this.deps.read())[SERVER_STOP_KEY]), defaults: DEFAULT_SERVER_STOP }
  }

  async save(data: unknown, params: Params): Promise<ServerStopView> {
    const parsed = serviceSchemas['server-stop'].save.data.safeParse(data)
    if (!parsed.success) throw new BadRequest('body takes minutes (1 to 1440) and pinnedHours (1 to 720, or null for never)', { issues: parsed.error.issues })
    const writer = requireWriter(this.deps, 'the preview server limits')
    await saving('the preview server limits', () => writer.set(SERVER_STOP_KEY, JSON.stringify(parsed.data)))
    return this.find(params)
  }
}
