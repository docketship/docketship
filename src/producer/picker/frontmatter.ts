// Minimal parser for the ```yaml fenced frontmatter block that VISION.md,
// EPICS.md, and each epic-<ID>.md file carry at the top: simple `key:
// value` lines only, no nesting, no lists. Good enough for the fields
// lib/picker/ladder.ts reads (title, updated).

export function parseFrontmatter(text: string): Record<string, string> {
  const lines = text.split('\n');
  if (lines[0]?.trim() !== '```yaml') return {};
  const fields: Record<string, string> = {};
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim() === '```') break;
    const idx = line.indexOf(':');
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim();
    let value = line.slice(idx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key) fields[key] = value;
  }
  return fields;
}
