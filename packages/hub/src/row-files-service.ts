// docketship#4216: the hub's `rows/:id/files` service. The file names of a PR row's pull request, for the choices of the line-comment box's file field.
// The route takes its id as `rows/:id/log` does. The row must exist, so the hub's `gh` login reads only PRs the hub serves.
import { BadGateway, BadRequest } from '@feathersjs/errors'
import type { Params } from '@feathersjs/feathers'
import type { GitHubPort } from '../../../src/ports/types.js'
import { readPrFiles } from './pr-files.ts'
import type { PageRow } from '../../../src/core/page-rows-types.ts'
import { RowIdSchema } from './schemas.ts'

export interface RowFilesResult {
  files: string[]
}

export class RowFilesService {
  constructor(
    private readonly row: (id: string) => Promise<PageRow>,
    private readonly gh: Pick<GitHubPort, 'run'> | undefined,
  ) {}

  /** `GET /api/rows/{id}/files`. A row that is not a PR is a BadRequest; a failed or unwired GitHub read is a BadGateway, so the page falls back to a typed file. */
  async find(params: Params): Promise<RowFilesResult> {
    const raw: unknown = params.route?.id
    if (typeof raw !== 'string' || raw === '') throw new BadRequest('A row id is required: GET /api/rows/{id}/files')
    let key: string
    try {
      key = decodeURIComponent(raw)
    } catch {
      throw new BadRequest('The row id in the path is not valid URL encoding')
    }
    const parsed = RowIdSchema.safeParse(key)
    if (!parsed.success) throw new BadRequest(parsed.error.issues[0]?.message ?? 'The row id is not a subject key')
    if (!parsed.data.startsWith('pr:')) throw new BadRequest(`rows/{id}/files works on a PR row; ${parsed.data} is not one`)
    const row = await this.row(parsed.data)
    if (this.gh === undefined) throw new BadGateway('This hub has no GitHub login to read the PR files with')
    try {
      return { files: (await readPrFiles(this.gh, row.repo, row.number)).map((file) => file.filename) }
    } catch (error) {
      throw new BadGateway(`Could not read the files of ${row.key}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}
