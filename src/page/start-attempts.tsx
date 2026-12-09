import { useEffect, useRef, useState, type JSX } from 'react'
import type { ProviderInstance } from '../config/config.js'
import { attemptDefaults } from '../model-select/attempt-defaults.js'
import type { PageRow } from '../core/page-rows-types.js'
import { Button } from './components/ui/button.js'
import type { AutoTable, ModelSelection } from './provider-pref.js'

// docketship#4105, reqts/parallel-attempts.md "The Start menu offers Start N attempts": an expanded story row's Actions column lists "Start N attempts" beside Start when the story's budget
// window has room for 2 launches. It opens a chooser of N model dropdowns, pre-filled from the auto-model table, and its Send posts the hub's `start-attempts` verb.

/** The page's means to offer a group: the hub read of the budget room, the T3 catalog the dropdowns list, and the auto-model table that fills them. */
export interface StartAttempts {
  /** The launches the story's window has left; null when the hub keeps no story budget. Rejects when the hub cannot say. */
  room(row: PageRow): Promise<number | null>
  providers: ProviderInstance[]
  auto: AutoTable
}

const MIN_ATTEMPTS = 2
const MAX_ATTEMPTS = 4
/** The attempts the chooser opens with (the mockup's "Start 3 attempts"), cut to the room left. */
const DEFAULT_ATTEMPTS = 3
/** The page holds no story tier, so the fill starts from the row most autostarts use (reqts/auto-model-select.md: `daily-coding`). */
const FILL_TIER = 'daily-coding'

/** The ops whose row lists a launch that a group can stand in for (`admittedForGroup` in the hub: Start or Start new). */
const GROUP_OPS: ReadonlySet<string> = new Set(['start', 'start-new'])

/** Whether the row lists a Start a person can press now, on a story. A group is for stories only. */
function listsGroupStart(row: PageRow): boolean {
  return row.kind === 'story' && row.presentation.actions.some((a) => GROUP_OPS.has(a.op) && a.disabled === undefined && a.confirm === undefined)
}

/**
 * Whether the Actions column lists "Start N attempts" for `row`: `undefined` while the hub has not answered, then true when the room is null (no budget kept) or 2 or more. A hub with no such
 * route (a rejected read) and a page with no support (`startAttempts` null) read false. The read happens once the row lists a Start, so a collapsed row costs none.
 */
export function useAttemptRoom(row: PageRow, startAttempts: StartAttempts | null): { offered: boolean; left: number | null } {
  const eligible = startAttempts !== null && listsGroupStart(row)
  const [read, setRead] = useState<{ key: string; left: number | null } | 'failed' | null>(null)
  useEffect(() => {
    if (!eligible) return
    let live = true
    startAttempts.room(row).then(
      (left) => live && setRead({ key: row.key, left }),
      () => live && setRead('failed'),
    )
    return () => {
      live = false
    }
    // The room is read again when the row or the page's means change, not on every render of the same row.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [eligible, row.key, startAttempts])
  if (!eligible || read === null || read === 'failed' || read.key !== row.key) return { offered: false, left: null }
  return { offered: read.left === null || read.left >= MIN_ATTEMPTS, left: read.left }
}

/** One dropdown choice: the string the `<select>` holds, and its words. */
interface Choice {
  value: string
  label: string
}

/** A selection as the string a dropdown holds: the same fields in the same order, whatever order the source wrote them. */
function valueOf(selection: ModelSelection): string {
  const options = selection.options === undefined || selection.options.length === 0 ? {} : { options: selection.options.map((o) => ({ id: o.id, value: o.value })) }
  return JSON.stringify({ instanceId: selection.instanceId, model: selection.model, ...options })
}

/** Each provider's models at each of their reasoning levels, in the catalog's order; a model with no reasoning is one choice. */
function catalogGroups(providers: readonly ProviderInstance[]): Array<{ label: string; choices: Choice[] }> {
  return providers.map((p) => ({
    label: p.label,
    choices: p.models.flatMap((m) =>
      m.reasoning === undefined
        ? [{ value: valueOf({ instanceId: p.instanceId, model: m.model }), label: m.label }]
        : m.reasoning.levels.map((l) => ({ value: valueOf({ instanceId: p.instanceId, model: m.model, options: [{ id: m.reasoning!.optionId, value: l.id }] }), label: `${m.label} · ${l.label}` })),
    ),
  }))
}

/** A pre-filled model the catalog does not list at that level: kept as a choice so the dropdown shows what the table names, marked when T3 lacks the model itself. */
function extraChoice(providers: readonly ProviderInstance[], selection: ModelSelection): Choice {
  const model = providers.find((p) => p.instanceId === selection.instanceId)?.models.find((m) => m.model === selection.model)
  const level = selection.options?.[0]?.value
  const name = model?.label ?? selection.model
  return { value: valueOf(selection), label: `${name}${level === undefined ? '' : ` · ${String(level)}`}${model === undefined ? ' (not in T3)' : ''}` }
}

function pressId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `attempts-${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`
}

const SELECT_CLASS = 'rounded-md border border-input bg-background px-1.5 py-1 text-xs'

interface StartAttemptsBoxProps {
  startAttempts: StartAttempts
  /** The launches the window has left; null when no budget is kept. */
  left: number | null
  /** Working…: a press on the row is open. */
  disabled: boolean
  /** Posts the group; resolves true once the hub accepted it. */
  onSend: (models: ModelSelection[], requestId: string) => Promise<boolean>
  onClose: () => void
  /** Classes a skin (the /v2 page) puts on the controls in place of the current page's; absent keeps the current look. */
  skin?: StartAttemptsSkin
}

/** The class of each control the chooser draws. */
interface StartAttemptsSkin {
  select: string
  primary: string
  ghost: string
}

/**
 * The chooser: how many attempts (2 up to 4, never more than the room left) and one model dropdown per attempt, filled from the auto-model table. Send posts once: the press holds until the hub
 * answers, so a second click while it is open sends nothing, and a refused press frees the button again.
 */
export function StartAttemptsBox({ startAttempts, left, disabled, onSend, onClose, skin }: StartAttemptsBoxProps): JSX.Element {
  const max = left === null ? MAX_ATTEMPTS : Math.min(MAX_ATTEMPTS, left)
  const [count, setCount] = useState(Math.min(DEFAULT_ATTEMPTS, max))
  const [models, setModels] = useState<ModelSelection[]>(() => attemptDefaults(startAttempts.auto.table, FILL_TIER, MAX_ATTEMPTS))
  const [pressing, setPressing] = useState(false)
  const held = useRef(false)
  const groups = catalogGroups(startAttempts.providers)
  const known = new Set(groups.flatMap((g) => g.choices.map((c) => c.value)))
  const extras = new Map<string, Choice>()
  for (const selection of models) if (!known.has(valueOf(selection))) extras.set(valueOf(selection), extraChoice(startAttempts.providers, selection))
  const counts = Array.from({ length: max - MIN_ATTEMPTS + 1 }, (_, i) => MIN_ATTEMPTS + i)
  const chosen = models.slice(0, count)

  const send = (): void => {
    if (held.current || disabled) return
    held.current = true
    setPressing(true)
    const release = (): void => {
      held.current = false
      setPressing(false)
    }
    onSend(chosen, pressId()).then((ok) => (ok ? onClose() : release()), release)
  }

  return (
    <div className="row-expand-attempts rounded-lg border p-2" data-start-attempts onClick={(e) => e.stopPropagation()}>
      <label className="flex items-center gap-2 pb-1 text-xs">
        <span>Attempts</span>
        <select className={skin?.select ?? SELECT_CLASS} aria-label="Number of attempts" value={String(count)} onChange={(e) => setCount(Number(e.target.value))}>
          {counts.map((n) => (
            <option key={n} value={String(n)}>
              {n}
            </option>
          ))}
        </select>
      </label>
      {chosen.map((model, i) => (
        <label key={i} className="flex items-center gap-2 py-0.5 text-xs">
          <b className="w-6 font-mono">{`a${i + 1}`}</b>
          <select
            className={skin?.select ?? SELECT_CLASS}
            aria-label={`Attempt ${i + 1} model`}
            data-attempt-model
            value={valueOf(model)}
            onChange={(e) => setModels((all) => all.map((m, j) => (j === i ? (JSON.parse(e.target.value) as ModelSelection) : m)))}
          >
            {groups.map((g) => (
              <optgroup key={g.label} label={g.label}>
                {g.choices.map((c) => (
                  <option key={c.value} value={c.value}>
                    {c.label}
                  </option>
                ))}
              </optgroup>
            ))}
            {extras.size === 0 ? null : (
              <optgroup label="From the auto-model table">
                {[...extras.values()].map((c) => (
                  <option key={c.value} value={c.value}>
                    {c.label}
                  </option>
                ))}
              </optgroup>
            )}
          </select>
        </label>
      ))}
      <div className="flex items-center gap-2 pt-1">
        <Button variant="default" size="compact" className={skin?.primary} disabled={disabled || pressing} onClick={send}>
          {`Start ${count} attempts`}
        </Button>
        <Button variant="ghost-muted" size="compact" className={skin?.ghost} onClick={onClose}>
          Cancel
        </Button>
        {left === null ? null : <span className="text-xs text-muted-foreground">{`uses ${count} of the story's ${left} remaining launches`}</span>}
      </div>
    </div>
  )
}
