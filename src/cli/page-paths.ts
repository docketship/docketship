import { fileURLToPath } from 'node:url'

/**
 * Resolves the built page script/stylesheet paths relative to a base URL
 * (`import.meta.url` at runtime, or `dist/cli.js`'s URL in tests). Kept
 * separate from `main()` so a build-verification test can assert these
 * paths exist on disk after `pnpm --filter docketship build` without invoking
 * the CLI's `serve` command.
 */
export function resolvePagePaths(baseUrl: string | URL): { pageScriptPath: string; pageStylePath: string } {
  return {
    pageScriptPath: fileURLToPath(new URL('./page/page.js', baseUrl)),
    pageStylePath: fileURLToPath(new URL('./page/page.css', baseUrl)),
  }
}

/** #3309: the folder `pnpm build` renders `docs/*.md` into, beside the bundle (`src/docs/build-docs.ts`). The hub reads it at request time. */
export function resolveDocsPath(baseUrl: string | URL): string {
  return fileURLToPath(new URL('./docs/', baseUrl))
}
