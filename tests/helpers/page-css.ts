import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

// `process.cwd()` rather than `import.meta.url`: the jsdom environment gives `import.meta.url` a non-file scheme.
const pageDir = resolve(process.cwd(), 'src/page')

/** The `.css` files in `src/page`, `styles.css` first and the rest by name, as `{ name, text }`. */
function pageCssFiles(): Array<{ name: string; text: string }> {
  const names = readdirSync(pageDir)
    .filter((name) => name.endsWith('.css'))
    .sort((a, b) => (a === 'styles.css' ? -1 : b === 'styles.css' ? 1 : a.localeCompare(b)))
  return names.map((name) => ({ name, text: readFileSync(resolve(pageDir, name), 'utf8') }))
}

/** Every `src/page/*.css` file joined, so a test asserts on the page's rules without caring which file holds them. */
export function pageCss(): string {
  return pageCssFiles()
    .map((file) => file.text)
    .join('\n')
}
