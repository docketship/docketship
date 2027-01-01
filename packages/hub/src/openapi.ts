// The OpenAPI 3.1 document of the hub, built from the zod schemas (`schemas.ts`), the credential table (`auth-routes.ts`) and the custom routes (`openapi-routes.ts`).
// `scripts/gen-openapi.ts` writes it to packages/hub/openapi.yaml; the hub serves it at GET /api/openapi.json (#3302).
import { z } from 'zod'
import { AUTH_ROUTES, routeKey, type Credential } from './auth-routes.ts'
import { CUSTOM_ROUTES, WEBSOCKETS, type CustomRoute, type SchemeName } from './openapi-routes.ts'
import { FeathersErrorSchema, serviceSchemas, type OperationSchemas } from './schemas.ts'

type Json = Record<string, unknown>

const jsonSchema = (schema: z.ZodType): Json => {
  const { $schema: _draft, ...rest } = z.toJSONSchema(schema, { target: 'draft-2020-12', io: 'input' })
  return rest
}

const outputSchema = (schema: z.ZodType): Json => {
  const { $schema: _draft, ...rest } = z.toJSONSchema(schema, { target: 'draft-2020-12' })
  return rest
}

const jsonBody = (schema: Json): Json => ({ content: { 'application/json': { schema } } })

/** One line per path group (topology.md "Hub API"): what the group's resource is. */
const TAG_DESCRIPTIONS: Record<string, string> = {
  system: 'The hub itself: its version and policy, the page health strip (get health), why it may be behind develop (system/updater), the running-thread counts per machine from the agents\' samples (system/activity), the Fix thread an error toast starts (system:fix-error), and a refresh verb',
  rows: 'Picker rows derived from the GitHub mirror and agent threads, the verbs that write the shared ledger and start queue, each row\'s status log and the binding of a thread to its row (rows/bindings) and what each viewer acknowledged or saw as new, keyed by GitHub login (rows/seen)',
  frame: 'The wall frame\'s supply block, token outlook and recent closes',
  runway: 'How long each subscription account, the pool and the OpenRouter week last at the current pace, with a 24-hour series',
  order: 'the owner\'s priority order of a repo\'s epics and stories, and the write that stores a new one',
  env: 'The picker home\'s environment state: machine health, thread slots with the reserve, pace chips',
  theme: 'The T3 Code theme report the setup frame posts (theme/report), authorised by its one-time token',
  me: 'The signed-in caller: who is looking and the role that gives them (me/viewer), and the shared prefs the bridges and the page keep with the write that sets one (me/prefs)',
  touchpoints: 'Open points where an approved story waits on a person, counted by class',
  'hub-resource': 'The hub process\'s own heap and rss, with an optional garbage collection first',
  limits: 'The thread limits Settings saves, the numbers in force, running threads and the hour\'s autostarts, the autostart pause, the provider catalog the Start controls offer (limits/providers), the story turn the Stop hook counts (limits/budget), and the autostart model selector override with the provider catalog its cells choose from (limits/model-select)',
  'repo-settings': 'The registry repos and the switch that turns each on or off',
  templates: 'The Start, Answer and other message templates, and the personal copy a Settings save writes',
  views: 'The saved views of the page: the personal layer and the shared default config',
  threads: 'T3 threads the connected agents report, and the commands sent to them',
  repos: 'Mirrored issues and pull requests of allowlisted repos, App installation tokens, and the ordered repos autostart may start in (repos/autostart), and the registry projects with the counts of their rows (repos/projects)',
  auth: 'Sign-in, passkeys and the owner password: the routes that mint the session cookie',
  setup: 'Joining a machine, the T3 theme report and the browser error relay, plus the setup service',
  sessions: 'Browser sign-ins the owner can list and revoke',
  'api-tokens': 'Named API tokens for scripts: create, list and revoke',
  lessons: 'Lessons one thread learned, stored in the hub: read one by id, list, add, store a state, and record a use',
}

const SCALAR = new Set(['integer', 'number', 'string', 'boolean'])

/** The OpenAPI 3.1 `style` a query parameter of this JSON Schema type takes: deepObject for an object (`$sort[id]=1`), form with explode for an array (`$select=a&$select=b`), the default for a scalar. */
const styleOf = (type: unknown): Json => (type === 'object' ? { style: 'deepObject', explode: true } : type === 'array' ? { style: 'form', explode: true } : {})

/** A top-level query property becomes one parameter, styled by its type (`styleOf`). */
const queryParameters = (query: z.ZodType): Json[] => {
  const properties = jsonSchema(query).properties
  if (typeof properties !== 'object' || properties === null) return []
  return Object.entries(properties).map(([name, schema]) => {
    const type = typeof schema === 'object' && schema !== null && 'type' in schema ? schema.type : undefined
    return { name, in: 'query', required: false, ...(typeof type === 'string' && SCALAR.has(type) ? {} : styleOf(type)), schema }
  })
}

const errorResponse = (description: string): Json => ({ description, ...jsonBody({ $ref: '#/components/schemas/FeathersError' }) })

/** The route parameters of a service key: `repos/:owner/:name/issues` has `owner` and `name`. */
const routeParams = (service: string): string[] => service.split('/').flatMap((segment) => (segment.startsWith(':') ? [segment.slice(1)] : []))

/** The tag of a service: the first segment of its key. */
const tagOf = (service: string): string => service.split('/')[0] ?? service

/** `repos.pulls.get` for `repos/:owner/:name/pulls`: the key's literal segments. */
const operationIdOf = (service: string, method: string): string => [...service.split('/').filter((segment) => !segment.startsWith(':')), method].join('.')

/** The scheme each credential kind presents. */
const SCHEME_OF: Record<Credential, SchemeName> = { session: 'cookieAuth', 'api-read': 'apiToken', 'api-write': 'apiToken', machine: 'machineToken' }

/** The security alternatives of a route: the scheme of each credential kind the table lets reach it, then the shared bearer, which reaches every route. */
const securityOf = (service: string, method: string): Json[] => {
  const schemes = [...new Set((AUTH_ROUTES[routeKey(service, method)] ?? []).map((kind) => SCHEME_OF[kind]))]
  return [...schemes, 'bearerAuth' as const].map((name) => ({ [name]: [] }))
}

const operationOf = (service: string, method: string, def: OperationSchemas): { path: string; verb: 'get' | 'post' | 'patch' | 'put'; operation: Json } => {
  const base = `/api/${service.replace(/:([A-Za-z]+)/g, '{$1}')}`
  const idName = def.idName ?? 'id'
  // A custom method with an idSchema acts on one record: `POST /api/<service>/{id}:<verb>`.
  // `create` is `POST <service>`, `patch` is `PATCH <service>/{id}` (docketship#2229: `bindings`, `seen`, the row log's marker write) and `update` is `PUT <service>/{id}` (docketship#2952: `order`).
  const path = method === 'find' || method === 'create' ? base : method === 'get' || method === 'patch' || method === 'update' ? `${base}/{${idName}}` : def.idSchema !== undefined ? `${base}/{${idName}}:${method}` : `${base}:${method}`
  const verb = method === 'find' || method === 'get' ? 'get' : method === 'patch' ? 'patch' : method === 'update' ? 'put' : 'post'
  // A `find` under a route template (`rows/:id/log`) takes its route parameter's schema from `idSchema`.
  const routeSchema = (name: string): Json => ((method === 'find' || method === 'create') && name === idName && def.idSchema !== undefined ? jsonSchema(def.idSchema) : { type: name === 'number' ? 'integer' : 'string' })
  const parameters: Json[] = routeParams(service).map((name) => ({ name, in: 'path', required: true, schema: routeSchema(name) }))
  if (def.idSchema !== undefined && method !== 'find' && method !== 'create' && !routeParams(service).includes(idName)) parameters.push({ name: idName, in: 'path', required: true, schema: jsonSchema(def.idSchema ?? z.string()) })
  // `query` is a find's filters, or a get's options (`system` `get('health')` takes `project`).
  if (def.query !== undefined) parameters.push(...queryParameters(def.query))
  const operation: Json = {
    tags: [tagOf(service)],
    operationId: operationIdOf(service, method),
    summary: def.summary,
    security: securityOf(service, method),
    ...(parameters.length > 0 ? { parameters } : {}),
    ...(def.data !== undefined ? { requestBody: { required: true, ...jsonBody(jsonSchema(def.data)) } } : {}),
    responses: {
      [method === 'create' ? '201' : '200']: { description: method === 'create' ? 'Created' : 'OK', ...jsonBody(outputSchema(def.result)) },
      '400': errorResponse('Invalid query, id or body'),
      '401': errorResponse('Missing or wrong credential'),
      '403': errorResponse('The credential does not reach this route (the table in docs/security.md)'),
      '404': errorResponse('No such path or id'),
      '405': errorResponse('The service does not declare this method'),
    },
  }
  return { path, verb, operation }
}


const isJson = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value)

const ref = (name: string): Json => ({ $ref: `#/components/schemas/${name}` })

/** The same value without any `description`, so two fields that differ only in their docs share one component. */
const withoutDescriptions = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(withoutDescriptions)
  if (!isJson(value)) return value
  return Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'description').map(([key, child]) => [key, withoutDescriptions(child)]))
}

const pascal = (text: string): string => text.replace(/[^A-Za-z0-9]+(.)?/g, (_, next: string | undefined) => (next ?? '').toUpperCase()).replace(/^./, (c) => c.toUpperCase())

/** True for the Feathers operator object zod emits for a field: `$in`, `$nin`, `$lt`, `$lte`, `$gt`, `$gte`, `$ne` and nothing else. */
const isOperatorObject = (node: unknown): node is Json => isJson(node) && node.type === 'object' && isJson(node.properties) && '$in' in node.properties && '$ne' in node.properties && node.additionalProperties === false

/** A field's `anyOf: [value, operators]`, or undefined when the node is not one. */
const filterOf = (node: unknown): { value: unknown; operators: Json } | undefined => {
  if (!isJson(node) || !Array.isArray(node.anyOf) || node.anyOf.length !== 2) return undefined
  const [value, operators] = node.anyOf
  return isOperatorObject(operators) ? { value, operators } : undefined
}

/** The component name for a field's value schema: its JSON type when it is a plain scalar, else the field's own name. */
const filterName = (value: unknown, field: string): string => {
  const text = JSON.stringify(withoutDescriptions(value))
  const plain = isJson(value) && Object.keys(withoutDescriptions(value) as Json).length === 1 && typeof value.type === 'string' ? value.type : undefined
  if (plain !== undefined) return `${pascal(plain)}Filter`
  if (text.includes('"boolean"')) return 'BooleanFilter'
  return `${pascal(field)}Filter`
}

const SORT_DIRECTION = 'SortDirection'

/**
 * Moves what the generated document repeats into `components/schemas`: one filter schema per field value type (the value or its Feathers operators),
 * one `SortDirection` for every `$sort` entry, and each find's record schema (also the schema of the matching `get` and of a verb that returns it).
 * The served validation is the zod schemas; only the document changes.
 */
const hoist = (paths: Record<string, Json>, components: Record<string, Json>): void => {
  const filters = new Map<string, string>()
  const filterNamed = (value: unknown, operators: Json, field: string): string => {
    const key = JSON.stringify(withoutDescriptions(value))
    const known = filters.get(key)
    if (known !== undefined) return known
    const base = filterName(value, field)
    let name = base
    for (let n = 2; name in components; n += 1) name = `${base}${n}`
    filters.set(key, name)
    components[name] = { anyOf: [withoutDescriptions(value) as Json, withoutDescriptions(operators) as Json] }
    return name
  }

  // Walks every node; `field` is the property or parameter name the node sits under, `sort` is true inside a `$sort` schema.
  const walk = (node: unknown, field: string, sort: boolean): unknown => {
    if (Array.isArray(node)) return node.map((child) => walk(child, field, sort))
    if (!isJson(node)) return node
    const filter = filterOf(node)
    if (filter !== undefined) {
      const description = isJson(filter.value) && typeof filter.value.description === 'string' ? { description: filter.value.description } : {}
      return { ...description, ...ref(filterNamed(filter.value, filter.operators, field)) }
    }
    return Object.fromEntries(
      Object.entries(node).map(([key, child]) => {
        if (sort && key === 'properties' && isJson(child)) return [key, Object.fromEntries(Object.keys(child).map((name) => [name, ref(SORT_DIRECTION)]))]
        if (key === 'properties' && isJson(child)) return [key, Object.fromEntries(Object.entries(child).map(([name, value]) => [name, walk(value, name, false)]))]
        if (key === 'schema' && isJson(child) && typeof node.name === 'string') return [key, walk(child, node.name, node.name === '$sort')]
        return [key, walk(child, field, sort)]
      }),
    )
  }
  for (const [path, item] of Object.entries(paths)) paths[path] = walk(item, '', false) as Json
  components[SORT_DIRECTION] = { type: 'number', enum: [1, -1], description: '1 sorts ascending, -1 descending' }

  // Each find's record schema becomes a component named for the service (`rows` is `Row`, `issues` is `Issue`).
  const records = new Map<string, string>()
  for (const item of Object.values(paths)) {
    const operation = item.get
    if (!isJson(operation) || typeof operation.operationId !== 'string' || !operation.operationId.endsWith('.find')) continue
    const schema = isJson(operation.responses) && isJson(operation.responses['200']) ? (operation.responses['200'] as Json).content : undefined
    const body = isJson(schema) && isJson(schema['application/json']) ? (schema['application/json'] as Json).schema : undefined
    const items = isJson(body) && isJson(body.properties) && isJson(body.properties.data) ? body.properties.data.items : undefined
    if (!isJson(items)) continue
    const segment = operation.operationId.split('.').slice(-2)[0] ?? 'record'
    records.set(JSON.stringify(items), pascal(segment.replace(/s$/, '')))
    components[pascal(segment.replace(/s$/, ''))] = items
  }
  const replace = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(replace)
    if (!isJson(node)) return node
    const named = records.get(JSON.stringify(node))
    if (named !== undefined) return ref(named)
    return Object.fromEntries(Object.entries(node).map(([key, child]) => [key, replace(child)]))
  }
  for (const [path, item] of Object.entries(paths)) paths[path] = replace(item) as Json
}

const SCHEME_DEFINITIONS: Record<SchemeName, Json> = {
  cookieAuth: { type: 'apiKey', in: 'cookie', name: 'docketship_session', description: 'The browser session cookie from /login (named `__Host-docketship_session` over HTTPS). Every page route, and the only credential that creates API tokens.' },
  apiToken: { type: 'http', scheme: 'bearer', description: 'A named API token from Settings, scope `read` (the find and get routes) or `write` (the same plus the verbs). Send it as `Authorization: Bearer <token>`.' },
  machineToken: { type: 'http', scheme: 'bearer', description: 'The token a pairing code redeems to (POST /pair/redeem). It reaches the agent link, the installation token route and the few routes a joined machine\'s command-line tools call.' },
  bearerAuth: { type: 'http', scheme: 'bearer', description: 'The hub\'s shared token (`DOCKETSHIP_HUB_TOKEN`). It reaches every route; it is deprecated and ends one minor version after named API tokens.' },
}

const customOperation = (route: CustomRoute): Json => ({
  tags: [route.tag],
  operationId: `${route.method}${pascal(route.path)}`,
  summary: route.summary,
  security: route.security.length === 0 ? [] : route.security.map((name) => ({ [name]: [] })),
  ...(route.parameters === undefined ? {} : { parameters: route.parameters }),
  ...(route.body === undefined ? {} : { requestBody: { required: true, content: { [route.body.contentType]: { schema: route.body.schema } } } }),
  responses: Object.fromEntries(
    Object.entries(route.responses).map(([status, description]) => [
      status,
      { description, ...(status === '200' && route.html === true ? { content: { 'text/html': { schema: { type: 'string' } } } } : {}) },
    ]),
  ),
})

/**
 * The path groups in the order of the "Hub API" table of docs/architecture/topology.md ("The spec lists groups in this order, and each group's paths together").
 * `hub-openapi.test.ts` fails when this list and the table differ, or when the spec serves a group that is not in it.
 */
const GROUP_ORDER = [
  'rows', 'views', 'me', 'repos', 'templates', 'limits', 'setup', 'theme', 'frame', 'system', 'api-tokens', 'lessons', 'asks', 'bugs', 'build', 'docs', 'doctor', 'env', 'flow',
  'hub-resource', 'journal', 'lifecycle', 'merge-lane', 'machine', 'machines', 'openapi', 'order', 'policy-ceiling', 'recurring', 'replay', 'repo-settings', 'row-log', 'runway',
  'sessions', 'setup-page', 'scorecard', 'server-stop', 'status-review', 'story-budget', 'threads', 'touchpoints', 'walkthrough',
]

/** A group's place in `GROUP_ORDER`; a group the list lacks sorts last, where the topology test reports it. */
const groupRank = (group: string): number => {
  const index = GROUP_ORDER.indexOf(group)
  return index === -1 ? GROUP_ORDER.length : index
}

/** The group of a spec path: its first segment after `/api`, up to a `/`, a `:` or a `.` (`/api/openapi.json`). */
const groupOfPath = (path: string): string => /^\/api\/([a-z0-9-]+)/.exec(path)?.[1] ?? path

/** `paths` with the groups in table order; inside a group the paths keep the order they were added in. */
const inGroupOrder = (paths: Record<string, Json>): Record<string, Json> =>
  Object.fromEntries(Object.entries(paths).sort(([a], [b]) => groupRank(groupOfPath(a)) - groupRank(groupOfPath(b))))

/** The OpenAPI 3.1 document as an object, built from `serviceSchemas`, the credential table and the custom routes; `version` is the hub's package version. */
export const buildOpenApiDocument = (version: string): Json => {
  const paths: Record<string, Json> = {}
  for (const [service, methods] of Object.entries(serviceSchemas)) {
    for (const [method, def] of Object.entries<OperationSchemas>(methods)) {
      const { path, verb, operation } = operationOf(service, method, def)
      paths[path] = { ...paths[path], [verb]: operation }
    }
  }
  const schemas: Record<string, Json> = { FeathersError: outputSchema(FeathersErrorSchema) }
  hoist(paths, schemas)
  for (const route of CUSTOM_ROUTES) paths[route.path] = { ...paths[route.path], [route.method]: customOperation(route) }
  const tags = [...new Set([...Object.keys(serviceSchemas).map(tagOf), ...CUSTOM_ROUTES.map((route) => route.tag)])].sort((a, b) => groupRank(a) - groupRank(b))
  return {
    openapi: '3.1.0',
    info: { title: 'Docketship hub', version, description: 'REST API of the hub. Generated from packages/hub/src/schemas.ts by packages/hub/scripts/gen-openapi.ts.' },
    // A relative server: the page is read from the hub, so each call goes back to the host that served it.
    servers: [{ url: '/', description: 'The hub this document was read from' }],
    tags: tags.map((name) => ({ name, description: TAG_DESCRIPTIONS[name] ?? `The /api/${name} group` })),
    paths: inGroupOrder(paths),
    components: {
      securitySchemes: SCHEME_DEFINITIONS,
      schemas,
    },
    'x-websockets': WEBSOCKETS,
  }
}
