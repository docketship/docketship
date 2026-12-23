import { useEffect, useState } from 'react'
import type { PageDown, PageHealth, PageUnreachable } from '../core/page-rows-types.js'
import { errorMessage } from '../util/errors.js'
import type { EmergencyKind } from './v2/frame.js'
import type { PageApi, StreamStatus } from './page-state.js'
import { REPO_MISSING, formatAge, formatLocalTime, rateLimitResetAt, resetAhead } from './rows-model.js'

/** The most routine toasts on screen at once; the newest win. An emergency (`ToastSpec.emergency`) is not counted. */
const MAX_TOASTS = 3
export interface ToastSpec {
  /** Identity for dismissal: kind plus text, so a changed message shows again. */
  key: string
  kind: 'error' | 'notice'
  text: string
  degraded?: string
  title?: string
  /** Set for a toast whose state lives in the page hook; otherwise the toast hides by key. */
  onDismiss?: () => void
  /** A repo the toast's button turns off (the Settings card's switch), for a repo the hub cannot read. */
  repoOff?: string
  /** docketship#5468: set only for a listed system outage. The page draws it in the emergency band, outside the toast limit, and it has no Dismiss. */
  emergency?: EmergencyKind
}

/** E06/E30: the hub puts a `network` problem in `health.t3` when no agent has reported or every reporting agent is disconnected. */
const NO_AGENT_TEXT = "No machine's agent is connected to the hub, so thread states and launches are stale. Start `docketship agent` on a machine."

/** The banner text for a rejected token; `buildToasts` tags this text as the `refused` emergency. */
const REFUSED_TEXT = 'The hub refused the token: reload the page, or check DOCKETSHIP_HUB_TOKEN on the bridge'

/** #896, #915: the banner text while the rows stream is down (`null` while it is live), with how long ago the page last heard the hub. */
export function connectionText(connection: StreamStatus, now: () => string): string | null {
  if (connection.state === 'live') return null
  if (connection.state === 'refused') return REFUSED_TEXT
  if (connection.heardAt === null) return 'Reconnecting to the hub'
  const age = formatAge(new Date(connection.heardAt).toISOString(), now())
  return `Reconnecting to the hub, last heard ${age === 'just now' ? age : `${age} ago`}`
}

/** The banner for GitHub reads that failed (`health.github` is a network, auth or server problem); `asOf` is when the rows were last derived. */
function fetchErrorText(asOf: string): string {
  return `GitHub unreachable, rows as of ${formatLocalTime(asOf)}`
}

/** The banner for rows served `rate-limited` (#358). The hub falls back to the last good read's reset or the failure time, so a reset that is not after `now` is left out. */
function rateLimitText(resetAt: string, now: string): string {
  if (!resetAhead(resetAt, now)) return 'GitHub reads are rate-limited, rows may be stale. docketship retries on its next read.'
  return `GitHub reads are rate-limited until ${formatLocalTime(resetAt)}, rows may be stale`
}

/** A repo read's error can be thousands of characters (gh prints one line per error entry); a banner shows this much of it. */
const BANNER_MESSAGE_MAX = 160

/** One line, cut at `BANNER_MESSAGE_MAX`, so one bad read cannot fill the page. The full message stays in the banner's tooltip. */
function shortMessage(message: string): string {
  const oneLine = message.replace(/\s+/g, ' ').trim()
  return oneLine.length > BANNER_MESSAGE_MAX ? `${oneLine.slice(0, BANNER_MESSAGE_MAX - 1).trimEnd()}…` : oneLine
}

/** #1118: the banner naming the repo whose whole read fails, with its error kept short so it does not cover the page. */
function unreadableText(github: { repo: string; tracker: string | null; message: string }): string {
  // The hub reads only on App installation tokens, so an uncovered repo is fixed by installing the App, not by editing the tracker.
  if (github.message.includes('No GitHub App installation covers')) {
    return `GitHub cannot read ${github.repo}: the GitHub App is not installed on ${github.repo.split('/')[0]}. Install it there, or turn the repo off.`
  }
  // The bridge marks a repo unreadable after five failed reads of any cause, so a network error must not read as a registry fault.
  if (!REPO_MISSING.test(github.message)) {
    return `GitHub cannot read ${github.repo}: ${shortMessage(github.message).replace(/\.$/, '')}. docketship keeps retrying; turn the repo off if it should not be read.`
  }
  const name = github.tracker ?? `github ${github.repo}`
  return `GitHub cannot read ${github.repo} (${name}): ${shortMessage(github.message).replace(/\.$/, '')}. Update the registry tracker.`
}

/** #765: the banner for remote environments whose T3 does not answer the bridge's `/health` probe; the rows of their threads may be stale. */
function unreachableText(unreachable: readonly PageUnreachable[]): string {
  return `${unreachable.map((e) => e.label).join(', ')}: T3 does not answer, its rows may be stale`
}

/** #1077: what the banner calls each dependency. A remote environment has its own banner (`unreachableText`), so it is left out here. */
const DEPENDENCY_LABELS: Record<string, string> = { t3: 'T3', github: 'GitHub', store: 'state store', relay: 'relay', peer: 'peer bridge' }
export function downDependencies(down: readonly PageDown[]): Array<{ label: string; reason: string }> {
  // docketship#1686: `launch:<owner/repo>` is a repo whose automatic launches T3 refused for a disabled provider instance.
  return down.flatMap((d) => (d.id in DEPENDENCY_LABELS ? [{ label: DEPENDENCY_LABELS[d.id]!, reason: d.reason }] : d.id.startsWith('launch:') ? [{ label: `launches to ${d.id.slice('launch:'.length)}`, reason: d.reason }] : []))
}

export type FixState = { state: 'starting' | 'started' } | { state: 'failed'; message: string }

/** docketship#1375: the Fix button's label; `fix` is where the press stands, absent before the first press. */
export function fixLabel(fix: FixState | undefined): string {
  return fix === undefined ? 'Fix' : fix.state === 'starting' ? 'Starting…' : fix.state === 'started' ? 'Fix started' : 'Retry fix'
}

export interface ToastInputs {
  health: PageHealth
  connectionNotice: string | null
  updaterProblem: string | null
  error: string | null
  notice: string | null
  dismissError: () => void
  dismissNotice: () => void
  now: () => string
  /** True when the page can switch a repo off (`api.setRepoEnabled` exists). */
  canTurnOff: boolean
}

/** The toasts of a page, oldest first: build error, updater, connection, then the GitHub and T3 problems, then the action error and notice. */
export function buildToasts({ health, connectionNotice, updaterProblem, error, notice, dismissError, dismissNotice, now, canTurnOff }: ToastInputs): ToastSpec[] {
  const unreadable = health.github?.kind === 'repo-unreadable' ? health.github : null
  const unreadableKey = unreadable === null ? null : `${unreadable.repo}\n${unreadable.message}`
  const rateLimitedUntil = rateLimitResetAt(health)
  const toasts: ToastSpec[] = []
  if (health.buildError !== null) toasts.push({ key: `build:${health.buildError}`, kind: 'error', text: health.buildError, emergency: 'build-error' })
  if (updaterProblem !== null) toasts.push({ key: `updater:${updaterProblem}`, kind: 'notice', text: updaterProblem, degraded: 'updater' })
  if (connectionNotice !== null) toasts.push({ key: `connection:${connectionNotice}`, kind: 'notice', text: connectionNotice, degraded: 'connection', emergency: connectionNotice === REFUSED_TEXT ? 'refused' : 'hub-unreachable' })
  if (connectionNotice === null && health.unreachable.length > 0) {
    toasts.push({
      key: `unreachable:${unreachableText(health.unreachable)}`,
      kind: 'error',
      text: unreachableText(health.unreachable),
      degraded: 'unreachable',
      title: health.unreachable.map((e) => `${e.label}: ${e.reason}`).join('\n'),
    })
  }
  if (connectionNotice === null && downDependencies(health.down).length > 0) {
    const down = downDependencies(health.down)
    toasts.push({
      key: `down:${down.map((d) => d.label).join(',')}`,
      kind: 'error',
      text: `Down: ${down.map((d) => d.label).join(', ')}. Rows and automation that need them wait.`,
      degraded: 'down',
      title: down.map((d) => `${d.label}: ${d.reason}`).join('\n'),
    })
  }
  if (connectionNotice === null && unreadable !== null && unreadableKey !== null) {
    toasts.push({ key: `unreadable:${unreadableKey}`, kind: 'error', text: unreadableText(unreadable), degraded: 'repo-unreadable', title: unreadable.message, ...(canTurnOff ? { repoOff: unreadable.repo } : {}) })
  }
  if (connectionNotice === null && health.github !== null && !['rate-limited', 'lagging', 'repo-unreadable'].includes(health.github.kind)) {
    toasts.push({ key: `github:${health.github.kind}:${fetchErrorText(health.asOf)}`, kind: 'error', text: fetchErrorText(health.asOf), title: health.github.kind })
  }
  if (connectionNotice === null && rateLimitedUntil !== null) {
    const text = rateLimitText(rateLimitedUntil, now())
    toasts.push({ key: `rate-limited:${text}`, kind: 'notice', text, degraded: 'rate-limited' })
  }
  if (connectionNotice === null && health.unreachable.length === 0 && health.t3.some((problem) => problem.kind === 'network')) {
    toasts.push({ key: `no-agent:${NO_AGENT_TEXT}`, kind: 'error', text: NO_AGENT_TEXT, degraded: 'no-agent', emergency: 'no-agent' })
  }
  if (error !== null) toasts.push({ key: `error:${error}`, kind: 'error', text: error, onDismiss: dismissError })
  if (notice !== null) toasts.push({ key: `notice:${notice}`, kind: 'notice', text: notice, onDismiss: dismissNotice })
  return toasts
}

export interface ToastControls {
  /** The routine toasts on screen: the newest `MAX_TOASTS` that are not emergencies and not dismissed. */
  shown: ToastSpec[]
  /** The listed emergencies, every one, in the order `buildToasts` raised them. */
  emergencies: ToastSpec[]
  fixes: Readonly<Record<string, FixState>>
  fix: (t: ToastSpec) => void
  dismiss: (t: ToastSpec) => void
  /** The repo whose "Turn off" button was pressed and now waits for a yes. */
  confirmingOff: string | null
  setConfirmingOff: (repo: string | null) => void
  turnOff: (repo: string) => void
}

/** The toast stack's state, shared by the current and the /v2 Rows page: dismissal by key, the Fix press per toast, and the Turn off confirmation. */
export function useToasts(api: Pick<PageApi, 'fixError' | 'setRepoEnabled'>, toasts: readonly ToastSpec[]): ToastControls {
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(new Set())
  const [confirmingOff, setConfirmingOff] = useState<string | null>(null)
  // docketship#1375: where each error toast's Fix press stands, by toast key. A failed press keeps the bridge's message for the button's tooltip.
  const [fixes, setFixes] = useState<Readonly<Record<string, FixState>>>({})
  const fix = (t: ToastSpec): void => {
    setFixes((prev) => ({ ...prev, [t.key]: { state: 'starting' } }))
    api.fixError({ key: t.key, text: t.text, ...(t.title === undefined ? {} : { detail: t.title }) }).then(
      () => setFixes((prev) => ({ ...prev, [t.key]: { state: 'started' } })),
      (error: unknown) => setFixes((prev) => ({ ...prev, [t.key]: { state: 'failed', message: errorMessage(error) } })),
    )
  }
  const turnOff = (repo: string): void => {
    setConfirmingOff(null)
    void api.setRepoEnabled?.(repo, false, true).catch((e: unknown) => console.warn(errorMessage(e)))
  }
  const dismiss = (t: ToastSpec): void => (t.onDismiss === undefined ? setDismissed((s) => new Set(s).add(t.key)) : t.onDismiss())
  // A dismissed state-derived toast (keyed by its text) stays hidden until its text changes; a toast whose problem went away drops out of the set.
  const shown = toasts.filter((t) => t.emergency === undefined && !dismissed.has(t.key)).slice(-MAX_TOASTS)
  const emergencies = toasts.filter((t) => t.emergency !== undefined)
  const keys = toasts.map((t) => t.key).join('\n')
  useEffect(() => {
    // A problem that went away and came back shows its toast again.
    setDismissed((prev) => {
      const live = new Set(keys.split('\n'))
      const kept = new Set([...prev].filter((k) => live.has(k)))
      return kept.size === prev.size ? prev : kept
    })
  }, [keys])
  return { shown, emergencies, fixes, fix, dismiss, confirmingOff, setConfirmingOff, turnOff }
}
