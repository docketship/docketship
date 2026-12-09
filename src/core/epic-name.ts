/** An epic title as the picker shows it. Strips a leading `EPIC:`; when the rest is `Short name: outcome` (1 to 6 words, no period before the colon) the name and the outcome split; otherwise the whole rest is the name with its first letter upper-cased. */
export function epicDisplayName(title: string): { name: string; outcome: string | null } {
  const rest = title.replace(/^\s*EPIC:\s*/i, '').trim()
  const colon = rest.indexOf(':')
  if (colon > 0) {
    const short = rest.slice(0, colon).trim()
    const outcome = rest.slice(colon + 1).trim()
    const words = short.split(/\s+/).length
    if (words >= 1 && words <= 6 && !short.includes('.') && outcome !== '') return { name: short, outcome }
  }
  return { name: rest.charAt(0).toUpperCase() + rest.slice(1), outcome: null }
}
