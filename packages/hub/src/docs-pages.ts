// #3309: `GET /docs` lists the bundled docs pages and `GET /docs/<page>` renders one beside a sidebar. Neither route needs a session (the docs hold no data), and neither shows the build id.
// The header links `/docs` and `/api/docs` (#3302); the API reference stays behind sign-in.
import { brandHead } from '../../../src/page/brand-head.ts'
import { DOCS_SLUG, type DocsPageEntry, type HubDocs } from './docs-source.ts'

const DOCS_ROUTE = '/docs'

/** #3681: the sidebar and the `/docs` list name the top-level pages; a page under a folder (`architecture/README`) is reached by the links in the page that names it. */
const isTopLevel = (entry: DocsPageEntry): boolean => !entry.slug.includes('/')

const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

const STYLE = `
:root { color-scheme: light dark; --bg: #fff; --fg: #1b1f24; --muted: #59636e; --line: #d1d9e0; --accent: #0b5cd5; --code: #f3f4f6; }
@media (prefers-color-scheme: dark) { :root { --bg: #14171a; --fg: #e6e8eb; --muted: #9aa4af; --line: #2d333b; --accent: #6cb0ff; --code: #1f242a; } }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg); font: 16px/1.55 system-ui, sans-serif; }
header { display: flex; align-items: center; gap: 20px; padding: 12px 16px; border-bottom: 1px solid var(--line); }
header .brand { font-weight: 600; color: var(--fg); text-decoration: none; margin-right: auto; }
header a { color: var(--accent); text-decoration: none; }
.layout { display: flex; gap: 32px; max-width: 1100px; margin: 0 auto; padding: 24px 16px; }
nav { flex: 0 0 200px; }
nav ul { list-style: none; margin: 0; padding: 0; }
nav a { display: block; padding: 4px 8px; border-radius: 6px; color: var(--fg); text-decoration: none; }
nav a[aria-current="page"] { background: var(--code); font-weight: 600; }
main { flex: 1; min-width: 0; }
main a { color: var(--accent); }
main pre { background: var(--code); padding: 12px; border-radius: 6px; overflow-x: auto; }
main code { background: var(--code); padding: 1px 4px; border-radius: 4px; font-size: 0.9em; }
main pre code { background: none; padding: 0; }
main table { border-collapse: collapse; display: block; overflow-x: auto; }
main th, main td { border: 1px solid var(--line); padding: 6px 10px; text-align: left; }
main img { max-width: 100%; }
@media (max-width: 720px) { .layout { flex-direction: column; gap: 16px; } nav { flex-basis: auto; } }
`

const shell = (title: string, entries: readonly DocsPageEntry[], current: string | undefined, body: string, origin: string | null): string => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${brandHead(title, origin)}
<style>${STYLE}</style>
</head>
<body>
<header>
<a class="brand" href="/">docketship</a>
<a href="${DOCS_ROUTE}">Docs</a>
<a href="/api/docs">API</a>
</header>
<div class="layout">
<nav aria-label="Docs pages">
<ul>
${entries.filter(isTopLevel).map((entry) => `<li><a href="${DOCS_ROUTE}/${entry.slug}"${entry.slug === current ? ' aria-current="page"' : ''}>${escapeHtml(entry.title)}</a></li>`).join('\n')}
</ul>
</nav>
<main>
${body}
</main>
</div>
</body>
</html>
`

/** What a docs request answers: `undefined` when the path is not a docs route (the caller moves on), else the status and HTML. */
export async function docsResponse(docs: HubDocs, path: string, origin: string | null = null): Promise<{ status: number; html: string } | undefined> {
  if (path !== DOCS_ROUTE && !path.startsWith(`${DOCS_ROUTE}/`)) return undefined
  let entries: DocsPageEntry[]
  try {
    entries = await docs.pages()
  } catch {
    return { status: 503, html: shell('Docs unavailable', [], undefined, '<h1>Docs unavailable</h1>\n<p>This build of the hub carries no docs pages.</p>', origin) }
  }
  const rest = path.slice(DOCS_ROUTE.length).replace(/^\/|\/$/g, '')
  if (rest === '') {
    const list = entries.filter(isTopLevel).map((entry) => `<li><a href="${DOCS_ROUTE}/${entry.slug}">${escapeHtml(entry.title)}</a></li>`).join('\n')
    return { status: 200, html: shell('docketship docs', entries, undefined, `<h1>Docs</h1>\n<ul>\n${list}\n</ul>`, origin) }
  }
  const body = DOCS_SLUG.test(rest) ? await docs.page(rest) : undefined
  if (body === undefined) return { status: 404, html: shell('Page not found', entries, undefined, '<h1>Page not found</h1>\n<p><a href="/docs">Back to the docs list</a></p>', origin) }
  const title = entries.find((entry) => entry.slug === rest)?.title ?? rest
  return { status: 200, html: shell(`${title} · docketship docs`, entries, rest, body, origin) }
}
