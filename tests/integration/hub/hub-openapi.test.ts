import { readFileSync } from 'node:fs'
import { parse } from 'yaml'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createHubApp, serviceMethods } from '../../../packages/hub/src/app.ts'
import { AGENT_LINK_PATH, LIVE_EVENTS_PATH } from '../../../packages/hub/src/agent-link.ts'
import { PAIR_REDEEM_PATH } from '../../../packages/hub/src/pairing.ts'
import { THEME_REPORT_PATH } from '../../../packages/hub/src/theme-report.ts'
import { AUTH_ROUTES } from '../../../packages/hub/src/auth-routes.ts'
import { CUSTOM_ROUTES } from '../../../packages/hub/src/openapi-routes.ts'
import { OPENAPI_EXCLUSIONS } from '../../helpers/openapi-exclusions.js'
import { declaredMethods, declaredServices, findQuerySchema, serviceSchemas, type OperationSchemas } from '../../../packages/hub/src/schemas.ts'
import { generateOpenApi, generateOpenApiDocument } from '../../../packages/hub/scripts/gen-openapi.ts'

const HTTP_VERBS = ['get', 'post', 'put', 'patch', 'delete']

interface Operation {
  tags: string[]
  summary?: string
  security?: Array<Record<string, unknown>>
  responses: Record<string, unknown>
}

interface Spec {
  openapi: string
  info: { version: string }
  servers: Array<{ url: string }>
  tags: Array<{ name: string }>
  paths: Record<string, Record<string, Operation>>
  components: { schemas: Record<string, unknown>; securitySchemes: Record<string, unknown> }
  'x-websockets': Array<{ path: string }>
}

/** The paths the spec documents outside the Feathers services (`openapi-routes.ts`). */
const CUSTOM_PATHS = new Set(CUSTOM_ROUTES.map((route) => route.path))
const isServicePath = (path: string): boolean => !CUSTOM_PATHS.has(path)

const ERROR_REF = '#/components/schemas/FeathersError'
/** The record schemas each tag owns, hoisted from its find (the `rows` find items are `Row`). */
const RECORDS: Record<string, string[]> = { rows: ['Row'], threads: ['Thread'], repos: ['Issue', 'Pull'], lessons: ['Lesson'] }
/** Schemas every tag may use: the error body, the sort direction and the per-value-type filters. */
const isShared = (name: string): boolean => name === 'FeathersError' || name === 'SortDirection' || /Filter\d*$/.test(name)

/** Every `$ref` target anywhere inside a value. */
const refs = (value: unknown): string[] => {
  if (Array.isArray(value)) return value.flatMap(refs)
  if (typeof value !== 'object' || value === null) return []
  return Object.entries(value).flatMap(([key, child]) => (key === '$ref' && typeof child === 'string' ? [child] : refs(child)))
}

/**
 * One generation of the document takes about 60 ms on an idle machine (#4875). A test that calls `spec()`
 * inside a loop over paths or `$ref`s generates it hundreds of times; read it once per test instead.
 */
const MAX_GENERATIONS_PER_TEST = 8
let generations = 0
const spec = (): Spec => {
  generations += 1
  return JSON.parse(JSON.stringify(generateOpenApiDocument()))
}

beforeEach(() => {
  generations = 0
})

// #4875: the tag-schema test called `spec()` once per `$ref` (276 times, 13.8 s at load 10) and hit its 60 s timeout at load 39 to 82.
afterEach(() => {
  expect(generations, 'spec() generations in this test: read the document once, outside the loop').toBeLessThanOrEqual(MAX_GENERATIONS_PER_TEST)
})

/** `METHOD /path` for every Feathers service operation in the spec (the custom routes have their own test). */
/** The first segment after `/api` of every path in the committed spec, in the order the spec lists them, each group once. */
const specSegments = (): string[] => [...new Set(Object.keys(spec().paths).flatMap((path) => /^\/api\/([a-z0-9-]+)/.exec(path)?.[1] ?? []))]

/** Each place the spec's groups and the table's groups disagree (#4011): an unlisted group, an unserved group, a path a cell still folds elsewhere, a different order. */
const topologyProblems = (served: string[], groups: string[], folds: string[]): string[] => [
  ...served.filter((segment) => !groups.includes(segment)).map((segment) => `the spec serves /api/${segment} and the table has no such group`),
  ...groups.filter((group) => !served.includes(group)).map((group) => `the table lists /api/${group} and the spec does not serve it`),
  ...folds.filter((segment) => served.includes(segment)).map((segment) => `the spec serves /api/${segment} and a "Takes today's paths" cell still folds it into another group`),
  ...(served.length === groups.length && served.every((segment) => groups.includes(segment)) && served.join(' ') !== groups.join(' ')
    ? [`the spec lists its groups as ${served.join(', ')} and the table as ${groups.join(', ')}`]
    : []),
]

/** The "Hub API" table of docs/architecture/topology.md: each row's group, and the first segments its "Takes today's paths" cell folds in. */
const topologyGroups = (): { groups: string[]; folds: string[] } => {
  const text = readFileSync(new URL('../../../docs/architecture/topology.md', import.meta.url), 'utf8')
  const section = text.slice(text.indexOf('### Hub API'), text.indexOf('### Lean-down decisions'))
  const groups: string[] = []
  const folds: string[] = []
  for (const line of section.split('\n')) {
    const cells = line.split('|').map((cell) => cell.trim())
    const group = /^`\/api\/([a-z0-9-]+)`$/.exec(cells[1] ?? '')?.[1]
    if (group === undefined) continue
    groups.push(group)
    for (const token of (cells[2] ?? '').matchAll(/`([^`]+)`/g)) {
      const segment = /^[a-z0-9-]+/.exec(token[1] ?? '')?.[0]
      if (segment !== undefined && segment !== group) folds.push(segment)
    }
  }
  return { groups, folds }
}

const specOperations = (): string[] =>
  Object.entries(spec().paths)
    .filter(([path]) => isServicePath(path))
    .flatMap(([path, item]) => Object.keys(item).filter((verb) => HTTP_VERBS.includes(verb)).map((verb) => `${verb.toUpperCase()} ${path}`))
    .sort()

/** True when a custom method acts on one record, so its path is `/api/<service>/{id}:<verb>`. */
const hasId = (path: string, method: string): boolean => {
  const table: Record<string, Record<string, OperationSchemas>> = serviceSchemas
  return Object.entries(table).some(([service, methods]) => `api/${service}` === path && methods[method]?.idSchema !== undefined)
}

/** The path parameter name a service's `get` uses for its id (`number` for the repos services, else `id`). */
const idNameOf = (path: string): string => {
  const table: Record<string, Record<string, OperationSchemas>> = serviceSchemas
  return Object.entries(table).find(([service]) => `api/${service}` === path)?.[1].get?.idName ?? 'id'
}

/** The operations Feathers REST exposes for each service the app registered, read from the app itself. */
const appOperations = (): string[] => {
  const app = createHubApp({ token: 't', version: '1' })
  const standard: Record<string, string> = { find: 'GET {p}', get: 'GET {p}/{id}', create: 'POST {p}', update: 'PUT {p}/{id}', patch: 'PATCH {p}/{id}', remove: 'DELETE {p}/{id}' }
  return Object.entries(serviceMethods(app))
    .flatMap(([path, methods]) =>
      methods.map((method) =>
        (standard[method] ?? `POST {p}${hasId(path, method) ? '/{id}' : ''}:${method}`)
          .replace('{id}', `{${idNameOf(path)}}`)
          .replace('{p}', `/${path.replace(/:([A-Za-z]+)/g, '{$1}')}`),
      ),
    )
    .sort()
}

/** Every object schema in the document that is a Feathers operator object (`$in` and `$ne` among its properties), as canonical JSON. */
const operatorObjects = (value: unknown): string[] => {
  if (Array.isArray(value)) return value.flatMap(operatorObjects)
  if (typeof value !== 'object' || value === null) return []
  const own = 'properties' in value && typeof value.properties === 'object' && value.properties !== null && '$in' in value.properties && '$ne' in value.properties ? [JSON.stringify(value)] : []
  return [...own, ...Object.values(value).flatMap(operatorObjects)]
}

describe('hub openapi.yaml', () => {
  it('holds each Feathers operator object once, in components, and every find parameter refers to it', () => {
    const found = operatorObjects(spec())
    expect(new Set(found).size).toBe(found.length)
    const filters = Object.keys(spec().components.schemas).filter((name) => name.endsWith('Filter'))
    expect(filters.length).toBeGreaterThan(0)
    const used = new Set(refs(spec().paths))
    for (const name of filters) expect(used.has(`#/components/schemas/${name}`), name).toBe(true)
  })

  it('equals the generated spec byte for byte (run `pnpm --filter @docketship/hub gen:openapi` to refresh)', () => {
    const committed = readFileSync(new URL('../../../packages/hub/openapi.yaml', import.meta.url), 'utf8')
    expect(committed).toBe(generateOpenApi())
  })

  it('is OpenAPI 3.1 and lists exactly the operations of the registered services', () => {
    expect(spec().openapi).toBe('3.1.0')
    expect(specOperations()).toEqual(appOperations())
    expect(specOperations()).toEqual([
      'GET /api/api-tokens',
      'GET /api/asks',
      'GET /api/bugs',
      'GET /api/doctor',
      'GET /api/env',
      'GET /api/flow',
      'GET /api/frame/{id}',
      'GET /api/hub-resource/{id}',
      'GET /api/journal',
      'GET /api/lessons',
      'GET /api/lessons/{id}',
      'GET /api/lifecycle',
      'GET /api/limits',
      'GET /api/limits/model-select',
      'GET /api/limits/providers',
      'GET /api/limits/{id}',
      'GET /api/machine/{id}',
      'GET /api/machines/{id}',
      'GET /api/me/prefs',
      'GET /api/me/viewer',
      'GET /api/merge-lane',
      'GET /api/order/{repo}',
      'GET /api/policy-ceiling',
      'GET /api/recurring',
      'GET /api/replay/stats',
      'GET /api/repo-settings',
      'GET /api/repo-settings/{id}',
      'GET /api/repos/autostart',
      'GET /api/repos/projects',
      'GET /api/repos/{owner}/{name}/issues',
      'GET /api/repos/{owner}/{name}/issues/{number}',
      'GET /api/repos/{owner}/{name}/pulls',
      'GET /api/repos/{owner}/{name}/pulls/{number}',
      'GET /api/repos/{owner}/{name}/pulls/{number}/checks',
      'GET /api/row-log',
      'GET /api/rows',
      'GET /api/rows/seen',
      'GET /api/rows/seen/{login}',
      'GET /api/rows/{id}',
      'GET /api/rows/{id}/attempt-room',
      'GET /api/rows/{id}/files',
      'GET /api/rows/{id}/lifecycle',
      'GET /api/rows/{id}/log',
      'GET /api/rows/{id}/path',
      'GET /api/runway',
      'GET /api/scorecard',
      'GET /api/server-stop',
      'GET /api/sessions',
      'GET /api/setup',
      'GET /api/setup-page',
      'GET /api/status-review',
      'GET /api/story-budget',
      'GET /api/system',
      'GET /api/system/activity',
      'GET /api/system/readiness',
      'GET /api/system/updater',
      'GET /api/system/{id}',
      'GET /api/templates',
      'GET /api/threads',
      'GET /api/threads/{id}',
      'GET /api/threads/{id}/replay',
      'GET /api/threads/{id}/replay/export',
      'GET /api/touchpoints',
      'GET /api/views',
      'GET /api/walkthrough',
      'PATCH /api/lessons/{id}',
      'PATCH /api/rows/seen/{login}',
      'POST /api/api-tokens',
      'POST /api/api-tokens/{id}:revoke',
      'POST /api/asks/{id}:answer',
      'POST /api/asks:backfill',
      'POST /api/bugs:retier',
      'POST /api/env:ask-why',
      'POST /api/env:rerun-release',
      'POST /api/journal:review',
      'POST /api/lessons',
      'POST /api/lessons/{id}:accept',
      'POST /api/lessons/{id}:fetch',
      'POST /api/lessons/{id}:promote',
      'POST /api/lessons/{id}:retire',
      'POST /api/limits/budget:turn',
      'POST /api/limits/model-select:reset',
      'POST /api/limits/model-select:save',
      'POST /api/limits:autostart',
      'POST /api/limits:reset',
      'POST /api/limits:save',
      'POST /api/machine:sync-theme',
      'POST /api/machines/{id}:journey',
      'POST /api/machines/{id}:probe',
      'POST /api/machines/{id}:revoke',
      'POST /api/me/prefs',
      'POST /api/merge-lane:pause',
      'POST /api/merge-lane:resume',
      'POST /api/repo-settings:add',
      'POST /api/repo-settings:switch',
      'POST /api/repos/autostart:save',
      'POST /api/repos/{owner}/{name}:token',
      'POST /api/rows/bindings',
      'POST /api/rows/{id}/log',
      'POST /api/rows/{id}:accept-item',
      'POST /api/rows/{id}:activate',
      'POST /api/rows/{id}:answer',
      'POST /api/rows/{id}:answer-input',
      'POST /api/rows/{id}:answer-with-text',
      'POST /api/rows/{id}:approve',
      'POST /api/rows/{id}:bind',
      'POST /api/rows/{id}:cancel',
      'POST /api/rows/{id}:close',
      'POST /api/rows/{id}:close-pr',
      'POST /api/rows/{id}:comment-line',
      'POST /api/rows/{id}:define',
      'POST /api/rows/{id}:discuss',
      'POST /api/rows/{id}:dismiss',
      'POST /api/rows/{id}:file-follow-up',
      'POST /api/rows/{id}:fix',
      'POST /api/rows/{id}:flag',
      'POST /api/rows/{id}:keep-attempt',
      'POST /api/rows/{id}:mark-reviewed',
      'POST /api/rows/{id}:merge',
      'POST /api/rows/{id}:merge-now',
      'POST /api/rows/{id}:move-to-top',
      'POST /api/rows/{id}:open',
      'POST /api/rows/{id}:promote',
      'POST /api/rows/{id}:relaunch-attempt',
      'POST /api/rows/{id}:release',
      'POST /api/rows/{id}:reopen',
      'POST /api/rows/{id}:reply',
      'POST /api/rows/{id}:repro',
      'POST /api/rows/{id}:rerun-checks',
      'POST /api/rows/{id}:resolve-conflict',
      'POST /api/rows/{id}:restore',
      'POST /api/rows/{id}:resume',
      'POST /api/rows/{id}:retire',
      'POST /api/rows/{id}:retire-lesson',
      'POST /api/rows/{id}:retry',
      'POST /api/rows/{id}:review',
      'POST /api/rows/{id}:settle',
      'POST /api/rows/{id}:snooze',
      'POST /api/rows/{id}:start',
      'POST /api/rows/{id}:start-attempts',
      'POST /api/rows/{id}:start-new',
      'POST /api/rows/{id}:start-now',
      'POST /api/rows/{id}:stop',
      'POST /api/rows/{id}:thread-on-this',
      'POST /api/rows/{id}:turn-on',
      'POST /api/rows/{id}:unblock',
      'POST /api/rows/{id}:undefer',
      'POST /api/rows/{id}:unsnooze',
      'POST /api/rows/{id}:verify',
      'POST /api/scorecard:backfill',
      'POST /api/server-stop:save',
      'POST /api/sessions/{id}:revoke',
      'POST /api/setup-page:go',
      'POST /api/setup-page:pair',
      'POST /api/setup:apply-first-view',
      'POST /api/setup:apply-repo-setup',
      'POST /api/setup:apply-repos',
      'POST /api/setup:record-choice',
      'POST /api/setup:sign-in',
      'POST /api/status-review:save',
      'POST /api/story-budget:reset',
      'POST /api/story-budget:save',
      'POST /api/system:fix-error',
      'POST /api/system:presence',
      'POST /api/system:refresh',
      'POST /api/system:revoke',
      'POST /api/templates:reset',
      'POST /api/templates:save',
      'POST /api/threads/{id}:delete',
      'POST /api/threads/{id}:interrupt',
      'POST /api/threads/{id}:message',
      'POST /api/threads/{id}:open',
      'POST /api/threads/{id}:review-with-ai',
      'POST /api/threads/{id}:settle',
      'POST /api/threads/{id}:suggest-improvement',
      'POST /api/views:delete',
      'POST /api/views:save',
      'POST /api/views:share',
      'POST /api/walkthrough:dismiss',
      'POST /api/walkthrough:file',
      'PUT /api/order/{repo}',
    ])
  })

  it('names the row log path parameter id, with the schema of GET /api/rows/{id}', () => {
    const param = (path: string) => ((spec().paths[path]?.get as unknown) as { parameters: Array<{ name: string; in: string; schema: unknown }> }).parameters.find((p) => p.in === 'path')
    expect(param('/api/rows/{id}/log')?.name).toBe('id')
    expect(param('/api/rows/{id}/log')).toEqual(param('/api/rows/{id}'))
    expect(spec().paths['/api/rows/{subject}/log']).toBeUndefined()
  })

  // STL-7: the story path route takes the same row id as the log, and answers the path object the page draws.
  it('documents GET /api/rows/{id}/path with the row id of GET /api/rows/{id} and a path of steps as its answer', () => {
    const getOf = (path: string): unknown => spec().paths[path]?.get
    const idParameter = (path: string): unknown => {
      const operation = getOf(path)
      return typeof operation === 'object' && operation !== null && 'parameters' in operation && Array.isArray(operation.parameters) ? operation.parameters.find((p: unknown) => typeof p === 'object' && p !== null && 'in' in p && p.in === 'path') : undefined
    }
    expect(idParameter('/api/rows/{id}/path')).toMatchObject({ name: 'id', required: true })
    expect(idParameter('/api/rows/{id}/path')).toEqual(idParameter('/api/rows/{id}'))
    expect(getOf('/api/rows/{id}/path')).toMatchObject({ responses: { 200: { content: { 'application/json': { schema: { properties: { subject: {}, kind: {}, current: {}, steps: { type: 'array' }, summary: { properties: { phase: {}, sinceMs: {}, totals: {}, loops: { type: 'array' }, emptyTurns: {}, emptyRun: {}, looping: {} } } } } } } } } })
    expect(spec().paths['/api/rows/{subject}/path']).toBeUndefined()
  })

  // STL-9: the flow route takes since, repo and kind, and answers edges, loops, empty turns, the stories looping now and the totals.
  it('documents GET /api/flow with its three query parameters and the flow as its answer', () => {
    const get = spec().paths['/api/flow']?.get as unknown as { parameters: Array<{ name: string; in: string; required?: boolean }> } | undefined
    expect(get?.parameters.filter((p) => p.in === 'query').map((p) => [p.name, p.required === true])).toEqual([['since', false], ['repo', false], ['kind', false]])
    expect(get).toMatchObject({ responses: { 200: { content: { 'application/json': { schema: { properties: { kind: {}, stories: {}, edges: { type: 'array' }, loops: { type: 'array' }, emptyTurns: {}, loopingNow: { type: 'array' }, totals: {} } } } } } } })
  })

  it('tags every service operation with the first path segment after /api', () => {
    for (const [path, item] of Object.entries(spec().paths)) {
      if (!isServicePath(path)) continue
      const segment = path.replace(/^\/api\//, '').split(/[/:]/)[0]
      for (const [verb, operation] of Object.entries(item)) {
        if (HTTP_VERBS.includes(verb)) expect(operation.tags, `${verb} ${path}`).toEqual([segment])
      }
    }
  })

  // #4011: the path groups are the ones docs/architecture/topology.md, "Hub API" lists, in its order. The guard reads both ways:
  // a spec group the table lacks fails, a table group the spec lacks fails, and so does a path a cell still folds into another group.
  it('serves the path groups of the topology.md "Hub API" table, all of them and only them, in the table order', () => {
    const { groups, folds } = topologyGroups()
    expect(topologyProblems(specSegments(), groups, folds)).toEqual([])
  })

  it('reads the group list from topology.md and reports each way the spec and the table disagree', () => {
    const { groups, folds } = topologyGroups()
    expect(groups).toEqual(expect.arrayContaining(['rows', 'views', 'me', 'repos', 'templates', 'limits', 'setup', 'theme', 'frame', 'system', 'threads', 'asks', 'machines', 'docs']))
    expect(folds).toEqual(expect.arrayContaining(['presence', 'health', 'sync', 'refresh']))
    expect(topologyProblems([...groups, 'no-such-group'], groups, folds)).toEqual(['the spec serves /api/no-such-group and the table has no such group'])
    expect(topologyProblems(groups.slice(1), groups, folds)).toEqual([`the table lists /api/${groups[0]} and the spec does not serve it`])
    expect(topologyProblems([...groups, 'health'], groups, folds)).toEqual([
      'the spec serves /api/health and the table has no such group',
      `the spec serves /api/health and a "Takes today's paths" cell still folds it into another group`,
    ])
    expect(topologyProblems([groups[1] ?? '', groups[0] ?? '', ...groups.slice(2)], groups, folds)).toHaveLength(1)
  })

  it('declares a query schema for every service that has find', () => {
    const withFind = declaredServices().filter((service) => declaredMethods(service).includes('find'))
    expect(withFind.length).toBeGreaterThan(0)
    for (const service of withFind) expect(findQuerySchema(service), `${service}.find`).toBeDefined()
  })

  it('documents 400, 401, 404 and 405 with the shared error schema on every service operation', () => {
    for (const [path, item] of Object.entries(spec().paths)) {
      if (!isServicePath(path)) continue
      for (const [verb, operation] of Object.entries(item)) {
        if (!HTTP_VERBS.includes(verb)) continue
        for (const status of ['400', '401', '404', '405']) {
          expect(refs(operation.responses[status]), `${verb} ${path} ${status}`).toEqual([ERROR_REF])
        }
      }
    }
    const error = spec().components.schemas.FeathersError as { properties: Record<string, unknown> }
    expect(Object.keys(error.properties).sort()).toEqual(['className', 'code', 'data', 'message', 'name'])
  })

  it('lets each tag reference only its own group schemas, the record schemas it owns, and the shared schemas', () => {
    const document = spec()
    for (const [path, item] of Object.entries(document.paths)) {
      if (!isServicePath(path)) continue
      for (const [verb, operation] of Object.entries(item)) {
        if (!HTTP_VERBS.includes(verb)) continue
        const tag = operation.tags[0] ?? ''
        const group = tag.charAt(0).toUpperCase() + tag.slice(1)
        for (const ref of refs(operation)) {
          const name = ref.replace('#/components/schemas/', '')
          expect(isShared(name) || name.startsWith(group) || (RECORDS[tag] ?? []).includes(name), `${verb} ${path} ${ref}`).toBe(true)
          expect(ref in { [ERROR_REF]: 1 } || document.components.schemas[ref.replace('#/components/schemas/', '')] !== undefined, `${ref} resolves`).toBe(true)
        }
      }
    }
  })
})

describe('query parameter styles (OpenAPI 3.1 validators)', () => {
  const parameters = () =>
    Object.values(spec().paths).flatMap((ops) => Object.values(ops).flatMap((op) => ((op as { parameters?: Array<{ name: string; in: string; style?: string; schema: { type?: string; items?: unknown } }> }).parameters ?? [])))

  it('gives deepObject only to object parameters, and form with explode to arrays', () => {
    for (const p of parameters().filter((x) => x.in === 'query')) {
      if (p.style === 'deepObject') expect(p.schema.type, p.name).toBe('object')
      if (p.schema.type === 'array') expect([p.name, p.style], p.name).toEqual([p.name, 'form'])
    }
  })

  it('offers no $select, $sort or $or on a service with no selectable fields, so no schema matches nothing', () => {
    expect(JSON.stringify(spec())).not.toContain('"not":{}')
  })
})

/** The path a mounted Express layer answers, from its regexp (`/^\\/api\\/theme\\/report\\/?(?=\\/|$)/i` is `/api/theme/report`); undefined for a layer mounted at the root. */
const mountedPath = (layer: { regexp: RegExp }): string | undefined => {
  const match = /^\^((?:\\\/(?:[A-Za-z0-9_:-]|\\\.)+)+)\\\/\?\(\?=\\\/\|\$\)$/.exec(layer.regexp.source)
  return match?.[1]?.replaceAll('\\/', '/').replaceAll('\\.', '.')
}

/** The routes `page.ts` answers inside its one root middleware: every `path === '/x'` literal and every `SHELL_PATHS` entry. */
const pageRoutes = (): string[] => {
  const source = readFileSync(new URL('../../../packages/hub/src/page.ts', import.meta.url), 'utf8')
  const literals = [...source.matchAll(/path === '(\/[^']*)'/g)].map((match) => match[1] ?? '')
  const shell = /SHELL_PATHS: ReadonlySet<string> = new Set\(\[([^\]]*)\]\)/.exec(source)?.[1] ?? ''
  return [...new Set([...literals, ...[...shell.matchAll(/'(\/[^']*)'/g)].map((match) => match[1] ?? '')])].sort()
}

describe('the routes outside the Feathers services (#3302)', () => {
  const documentedIn = (document: Spec) => (path: string): boolean => path in document.paths || path in OPENAPI_EXCLUSIONS

  it('documents or excludes, with a reason, every path mounted on the Express router stack', () => {
    const documented = documentedIn(spec())
    const app = createHubApp({ token: 't', version: '1' }) as unknown as { _router: { stack: Array<{ regexp: RegExp }> } }
    const mounted = [...new Set(app._router.stack.flatMap((layer) => mountedPath(layer) ?? []))].sort()
    expect(mounted).toContain('/api/theme/report')
    expect(mounted).toContain('/pair/redeem')
    expect(mounted).toContain('/api/openapi.json')
    expect(mounted).toContain('/api/docs')
    for (const path of mounted) expect(documented(path), `${path} is in neither the spec nor OPENAPI_EXCLUSIONS`).toBe(true)
  })

  it('documents or excludes every route the page middleware answers (`page.ts`)', () => {
    const documented = documentedIn(spec())
    const routes = pageRoutes()
    expect(routes).toEqual(expect.arrayContaining(['/login', '/sentry-tunnel', '/api/build', '/', '/settings']))
    for (const path of routes) expect(documented(path), `${path} is in neither the spec nor OPENAPI_EXCLUSIONS`).toBe(true)
  })

  it('spells the paths of the pairing, theme-report and WebSocket routes as the modules that serve them do', () => {
    expect([PAIR_REDEEM_PATH, THEME_REPORT_PATH].every((path) => path in spec().paths)).toBe(true)
    expect(spec()['x-websockets'].map((socket) => socket.path)).toEqual([AGENT_LINK_PATH, LIVE_EVENTS_PATH])
  })

  it('describes the two WebSocket routes in x-websockets', () => {
    expect(spec()['x-websockets'].map((socket) => socket.path).sort()).toEqual([AGENT_LINK_PATH, LIVE_EVENTS_PATH].sort())
  })

  it('gives every exclusion a reason and no exclusion a path the spec also documents', () => {
    const { paths } = spec()
    for (const [path, reason] of Object.entries(OPENAPI_EXCLUSIONS)) {
      expect(reason.length, path).toBeGreaterThan(10)
      expect(path in paths, `${path} is excluded and documented`).toBe(false)
    }
  })

  it('gives every operation a summary and a tag the spec lists', () => {
    const tags = new Set(spec().tags.map((tag) => tag.name))
    for (const [path, item] of Object.entries(spec().paths)) {
      for (const [verb, operation] of Object.entries(item)) {
        if (!HTTP_VERBS.includes(verb)) continue
        expect((operation.summary ?? '').length, `${verb} ${path} summary`).toBeGreaterThan(0)
        expect(operation.tags.length, `${verb} ${path} tags`).toBe(1)
        expect(tags.has(operation.tags[0] ?? ''), `${verb} ${path} tag`).toBe(true)
      }
    }
  })
})

describe('credentials in the spec (#3302)', () => {
  const root = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as { version: string }

  it('sets info.version to the package.json version, in the generated document and in the committed yaml', () => {
    expect(spec().info.version).toBe(root.version)
    const committed = parse(readFileSync(new URL('../../../packages/hub/openapi.yaml', import.meta.url), 'utf8')) as Spec
    expect(committed.info.version).toBe(root.version)
  })

  it('declares the cookie, the API token and the machine token, and the relative server /', () => {
    const schemes = spec().components.securitySchemes
    expect(Object.keys(schemes)).toEqual(expect.arrayContaining(['cookieAuth', 'apiToken', 'machineToken']))
    expect(schemes.cookieAuth).toMatchObject({ type: 'apiKey', in: 'cookie' })
    expect(schemes.apiToken).toMatchObject({ type: 'http', scheme: 'bearer' })
    expect(spec().servers).toEqual([expect.objectContaining({ url: '/' })])
  })

  it('lists on each service operation the schemes of the kinds the auth table gives its route, plus the shared bearer', () => {
    const post = spec().paths['/api/repos/{owner}/{name}:token']?.post
    // docketship#21: a `write` API token, the credential `join` writes, reaches the installation token route too.
    expect(post?.security).toEqual([{ apiToken: [] }, { machineToken: [] }, { bearerAuth: [] }])
    const merge = spec().paths['/api/rows/{id}:merge']?.post
    expect(merge?.security).toEqual([{ cookieAuth: [] }, { apiToken: [] }, { bearerAuth: [] }])
    const find = spec().paths['/api/rows']?.get
    expect(find?.security).toEqual([{ cookieAuth: [] }, { apiToken: [] }, { machineToken: [] }, { bearerAuth: [] }])
    expect(Object.keys(AUTH_ROUTES)).toContain('rows:merge')
  })
})
