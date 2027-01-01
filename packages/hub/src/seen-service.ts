// docketship#2229: the rows group's other bridge routes. `seen` is the viewer's acknowledged and new-marker entries (the bridge's `GET` and `POST /api/rows/seen`), keyed by the viewer's
// GitHub login as a resource: `get` reads the record, `patch` sets or deletes entries and answers with the record. `bindings` is `POST /api/rows/bindings`: a `create` that answers with the binding.
import { BadRequest, Forbidden, NotImplemented } from '@feathersjs/errors'
import type { Viewer } from '../../../src/core/addressee.ts'
import type { PageRow } from '../../../src/core/page-rows-types.ts'
import type { RowWrites, SeenKind, SeenSnapshot } from './row-writes.ts'
import { serviceSchemas } from './schemas.ts'

const noStore = (what: string): NotImplemented => new NotImplemented(`This hub has no shared store to write ${what} to`)

export class SeenService {
  constructor(
    private readonly writes: RowWrites | undefined,
    /** Who is looking, as the rows service resolves the viewer; null when the hub resolves none. */
    private readonly viewer: (() => Promise<Viewer | null> | Viewer | null) | undefined,
  ) {}

  /** The record's owner: the hub viewer's lowercase login, or the shared `local` record when the hub resolves no viewer (the bridge's `seenViewer` did the same). */
  private async ownerName(): Promise<string> {
    const viewer = (await this.viewer?.()) ?? null
    return viewer?.login == null ? 'local' : viewer.login.toLowerCase()
  }

  /** The record belongs to the hub's viewer: any other login is a 403. With no resolved viewer only `local` is allowed. The bridge keys the record by the lowercase login. */
  private async own(login: string): Promise<string> {
    const owner = await this.ownerName()
    if (owner !== login.toLowerCase()) throw new Forbidden('The seen record is the signed-in viewer\'s alone')
    return owner
  }

  /** `GET /api/rows/seen`: the hub viewer's login and record, so a page learns whose record it may patch. */
  async find(): Promise<SeenSnapshot & { login: string }> {
    if (this.writes === undefined) throw noStore('the seen record')
    const login = await this.ownerName()
    return { login, ...this.writes.seen.read(login) }
  }

  /** The viewer's record. The bridge keys it by the lowercase login, so any case of the login reads the same record. */
  async get(login: string): Promise<SeenSnapshot> {
    if (this.writes === undefined) throw noStore('the seen record')
    return this.writes.seen.read(await this.own(login))
  }

  async patch(login: string, data: unknown): Promise<SeenSnapshot> {
    if (this.writes === undefined) throw noStore('the seen record')
    const owner = await this.own(login)
    const parsed = serviceSchemas['rows/seen'].patch.data.safeParse(data)
    if (!parsed.success) throw new BadRequest('body needs a kind (ack, new-clicked or new-cleared) and an entries object of strings or nulls', { issues: parsed.error.issues })
    const kind: SeenKind = parsed.data.kind
    await this.writes.seen.write(owner, kind, parsed.data.entries)
    return this.writes.seen.read(owner)
  }
}

export interface Binder {
  bindSubject(subject: string, threadId: string): Promise<{ bound: boolean; row: PageRow }>
}

export class BindingsService {
  constructor(private readonly rows: Binder) {}

  async create(data: unknown): Promise<{ threadId: string; subject: string; bound: boolean; row: PageRow }> {
    const parsed = serviceSchemas['rows/bindings'].create.data.safeParse(data)
    if (!parsed.success) throw new BadRequest('body needs a threadId string and a subject string', { issues: parsed.error.issues })
    const { threadId, subject } = parsed.data
    const { bound, row } = await this.rows.bindSubject(subject, threadId)
    return { threadId, subject: row.key, bound, row }
  }
}
