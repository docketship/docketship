import type { JSX, ReactNode } from 'react'
import { BusyError, BusyLabel, useBusy } from './busy.js'
import { st } from './frame.js'
import { SkeletonBlock } from './skeleton.js'

// docketship v2 Settings: the controls every card shares. The markup and styles are the approved mockup's (`reqts/mockups/v2-subpages/settings.html`).

export const NOTE = 'font-size: 12px; line-height: 17px; margin: 8px 0 12px; max-width: 820px; color: var(--v2-muted)'

/** A panel's head: the title and its Discuss button on the left, a side word or tag on the right. */
export function Head({ bubble, title, side }: { bubble: JSX.Element; title: string; side?: ReactNode }): JSX.Element {
  return (
    <div style={st('display: flex; align-items: baseline; font-weight: 600; letter-spacing: 0.04em')}>
      <span style={st('flex-grow: 1')}>{title}{bubble}</span>
      {side === undefined ? null : <span style={st('font-size: 10px; letter-spacing: 0.05em; color: var(--v2-faint); font-weight: 400')}>{side}</span>}
    </div>
  )
}

/** The big rule above a section's cards: GENERAL, AUTOSTART, TEMPLATES. */
export function SectionHead({ id, title, cap }: { id: string; title: string; cap: string }): JSX.Element {
  return (
    <div id={id} style={st('display: flex; align-items: baseline; gap: 14px; border-bottom: 1.5px solid var(--v2-outline); padding: 4px 2px 12px; margin-top: 10px')}>
      <span style={st('font-weight: 600; letter-spacing: 0.06em; font-size: 15px')}>{title}</span>
      <span className="v2-cap" style={st('letter-spacing: 0.05em')}>{cap}</span>
    </div>
  )
}

/** A small outlined word: MAINTAINER, HOSTNAME, DEFAULT. `on` draws it in ink, `amber` in the warning color, `plain` without the outline. */
export function Tag({ children, on, amber, plain, title }: { children: ReactNode; on?: boolean; amber?: boolean; plain?: boolean; title?: string | undefined }): JSX.Element {
  const color = amber === true ? 'var(--v2-amber-text)' : on === true ? 'var(--v2-text)' : 'var(--v2-faint)'
  const border = on === true ? 'var(--v2-text)' : 'var(--v2-hairline)'
  return <span title={title} className={title === undefined ? undefined : 'v2-dotted'} style={st(`font-family: 'Space Mono', monospace; font-size: 10px; font-weight: 700; letter-spacing: 0.02em; white-space: nowrap; color: ${color}${plain === true ? '' : `; border: 1px solid ${border}; border-radius: 999px; padding: 1px 9px`}`)}>{children}</span>
}

/** One label-and-control line of a card: the title and its note on the left, the control on the right (stacked under 700px). */
export function Row({ title, note, first, control, noteId, children }: { title: ReactNode; note?: ReactNode; first?: boolean; /** The id of the row's one control: the title becomes its `<label htmlFor>`, so a press on the title focuses or toggles it. */ control?: string; /** The id put on the note, for the control's `aria-describedby`. */ noteId?: string; children?: ReactNode }): JSX.Element {
  return (
    <div className="v2-set-row" style={st(`display: grid; grid-template-columns: minmax(0, 1fr) auto; column-gap: 32px; align-items: center; padding: 14px 0; border-top: ${first === true ? '0' : '1px solid var(--v2-hairline)'}`)}>
      <div style={st('min-width: 0')}>
        <div style={st('font-weight: 600')}>{control === undefined ? title : <label htmlFor={control}>{title}</label>}</div>
        {note === undefined ? null : <div id={noteId} style={st('font-size: 12px; margin-top: 2px; color: var(--v2-muted)')}>{note}</div>}
      </div>
      <div className="v2-set-ctl" style={st('display: flex; align-items: center; gap: 10px; min-width: 0')}>{children}</div>
    </div>
  )
}

/** A warning line (amber, bold) under a card's text. */
export function Warn({ children, label }: { children: ReactNode; label?: string }): JSX.Element {
  return <div role="status" aria-label={label} style={st('font-size: 12px; line-height: 17px; color: var(--v2-amber-text); font-weight: 600; margin: 6px 0')}>{children}</div>
}

/** A read or save failure, in red. */
export function Fail({ text }: { text: string | null }): JSX.Element | null {
  return text === null ? null : <div role="alert" className="v2-err" style={st('margin: 6px 0')}>{text}</div>
}

interface ActProps {
  kind?: 'pill' | 'ghost'
  /** What runs when pressed. A rejection or `{ ok: false }` answer shows beside the button. */
  task: () => Promise<unknown>
  busyText: string
  doneText?: string
  disabled?: boolean
  label?: string | undefined
  title?: string | undefined
  style?: string | undefined
  children: string
}

/** A button that calls the hub: a spinner and `busyText` while its promise runs, "Done" after, the error in red beside it. */
export function Act({ kind = 'ghost', task, busyText, doneText = 'Done', disabled = false, label, title, style, children }: ActProps): JSX.Element {
  const busy = useBusy()
  return (
    <>
      <button type="button" className={kind === 'pill' ? 'v2-pill' : 'v2-ghost'} disabled={disabled || busy.phase === 'busy'} aria-busy={busy.phase === 'busy' ? 'true' : undefined} aria-label={label} title={title} style={style === undefined ? undefined : st(style)} onClick={() => void busy.run(task)}>
        <BusyLabel phase={busy.phase} busyText={busyText} doneText={doneText}>{children}</BusyLabel>
      </button>
      <BusyError phase={busy.phase} error={busy.error} />
    </>
  )
}

/** The text a Copy button shows when the browser gives no clipboard (a plain-http LAN or tailnet origin) or refuses the write. */
const COPY_BLOCKED ='The browser blocked the copy (the clipboard needs an https address). Select the text and copy it by hand.'

/** Puts `text` on the clipboard. `navigator.clipboard` is absent outside a secure context, so a missing or refusing clipboard throws `COPY_BLOCKED` for the button's error line, never the raw TypeError or an unhandled rejection. */
export async function copyText(text: string): Promise<void> {
  const clipboard = (globalThis.navigator as Navigator | undefined)?.clipboard as Clipboard | undefined
  if (clipboard === undefined) throw new Error(COPY_BLOCKED)
  try {
    await clipboard.writeText(text)
  } catch {
    throw new Error(COPY_BLOCKED)
  }
}

/** The mockup's 36x20 switch. `onToggle` calls the hub and resolves when the change has landed; the switch shows a spinner while it runs and the error beside it after a failure. */
export function Toggle({ checked, label, onToggle, pending = false, unavailable = false, id, describedBy }: { checked: boolean; label: string; /** The id a row's `<label htmlFor>` points at. */ id?: string; /** The id of the row's note element. */ describedBy?: string; onToggle: (next: boolean) => Promise<unknown>; /** docketship#5472: the saved value has not been read yet; the switch's 36 x 20 px box is drawn as a skeleton block and cannot be pressed. */ pending?: boolean; /** The saved value could not be read; the switch stays disabled rather than show a default as if it were saved. */ unavailable?: boolean }): JSX.Element {
  const busy = useBusy()
  if (pending) return <SkeletonBlock label="switch" width={36} height={20} radius={10} />
  return (
    <>
      {busy.phase === 'busy' ? <span className="v2-spin" aria-hidden="true" /> : null}
      <button type="button" id={id} className="v2-hit" role="switch" aria-checked={checked} aria-label={label} aria-describedby={describedBy} disabled={busy.phase === 'busy' || unavailable} title={unavailable ? 'The saved value could not be read' : undefined} onClick={() => void busy.run(() => onToggle(!checked))} style={st(`display: inline-block; flex: none; width: 36px; height: 20px; border-radius: 10px; border: 0; padding: 0; position: relative; vertical-align: middle; background: ${checked ? 'var(--v2-text)' : 'var(--v2-track)'}`)}>
        <span style={st(`position: absolute; top: 3px; ${checked ? 'right' : 'left'}: 3px; width: 14px; height: 14px; border-radius: 7px; background: ${checked ? 'var(--v2-on-fill)' : 'var(--v2-ground)'}`)} />
      </button>
      <BusyError phase={busy.phase} error={busy.error} />
    </>
  )
}

interface SelProps {
  label: string
  value: string
  onChange: (value: string) => void
  width?: number
  disabled?: boolean
  onFocus?: () => void
  /** The id a row's `<label htmlFor>` points at. */
  id?: string
  /** The id of the row's note element. */
  describedBy?: string
  children: ReactNode
}

/** The mockup's outlined dropdown (a native select, so the keyboard and the phone's picker work). */
export function Sel({ label, value, onChange, width, disabled, onFocus, id, describedBy, children }: SelProps): JSX.Element {
  return (
    <span className="v2-set-sel" style={st(`position: relative; display: inline-flex; max-width: 100%; ${width === undefined ? 'min-width: 0' : `width: ${width}px`}`)}>
      <select id={id} aria-describedby={describedBy} aria-label={label} value={value} disabled={disabled} onFocus={onFocus} onChange={(e) => onChange(e.target.value)}>{children}</select>
      <span aria-hidden="true" style={st('position: absolute; right: 10px; top: 50%; transform: translateY(-50%); color: var(--v2-muted); pointer-events: none')}>▾</span>
    </span>
  )
}

interface NumProps {
  label: string
  value: string
  onChange: (value: string) => void
  placeholder?: string
  width?: number
  min?: number
  max?: number
  step?: number | 'any'
  /** The field's problem sentence: an alert named `<label> problem` under the field and `aria-invalid` on it. */
  error?: string | null | undefined
  /** The id a row's `<label htmlFor>` points at. */
  id?: string
  /** The id of the row's note element. */
  describedBy?: string
}

/** The mockup's pill-shaped number field: an ink outline once it holds a value, a hairline while it shows the default. */
export function Num({ label, value, onChange, placeholder, width = 84, min, max, step, error, id, describedBy }: NumProps): JSX.Element {
  const input = <input id={id} aria-describedby={describedBy} className="v2-set-in" type="number" aria-label={label} aria-invalid={error === undefined || error === null ? undefined : 'true'} value={value} placeholder={placeholder} min={min} max={max} step={step} data-set={value.trim() === '' ? 'no' : 'yes'} onChange={(e) => onChange(e.target.value)} style={st(`width: ${width}px`)} />
  // The input sits in the same wrapper with or without an error, so React keeps it (and its focus) while the owner types.
  return (
    <span style={st('display: inline-flex; flex-direction: column; align-items: flex-end; gap: 2px; min-width: 0')}>
      {input}
      {error === undefined || error === null ? null : <span role="alert" aria-label={`${label} problem`} className="v2-err" style={st('font-size: 11px; line-height: 14px; max-width: 220px; text-align: right')}>{error}</span>}
    </span>
  )
}

/** The mockup's "Save" and "Reset to defaults" line at the foot of a card. */
export function Foot({ children }: { children: ReactNode }): JSX.Element {
  return <div className="v2-set-foot" style={st('display: flex; flex-wrap: wrap; gap: 10px; align-items: center; border-top: 1px solid var(--v2-hairline); padding: 12px 0 6px; margin-top: 6px')}>{children}</div>
}

const OS_NAMES: ReadonlyArray<readonly [RegExp, string]> = [
  [/iPhone/, 'iOS'],
  [/iPad/, 'iPadOS'],
  [/Android/, 'Android'],
  [/CrOS/, 'ChromeOS'],
  [/Windows/, 'Windows'],
  [/Macintosh|Mac OS X/, 'macOS'],
  [/Linux|X11/, 'Linux'],
]

/** Browser and client tokens of a user agent, most specific first, with how much of the version to show: T3 Code in full, a browser by its major number. */
const CLIENTS: ReadonlyArray<readonly [RegExp, string, 'full' | 'major']> = [
  [/T3[ -]?Code(?:Nightly)?\/(\d+(?:\.\d+)*)/i, 'T3 Code', 'full'],
  [/(?:Edg|EdgA|EdgiOS)\/([\d.]+)/, 'Edge', 'major'],
  [/OPR\/([\d.]+)/, 'Opera', 'major'],
  [/(?:Firefox|FxiOS)\/([\d.]+)/, 'Firefox', 'major'],
  [/(?:Chrome|CriOS)\/([\d.]+)/, 'Chrome', 'major'],
  [/Version\/([\d.]+).*Safari\//, 'Safari', 'major'],
]

/** A short name for a signed-in browser's user agent: "Chrome 158 on macOS", "T3 Code 0.1.11 on macOS", "curl 8.7.1". An unrecognised string is returned as it is; an empty one is "Unknown browser". */
export function browserName(userAgent: string): string {
  const ua = userAgent.trim()
  if (ua === '') return 'Unknown browser'
  const os = OS_NAMES.find(([pattern]) => pattern.test(ua))?.[1]
  for (const [pattern, name, shown] of CLIENTS) {
    const version = pattern.exec(ua)?.[1]
    if (version === undefined) continue
    return `${name} ${shown === 'full' ? version : (version.split('.')[0] ?? version)}${os === undefined ? '' : ` on ${os}`}`
  }
  const tool = /^([A-Za-z][\w.-]*)\/([\d.]+)(?:\s|$)/.exec(ua)
  if (tool !== null && !/^Mozilla$/i.test(tool[1] ?? '')) return `${tool[1]} ${tool[2]}`
  return ua
}
