// #3302: `GET /api/openapi.json` serves the hub's OpenAPI document and `GET /api/docs` serves a Swagger UI page that reads it.
// The Swagger UI script and stylesheet come from the bundled `swagger-ui-dist` package, never a CDN, so the page works on a Mac with no outside network.
// `app.ts` mounts both after the credential checks, so a request reaching either already holds a session, an API token or the shared bearer.
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { MethodNotAllowed, NotFound, Unavailable } from '@feathersjs/errors'
import { buildOpenApiDocument } from './openapi.ts'

type Next = (error?: unknown) => void

export const OPENAPI_PATH = '/api/openapi.json'
export const DOCS_PATH = '/api/docs'

/** The files of `swagger-ui-dist` the docs page loads, with their content types. Any other name answers 404. */
const SWAGGER_FILES: Readonly<Record<string, string>> = {
  'swagger-ui-bundle.js': 'text/javascript; charset=utf-8',
  'swagger-ui.css': 'text/css; charset=utf-8',
  'favicon-32x32.png': 'image/png',
  'favicon-16x16.png': 'image/png',
}

const swaggerDirectory = (): string => dirname(createRequire(import.meta.url).resolve('swagger-ui-dist/package.json'))

/** The docs page: Swagger UI reading `/api/openapi.json` from the same origin, so the session cookie goes with each call. */
const docsHtml = (): string => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Docketship hub API</title>
<link rel="icon" type="image/png" href="${DOCS_PATH}/favicon-32x32.png">
<link rel="stylesheet" href="${DOCS_PATH}/swagger-ui.css">
</head>
<body>
<div id="swagger-ui"></div>
<script src="${DOCS_PATH}/swagger-ui-bundle.js"></script>
<script>
window.ui = SwaggerUIBundle({
  url: '${OPENAPI_PATH}',
  dom_id: '#swagger-ui',
  deepLinking: true,
  requestInterceptor: function (request) {
    request.credentials = 'same-origin'
    return request
  }
})
</script>
</body>
</html>
`

/** The `/api/openapi.json` handler: the document for `version`, built on the first request and kept. */
export const openApiMiddleware = (version: string) => {
  let body: string | undefined
  return (req: IncomingMessage, res: ServerResponse, next: Next): void => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next(new MethodNotAllowed(`${OPENAPI_PATH} answers GET`))
    body ??= JSON.stringify(buildOpenApiDocument(version))
    res.statusCode = 200
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.setHeader('Cache-Control', 'no-store')
    res.end(req.method === 'HEAD' ? undefined : body)
  }
}

/** The `/api/docs` handler: the page at the mount point, and the bundled Swagger UI files below it. */
export const docsMiddleware = () => {
  // Resolved on the first file request, not at start-up: a hub bundled into a folder with no node_modules (the sandbox) still starts, and only the docs files answer 503.
  let directory: string | undefined
  return (req: IncomingMessage, res: ServerResponse, next: Next): void => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next(new MethodNotAllowed(`${DOCS_PATH} answers GET`))
    // Mounted at `/api/docs`, so `req.url` is the rest of the path: `/` or `` for the page, `/<file>` for a bundled file.
    const rest = (req.url ?? '/').split('?')[0] ?? '/'
    const send = (type: string, content: string | Buffer, cache: string): void => {
      res.statusCode = 200
      res.setHeader('Content-Type', type)
      res.setHeader('Cache-Control', cache)
      res.end(req.method === 'HEAD' ? undefined : content)
    }
    if (rest === '/' || rest === '') return send('text/html; charset=utf-8', docsHtml(), 'no-store')
    // An own-property lookup on a fixed allowlist: a name that climbs out of the folder, or that Swagger UI does not ship, is not in it.
    const name = rest.slice(1)
    const type = Object.hasOwn(SWAGGER_FILES, name) ? SWAGGER_FILES[name] : undefined
    if (type === undefined) return next(new NotFound(`Swagger UI ships no file ${JSON.stringify(name)}`))
    try {
      directory ??= swaggerDirectory()
    } catch {
      return next(new Unavailable('The swagger-ui-dist package is not installed with this hub'))
    }
    readFile(join(directory, name)).then((content) => send(type, content, 'public, max-age=3600'), next)
  }
}
