import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { z } from 'zod'
import type { ProviderInstance, ThreadSettings } from '../config/config.js'
import { writeJson } from '../state/json-file.js'
import { SYNCED_THEME_ID } from '../core/theme-palettes.js'
import type { SelectedModel } from '../model-select/index.js'
import type { T3Client } from '../t3/client.js'
import { fallbackSelections, retryOnDisabledInstance } from '../t3/provider-fallback.js'

import { errorMessage } from '../util/errors.js'
// Story #379: T3 has no route that reports the theme selected in Settings (#209). A setup thread's
// `html_render` frame holds the live resolved theme and can POST it to the bridge, which saves it
// next to the other personal config and serves it as a final rule of `GET /theme.css`.

/** T3's `html_render` variable names (`htmlRenderTheme` in t3code) and the `--pk-*` page role each one paints. */
const PAGE_ROLES: readonly (readonly [t3Variable: string, pageVariable: string])[] = [
  ['--background', '--pk-canvas'],
  ['--card', '--pk-surface'],
  ['--foreground', '--pk-text'],
  ['--muted-foreground', '--pk-text-muted'],
  ['--border', '--pk-border'],
  ['--accent', '--pk-accent'],
  ['--accent-foreground', '--pk-accent-fg'],
  ['--destructive', '--pk-error'],
]

/** A token lives this long: one agent turn plus a launch. */
const TOKEN_TTL_MS = 10 * 60 * 1000
const MAX_VARIABLES = 64

const VariableName = z.string().regex(/^--[a-z0-9-]{1,48}$/)
/** Colors only: `#fff`, `oklch(0.1 0 0 / 50%)`, `color-mix(in srgb, red 50%, blue)`. No `;`, `{`, `}`, `:`, `\`, quotes or `url(`. */
const VariableValue = z
  .string()
  .regex(/^[#a-zA-Z0-9 .,%()/+-]{1,120}$/)
  .refine((value) => !/url\(|expression\(|@import/i.test(value))

const SavedThemeSchema = z.object({
  appearance: z.enum(['light', 'dark']),
  vars: z.record(VariableName, VariableValue),
  reportedAt: z.string(),
})
type SavedTheme = z.infer<typeof SavedThemeSchema>

const ReportBodySchema = z.object({
  token: z.string().min(1),
  appearance: z.enum(['light', 'dark']).optional(),
  vars: z.record(z.string(), z.unknown()),
})

/** The saved report, or `null` for a missing or invalid file. */
function readSavedTheme(path: string): SavedTheme | null {
  try {
    const parsed = SavedThemeSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

/**
 * One rule for the Theme select's "Synced from T3" entry (#396): it matches only `data-theme="t3-synced"`, so a
 * built-in theme keeps its own rule from `theme-css.ts`. Empty when no role has a value.
 */
function savedThemeCss(saved: SavedTheme | null): string {
  if (saved === null) return ''
  const declarations = PAGE_ROLES.flatMap(([t3Variable, pageVariable]) => {
    const value = saved.vars[t3Variable]
    return value === undefined ? [] : [`${pageVariable}:${value}`]
  })
  if (declarations.length === 0) return ''
  return `html[data-theme="${SYNCED_THEME_ID}"]{${[...declarations, `color-scheme:${saved.appearance}`].join(';')};}`
}

/** `oklch(L ...)` lightness under 0.5, or a hex color with luminance under half, reads as dark. Anything else reads as light. */
function appearanceOf(background: string | undefined): 'light' | 'dark' {
  const oklch = /^oklch\(\s*([\d.]+)(%?)/i.exec(background ?? '')
  if (oklch?.[1] !== undefined) return Number(oklch[1]) / (oklch[2] === '%' ? 100 : 1) < 0.5 ? 'dark' : 'light'
  const hex = /^#([0-9a-f]{6})$/i.exec(background ?? '')
  if (hex?.[1] !== undefined) {
    const n = parseInt(hex[1], 16)
    return (0.2126 * (n >> 16) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) / 255 < 0.5 ? 'dark' : 'light'
  }
  return 'light'
}

type ReportResult = { ok: true } | { ok: false; status: 400 | 403; error: string }

export interface ThemeSetupDeps {
  t3: Pick<T3Client, 'assertProtocol' | 'shell' | 'launchThread' | 'settleThread'>
  settings: ThreadSettings
  /** docketship#1004: the enabled provider instances; when T3 refuses the launch for a disabled instance, the thread starts on another one. Absent: the refusal propagates. */
  providers?(): ProviderInstance[]
  newId(): string
  now(): string
  /** Where the report is saved. */
  configPath: string
  /** The URL the frame POSTs to. */
  reportUrl: string
  /** #410: the report can arrive while the setup thread still runs, and T3 refuses to settle a thread with active work. */
  settleRetry?: { attempts: number; delayMs: number; sleep(ms: number): Promise<void> }
  log?(line: string): void
}

const DEFAULT_SETTLE_RETRY = { attempts: 20, delayMs: 3000, sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)) }
const ACTIVE_WORK = /active or blocked work/

/** #416: T3's built-in project for threads that belong to no repo. Matched by title or workspace, never by id: the id differs per machine. */
const isNoProject = (project: { title?: string | undefined; workspaceRoot: string }): boolean =>
  project.title === 'No project' || /[\\/]\.t3[\\/]scratch[\\/]?$/.test(project.workspaceRoot)

const messageOf = (error: unknown): string => errorMessage(error)

export interface ThemeSetup {
  /** Launches the setup thread; its brief carries a one-time token for the report. */
  start(): Promise<{ threadId: string }>
  /** Checks a POSTed report, saves it, and settles the thread that sent it. */
  report(body: unknown): Promise<ReportResult>
  /** The final `theme.css` rule for the saved report; empty before the first report. */
  css(): string
  /** When the saved report arrived; `null` before the first report. The page polls this to learn that a setup thread's report landed (#406). */
  reportedAt(): string | null
}

/** The HTML the thread passes to `html_render`. The frame reads T3's resolved variables and POSTs them. */
function frameHtml(reportUrl: string, token: string): string {
  const names = PAGE_ROLES.map(([t3Variable]) => t3Variable)
  return [
    '<p id="status">Reporting the theme to the picker.</p>',
    '<script>',
    '(async () => {',
    `  const names = ${JSON.stringify(names)}`,
    '  const style = getComputedStyle(document.documentElement)',
    '  const vars = {}',
    '  for (const name of names) { const value = style.getPropertyValue(name).trim(); if (value !== "") vars[name] = value }',
    '  let appearance',
    '  try { appearance = JSON.parse(decodeURIComponent(location.hash.slice("#t3-theme=".length))).appearance } catch (error) {}',
    '  const status = document.getElementById("status")',
    '  try {',
    `    const res = await fetch(${JSON.stringify(reportUrl)}, { method: "POST", headers: { "content-type": "text/plain" }, body: JSON.stringify({ token: ${JSON.stringify(token)}, appearance, vars }) })`,
    '    status.textContent = res.ok ? "Theme saved." : "The picker answered " + res.status + "."',
    '  } catch (error) { status.textContent = "The picker is unreachable: " + error }',
    '})()',
    '</script>',
  ].join('\n')
}

function briefFor(reportUrl: string, token: string): string {
  return [
    "Setup for the work picker: report T3's selected theme to the picker. Do nothing else.",
    '',
    'Call the `html_render` tool exactly once, with the HTML document below as its page. The page POSTs the theme variables to the picker, which saves them and settles this thread. Do not edit files, run commands, or reply with more than one line after the call.',
    '',
    `token: ${token}`,
    '',
    '```html',
    frameHtml(reportUrl, token),
    '```',
  ].join('\n')
}

export function createThemeSetup(deps: ThemeSetupDeps): ThemeSetup {
  const pending = new Map<string, { threadId: string; expiresAt: number }>()
  const log = deps.log ?? ((line: string) => console.warn(line))

  return {
    async start() {
      await deps.t3.assertProtocol()
      const project = (await deps.t3.shell()).projects.find(isNoProject)
      if (project === undefined) throw new Error('T3 lists no "No project" project to run the theme setup thread in')
      const threadId = deps.newId()
      const token = randomBytes(16).toString('hex')
      pending.set(token, { threadId, expiresAt: Date.parse(deps.now()) + TOKEN_TTL_MS })
      try {
        const commandId = deps.newId()
        const messageId = deps.newId()
        await retryOnDisabledInstance<unknown, SelectedModel>(
          (modelSelection) =>
            deps.t3.launchThread({
              commandId,
              threadId,
              projectId: project.id,
              title: 'Picker theme setup',
              modelSelection: modelSelection ?? deps.settings.modelSelection,
              runtimeMode: deps.settings.runtimeMode,
              interactionMode: deps.settings.interactionMode,
              messageId,
              text: briefFor(deps.reportUrl, token),
            }),
          undefined,
          (rejected) => fallbackSelections({ providers: deps.providers?.() ?? [], selection: deps.settings.modelSelection, rejected, defaults: deps.settings.modelSelection }),
        )
      } catch (error) {
        pending.delete(token)
        throw error
      }
      return { threadId }
    },

    async report(body) {
      const result = await accept(body)
      if (!result.ok) log(`theme-setup: rejected a report (${result.status}): ${result.error}`)
      return result
    },

    css: () => savedThemeCss(readSavedTheme(deps.configPath)),

    reportedAt: () => readSavedTheme(deps.configPath)?.reportedAt ?? null,
  }

  async function accept(body: unknown): Promise<ReportResult> {
    const parsed = ReportBodySchema.safeParse(body)
    if (!parsed.success) return { ok: false, status: 400, error: 'body needs token, vars and an optional appearance' }
    const entry = pending.get(parsed.data.token)
    if (entry === undefined || entry.expiresAt < Date.parse(deps.now())) return { ok: false, status: 403, error: 'no setup is waiting for this token' }
    const entries = Object.entries(parsed.data.vars)
    if (entries.length === 0 || entries.length > MAX_VARIABLES) return { ok: false, status: 400, error: `vars needs 1 to ${MAX_VARIABLES} entries` }
    const vars = z.record(VariableName, VariableValue).safeParse(parsed.data.vars)
    if (!vars.success) return { ok: false, status: 400, error: 'vars holds a name or value that is not a plain CSS custom property and color' }
    pending.delete(parsed.data.token)
    writeJson(deps.configPath, {
      appearance: parsed.data.appearance ?? appearanceOf(vars.data['--background']),
      vars: vars.data,
      reportedAt: deps.now(),
    } satisfies SavedTheme)
    const settling = settle(entry.threadId)
    // The first attempt finishes before the answer. A refusal for active work retries in the background, so the frame's POST still returns once the theme is saved.
    if (!(await settling.first)) void settling.rest
    return { ok: true }
  }

  function settle(threadId: string): { first: Promise<boolean>; rest: Promise<void> } {
    const { attempts, delayMs, sleep } = deps.settleRetry ?? DEFAULT_SETTLE_RETRY
    let firstDone: (finished: boolean) => void = () => {}
    const first = new Promise<boolean>((resolve) => {
      firstDone = resolve
    })
    const rest = (async () => {
      for (let attempt = 1; ; attempt += 1) {
        try {
          await deps.t3.settleThread({ commandId: deps.newId(), threadId })
          firstDone(true)
          return
        } catch (error) {
          const message = messageOf(error)
          if (!ACTIVE_WORK.test(message) || attempt >= attempts) {
            const after = attempt > 1 ? ` after ${attempt} attempts` : ''
            log(`theme-setup: saved the theme but could not settle thread ${threadId}${after}: ${message}`)
            firstDone(true)
            return
          }
          firstDone(false)
          await sleep(delayMs)
        }
      }
    })()
    return { first, rest }
  }
}
