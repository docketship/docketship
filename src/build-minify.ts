// docketship#3340: V8 keeps the source text of each loaded module on the heap (10.2 MB on the live hub). tsup.config.ts passes this to `esbuildOptions`: the bundle drops indentation and newlines,
// about 20% of its bytes. Identifiers and syntax stay as written, so function names in stack traces do not change; each chunk reads as one line.
import type { TransformOptions } from 'esbuild'

export function minifyModuleSource(options: Pick<TransformOptions, 'minifyWhitespace'>): void {
  options.minifyWhitespace = true
}
