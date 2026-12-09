import * as Sentry from '@sentry/react'
import { browserNow, observeFetch } from '../adapters/browser.js'

/** One thing the page did: when, which event, and its fields. */
export interface PickerLogEntry {
  at: string
  name: string
  fields: Record<string, unknown>
}

/** The buffer keeps the last this many entries. */
export const LOG_LIMIT = 1000

/** Field names that never reach the log, the console or Sentry. */
const SECRET_FIELD = /^(token|cookie|set-cookie|authorization|password|secret)$/i

const buffer: PickerLogEntry[] = []

/** The events that are failures; each also goes to `Sentry.captureMessage`. A `banner-shown` for the unanswered banner is one too. */
const isFailure = (name: string, fields: Record<string, unknown>): boolean => name === 'press-failed' || name === 'row-churn' || name === 'request-failed' || (name === 'banner-shown' && fields.banner === 'unanswered')

const withoutSecrets = (fields: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(fields).filter(([key]) => !SECRET_FIELD.test(key)))

/**
 * Records one page event: a `console.info` line, a Sentry breadcrumb and log line, and an entry in the in-memory buffer that
 * `window.__pickerLog()` and the "Copy debug log" button read. A failure event also goes to `Sentry.captureMessage`.
 * A Sentry call that throws never reaches the caller.
 */
export function logEvent(name: string, fields: Record<string, unknown> = {}): void {
  const clean = withoutSecrets(fields)
  buffer.push({ at: new Date(browserNow()).toISOString(), name, fields: clean })
  if (buffer.length > LOG_LIMIT) buffer.splice(0, buffer.length - LOG_LIMIT)
  console.info('[picker]', name, clean)
  try {
    Sentry.addBreadcrumb({ category: 'picker', message: name, data: clean, level: 'info' })
    Sentry.logger.info(name, clean)
    if (isFailure(name, clean)) Sentry.captureMessage(name, { level: 'error', extra: clean })
  } catch {
    // Sentry is a mirror of the buffer; its failure does not change what the page did.
  }
}

/** A copy of the buffer, oldest entry first. */
export const pickerLog = (): PickerLogEntry[] => buffer.map((entry) => ({ ...entry }))

/** The buffer as the JSON the owner shares: the build id, the page URL and every entry. */
export const debugLogJson = (build: string | null, url: string): string => JSON.stringify({ build, url, copiedAt: new Date(browserNow()).toISOString(), entries: buffer }, null, 2)

/** Copies the debug log to the clipboard; resolves false when the browser refuses. */
export async function copyDebugLog(build: string | null, url: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(debugLogJson(build, url))
    return true
  } catch {
    return false
  }
}

/** Logs every request the page sends: `request` with the status, `request-failed` when the connection fails. The `/api/build` poll logs only a failure. */
export function installFetchLog(): void {
  observeFetch((o) => {
    if (o.error === null && o.path === '/api/build' && o.status !== null && o.status < 400) return
    logEvent(o.error === null ? 'request' : 'request-failed', { method: o.method, path: o.path, requestId: o.requestId, status: o.status, ms: o.ms, error: o.error })
  })
}

declare global {
  interface Window {
    __pickerLog?: () => PickerLogEntry[]
  }
}

/** Puts `window.__pickerLog()` on the page and starts the request log. */
export function installPickerLog(): void {
  window.__pickerLog = pickerLog
  installFetchLog()
}
