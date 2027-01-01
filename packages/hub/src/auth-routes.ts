// #3300: the one table that maps each credential kind to the `/api` routes it reaches. `app.ts` resolves every request to a row here and answers 403 when the credential's kind is not on the row.
// `tests/unit/auth-routes.test.ts` fails on a route the hub registers and this table omits, and on a row whose route is gone. `docs/security.md` is `renderSecurityDoc()` printed.
//
// The kinds:
// - `session`: a browser cookie from `/login`. Every page route, plus minting API tokens and pairing codes.
// - `api-read`: a named API token with scope `read`. The `find` and `get` routes.
// - `api-write`: a named API token with scope `write`. The same reads, plus the verbs and writes a script presses.
// - `machine`: the token an older `join` redeems a pairing code to (`agent-link.ts`). The agent link (`/agent-link`, outside `/api`), the installation token, and the few routes a joined machine's CLIs call.
//   docketship#3: a current `join` redeems to a named `write` token instead, which opens `/agent-link` too; docketship#21 gives it the installation token, so a story thread's App writes work.
// The hub's shared bearer (`DOCKETSHIP_HUB_TOKEN` on the hub machine) is not a row column: it reaches every route until it ends, one minor version after named API tokens ship (`hub-credentials` spec).
// A route that lists no kind is open to the shared bearer alone.
import type { ServiceName } from './schemas.ts'

export type Credential = 'session' | 'api-read' | 'api-write' | 'machine'

/** The credential kinds in the order the table prints them. */
const CREDENTIALS: readonly Credential[] = ['session', 'api-read', 'api-write', 'machine']

type Kinds = readonly Credential[]

/** A read: every page route, and any named API token. */
const READ: Kinds = ['session', 'api-read', 'api-write']
/** A read that a joined machine's CLIs also make. */
const MACHINE_READ: Kinds = [...READ, 'machine']
/** A verb or write a session and a `write` token may press. */
const WRITE: Kinds = ['session', 'api-write']
/** A write a joined machine's CLIs also make. */
const MACHINE_WRITE: Kinds = [...WRITE, 'machine']
/** Credential-minting and credential-revoking routes: the owner's browser only. */
const SESSION: Kinds = ['session']
/** The installation token: a joined machine's credential. docketship#21: a `write` API token is what `join` writes since docketship#3, so it reaches the route; a read token and a session do not. */
const INSTALLATION: Kinds = ['api-write', 'machine']
/** The shared bearer alone. */
const SHARED_ONLY: Kinds = []

const writes = (verbs: readonly string[], kinds: Kinds = WRITE): Record<string, Kinds> => Object.fromEntries(verbs.map((verb) => [verb, kinds]))

/** Service path, then method, then the kinds that reach it. Every method a service declares in `schemas.ts` has a row. */
const TABLE: Record<ServiceName, Record<string, Kinds>> = {
  system: { find: MACHINE_READ, get: MACHINE_READ, refresh: WRITE, revoke: SHARED_ONLY, presence: WRITE, 'fix-error': WRITE },
  // Review of #5423: `get` serves only `offered`, the private GitHub repos the hub's gh user can see, so it takes the write credential that `add` takes.
  'repo-settings': { find: READ, get: WRITE, switch: WRITE, add: WRITE },
  'limits/budget': { turn: MACHINE_WRITE },
  // docketship#4162: the scorecard backfill is a CLI write on an API token.
  // docketship#4097: the home's Autonomy card reads the day rows.
  scorecard: { find: READ, backfill: WRITE },
  rows: {
    find: MACHINE_READ,
    get: MACHINE_READ,
    ...writes([
      'reply', 'resolve-conflict', 'comment-line', 'resume', 'stop', 'settle', 'open', 'restore', 'retire', 'snooze', 'unsnooze', 'dismiss', 'bind', 'cancel', 'move-to-top', 'start', 'start-attempts', 'keep-attempt', 'relaunch-attempt', 'start-new', 'start-now', 'retry', 'answer', 'answer-with-text',
      'review', 'define', 'repro', 'verify', 'unblock', 'fix', 'thread-on-this', 'discuss', 'close', 'release', 'undefer', 'reopen', 'activate', 'approve', 'accept-item', 'file-follow-up', 'answer-input', 'flag', 'merge', 'merge-now',
      'mark-reviewed', 'close-pr', 'rerun-checks', 'turn-on', 'promote', 'retire-lesson',
    ]),
  },
  frame: { get: READ },
  env: { find: READ, 'ask-why': WRITE, 'rerun-release': WRITE },
  'system/activity': { find: READ },
  runway: { find: READ },
  machine: { get: READ, 'sync-theme': WRITE },
  machines: { get: READ, probe: WRITE, journey: WRITE, revoke: SESSION },
  sessions: { find: SESSION, revoke: SESSION },
  'api-tokens': { find: SESSION, create: SESSION, revoke: SESSION },
  // docketship#4070: a joined machine's `docketship lesson <id>` reads; a session or a write token stores. docketship#4073: `fetch` records the use the command makes; a read token, which reaches no verb, reads with `get`.
  lessons: { find: MACHINE_READ, get: MACHINE_READ, create: WRITE, patch: WRITE, fetch: MACHINE_WRITE, accept: WRITE, promote: WRITE, retire: WRITE },
  setup: { find: READ, ...writes(['apply-repos', 'apply-repo-setup', 'record-choice', 'sign-in', 'apply-first-view']) },
  'rows/seen': { find: READ, get: READ, patch: WRITE },
  bugs: { find: READ, retier: WRITE },
  order: { get: READ, update: WRITE },
  'me/prefs': { find: MACHINE_READ, create: WRITE },
  'limits/providers': { find: READ },
  'me/viewer': { find: MACHINE_READ },
  'repos/projects': { find: MACHINE_READ },
  touchpoints: { find: READ },
  'system/updater': { find: READ },
  // docketship#133: `docketship doctor` on a machine reads it with its API token.
  'system/readiness': { find: READ },
  doctor: { find: READ },
  // docketship#3986: the hub's own heap; a read, so a read token reaches it. `gc=true` runs one collection in the hub process.
  'hub-resource': { get: READ },
  limits: { find: READ, get: READ, ...writes(['save', 'reset', 'autostart']) },
  // docketship#4082: the merge lane's pause switch is the owner's: a browser session or an API write token, never a joined machine.
  'merge-lane': { find: READ, ...writes(['pause', 'resume']) },
  'limits/model-select': { find: READ, ...writes(['save', 'reset']) },
  'setup-page': { find: READ, go: WRITE, pair: SESSION },
  walkthrough: { find: READ, ...writes(['file', 'dismiss']) },
  'story-budget': { find: READ, ...writes(['save', 'reset']) },
  'server-stop': { find: READ, ...writes(['save']) },
  'status-review': { find: READ, ...writes(['save']) },
  'policy-ceiling': { find: READ },
  recurring: { find: READ },
  'repos/autostart': { find: READ, save: WRITE },
  templates: { find: READ, ...writes(['save', 'reset']) },
  views: { find: READ, ...writes(['save', 'delete', 'share']) },
  'rows/bindings': { create: MACHINE_WRITE },
  'replay/stats': { find: READ },
  'rows/:id/log': { find: MACHINE_READ, create: MACHINE_WRITE },
  'rows/:id/attempt-room': { find: READ },
  'rows/:id/files': { find: READ },
  'rows/:id/path': { find: MACHINE_READ },
  'rows/:id/lifecycle': { find: MACHINE_READ },
  lifecycle: { find: MACHINE_READ },
  flow: { find: MACHINE_READ },
  'row-log': { find: MACHINE_READ },
  threads: { find: READ, get: READ, ...writes(['settle', 'interrupt', 'message', 'delete', 'open', 'review-with-ai', 'suggest-improvement']) },
  asks: { find: READ, answer: WRITE, backfill: WRITE },
  'threads/:id/replay/export': { find: READ },
  journal: { find: MACHINE_READ, review: WRITE },
  'threads/:id/replay': { find: READ },
  'repos/:owner/:name': { token: INSTALLATION },
  'repos/:owner/:name/issues': { find: MACHINE_READ, get: MACHINE_READ },
  'repos/:owner/:name/pulls': { find: MACHINE_READ, get: MACHINE_READ },
  'repos/:owner/:name/pulls/:number/checks': { find: MACHINE_READ },
}

/** The key of one route: `<service path>:<method>`, such as `rows:merge` or `repos/:owner/:name:token`. */
export const routeKey = (service: string, method: string): string => `${service}:${method}`

/** Every route's row, flat: `routeKey` to the kinds that reach it. */
export const AUTH_ROUTES: Readonly<Record<string, Kinds>> = Object.fromEntries(
  Object.entries(TABLE).flatMap(([service, methods]) => Object.entries(methods).map(([method, kinds]) => [routeKey(service, method), kinds] as const)),
)

/** The kinds that reach a route; an empty list for a key the table does not hold. */
export const credentialsFor = (key: string): Kinds => AUTH_ROUTES[key] ?? []

const STANDARD_WRITES: Readonly<Record<string, string>> = { POST: 'create', PATCH: 'patch', PUT: 'update', DELETE: 'remove' }

const templateMatcher = (service: string): { service: string; segments: string[] } => ({ service, segments: service.split('/') })

const MATCHERS = Object.keys(TABLE).map(templateMatcher).sort((a, b) => b.segments.length - a.segments.length)

/**
 * The table key a request reaches, or undefined when no service matches (the router answers 404) or the service declares no such method (the router answers 405).
 * `path` is the full request path (`/api/rows/story%3Aacme%2Fapp%237:merge`); a `:verb` on its last segment names the verb, otherwise the method and the id decide: `GET` is `find` without an id and `get` with one.
 */
export function resolveRoute(method: string, path: string): string | undefined {
  const clean = (path.split('?')[0] ?? '').replace(/^\/api\/?/, '').replace(/\/+$/, '')
  if (clean === '') return undefined
  const segments = clean.split('/')
  const last = segments[segments.length - 1] ?? ''
  const colon = last.indexOf(':')
  const verb = colon > 0 ? last.slice(colon + 1) : undefined
  const bare = colon > 0 ? [...segments.slice(0, -1), last.slice(0, colon)] : segments
  for (const matcher of MATCHERS) {
    const n = matcher.segments.length
    if (bare.length < n || bare.length > n + 1) continue
    const fits = matcher.segments.every((segment, index) => segment.startsWith(':') || segment === bare[index])
    if (!fits) continue
    const hasId = bare.length === n + 1
    // `rows/x:merge` puts the verb on the id; `setup-page:pair` puts it on the service itself.
    const resolved = verb !== undefined ? verb : method === 'GET' || method === 'HEAD' ? (hasId ? 'get' : 'find') : STANDARD_WRITES[method]
    if (resolved === undefined) return undefined
    const key = routeKey(matcher.service, resolved)
    return key in AUTH_ROUTES ? key : undefined
  }
  return undefined
}

/** True when a credential of `kind` may press the route `key`. */
export const mayReach = (kind: Credential, key: string): boolean => credentialsFor(key).includes(kind)

const LABELS: Record<Credential, string> = { session: 'Session', 'api-read': 'API read', 'api-write': 'API write', machine: 'Machine' }

/** The text of `docs/security.md`: the table above, printed. `packages/hub/scripts/gen-security-doc.ts` writes it. */
export function renderSecurityDoc(): string {
  const rows = Object.keys(AUTH_ROUTES).sort()
  const head = `| Route | ${CREDENTIALS.map((kind) => LABELS[kind]).join(' | ')} |`
  const rule = `| --- | ${CREDENTIALS.map(() => ':---:').join(' | ')} |`
  const lines = rows.map((key) => `| \`${key}\` | ${CREDENTIALS.map((kind) => (mayReach(kind, key) ? 'yes' : '')).join(' | ')} |`)
  return `# Security and route credentials

Generated from \`packages/hub/src/auth-routes.ts\` by \`pnpm --filter @docketship/hub gen:security\`.

## Network and sign-in

- **macOS (Tailscale HTTPS):** \`docketship setup\` binds the hub to \`127.0.0.1\` and publishes it over private \`tailscale serve\` HTTPS. You sign in with your GitHub login and one-time owner password, and can enroll a WebAuthn passkey in Settings.
- **Linux (LAN HTTP fallback):** when Tailscale is not signed in, setup binds \`--host 0.0.0.0\` over HTTP on the local LAN. Password sign-in works there; passkeys require HTTPS.
- **GitHub permissions:** by default the hub polls GitHub with your signed-in \`gh\` CLI. Registering the optional GitHub App (\`docketship github-app register\`) gives the hub read-only tokens (Metadata, Contents, Issues, Pull requests, Checks, Commit statuses) for higher rate limits; writes (labels, comments, merges) always use your \`gh\` login.
- **Local T3 token:** each agent running T3 Code stores a local T3 session token (\`DOCKETSHIP_TOKEN\`) in \`~/.config/docketship/env\` (mode \`0600\`). The agent uses it only to call T3's loopback HTTP API on the same machine.

## Hub \`/api\` credentials

The hub accepts four kinds of credential on \`/api\`:

- **Session**: the browser cookie from the sign-in page (password or passkey). It reaches every page route, and only a session mints an API token, revokes a session or a machine, or issues a pairing code.
- **API read**: a named API token with scope \`read\`. It reaches the \`find\` and \`get\` routes.
- **API write**: a named API token with scope \`write\` (\`DOCKETSHIP_API_TOKEN\`). It reaches the same reads, the action verbs and writes a CLI or script presses, and the repo installation token route. It never reaches the routes that mint or revoke a hub credential. \`docketship join\` writes one to a joined machine, and it opens \`/agent-link\`.
- **Machine**: the token a pairing code redeemed to before \`join\` wrote a named write token. It opens \`/agent-link\`, the repo installation token route, and the few routes a joined machine's command-line tools call.

The hub's shared bearer (\`DOCKETSHIP_HUB_TOKEN\` in the hub machine's env file) reaches every route. It is deprecated for CLI and script use: prefer a named API token (\`DOCKETSHIP_API_TOKEN\` in \`~/.config/docketship/env\`).

A row with no \`yes\` is open to the shared bearer alone.

${head}
${rule}
${lines.join('\n')}
`
}
