/**
 * The `import.meta.url` a module held before it moved `depth` folders below `src/`. In source (`.ts`) that is its old `src/<file>.ts`
 * URL; in the bundle (`dist/cli.js` or a `chunk-*.js` beside it) the chunk's own URL is already the right base, so it passes through.
 * Modules that resolve paths beside the bundle (`dist/templates/`, the package root) take this instead of a raw `import.meta.url`.
 */
export function srcRootUrl(importMetaUrl: string, depth: number): string {
  if (!importMetaUrl.endsWith('.ts')) return importMetaUrl
  const file = importMetaUrl.slice(importMetaUrl.lastIndexOf('/') + 1)
  return new URL(`${'../'.repeat(depth)}${file}`, importMetaUrl).href
}
