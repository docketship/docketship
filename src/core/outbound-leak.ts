// Outbound text leak guard for GitHub issues and comments.
// Pure: takes text and optional public-repo denylist options, returns distinct rule IDs without echoing matched values.

interface Rule {
  id: string
  re: RegExp
}

const SECRET_RULES: readonly Rule[] = [
  { id: 'sentry-dsn', re: /https?:\/\/[0-9a-f]{32}(?::[0-9a-f]{32})?@[^/\s"']+\/\d+/i },
  { id: 'github-token', re: /\b(?:gh[pos]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})/ },
  { id: 'anthropic-key', re: /\bsk-ant-[A-Za-z0-9_-]{20,}/ },
  { id: 'openrouter-key', re: /\bsk-or-[A-Za-z0-9_-]{20,}/ },
  { id: 'aws-key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { id: 'slack-token', re: /\bxox[bp]-[A-Za-z0-9-]{10,}/ },
  { id: 'private-key', re: /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/ },
  { id: 'redis-credentials', re: /\brediss?:\/\/[^\s:@/]*:[^\s@/]+@/ },
]

const PUBLIC_ONLY_RULES: readonly Rule[] = [
  { id: 'tailnet-host', re: /\.ts\.net\b/i },
  { id: 'user-path', re: /\/Users\/[A-Za-z0-9._-]+\// },
]

const EMAIL_RE = /[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})/g
const ALLOWED_EMAIL_DOMAINS = new Set(['example.com', 'example.org', 'users.noreply.github.com'])

function hasPersonalEmail(line: string): boolean {
  for (const match of line.matchAll(EMAIL_RE)) {
    const domain = match[1]?.toLowerCase() ?? ''
    if (ALLOWED_EMAIL_DOMAINS.has(domain)) continue
    const before = line.slice(0, match.index)
    if (before.endsWith('/') || (before.endsWith(':') && !before.endsWith('mailto:'))) continue
    return true
  }
  return false
}

export interface OutboundLeakOptions {
  /** When true, also enforces tailnet hosts, local user paths, personal emails, and the local denylist. */
  isPublic?: boolean
  /** Case-insensitive literal terms from the local leak denylist. Applied only when `isPublic` is true. */
  denylist?: readonly string[]
}

/**
 * Scans outbound GitHub text (issue title/body, PR body, comments) for credentials and — on public repos —
 * private paths, tailnet hosts, personal emails, and denylist terms. Returns sorted distinct rule IDs.
 */
export function findOutboundLeaks(text: string, options: OutboundLeakOptions = {}): string[] {
  const hits = new Set<string>()
  const isPublic = options.isPublic === true
  const needles = isPublic
    ? (options.denylist ?? []).map((t) => t.trim().toLowerCase()).filter((t) => t !== '')
    : []

  for (const line of text.split('\n')) {
    for (const rule of SECRET_RULES) if (rule.re.test(line)) hits.add(rule.id)
    if (isPublic) {
      for (const rule of PUBLIC_ONLY_RULES) if (rule.re.test(line)) hits.add(rule.id)
      if (hasPersonalEmail(line)) hits.add('email')
      if (needles.length > 0) {
        const lower = line.toLowerCase()
        if (needles.some((needle) => lower.includes(needle))) hits.add('denylist')
      }
    }
  }
  return [...hits].sort()
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * Masks what {@link findOutboundLeaks} would flag on a public repo, for text a filer did not author (a flagged card, a heal escalation): denylist terms read
 * `[redacted]`, `/Users/<name>/` reads `~/`, a tailnet host reads `[tailnet host]`, a personal email reads `[email]`. Secrets are left for the leak check to refuse.
 * A private repo's text is returned unchanged.
 */
export function redactOutbound(text: string, options: OutboundLeakOptions = {}): string {
  if (options.isPublic !== true) return text
  let out = text
    .replace(/\/Users\/[A-Za-z0-9._-]+\//g, '~/')
    .replace(/[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.ts\.net(?::\d+)?/gi, '[tailnet host]')
    .replace(EMAIL_RE, (whole: string, domain: string) => (ALLOWED_EMAIL_DOMAINS.has(domain.toLowerCase()) ? whole : '[email]'))
  const terms = (options.denylist ?? []).map((t) => t.trim()).filter((t) => t !== '').sort((a, b) => b.length - a.length)
  for (const term of terms) out = out.replace(new RegExp(escapeRe(term), 'gi'), '[redacted]')
  return out
}
