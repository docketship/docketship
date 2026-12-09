// docketship#2361: the T3 theme report. The setup thread's `html_render` frame POSTs T3's resolved theme variables to the URL in its brief, from a sandboxed origin that holds no bearer token; the one-time token in the
// body is the credential, as it is on the bridge's `/api/t3-theme-report`. The hub forwards the body to the agent whose theme setup issued the token, which checks, saves and answers it.
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { MachineFacts } from './machine-service.ts'

export const THEME_REPORT_PATH = '/api/t3-theme-report'
const REPORT_BODY_MAX_BYTES = 32 * 1024
const REPORT_BODY_TIMEOUT_MS = 5000

/**
 * docketship#3301: the origins the route answers CORS for. The `html_render` frame is sandboxed, so its origin is the string `null` (`reqts/picker-switcher-and-theme.md`); the desktop app page is `t3code://app`.
 * A hub config replaces this list with `t3Origins`.
 */
export const DEFAULT_T3_ORIGINS: readonly string[] = ['null', 't3code://app']

const CORS: Record<string, string> = {
  'access-control-allow-methods': 'POST, OPTIONS',
  'access-control-allow-headers': 'content-type',
  'access-control-allow-private-network': 'true',
  'access-control-max-age': '600',
}

/** The request's `Origin` when `origins` lists it, else undefined. No origin is ever answered with `*`. */
const listedOrigin = (req: IncomingMessage, origins: ReadonlySet<string>): string | undefined => {
  const origin = req.headers.origin
  return typeof origin === 'string' && origins.has(origin) ? origin : undefined
}

const send = (req: IncomingMessage, origins: ReadonlySet<string>, res: ServerResponse, status: number, body?: unknown): void => {
  res.statusCode = status
  for (const [name, value] of Object.entries(CORS)) res.setHeader(name, value)
  res.setHeader('vary', 'Origin')
  const allowed = listedOrigin(req, origins)
  if (allowed !== undefined) res.setHeader('access-control-allow-origin', allowed)
  if (body === undefined) return void res.end()
  res.setHeader('Content-Type', 'application/json')
  res.end(JSON.stringify(body))
}

const readText = (req: IncomingMessage): Promise<string | null> =>
  new Promise((resolve) => {
    let size = 0
    const chunks: Buffer[] = []
    const timer = setTimeout(() => resolve(null), REPORT_BODY_TIMEOUT_MS)
    const done = (value: string | null): void => {
      clearTimeout(timer)
      resolve(value)
    }
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > REPORT_BODY_MAX_BYTES) done(null)
      else chunks.push(chunk)
    })
    req.on('end', () => done(Buffer.concat(chunks).toString('utf8')))
    req.on('error', () => done(null))
  })

/** `text/plain` and `application/json` bodies both arrive: the frame skips the preflight with the first. A body that is not JSON reads as null, which the agent answers 400. */
export const themeReportMiddleware = (facts: Pick<MachineFacts, 'run'>, allowCommands: boolean, t3Origins: readonly string[] = DEFAULT_T3_ORIGINS) => {
  const origins = new Set(t3Origins)
  return async (req: IncomingMessage, res: ServerResponse, next: (error?: unknown) => void): Promise<void> => {
    const reply = (status: number, body?: unknown): void => send(req, origins, res, status, body)
    try {
      if (req.method === 'OPTIONS') return reply(204)
      if (req.method !== 'POST') return reply(405, { error: 'POST the theme report here' })
      if (!allowCommands) return reply(403, { error: 'This hub is read-only: command verbs are disabled' })
      const text = await readText(req)
      if (text === null) return reply(400, { error: 'The report body did not arrive in time or is too large' })
      const body: unknown = (() => {
        try {
          return JSON.parse(text)
        } catch {
          return null
        }
      })()
      const answer = await facts.run('theme-report', body).catch(() => null)
      if (answer === null) return reply(503, { error: 'No agent could take the report' })
      if (answer.ok === true) return reply(200, { ok: true })
      const status = answer.status === 400 || answer.status === 403 ? answer.status : 400
      reply(status, { error: typeof answer.error === 'string' ? answer.error : 'The report was refused' })
    } catch (error) {
      next(error)
    }
  }
}
