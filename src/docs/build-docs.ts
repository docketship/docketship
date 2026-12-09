// #3309: `pnpm build` renders each `docs/*.md` to an HTML fragment in `dist/docs/`, with an `index.json` listing the pages. The hub reads those files at request time (`packages/hub/src/docs-source.ts`), so it needs no markdown library and no `docs/` folder at run time.
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, posix } from 'node:path'
import { Marked } from 'marked'

export interface DocsEntry {
  /** The file's path under the docs folder without `.md` (`architecture/modules/hub` for `docs/architecture/modules/hub.md`); the page lives at `/docs/<slug>`. */
  slug: string
  /** The page's first `# ` heading. */
  title: string
}

const DOCS_INDEX_FILE = 'index.json'

/** #3681: folders under the docs folder that are bundled besides the top-level pages. Any other folder (`analysis/`, `goals/`, `plans/`) stays out. */
const BUNDLED_FOLDERS: readonly string[] = ['architecture']

/** These pages come first in the list, in this order; every other page follows alphabetically. */
const FIRST_PAGES: readonly string[] = ['getting-started', 'tutorial', 'concepts']

const headingId = (text: string): string =>
  text
    .toLowerCase()
    .replace(/<[^>]*>/g, '')
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-')

const firstHeading = (markdown: string): string | undefined => /^#\s+(.+?)\s*$/m.exec(markdown)?.[1]

/** The slug a link's file part names, resolved against the folder of the page that holds the link (`modules/hub.md` from `architecture/README` is `architecture/modules/hub`). A repo-root path such as `docs/concepts.md` resolves too. `undefined` when the file is not a bundled page. */
const linkedSlug = (file: string, pageDir: string, slugs: ReadonlySet<string>): string | undefined => {
  if (!file.endsWith('.md')) return undefined
  for (const candidate of [posix.join(pageDir, file), file]) {
    const slug = posix.normalize(candidate).replace(/^docs\//, '').slice(0, -'.md'.length)
    if (slugs.has(slug)) return slug
  }
  return undefined
}

/** The markdown converter for one page of a bundle: a link to another bundled page points at `/docs/<slug>`, a link to any file outside the bundle keeps its text and loses the anchor. `pageDir` is the folder of the page being rendered, inside the docs folder. */
const converter = (slugs: ReadonlySet<string>, pageDir: string): Marked =>
  new Marked({
    renderer: {
      heading({ tokens, depth }) {
        const inner = this.parser.parseInline(tokens)
        return `<h${depth} id="${headingId(inner)}">${inner}</h${depth}>\n`
      },
      link({ href, title, tokens }) {
        const inner = this.parser.parseInline(tokens)
        const titleAttr = title === null || title === undefined ? '' : ` title="${title.replace(/"/g, '&quot;')}"`
        if (/^https?:\/\//.test(href)) return `<a href="${href}"${titleAttr} rel="noopener noreferrer">${inner}</a>`
        if (href.startsWith('#')) return `<a href="${href}"${titleAttr}>${inner}</a>`
        const [file = '', fragment] = href.split('#')
        const slug = linkedSlug(file, pageDir, slugs)
        if (slug !== undefined) return `<a href="/docs/${slug}${fragment === undefined ? '' : `#${fragment}`}"${titleAttr}>${inner}</a>`
        return inner
      },
    },
  })

/** Every bundled markdown file under `source`, as a path relative to it with `/` separators: the top-level `*.md` files, then each `BUNDLED_FOLDERS` folder recursively. A file whose name starts with `_` (a template) is left out. */
async function markdownFiles(source: string): Promise<string[]> {
  const walk = async (relDir: string): Promise<string[]> => {
    const found: string[] = []
    for (const dirent of await readdir(join(source, relDir), { withFileTypes: true })) {
      const rel = relDir === '' ? dirent.name : `${relDir}/${dirent.name}`
      if (dirent.isDirectory()) found.push(...(await walk(rel)))
      else if (dirent.name.endsWith('.md') && !dirent.name.startsWith('_')) found.push(rel)
    }
    return found
  }
  const top = (await readdir(source, { withFileTypes: true })).filter((dirent) => !dirent.isDirectory() && dirent.name.endsWith('.md')).map((dirent) => dirent.name)
  const nested = await Promise.all(BUNDLED_FOLDERS.map((folder) => walk(folder)))
  return [...top, ...nested.flat()].sort()
}

/** Renders every bundled `<source>` page into `<out>/<slug>.html` and writes `<out>/index.json`. The top-level `*.md` and the `architecture/` folder are bundled; any other folder is not. Returns the entries in list order, the top-level pages first. */
export async function buildDocs(source: string, out: string): Promise<DocsEntry[]> {
  const names = await markdownFiles(source)
  const slugs = new Set(names.map((name) => name.slice(0, -'.md'.length)))
  await rm(out, { recursive: true, force: true })
  await mkdir(out, { recursive: true })
  const entries: DocsEntry[] = []
  for (const name of names) {
    const slug = name.slice(0, -'.md'.length)
    const markdown = await readFile(join(source, name), 'utf8')
    entries.push({ slug, title: firstHeading(markdown) ?? slug })
    await mkdir(join(out, dirname(slug)), { recursive: true })
    await writeFile(join(out, `${slug}.html`), await converter(slugs, posix.dirname(slug) === '.' ? '' : posix.dirname(slug)).parse(markdown))
  }
  const rank = (slug: string): number => {
    const index = FIRST_PAGES.indexOf(slug)
    return index === -1 ? FIRST_PAGES.length : index
  }
  const depth = (slug: string): number => slug.split('/').length
  entries.sort((a, b) => depth(a.slug) - depth(b.slug) || rank(a.slug) - rank(b.slug) || a.slug.localeCompare(b.slug))
  await writeFile(join(out, DOCS_INDEX_FILE), `${JSON.stringify(entries, null, 2)}\n`)
  return entries
}
