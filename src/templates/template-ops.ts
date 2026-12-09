// The Settings page's templates, without a web framework: the list with each action's variables, the personal copy's save and removal, and the render a preview uses.
// The bridge's `/api/templates` routes (`template-routes.ts`) and the hub's `templates` service (docketship#2360) both call them.
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { threadMessage } from './context-bundle.js'
import { parseIssueUrl } from '../github-writes/issue-ref.js'
import type { ActionTarget } from '../../packages/hub/src/rows/action-target.js'
import { answerMessage, defineMessage, firstMessage, reproMessage, reviewMessage, unblockMessage, verifyMessage } from './briefs.js'
import type { TemplateSource } from './template-source.js'
import { DEFAULT_TEMPLATE_DIR, recordVariables, TEMPLATE_ACTIONS, TEMPLATE_LABELS, TEMPLATE_SEED_FILES, type TemplateAction, type TemplateOverride, type VariableRecorder } from './templates.js'
import { wakeMessage } from '../t3/wake.js'

/** The sample event a Wake preview names; a real Wake carries the event that woke the thread. */
const SAMPLE_WAKE_EVENT = 'checks finished: success'

/** The template action `raw` names, or null. */
export const templateActionOf = (raw: string | undefined): TemplateAction | null => TEMPLATE_ACTIONS.find((action) => action === raw) ?? null


/** The text `layers` render for `option` under `action`; throws when a strict layer names a variable the row does not supply. */
export function render(action: TemplateAction, option: ActionTarget, layers: readonly TemplateOverride[], record?: VariableRecorder): string {
  switch (action) {
    case 'start':
      return firstMessage(option, layers, [], { record })
    case 'answer':
      return answerMessage(option, layers, [], { record })
    case 'review':
      return reviewMessage(option, layers, [], { record })
    case 'unblock':
      return unblockMessage(option, layers, [], { record })
    case 'thread':
      return threadMessage(option, [], layers, undefined, undefined, record)
    case 'wake':
      return wakeMessage(option, SAMPLE_WAKE_EVENT, option.prUrl ?? option.url ?? option.id, layers, undefined, undefined, undefined, record)
    case 'verify':
      return verifyMessage(option, layers, [], { record })
    case 'define':
      return defineMessage(option, layers, [], { record })
    case 'repro':
      return reproMessage(option, layers, [], { record })
    case 'reconfirm':
      // Only a stale issue row renders the block, so the preview treats the chosen row as stale and shows the Start message it opens.
      if (parseIssueUrl(option.url, 'github-exact') === null) throw new Error(`row ${option.id} has no GitHub issue, so no reconfirm block renders for it`)
      return firstMessage({ ...option, status: 'stale' }, [], layers, { record })
  }
}

/** #282: the kinds of row a builder branches on. `any` means every row that renders the action supplies the same names. */
type VariableKind = 'issue' | 'pr' | 'any'

interface VariableList {
  kind: VariableKind
  names: string[]
  /** Names some sample rows of the kind supply and others do not (Start: `goal` on a goal row, `parent` and `goalMarker` on the rest). A template naming one falls back to the next layer on a row without it. */
  some?: string[]
}

const SAMPLE: ActionTarget = {
  id: 'sample:ROW-1',
  project: '/sample',
  rung: 'story',
  parentId: 'acme/sample#1',
  title: 'A sample row',
  status: 'ready',
  goal: null,
  blockedBy: [],
}
const SAMPLE_URL = 'https://github.com/acme/sample/issues/2'
const SAMPLE_PR = 'https://github.com/acme/sample/pull/3'

/** Each kind with the sample rows it covers. A Start row with a goal supplies other names than one without, so the list keeps what both supply. */
const SAMPLE_ROWS: { kind: Exclude<VariableKind, 'any'>; rows: ActionTarget[]; only?: TemplateAction }[] = [
  { kind: 'issue', rows: [{ ...SAMPLE, url: SAMPLE_URL }, { ...SAMPLE, url: SAMPLE_URL, goal: 'a goal' }] },
  { kind: 'pr', rows: [{ ...SAMPLE, kind: 'pr', prUrl: SAMPLE_PR }], only: 'review' },
]

/** Rows with no issue url: a builder that renders them supplies the same names to every row, so its list is `any`. Start, Answer, Review and Unblock throw for them (docketship#425). */
const BARE_ROWS: ActionTarget[] = [SAMPLE, { ...SAMPLE, goal: 'a goal' }]

/** The variable names every sample row of a kind supplies to `action` (`names`) and the ones only some supply (`some`), sorted; `null` when the builder does not render the action for that kind of row. */
function namesFor(action: TemplateAction, rows: readonly ActionTarget[]): { names: string[]; some: string[] } | null {
  const sets: Set<string>[] = []
  for (const row of rows) {
    try {
      const names = recordVariables((record) => render(action, row, [], record)).get(action)
      if (names !== undefined) sets.push(names)
    } catch {
      return null
    }
  }
  const [first, ...rest] = sets
  if (first === undefined) return null
  const names = [...first].filter((name) => rest.every((set) => set.has(name))).sort()
  const some = [...new Set(sets.flatMap((set) => [...set]))].filter((name) => !names.includes(name)).sort()
  return { names, some }
}

const listOf = (kind: VariableKind, found: { names: string[]; some: string[] }): VariableList => ({ kind, names: found.names, ...(found.some.length === 0 ? {} : { some: found.some }) })
const sameList = (a: VariableList, b: VariableList): boolean => a.names.join() === b.names.join() && (a.some ?? []).join() === (b.some ?? []).join()

/**
 * #282: the variables a template for `action` may name, per kind of row. The names come from running the real builders
 * on sample rows (`recordVariables`), so a variable added to a builder shows up here without a second list to edit.
 */
function variablesFor(action: TemplateAction): VariableList[] {
  const lists = SAMPLE_ROWS.flatMap(({ kind, rows, only }): VariableList[] => {
    const found = only !== undefined && only !== action ? null : namesFor(action, rows)
    return found === null ? [] : [listOf(kind, found)]
  })
  const [first] = lists
  if (first !== undefined && lists.length > 1 && lists.every((list) => sameList(list, first))) return [{ ...first, kind: 'any' }]
  const bare = lists.length === 1 && first?.kind === 'issue' ? namesFor(action, BARE_ROWS) : null
  if (first !== undefined && bare !== null && sameList(listOf('any', bare), first)) return [{ ...first, kind: 'any' }]
  return lists
}

const VARIABLES = Object.fromEntries(TEMPLATE_ACTIONS.map((action) => [action, variablesFor(action)])) as Record<TemplateAction, VariableList[]>

/** What `GET /api/templates` answers: the repo the project tracks and each action's top layer with the variables it may name. */
interface TemplateList {
  repo: string | null
  templates: Array<{ action: TemplateAction; label: string; source: string; text: string; variables: VariableList[] }>
}

export interface TemplateOps {
  list(project: string): Promise<TemplateList>
  /** Writes the personal copy of `action`. */
  save(action: TemplateAction, text: string): Promise<void>
  /** Removes the personal copy of `action`; a missing copy is not an error. */
  remove(action: TemplateAction): Promise<void>
}

export interface TemplateOpsDeps {
  /** Where personal copies live (`<personalDir>/<action>.md`). */
  personalDir: string
  /** The same reader a Start uses, so the list names what the next Start would use. */
  source: TemplateSource
  /** The `owner/repo` the registry project at `project` tracks, or null. */
  repoOfProject(project: string): string | null
}

export function createTemplateOps(deps: TemplateOpsDeps): TemplateOps {
  const personalPath = (action: TemplateAction): string => join(deps.personalDir, `${action}.md`)
  return {
    async list(project) {
      const repo = deps.repoOfProject(project)
      const templates = await Promise.all(
        TEMPLATE_ACTIONS.map(async (action) => {
          const top = (await deps.source(action, repo))[0]
          const text = top?.text ?? (await readFile(join(DEFAULT_TEMPLATE_DIR, `${TEMPLATE_SEED_FILES[action]}.md`), 'utf8'))
          return { action, label: TEMPLATE_LABELS[action], source: top?.source ?? 'default', text, variables: VARIABLES[action] }
        }),
      )
      return { repo, templates }
    },
    async save(action, text) {
      await mkdir(deps.personalDir, { recursive: true })
      await writeFile(personalPath(action), text)
    },
    async remove(action) {
      await rm(personalPath(action), { force: true })
    },
  }
}
