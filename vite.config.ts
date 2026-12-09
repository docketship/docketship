import { fileURLToPath } from 'node:url'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// @vitejs/plugin-react decides dev-vs-production JSX (`jsxDEV` vs `jsx`
// calls) purely from Vite's own `isProduction`, which Vite computes as
// `process.env.NODE_ENV === 'production'` (`resolveConfig`) -- not from the
// `mode`/`command` this config file receives. Vitest sets `NODE_ENV=test`
// for the whole process, so any `build()` called in-process from a test
// (`page-bundle.test.ts`, `styles-coverage.test.ts`) would otherwise emit
// the dev JSX runtime (`jsxDEV is not a function` in a browser, since the
// `process.env.NODE_ENV` define below forces production React, which has no
// `jsxDEV`). Pinning it here, at config-load time (before Vite reads it),
// makes every `vite build` invocation production JSX regardless of which
// process/NODE_ENV started it.
process.env.NODE_ENV = 'production'

// Build-only: no `server` block. `vite build` runs once at project build
// time (task 12 wires it into the package's build script); no dev server is
// started or configured, per PICKER-17's "no dev server at runtime" constraint.
export default defineConfig({
  plugins: [react(), tailwindcss()],
  define: {
    'process.env.NODE_ENV': JSON.stringify('production'),
    // Empty when SENTRY_DSN is unset at build time; the page then never starts Sentry (`src/page/sentry.ts`).
    __SENTRY_DSN__: JSON.stringify(process.env.SENTRY_DSN ?? ''),
  },
  build: {
    lib: {
      entry: fileURLToPath(new URL('./src/page/main.tsx', import.meta.url)),
      formats: ['iife'],
      name: 'Picker',
      fileName: () => 'page.js',
      cssFileName: 'page',
    },
    outDir: 'dist/page',
    emptyOutDir: false,
  },
})
