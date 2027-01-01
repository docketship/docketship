// #3302: the hub routes that are not Feathers services, as the OpenAPI document lists them.
// `tests/integration/hub/hub-openapi.test.ts` walks the Express router stack and `page.ts` and fails on a path that is in neither `CUSTOM_ROUTES` nor the test's own exclusion list (`tests/helpers/openapi-exclusions.ts`).
// The paths below repeat `AGENT_LINK_PATH`, `LIVE_EVENTS_PATH`, `PAIR_REDEEM_PATH` and `THEME_REPORT_PATH`: this module must load under plain `node --experimental-strip-types` (the generator script), which the modules that export those constants do not. The OpenAPI test compares each copy with its constant.

type Json = Record<string, unknown>

/** The security scheme names the document declares (`openapi.ts`). */
export type SchemeName = 'cookieAuth' | 'apiToken' | 'machineToken' | 'bearerAuth'

export interface CustomRoute {
  path: string
  method: 'get' | 'post' | 'options'
  tag: 'auth' | 'setup' | 'system' | 'theme'
  summary: string
  /** Schemes that reach the route; empty means the route needs no credential of its own. */
  security: readonly SchemeName[]
  /** The request body's content type and JSON Schema. */
  body?: { contentType: string; schema: Json }
  /** Status to description; a JSON-answering status names its body schema in `json`. */
  responses: Record<string, string>
  /** The content type of the 200 answer when it is not JSON. */
  html?: boolean
  parameters?: Json[]
}

/** The owner's browser, or a script holding the shared bearer: what `ownerRequest` in `page.ts` accepts. */
const OWNER: readonly SchemeName[] = ['cookieAuth', 'bearerAuth']
/** A session, a named API token or the shared bearer; never a machine token. */
const READER: readonly SchemeName[] = ['cookieAuth', 'apiToken', 'bearerAuth']

const text = { contentType: 'application/json', schema: { type: 'object' } }

export const CUSTOM_ROUTES: readonly CustomRoute[] = [
  {
    path: '/login',
    method: 'post',
    tag: 'auth',
    summary: 'Sign in with the owner password and receive the session cookie',
    security: [],
    body: { contentType: 'application/x-www-form-urlencoded', schema: { type: 'object', required: ['password'], properties: { password: { type: 'string' } } } },
    responses: { '303': 'Signed in; the session cookie is set and the browser goes to /', '401': 'The password was wrong or missing; answers the login form', '403': 'The request came from another origin', '429': 'Ten failed sign-ins inside the minute; retry after 60 seconds' },
  },
  {
    path: '/login/passkey/options',
    method: 'post',
    tag: 'auth',
    summary: 'The WebAuthn options a browser signs in with',
    security: [],
    responses: { '200': 'The authentication options', '403': 'The request came from another origin', '404': 'No passkey sign-in is set up on this hub' },
  },
  {
    path: '/login/passkey',
    method: 'post',
    tag: 'auth',
    summary: 'Sign in with a passkey and receive the session cookie',
    security: [],
    body: { contentType: 'application/json', schema: { type: 'object', required: ['response'], properties: { response: { type: 'object', description: 'The WebAuthn authentication response' } } } },
    responses: { '200': 'Signed in; the session cookie is set', '401': 'The passkey did not sign in', '403': 'The request came from another origin', '429': 'Ten failed sign-ins inside the minute' },
  },
  {
    path: '/account/passkey/options',
    method: 'post',
    tag: 'auth',
    summary: 'The WebAuthn options for registering a passkey',
    security: OWNER,
    responses: { '200': 'The registration options', '401': 'Sign in or send the hub token first', '404': 'hub.origin is not configured' },
  },
  {
    path: '/account/passkey',
    method: 'get',
    tag: 'auth',
    summary: 'How many passkeys are registered, and whether hub.origin is set',
    security: OWNER,
    responses: { '200': 'The registered passkey count and whether passkeys are configured', '401': 'Sign in or send the hub token first' },
  },
  {
    path: '/account/passkey',
    method: 'post',
    tag: 'auth',
    summary: 'Register a passkey',
    security: OWNER,
    body: { contentType: 'application/json', schema: { type: 'object', required: ['response'], properties: { response: { type: 'object', description: 'The WebAuthn registration response' } } } },
    responses: { '201': 'The passkey is registered', '400': 'The passkey did not verify against hub.origin', '401': 'Sign in or send the hub token first', '404': 'hub.origin is not configured' },
  },
  {
    path: '/account/password',
    method: 'post',
    tag: 'auth',
    summary: 'Set the owner password',
    security: OWNER,
    body: { contentType: 'application/json', schema: { type: 'object', required: ['password'], properties: { password: { type: 'string', minLength: 1 } } } },
    responses: { '204': 'The password is set', '400': 'The body does not have the expected shape', '401': 'Sign in or send the hub token first' },
  },
  {
    path: '/account',
    method: 'get',
    tag: 'auth',
    summary: 'The account page: set a password and register passkeys',
    security: ['cookieAuth'],
    html: true,
    responses: { '200': 'The account page', '401': 'No session; answers the login form' },
  },
  {
    path: '/pair/redeem',
    method: 'post',
    tag: 'setup',
    summary: 'Redeem a one-time pairing code for the token a joining machine uses',
    security: [],
    body: { contentType: 'application/json', schema: { type: 'object', required: ['code'], properties: { code: { type: 'string' } } } },
    responses: { '200': 'The machine token: {"hubToken": "..."}', '400': 'The body holds no code', '403': 'This hub is read-only', '404': 'No such code', '410': 'The code was used or has expired', '405': 'Only POST is served here' },
  },
  {
    path: '/api/theme/report',
    method: 'post',
    tag: 'theme',
    summary: 'A T3 Code theme report from the setup frame, authorised by its one-time token',
    security: [],
    body: text,
    responses: { '200': 'The report was taken: {"ok": true}', '400': 'The report was refused', '403': 'This hub is read-only, or the one-time token was wrong', '503': 'No agent could take the report' },
  },
  {
    path: '/api/theme/report',
    method: 'options',
    tag: 'theme',
    summary: 'The CORS preflight for the theme report; answers only T3 origins',
    security: [],
    responses: { '204': 'The preflight answer' },
  },
  {
    path: '/sentry-tunnel',
    method: 'post',
    tag: 'setup',
    summary: 'Relay a browser Sentry envelope to the hub\'s own Sentry project',
    security: [],
    body: { contentType: 'application/x-sentry-envelope', schema: { type: 'string', format: 'binary' } },
    responses: { '200': 'Sentry took the envelope', '400': 'The envelope header is not JSON', '403': 'No Sentry DSN is configured, or the envelope names another one', '413': 'The envelope is too large', '502': 'Sentry did not answer' },
  },
  {
    path: '/api/build',
    method: 'get',
    tag: 'system',
    summary: 'The build id the page polls to know when to reload',
    security: [],
    responses: { '200': 'The build id: {"build": "..."}' },
  },
  {
    path: '/api/openapi.json',
    method: 'get',
    tag: 'system',
    summary: 'This document, as JSON',
    security: READER,
    responses: { '200': 'The OpenAPI 3.1 document of this hub', '401': 'Missing or wrong credential', '403': 'A machine token does not reach this route' },
  },
  {
    path: '/api/docs',
    method: 'get',
    tag: 'system',
    summary: 'The Swagger UI page that lists every endpoint of this document',
    security: READER,
    html: true,
    responses: { '200': 'The Swagger UI page', '401': 'Missing or wrong credential', '403': 'A machine token does not reach this route' },
  },
  {
    path: '/api/docs/{file}',
    method: 'get',
    tag: 'system',
    summary: 'A bundled Swagger UI file (script, stylesheet, icon) the docs page loads',
    security: READER,
    parameters: [{ name: 'file', in: 'path', required: true, schema: { type: 'string' } }],
    responses: { '200': 'The file', '401': 'Missing or wrong credential', '403': 'A machine token does not reach this route', '404': 'Swagger UI ships no such file' },
  },
]

/** The WebSocket routes, which OpenAPI cannot describe; the document lists them under `x-websockets`. */
export const WEBSOCKETS: readonly Json[] = [
  {
    path: '/agent-link',
    summary: 'The agent link: each machine\'s agent holds one WebSocket here and answers the hub\'s commands',
    auth: 'The upgrade request carries `Authorization: Bearer <machine token or the shared token>`',
    messages: 'packages/contracts/asyncapi.yaml',
  },
  {
    path: '/socket.io/',
    summary: 'Live events (Socket.IO): the hub pushes created, patched and removed events of the rows and system services to the page',
    auth: 'The handshake carries the shared token (`auth: { token }` or an Authorization header), or the session cookie on a same-origin page',
    messages: 'Events only; a service call over the socket answers 405',
  },
]
