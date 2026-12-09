import * as Sentry from '@sentry/react'

/**
 * Starts Sentry in the page bundle when the build carried a DSN, and returns
 * whether it did. `build` (the page's build id) tags every event. `console.warn` and `console.error` calls reach Sentry as
 * logs (`consoleLoggingIntegration`); `@sentry/react` 11 has no `enableLogs`
 * option, so logs are on once the SDK has a DSN.
 */
export function initSentry(dsn: string, build: string | null = null, hubServed = false): boolean {
  if (dsn === '') return false
  Sentry.init({
    dsn,
    // A content blocker drops sends to Sentry's own host; a hub-served page posts through the hub instead.
    ...(hubServed ? { tunnel: '/sentry-tunnel' } : {}),
    ...(build === null ? {} : { initialScope: { tags: { build } } }),
    integrations: [Sentry.consoleLoggingIntegration({ levels: ['warn', 'error'] })],
  })
  return true
}

/** The DSN the hub put in the page shell's config JSON (`sentryDsn`), or '' when the shell names none or its JSON is unreadable. */
export function shellSentryDsn(doc: Document): string {
  try {
    const parsed: unknown = JSON.parse(doc.getElementById('picker-hub-config')?.textContent ?? 'null')
    return typeof parsed === 'object' && parsed !== null && 'sentryDsn' in parsed && typeof parsed.sentryDsn === 'string' ? parsed.sentryDsn : ''
  } catch {
    return ''
  }
}

/** True when the hub served this page (the shell's config JSON says `sameOrigin`), so `/sentry-tunnel` exists on this origin. */
export function shellHubServed(doc: Document): boolean {
  try {
    const parsed: unknown = JSON.parse(doc.getElementById('picker-hub-config')?.textContent ?? 'null')
    return typeof parsed === 'object' && parsed !== null && 'sameOrigin' in parsed && parsed.sameOrigin === true
  } catch {
    return false
  }
}
