// #3309: reads the pages `src/docs/build-docs.ts` wrote into `dist/docs/`. A request names a slug (a nested page is `architecture/README`); only a slug the build's `index.json` lists reaches the disk, so no path climbs out of the folder.
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'

/** #3681: a slug is one or more `/`-separated segments (`architecture/modules/hub`); no segment holds a dot, so none climbs out of the folder. */
export const DOCS_SLUG = /^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/

const IndexSchema = z.array(z.object({ slug: z.string().regex(DOCS_SLUG), title: z.string() }))

export interface DocsPageEntry {
  slug: string
  title: string
}

export interface HubDocs {
  /** Every bundled page, in list order. Rejects when the build wrote no docs. */
  pages(): Promise<DocsPageEntry[]>
  /** One page's rendered HTML, or `undefined` for a slug the index does not list. */
  page(slug: string): Promise<string | undefined>
}

export const createDocsSource = (directory: string): HubDocs => ({
  async pages() {
    return IndexSchema.parse(JSON.parse(await readFile(join(directory, 'index.json'), 'utf8')))
  },
  async page(slug) {
    const entries = await this.pages()
    if (!entries.some((entry) => entry.slug === slug)) return undefined
    return readFile(join(directory, `${slug}.html`), 'utf8')
  },
})
