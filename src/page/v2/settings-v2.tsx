import { useCallback, useEffect, useMemo, useRef, useState, type JSX, type ReactNode } from 'react'
import type { AttentionRow } from '../../core/attention.js'
import type { PageHealth } from '../../core/page-rows-types.js'
import type { ProjectSummary } from '../../config/project-path.js'
import { loadAttention as loadAttentionRows, loadLiveBuild } from '../attention-api.js'
import { errorText } from '../error-text.js'
import type { Storage } from '../project-select.js'
import type { PreviewRow } from '../settings-template-card.js'
import { SystemCard } from '../settings-system-card.js'
import type { HubApiToken, HubPasskeys, HubSession, PolicyCeilingView, SettingsApi, TemplateEntry } from '../settings-types.js'
import type { Viewer } from '../views-api.js'
import { startThread, type AskWhy } from './busy.js'
import { DASH, MoreLinks, st, StatusLine, useHiddenNeeds, useV2Theme, V2Frame } from './frame.js'
import { useRepoFilter } from '../use-repo-filter.js'
import { AutostartReposCard, LimitsCard, ModelsCard, ReposCard, ServerStopCard, StatusReviewCard, StoryBudgetCard } from './settings-v2-autostart.js'
import { AccountCard, ApiTokensCard, CeilingCard, DebugLogCard, GhAppWriteCard, PasskeysCard, SessionsCard } from './settings-v2-general.js'
import { attentionItems, cappedCount, signedInText } from './settings-v2-model.js'
import { SectionHead } from './settings-v2-parts.js'
import { Advanced, RememberOpenProvider } from './remembered-open.js'
import { TemplatesCard } from './settings-v2-templates.js'
import './settings-v2.css'

// docketship v2 Settings (reqts/v2-subpages.md, S5): `/v2/settings`, beside `/settings`. The markup and styles are the approved mockups' (`reqts/mockups/v2-subpages/settings*.html`). It keeps every card of the
// current page and reads and writes through the same `SettingsApi`; the GitHub App write card, which the mockup omits, is drawn like its other General cards.

export interface SettingsV2Props {
  api: SettingsApi
  askWhy: AskWhy
  /** The repos the header's filter lists. The settings carry no repo filter, so it does not change this page. Default: none. */
  repos?: () => Promise<string[]>
  /** The prefs storage for the theme choices. Default: the browser's. */
  storage?: Storage
  /** `GET /api/build` for the MORE menu foot. Default: the hub's. */
  loadBuild?: () => Promise<string | null>
  /** The rows that wait on the owner, for the repo filter's hidden-needs count. Default: the hub's. */
  loadAttention?: () => Promise<AttentionRow[]>
}

type Section = 'general' | 'autostart' | 'templates'
const SECTIONS: ReadonlyArray<readonly [Section, string]> = [['general', 'GENERAL'], ['autostart', 'AUTOSTART'], ['templates', 'TEMPLATES']]

export function SettingsV2({ api, askWhy, repos, storage, loadBuild = loadLiveBuild, loadAttention = loadAttentionRows }: SettingsV2Props): JSX.Element {
  const { store, choice, pick } = useV2Theme(storage)
  const repoFilter = useRepoFilter()
  const hiddenNeeds = useHiddenNeeds(loadAttention, repoFilter.includes)
  const [note, setNote] = useState<ReactNode>(null)
  const [knownRepos, setKnownRepos] = useState<string[]>([])
  const [active, setActive] = useState<Section>('general')
  const discuss = useCallback((brief: string) => startThread(askWhy, brief, setNote), [askWhy])

  const [viewer, setViewer] = useState<Viewer | null>(null)
  const [viewerError, setViewerError] = useState<string | null>(null)
  const [passkeys, setPasskeys] = useState<HubPasskeys | null>(null)
  const [sessions, setSessions] = useState<HubSession[] | null>(null)
  const [apiTokens, setApiTokens] = useState<HubApiToken[] | null>(null)
  const [ceiling, setCeiling] = useState<PolicyCeilingView | null>(null)
  const [ceilingError, setCeilingError] = useState<string | null>(null)
  const [passkeysError, setPasskeysError] = useState<string | null>(null)
  const [health, setHealth] = useState<PageHealth | null>(null)
  const [healthError, setHealthError] = useState<string | null>(null)
  const [sessionsError, setSessionsError] = useState<string | null>(null)
  // docketship#5472: a card the hub may leave out ("answers none") is drawn as skeleton blocks until its read answers, so the page does not gain a card after first paint.
  type Optional = 'passkeys' | 'sessions' | 'apiTokens' | 'ceiling'
  const [answered, setAnswered] = useState<ReadonlySet<Optional>>(() => new Set())
  const markAnswered = useCallback((kind: Optional): void => setAnswered((held) => (held.has(kind) ? held : new Set(held).add(kind))), [])
  const [apiTokensError, setApiTokensError] = useState<string | null>(null)
  const loadPasskeys = useCallback(async (): Promise<void> => {
    const found = await api.passkeys?.()
    setPasskeys(found ?? null)
    setPasskeysError(null)
    markAnswered('passkeys')
  }, [api, markAnswered])
  // A retry keeps the card and its error on screen until the read succeeds; clearing the error first would drop the card while it reads.
  const retryPasskeys = useCallback((): void => {
    void loadPasskeys().catch((e: unknown) => setPasskeysError(errorText(e)))
  }, [loadPasskeys])
  const loadSessions = useCallback((): void => {
    void api.sessions?.().then((listed) => { setSessions(listed); setSessionsError(null); markAnswered('sessions') }, (e: unknown) => setSessionsError(errorText(e)))
  }, [api, markAnswered])
  const loadApiTokens = useCallback((): void => {
    void api.apiTokens?.().then((listed) => { setApiTokens(listed); setApiTokensError(null); markAnswered('apiTokens') }, (e: unknown) => setApiTokensError(errorText(e)))
  }, [api, markAnswered])
  /** Counts the changes the Repos card made to the registry; the Autostart repos card reads again on each. */
  const [reposVersion, setReposVersion] = useState(0)
  useEffect(() => {
    if (repos !== undefined) void repos().then(setKnownRepos, () => undefined)
  }, [repos])
  useEffect(() => {
    void api.viewer().then(setViewer, (e: unknown) => setViewerError(errorText(e)))
    retryPasskeys()
    loadSessions()
    loadApiTokens()
    void api.systemHealth?.().then(setHealth, (e: unknown) => setHealthError(errorText(e)))
    void api.policyCeiling?.().then((found) => { setCeiling(found); markAnswered('ceiling') }, (e: unknown) => setCeilingError(errorText(e)))
  }, [api, retryPasskeys, loadSessions, loadApiTokens, markAnswered])

  // The Templates section: one project's actions, as `/settings` lists them.
  const [projects, setProjects] = useState<ProjectSummary[] | null>(null)
  const [project, setProject] = useState<string | null>(null)
  const [data, setData] = useState<{ repo: string | null; templates: TemplateEntry[] } | null>(null)
  const [templatesError, setTemplatesError] = useState<string | null>(null)
  const loadProjects = useCallback(() => {
    setTemplatesError(null)
    void api.projects().then((found) => {
      setProjects(found)
      setProject(found[0]?.project ?? null)
    }, (e: unknown) => setTemplatesError(errorText(e)))
  }, [api])
  useEffect(loadProjects, [loadProjects])
  /** The newest templates read; an answer for a project the owner already left is dropped. */
  const templatesRead = useRef(0)
  const reload = useCallback(() => {
    if (project === null) return
    const mine = ++templatesRead.current
    setTemplatesError(null)
    void api.templates(project).then(({ repo, templates }) => {
      if (mine !== templatesRead.current) return
      setData({ repo, templates })
      setTemplatesError(null)
    }, (e: unknown) => {
      if (mine === templatesRead.current) setTemplatesError(errorText(e))
    })
  }, [api, project])
  useEffect(reload, [reload])
  const retryTemplates = projects === null ? loadProjects : reload
  // The hub's `/api/rows` returns every row, so the preview rows load on the first Preview and the editors share the one request. A failed request is asked again.
  const loadRows = useMemo(() => {
    let pending: Promise<PreviewRow[]> | null = null
    return (): Promise<PreviewRow[]> => {
      if (project === null) return Promise.resolve([])
      pending ??= api.rows(project).catch((e: unknown) => {
        pending = null
        throw e
      })
      return pending
    }
  }, [api, project])

  const registerPasskey = api.registerPasskey
  const showPasskeys = api.passkeys !== undefined && registerPasskey !== undefined && (!answered.has('passkeys') || passkeys !== null || passkeysError !== null)
  const revokeSession = api.revokeSession
  const showSessions = api.sessions !== undefined && revokeSession !== undefined && (!answered.has('sessions') || sessions !== null || sessionsError !== null)
  const createApiToken = api.createApiToken
  const revokeApiToken = api.revokeApiToken
  const showApiTokens = api.apiTokens !== undefined && createApiToken !== undefined && revokeApiToken !== undefined && (!answered.has('apiTokens') || apiTokens !== null || apiTokensError !== null)
  const showCeiling = api.policyCeiling !== undefined && (!answered.has('ceiling') || ceiling !== null || ceilingError !== null)
  const showSystem = health !== null || healthError !== null
  const generalCards = 3 + (showPasskeys ? 1 : 0) + (showSessions ? 1 : 0) + (showApiTokens ? 1 : 0) + (showSystem ? 1 : 0) + (showCeiling ? 1 : 0)
  const attention = attentionItems(passkeys, ceiling)
  const signedIn = signedInText(viewer)
  // Scroll-spy: the sidebar marks the first section whose head is on screen. A browser with no IntersectionObserver keeps the section the owner pressed.
  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') return undefined
    const visible = new Set<Section>()
    const watcher = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const id = SECTIONS.find(([section]) => section === entry.target.id)?.[0]
        if (id === undefined) continue
        if (entry.isIntersecting) visible.add(id)
        else visible.delete(id)
      }
      const first = SECTIONS.find(([section]) => visible.has(section))?.[0]
      if (first !== undefined) setActive(first)
    }, { rootMargin: '0px 0px -60% 0px' })
    for (const [id] of SECTIONS) {
      const head = document.getElementById(id)
      if (head !== null) watcher.observe(head)
    }
    return () => watcher.disconnect()
  }, [])
  const go = (id: Section): void => {
    setActive(id)
    document.getElementById(id)?.scrollIntoView?.({ block: 'start' })
  }

  return (
    <RememberOpenProvider store={store}>
    <V2Frame
      active="settings"
      variant="sub"
      choice={choice}
      onPick={pick}
      knownRepos={knownRepos}
      repoFilter={repoFilter}
      loadBuild={loadBuild}
      hiddenNeeds={hiddenNeeds}
      repoScope="Settings apply to every repo. The repo filter does not narrow this page."
      moreMenu={<MoreLinks active="settings" />}
    >
      <StatusLine state="SETTINGS" red={false} lead="SETTINGS">
        {signedIn === '' && attention.length === 0 ? DASH : (
          <>
            {signedIn}
            {signedIn !== '' && attention.length > 0 ? ' · ' : ''}
            {attention.length === 0 ? null : <span style={st('color: var(--v2-amber-text); font-weight: 600')}>{`${attention.length} need${attention.length === 1 ? 's' : ''} a look: ${attention.join(', ')}`}</span>}
          </>
        )}
      </StatusLine>
      {note === null ? null : <p role="status" data-testid="v2-note" style={st('margin: -12px 0 0; font-size: 11px; color: var(--v2-faint)')}>{note}</p>}
      <nav aria-label="Settings sections" className="v2-set-tabs">
        {SECTIONS.map(([id, label]) => <button key={id} type="button" className="v2-set-chip" aria-current={active === id ? 'true' : undefined} onClick={() => go(id)}>{label}</button>)}
        {showPasskeys && passkeys !== null && !passkeys.configured ? <span style={st(`font-family: 'Space Mono', monospace; font-size: 10px; font-weight: 700; color: var(--v2-amber-text); margin-left: 4px`)}>PASSKEYS ATTENTION</span> : null}
      </nav>
      <div className="v2-set-grid">
        <nav aria-label="Settings sections" className="v2-set-side" style={st('position: sticky; top: 20px; font-size: 12px; letter-spacing: 0.04em')}>
          <div className="v2-cap" style={st('letter-spacing: 0.05em; margin-bottom: 6px')}>SECTIONS</div>
          {SECTIONS.map(([id, label]) => (
            <div key={id} style={st(`padding: 8px 0; border-top: 1px solid var(--v2-hairline); ${active === id ? 'font-weight: 600' : 'color: var(--v2-muted)'}`)}>
              <button type="button" aria-current={active === id ? 'true' : undefined} onClick={() => go(id)}>
                {active === id ? <span style={st('display: inline-block; width: 7px; height: 7px; border-radius: 4px; background: var(--v2-text); margin-right: 8px')} /> : null}{label}
              </button>
              {id === 'general' && showPasskeys && passkeys !== null && !passkeys.configured ? (
                <div style={st('padding: 8px 0 0 15px; color: var(--v2-muted); font-weight: 400; letter-spacing: 0.04em')}>Passkeys <span style={st('color: var(--v2-amber-text); font-weight: 700; font-size: 10px; margin-left: 4px')}>ATTENTION</span></div>
              ) : null}
              {id === 'general' && ceiling !== null && cappedCount(ceiling) > 0 ? (
                <div style={st('padding: 8px 0 0 15px; color: var(--v2-muted); font-weight: 400; letter-spacing: 0.04em')}>Policy ceiling <span style={st('color: var(--v2-amber-text); font-weight: 700; font-size: 10px; margin-left: 4px')}>ATTENTION</span></div>
              ) : null}
            </div>
          ))}
        </nav>
        <div style={st('display: flex; flex-direction: column; gap: 24px; max-width: 1010px; min-width: 0')}>
          <SectionHead id="general" title="GENERAL" cap={`${generalCards} CARDS`} />
          <AccountCard api={api} viewer={viewer} viewerError={viewerError} project={project} storage={store} discuss={discuss} />
          {showPasskeys ? <PasskeysCard held={passkeys} error={passkeysError} retry={retryPasskeys} registerPasskey={registerPasskey} reload={loadPasskeys} discuss={discuss} /> : null}
          {showSessions ? <SessionsCard sessions={sessions} error={sessionsError} retry={loadSessions} revoke={async (id) => { await revokeSession(id); setSessions((held) => held?.filter((s) => s.id !== id) ?? null) }} discuss={discuss} /> : null}
          {showApiTokens ? (
            <ApiTokensCard
              tokens={apiTokens}
              error={apiTokensError}
              retry={loadApiTokens}
              create={async (name, scope) => {
                const made = await createApiToken(name, scope)
                setApiTokens((held) => [...(held ?? []), { id: made.id, name: made.name, scope: made.scope, createdAt: made.createdAt }])
                return made
              }}
              revoke={async (id) => { await revokeApiToken(id); setApiTokens((held) => held?.filter((t) => t.id !== id) ?? null) }}
              discuss={discuss}
            />
          ) : null}
          {showSystem ? <SystemCard health={health} error={healthError} discuss={discuss} /> : null}
          {showCeiling ? <CeilingCard view={ceiling} error={ceilingError} discuss={discuss} /> : null}
          <Advanced id="general" what="general settings">
            <div style={st('display: flex; flex-direction: column; gap: 24px')}>
              <GhAppWriteCard api={api} discuss={discuss} />
              <DebugLogCard discuss={discuss} />
            </div>
          </Advanced>
          <SectionHead id="autostart" title="AUTOSTART" cap="7 CARDS" />
          <LimitsCard api={api} discuss={discuss} />
          <StoryBudgetCard api={api} discuss={discuss} />
          <StatusReviewCard api={api} discuss={discuss} />
          <ServerStopCard api={api} discuss={discuss} />
          <ModelsCard api={api} discuss={discuss} />
          <ReposCard api={api} onChanged={() => setReposVersion((v) => v + 1)} discuss={discuss} />
          <AutostartReposCard api={api} refresh={reposVersion} discuss={discuss} />
          <SectionHead id="templates" title="TEMPLATES" cap="ONE LIST" />
          <TemplatesCard projects={projects} project={project} onProject={(next) => { setData(null); setProject(next) }} data={data} error={templatesError} loadRows={loadRows} api={api} reload={reload} retry={retryTemplates} discuss={discuss} />
        </div>
      </div>
    </V2Frame>
    </RememberOpenProvider>
  )
}
