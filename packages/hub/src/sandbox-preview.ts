// docketship#2829: the sandbox hub's `POST /api/templates/{action}/preview`, the route the bridge sandbox answered. The hub's `templates` service has no preview verb (the page asks the bridge for one),
// so the sandbox hub answers it here, ahead of the hub's own routes. It renders the brief a Start of that action would send for one fixture row, over the fixture checkout, so a `test:` item can read
// the text a repro thread would receive. It is read-only: it renders and writes nothing.
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Server } from 'node:http'
import { z } from 'zod'
import type { PolicySnapshot } from '../../../src/core/model.ts'
import { render, templateActionOf } from '../../../src/templates/template-ops.ts'
import type { TemplateOverride } from '../../../src/templates/templates.ts'
import { errorMessage } from '../../../src/util/errors.ts'
import { hasToken } from './auth.ts'
import { actionTargetOfRow } from './rows/action-target.ts'
import type { PageRow } from '../../../src/core/page-rows-types.ts'
import type { GithubSnapshot } from '../../../src/core/model.ts'

const PREVIEW_PATH = /^\/api\/templates\/([^/?]+)\/preview(?:\?.*)?$/
const BodySchema = z.object({ id: z.string().min(1), text: z.string().optional() })
const NO_POLICY: PolicySnapshot = { repos: {} }

export interface SandboxPreviewDeps {
  /** The bearer token the hub requires; the preview takes no other credential. */
  token: string
  /** The row whose subject key is `key`, or undefined when the hub derives none. */
  row(key: string): Promise<PageRow | undefined>
  github(): Promise<GithubSnapshot>
  /** The fixture checkout of `repo`, which the repro brief reads `verify/features/` from. */
  checkoutOf(repo: string): string
}

const send = (res: ServerResponse, status: number, body: unknown): void => {
  res.statusCode = status
  res.setHeader('content-type', 'application/json')
  res.end(JSON.stringify(body))
}

const readBody = (req: IncomingMessage): Promise<unknown> =>
  new Promise((resolve) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        resolve(null)
      }
    })
    req.on('error', () => resolve(null))
  })

/** A bare `owner/repo#9` names a story, an epic or an issue row; a subject key names its row as is. */
const keysFor = (id: string): string[] => (id.includes(':') ? [id] : [`story:${id}`, `epic:${id}`])

async function answer(deps: SandboxPreviewDeps, action: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!hasToken(req.headers.authorization, deps.token)) return send(res, 401, { name: 'NotAuthenticated', message: 'A valid bearer token is required', code: 401 })
  const template = templateActionOf(action)
  if (template === null) return send(res, 404, { error: `no template named ${action}` })
  const body = BodySchema.safeParse(await readBody(req))
  if (!body.success) return send(res, 400, { error: 'body needs an id string and an optional text string' })
  let row: PageRow | undefined
  for (const key of keysFor(body.data.id)) {
    row = await deps.row(key)
    if (row !== undefined) break
  }
  if (row === undefined) return send(res, 404, { error: `no row ${body.data.id}` })
  try {
    const option = actionTargetOfRow(row, { project: deps.checkoutOf(row.repo), github: await deps.github(), policy: NO_POLICY, ladderIdOf: () => row.ladderId })
    const layers: TemplateOverride[] = body.data.text === undefined ? [] : [{ text: body.data.text, source: 'personal', strict: true }]
    return send(res, 200, { text: render(template, option, layers), source: layers.length === 0 ? 'default' : 'personal' })
  } catch (error) {
    return send(res, 422, { error: errorMessage(error) })
  }
}

/** Puts the preview route in front of `server`'s own request listeners: a matching request is answered here, every other request reaches the hub's app unchanged. */
export function interceptPreview(server: Server, deps: SandboxPreviewDeps): void {
  const own = server.listeners('request') as Array<(req: IncomingMessage, res: ServerResponse) => void>
  server.removeAllListeners('request')
  server.on('request', (req: IncomingMessage, res: ServerResponse) => {
    const match = req.method === 'POST' ? PREVIEW_PATH.exec(req.url ?? '') : null
    if (match === null) {
      for (const listener of own) listener(req, res)
      return
    }
    void answer(deps, decodeURIComponent(match[1] ?? ''), req, res).catch((error: unknown) => send(res, 500, { error: errorMessage(error) }))
  })
}
