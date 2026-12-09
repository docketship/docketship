// reqts/raptor-review.md, `candidate-finder`: exported names by line-anchored patterns. A comment line starts with `//`, so it never matches.

const DECLARATION = /^export\s+(?:async\s+)?(?:const\s+enum|function|class|const|let|interface|type|enum)\s+(\w+)/
const EXPORT_LIST = /^export\s*\{([^}]*)\}/

/** Names in source order, no duplicates. An `as` alias exports the alias. A default export lists nothing. */
export function exportedSymbols(source: string): string[] {
  const names: string[] = []
  for (const line of source.split('\n')) {
    const declared = DECLARATION.exec(line)
    if (declared?.[1]) names.push(declared[1])
    const listed = EXPORT_LIST.exec(line)
    if (listed?.[1]) {
      for (const entry of listed[1].split(',')) {
        const name = entry.trim().replace(/^type\s+/, '').split(/\s+as\s+/).pop()
        if (name) names.push(name)
      }
    }
  }
  return [...new Set(names)]
}
