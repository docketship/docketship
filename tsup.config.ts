import { cpSync, existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { defineConfig } from 'tsup'
import { gitBuildId, gitTagVersion } from './src/build-id.js'
import { buildDocs } from './src/docs/build-docs.js'
import { minifyModuleSource } from './src/build-minify.js'
import { buildFrameBundle } from './src/frame/build-bundle.js'

export default defineConfig((options) => {
  const outDir = options.outDir ?? 'dist'
  // #1513: hashed chunk-*.js files from an earlier build leave before this one. tsup's `clean` globs also took dist/page/ (vite's).
  if (existsSync(outDir)) {
    for (const name of readdirSync(outDir)) if (/^chunk-.*\.js$/.test(name)) rmSync(join(outDir, name))
  }
  const pkgVersion = (JSON.parse(readFileSync('package.json', 'utf8')) as { version: string }).version
  return {
    entry: ['src/cli.ts'],
    format: ['esm'],
    // `docketship frame preview` builds the wall page inside a checkout, whose node_modules holds esbuild; bundled, esbuild cannot start its binary.
    external: ['esbuild'],
    // tsup strips node: by default; node:sqlite has no unprefixed form.
    removeNodeProtocol: false,
    // #3340: the live hub keeps 10.2 MB of module source on its heap; whitespace is about 20% of it.
    esbuildOptions: minifyModuleSource,
    // LIVE-RELOAD (#79): the commit this bundle was built from; `src/version.ts` reads it as BUILD_ID.
    // The pipecraft tag that commit carries; `src/version.ts` reads it as PICKER_VERSION.
    define: {
      __PICKER_BUILD_ID__: JSON.stringify(gitBuildId()),
      __PICKER_VERSION__: JSON.stringify(gitTagVersion()),
      __DOCKETSHIP_PKG_VERSION__: JSON.stringify(pkgVersion),
    },
    // BRIEF-1 (#103): src/templates/templates.ts resolves its default templates beside the bundle, at <outDir>/templates/.
    // The old copy goes first, so a template deleted from src/ leaves the bundle too.
    onSuccess: async () => {
      const target = join(outDir, 'templates')
      rmSync(target, { recursive: true, force: true })
      // briefs.ts is code the bundle already holds; only the markdown templates ship beside it.
      cpSync('src/templates', target, { recursive: true, filter: (path) => !path.endsWith('.ts') })
      // FRAME-4 (#1470): `docketship frame` (src/frame/serve.ts) serves the dashboard bundle from <outDir>/frame/.
      await buildFrameBundle(outDir)
      // #3309: the hub serves `docs/*.md` at /docs from the HTML rendered here, so it needs no markdown library at run time.
      await buildDocs('docs', join(outDir, 'docs'))
    },
  }
})
