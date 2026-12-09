import { useCallback, useEffect, useId, useRef, useState, type JSX } from 'react'
import type { ProjectSummary } from '../../config/project-path.js'
import { errorText } from '../error-text.js'
import type { PreviewRow } from '../settings-template-card.js'
import type { SettingsApi, TemplateEntry, VariableList } from '../settings-types.js'
import { MONO, Panel, st } from './frame.js'
import { CARD, type Discuss } from './settings-v2-general.js'
import { Act, Fail, Head, NOTE, Sel, Tag, Warn } from './settings-v2-parts.js'
import { Skeleton } from './skeleton.js'

// docketship v2 Settings, Templates section: the action list on the left and the chosen action's editor on the right, as the approved mockup draws them. Every editor stays mounted, so an unsaved edit survives a trip to another action.

const KIND_LABELS: Record<VariableList['kind'], string> = { issue: 'Issue row', pr: 'PR row', any: 'Every row' }
const SOURCE_TAG: Record<TemplateEntry['source'], string> = { personal: 'PERSONAL', repo: 'REPO', default: 'DEFAULT' }
const vars = (names: string[]): string => names.map((n) => `{{${n}}}`).join(' ')

type TemplateApi = Pick<SettingsApi, 'preview' | 'save' | 'remove'>

function Editor({ entry, loadRows, api, reload, markDirty }: { entry: TemplateEntry; loadRows: () => Promise<PreviewRow[]>; api: TemplateApi; reload: () => void; markDirty: (action: string, dirty: boolean) => void }): JSX.Element {
  const editorId = useId()
  const [draft, setDraft] = useState(entry.text)
  const [rows, setRows] = useState<PreviewRow[] | null>(null)
  const [rowId, setRowId] = useState('')
  const [rendered, setRendered] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [storedText, setStoredText] = useState(entry.text)
  // A reload hands this editor new stored text. A draft the owner left untouched follows it; a draft edited since the text was stored (while a save ran, say) stays. Resetting during render keeps the mount from overwriting an edit made right after it appears.
  if (storedText !== entry.text) {
    setStoredText(entry.text)
    if (draft === storedText) setDraft(entry.text)
  }
  const dirty = draft !== entry.text
  useEffect(() => markDirty(entry.action, dirty), [markDirty, entry.action, dirty])
  useEffect(() => () => markDirty(entry.action, false), [markDirty, entry.action])
  const ensureRows = async (): Promise<PreviewRow[]> => {
    if (rows !== null) return rows
    const found = await loadRows()
    setRows(found)
    return found
  }
  const personal = entry.source === 'personal'
  return (
    <div data-source={entry.source} role="group" aria-label={entry.label} style={st('border: 1px solid var(--v2-hairline); border-radius: 14px; padding: 16px 20px; display: flex; flex-direction: column; gap: 12px; min-width: 0')}>
      <div style={st('display: flex; align-items: baseline; gap: 10px')}>
        <label htmlFor={editorId} style={st('font-weight: 600; font-size: 14px; flex-grow: 1')}>{entry.label}</label>
        <span className="v2-cap" style={st('letter-spacing: 0.05em')}>IN FORCE</span>
        <Tag on={personal}>{SOURCE_TAG[entry.source]}</Tag>
      </div>
      {entry.variables.length === 0 ? null : (
        <div role="group" aria-label={`Variables for ${entry.label}`} style={st('font-size: 12px; line-height: 18px; color: var(--v2-muted)')}>
          {entry.variables.flatMap(({ kind, names, some }) => [
            <div key={kind} style={st('display: flex; gap: 12px')}><span style={st('min-width: 80px')}>{KIND_LABELS[kind]}</span><span style={st(`font-family: ${MONO}; font-size: 11px`)}>{vars(names)}</span></div>,
            ...(some === undefined || some.length === 0 ? [] : [
              <div key={`${kind}-some`} style={st('display: flex; gap: 12px')}><span className="v2-dotted" title="A template that names one of these falls back to the next layer on a row without it." style={st('min-width: 80px')}>Some rows</span><span style={st(`font-family: ${MONO}; font-size: 11px`)}>{vars(some)}</span></div>,
            ]),
          ])}
        </div>
      )}
      <textarea id={editorId} className="v2-set-text" rows={Math.max(8, draft.split('\n').length + 1)} aria-label={`${entry.label} template`} value={draft} spellCheck={false} onChange={(e) => setDraft(e.target.value)} />
      <div className="v2-set-foot" style={st('display: flex; flex-wrap: wrap; gap: 10px; align-items: center')}>
        <Act kind="pill" busyText="SAVING…" doneText="Saved" disabled={draft.trim() === ''} task={async () => { await api.save(entry.action, draft); reload() }}>Save personal copy</Act>
        {draft.trim() === '' ? <span style={st('font-size: 12px; color: var(--v2-muted)')}>Type a template to save a copy.</span> : null}
        {personal ? <Act busyText="REMOVING…" doneText="Removed" task={async () => { await api.remove(entry.action); reload() }}>Remove personal copy</Act> : null}
        {personal ? <span className="v2-cap" style={st('letter-spacing: 0.04em; margin-left: 6px')}>THEN THE REPO COPY APPLIES</span> : null}
      </div>
      <div style={st('display: flex; flex-wrap: wrap; gap: 10px; align-items: center; border-top: 1px solid var(--v2-hairline); padding-top: 12px')}>
        <span className="v2-set-grow" style={st('flex: 1; display: flex; min-width: 0')}>
          <Sel label={`Preview row for ${entry.label}`} value={rowId} onChange={setRowId} onFocus={() => void ensureRows().catch((e: unknown) => setError(errorText(e)))}>
            <option value="">Choose a row</option>
            {(rows ?? []).map((row) => <option key={row.id} value={row.id}>{row.title}</option>)}
          </Sel>
        </span>
        <Act busyText="PREVIEWING…" doneText="Rendered" task={async () => {
          setError(null)
          setRendered(null)
          const found = await ensureRows()
          const id = found.some((row) => row.id === rowId) ? rowId : found[0]?.id
          if (id === undefined) throw new Error('No row to preview yet.')
          setRowId(id)
          setRendered((await api.preview(entry.action, id, draft)).text)
        }}>Preview</Act>
      </div>
      <Fail text={error} />
      {rendered === null ? null : <pre aria-label={`Preview of ${entry.label}`} style={st(`margin: 0; font-family: ${MONO}; font-size: 11px; line-height: 16px; border: 1px solid var(--v2-hairline); border-radius: 10px; padding: 12px 14px; white-space: pre-wrap; overflow-wrap: anywhere; background: var(--v2-hover)`)}>{rendered}</pre>}
    </div>
  )
}

export interface TemplatesCardProps {
  projects: ProjectSummary[] | null
  project: string | null
  onProject: (next: string) => void
  data: { repo: string | null; templates: TemplateEntry[] } | null
  error: string | null
  loadRows: () => Promise<PreviewRow[]>
  api: TemplateApi
  reload: () => void
  /** Runs the read that failed again. */
  retry: () => void
  discuss: Discuss
}

export function TemplatesCard({ projects, project, onProject, data, error, loadRows, api, reload, retry, discuss }: TemplatesCardProps): JSX.Element {
  const ids = useId()
  const [selected, setSelected] = useState<string | null>(null)
  /** The actions whose editor holds text that differs from the stored copy. A project switch unmounts every editor, so it asks first. */
  const dirtyActions = useRef(new Set<string>())
  const markDirty = useCallback((action: string, dirty: boolean): void => {
    if (dirty) dirtyActions.current.add(action)
    else dirtyActions.current.delete(action)
  }, [])
  const [pendingProject, setPendingProject] = useState<string | null>(null)
  const changeProject = (next: string): void => {
    if (dirtyActions.current.size > 0) setPendingProject(next)
    else onProject(next)
  }
  const entries = data?.templates ?? []
  const current = entries.some((e) => e.action === selected) ? selected : (entries[0]?.action ?? null)
  return (
    <Panel id="templates" label="Templates" title="Templates" style={`${CARD}; padding-bottom: 18px`} onDiscuss={discuss}>
      {(bubble) => (
        <>
          <Head bubble={bubble} title="TEMPLATES" side={data === null ? undefined : `${entries.length} ACTIONS`} />
          <Fail text={error} />
          {error === null ? null : <button type="button" className="v2-ghost" onClick={retry}>Retry reading templates</button>}
          {projects === null ? (error === null ? <Skeleton label="templates" rows={6} rowHeight={20} gap={14} /> : null) : project === null ? <div style={st(NOTE)}>No project has rows yet; templates are listed per project. <a href="/setup">Add a repo in Setup</a></div> : (
            <>
              <div style={st(NOTE)}>Each action starts its thread from a template. A personal copy replaces the repo’s committed template, which replaces the packaged default. The repo template changes through a commit to <span style={st(`font-family: ${MONO}`)}>.github/docketship/templates/</span>.</div>
              {(
                <div style={st('display: flex; flex-wrap: wrap; align-items: center; gap: 12px; font-size: 13px; margin-bottom: 6px')}>
                  <label htmlFor={`${ids}-project`}>Project</label>
                  <Sel id={`${ids}-project`} label="Project" value={project} onChange={changeProject} width={220}>{projects.map((p) => <option key={p.project} value={p.project}>{p.label}</option>)}</Sel>
                  {data === null || data.repo === null ? null : <span className="v2-set-repo-note" style={st('font-size: 12px; margin-left: 12px; color: var(--v2-muted)')}>Repo templates read from <span style={st(`font-family: ${MONO}`)}>{data.repo}</span>.</span>}
                </div>
              )}
              {pendingProject === null ? null : (
                <>
                  <Warn label="Unsaved templates">Unsaved template edits will be lost if you switch to another project.</Warn>
                  <div style={st('display: flex; gap: 10px; margin-bottom: 10px')}>
                    <button type="button" className="v2-ghost" onClick={() => { const next = pendingProject; setPendingProject(null); onProject(next) }}>Discard and switch</button>
                    <button type="button" className="v2-ghost" onClick={() => setPendingProject(null)}>Keep editing</button>
                  </div>
                </>
              )}
              {error !== null ? null : data === null ? <Skeleton label="templates" rows={6} rowHeight={20} gap={14} /> : (
              <div className="v2-set-templ-grid" style={st('display: grid; grid-template-columns: 230px minmax(0, 1fr); column-gap: 24px; row-gap: 14px; margin-top: 12px; align-items: start')}>
                <div className="v2-set-templ-pick" style={st('display: none; flex-direction: column; gap: 4px')}>
                  <label htmlFor={`${ids}-action`} className="v2-cap">{`ACTION · ${entries.length}`}</label>
                  <Sel id={`${ids}-action`} label="Action" value={current ?? ''} onChange={setSelected}>{entries.map((entry) => <option key={entry.action} value={entry.action}>{`${entry.label} (${SOURCE_TAG[entry.source].toLowerCase()})`}</option>)}</Sel>
                </div>
                <ul aria-label="Actions" className="v2-set-templ" style={st('list-style: none; margin: 0; padding: 0; border-top: 1px solid var(--v2-hairline)')}>
                  {entries.map((entry) => (
                    <li key={entry.action}>
                      <button type="button" aria-current={entry.action === current ? 'true' : undefined} onClick={() => setSelected(entry.action)}>
                        <span className="v2-ell">{entry.label}</span>
                        <Tag on={entry.source === 'personal'}>{SOURCE_TAG[entry.source]}</Tag>
                      </button>
                    </li>
                  ))}
                </ul>
                <div style={st('min-width: 0')}>
                  {entries.map((entry) => <div key={entry.action} hidden={entry.action !== current}><Editor entry={entry} loadRows={loadRows} api={api} reload={reload} markDirty={markDirty} /></div>)}
                </div>
              </div>
              )}
            </>
          )}
        </>
      )}
    </Panel>
  )
}
