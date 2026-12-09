import { useEffect, useId, useState, type JSX } from 'react'
import { browserNow } from '../../adapters/browser.js'
import { ghAppWriteEnabled, GH_APP_WRITE_KEY } from '../../util/pref-keys.js'
import type { TailnetAccess } from '../../host/tailnet-access.js'
import { errorText } from '../error-text.js'
import { loadedBuildId } from '../live-reload.js'
import { copyDebugLog, pickerLog } from '../picker-log.js'
import type { Storage } from '../project-select.js'
import { ago } from '../settings-sessions-card.js'
import type { HubApiToken, HubApiTokenScope, HubPasskeys, HubSession, PolicyCeilingView, SettingsApi } from '../settings-types.js'
import { AUTO_MATCH_T3_THEME_KEY } from '../t3-synced.js'
import { acceptedThemeIds, SYNCED_THEME_ID, SYNCED_THEME_LABEL, THEMES } from '../../core/theme-palettes.js'
import { loadThemePref, storedTheme, THEME_KEY } from '../theme-pref.js'
import type { Viewer } from '../views-api.js'
import { BusyError, useBusy } from './busy.js'
import { FRAME, MONO, Panel, st } from './frame.js'
import { Act, browserName, copyText, Fail, Head, NOTE, Row, Sel, Tag, Toggle, Warn } from './settings-v2-parts.js'
import { Skeleton, SkeletonBlock } from './skeleton.js'
import { cappedCount, cappedKeys, gateText } from './settings-v2-model.js'

// docketship v2 Settings, General section: the cards of `/settings` as the approved mockup draws them (`reqts/mockups/v2-subpages/settings.html`).

export const CARD = `${FRAME} padding: 22px 28px 14px; position: relative`
export type Discuss = (brief: string) => void

/** A failed read's red line inside its card, with a button that reads again. `what` completes "Retry reading …". */
function ReadError({ error, what, retry }: { error: string | null; what: string; retry: () => void }): JSX.Element | null {
  return error === null ? null : (
    <>
      <Fail text={error} />
      <button type="button" className="v2-ghost" onClick={retry}>{`Retry reading ${what}`}</button>
    </>
  )
}

/** The theme a Palette choice stores: the page's own `picker.theme` key, which the header's picker on the other pages also reads. */
function Palette({ api, storage, id, describedBy }: { api: Pick<SettingsApi, 'syncTheme' | 'themeReportedAt'>; storage: Storage; id: string; describedBy: string }): JSX.Element {
  const synced = document.documentElement.hasAttribute('data-t3-synced')
  const [theme, setTheme] = useState(() => (storedTheme(storage, synced) ?? loadThemePref(storage, document.documentElement.getAttribute('data-default-theme'), synced).theme))
  const busy = useBusy()
  const canSync = api.syncTheme !== undefined && api.themeReportedAt !== undefined
  const choose = (id: string): void => {
    if (id === SYNCED_THEME_ID && !synced) {
      // Without a saved report the entry starts the setup thread; the theme applies when the report lands.
      if (api.syncTheme !== undefined) void busy.run(() => api.syncTheme!())
      return
    }
    storage.setItem(THEME_KEY, id)
    setTheme(id)
  }
  const accepted = acceptedThemeIds(synced)
  const shown = accepted.includes(theme) ? theme : (THEMES[0]?.id ?? theme)
  return (
    <>
      <Sel label="Palette" id={id} describedBy={describedBy} value={shown} onChange={choose} width={130}>
        {THEMES.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
        {synced || canSync ? <option value={SYNCED_THEME_ID}>{busy.phase === 'busy' ? 'Matching T3… (up to 30s)' : SYNCED_THEME_LABEL}</option> : null}
      </Sel>
      <BusyError phase={busy.phase} error={busy.error} />
    </>
  )
}

function Addresses({ access, query }: { access: TailnetAccess; query: string }): JSX.Element {
  return (
    <>
      {access.addresses.map(({ kind, origin }) => {
        const url = `${origin}/${query}`
        return (
          <span key={origin} className="v2-set-addrs" style={st('display: flex; align-items: center; gap: 10px; min-width: 0; flex-wrap: wrap')}>
            <a className="v2-ell v2-set-addr" href={url} style={st(`font-family: ${MONO}; font-size: 12px; max-width: 340px; border-bottom: 1px solid var(--v2-hairline)`)}>{url}</a>
            <Tag title={kind === 'ip' ? 'The tailnet IP loads where a tailnet hostname does not resolve (Brave on iOS).' : "The address uses this Mac's tailnet hostname."}>{kind === 'ip' ? 'TAILNET IP' : 'HOSTNAME'}</Tag>
            <Act task={() => copyText(url)} busyText="COPYING…" doneText="Copied" label={`Copy ${url}`}>Copy</Act>
          </span>
        )
      })}
    </>
  )
}

/** Account and display: who is signed in, the palette, Auto-match T3, and the addresses another device opens. */
export function AccountCard({ api, viewer, viewerError, project, storage, discuss }: { api: SettingsApi; viewer: Viewer | null; viewerError: string | null; project: string | null; storage: Storage; discuss: Discuss }): JSX.Element {
  const ids = useId()
  const [autoMatch, setAutoMatch] = useState(false)
  // docketship#5472: the switch shows no value until `loadPrefs` answers; a default would race with the saved one.
  const [prefs, setPrefs] = useState<'loading' | 'ready' | 'failed'>('loading')
  const [access, setAccess] = useState<TailnetAccess | null>(null)
  const [accessError, setAccessError] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    void api.loadPrefs().then((loaded) => { setAutoMatch(loaded[AUTO_MATCH_T3_THEME_KEY] === 'true'); setPrefs('ready') }, (e: unknown) => { setError(errorText(e)); setPrefs('failed') })
    void api.tailnetAccess().then(setAccess, (e: unknown) => setAccessError(errorText(e)))
  }, [api])
  const query = project === null ? '' : `?project=${encodeURIComponent(project)}`
  return (
    <Panel id="account" label="Account and display" title="Account and display" style={CARD} loading={prefs === 'loading' || (viewer === null && viewerError === null) || (access === null && accessError === null)} onDiscuss={discuss}>
      {(bubble) => (
        <>
          <Head bubble={bubble} title="ACCOUNT AND DISPLAY" />
          <div style={st('margin-top: 8px')}>
            <Row first title="Signed in as">
              {viewer === null ? (viewerError === null ? <SkeletonBlock label="signed-in account" width={150} height={16} /> : null) : (
                <>
                  {viewer.login === null || viewer.login === undefined ? <span>no login</span> : <span style={st(`font-family: ${MONO}`)}>{viewer.login}</span>}
                  <Tag>{viewer.role.toUpperCase()}</Tag>
                </>
              )}
            </Row>
            {viewer?.login === null || viewer?.login === undefined ? (viewer === null ? null : <Warn>gh auth status reports no signed-in account on github.com.</Warn>) : viewer.notListed === true ? (
              <Warn>{viewer.login} is not in the members list of the default config, so the picker treats this login as a guest. Add it to <span style={st(`font-family: ${MONO}; font-size: 12px`)}>members</span> to change that.</Warn>
            ) : null}
            <Fail text={viewerError} />
            <Row title="Palette" control={`${ids}-palette`} noteId={`${ids}-palette-note`} note={<span data-testid="palette-note">The colors of the classic pages (/ and /settings); this v2 page keeps its own. Its System, Light or Dark switch is under MORE in the header. “Match T3” sits in this menu and takes the theme selected in T3 Settings.</span>}>
              <Palette api={api} storage={storage} id={`${ids}-palette`} describedBy={`${ids}-palette-note`} />
            </Row>
            <Row title="Auto-match T3 theme" control={`${ids}-auto-match`} noteId={`${ids}-auto-match-note`} note="When on, the bridge asks T3 for its selected themes each time the bridge starts. May take up to 30 s. Pick “Match T3” in the Palette menu to show it.">
              <Toggle id={`${ids}-auto-match`} describedBy={`${ids}-auto-match-note`} checked={autoMatch} pending={prefs === 'loading'} unavailable={prefs === 'failed'} label="Auto-match T3 theme (may take up to 30s)" onToggle={async (next) => { await api.savePref(AUTO_MATCH_T3_THEME_KEY, String(next)); setAutoMatch(next) }} />
            </Row>
            <Fail text={error} />
            <Row title="Open on another device" note="This address opens the picker for the current project from a phone or another Mac.">
              {access === null ? (accessError === null ? <SkeletonBlock label="addresses" width={280} height={16} /> : null) : accessError !== null ? null : <Addresses access={access} query={query} />}
            </Row>
            <Fail text={accessError} />
            {access?.state === 'tailscale-stopped' ? <Warn>Tailscale is not running on this Mac, so no tailnet address exists. Start Tailscale, then reload.</Warn> : null}
            {access?.state === 'no-serve-mapping' ? <Warn>No tailscale serve TCP forward to 127.0.0.1:{access.bridgePort} exists, so no other device can reach this picker. This page does not create one.</Warn> : null}
            {access === null || access.missingAllowedHosts.length === 0 ? null : (
              <Warn>Add {access.missingAllowedHosts.join(', ')} to allowedHosts in ~/.config/docketship/config.json and restart the bridge; until then it answers 403 to {access.missingAllowedHosts.length === 1 ? 'that host' : 'those hosts'}.</Warn>
            )}
          </div>
        </>
      )}
    </Panel>
  )
}

/** The `gh-app-write` hook's switch: the one card the mockup leaves out. On (the default) a thread's `gh` write without a GitHub App token is denied. */
export function GhAppWriteCard({ api, discuss }: { api: Pick<SettingsApi, 'loadPrefs' | 'savePref'>; discuss: Discuss }): JSX.Element {
  const ids = useId()
  const [on, setOn] = useState(true)
  // docketship#5472: the switch is a skeleton block until `loadPrefs` answers, and disabled when it fails, so the default `on` is never shown as the saved value.
  const [prefs, setPrefs] = useState<'loading' | 'ready' | 'failed'>('loading')
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    void api.loadPrefs().then((loaded) => { setOn(ghAppWriteEnabled(loaded)); setPrefs('ready') }, (e: unknown) => { setError(errorText(e)); setPrefs('failed') })
  }, [api])
  return (
    <Panel id="gh-app-write" label="Automated GitHub writes" title="Automated GitHub writes" style={CARD} loading={prefs === 'loading'} onDiscuss={discuss}>
      {(bubble) => (
        <>
          <Head bubble={bubble} title="AUTOMATED GITHUB WRITES" side="BOT OR OWNER" />
          <div style={st('margin-top: 8px')}>
            <Row first title="Deny gh writes on the owner's login" control={`${ids}-deny`} noteId={`${ids}-deny-note`} note="When on, a thread's gh comment, review, issue edit or pr create is denied unless the command carries the repository's GitHub App token, so the comment shows as the bot and readers can tell automation from the owner. Merges and approvals stay on the owner's login either way.">
              <Toggle id={`${ids}-deny`} describedBy={`${ids}-deny-note`} checked={on} pending={prefs === 'loading'} unavailable={prefs === 'failed'} label="Deny gh writes on the owner's login" onToggle={async (next) => { await api.savePref(GH_APP_WRITE_KEY, next ? 'on' : 'off'); setOn(next) }} />
            </Row>
            <Fail text={error} />
          </div>
        </>
      )}
    </Panel>
  )
}

const HUB_CONFIG_PATH = '~/.config/docketship/config.json'

/** The config edit that clears "NEEDS A SETTING": the hub reads `config.json` once at start (packages/hub/src/serve-live.ts), so the owner restarts it after saving. */
function OriginSetting(): JSX.Element {
  const origin = location.protocol === 'https:' ? location.origin : 'https://<host>:8977'
  const snippet = `"hub": { "origin": "${origin}" }`
  return (
    <div style={st('display: flex; flex-direction: column; gap: 8px; font-size: 12px')}>
      <span>Add this to <span style={st(`font-family: ${MONO}`)}>{HUB_CONFIG_PATH}</span> on the machine that runs the hub:</span>
      <span style={st('display: flex; align-items: center; gap: 10px; flex-wrap: wrap')}>
        <code data-testid="v2-origin-snippet" style={st(`font-family: ${MONO}; font-size: 12px`)}>{snippet}</code>
        <Act task={() => copyText(snippet)} busyText="COPYING…" doneText="Copied" label="Copy the hub.origin setting">Copy</Act>
      </span>
      <span style={st('color: var(--v2-muted)')}>The origin is an https address with no path and no trailing slash. Its host name is the passkey's relying-party ID. The hub reads this file once at start, so restart the hub after saving.</span>
    </div>
  )
}

export function PasskeysCard({ held, error, retry, registerPasskey, reload, discuss }: { held: HubPasskeys | null; error: string | null; retry: () => void; registerPasskey: () => Promise<void>; reload: () => Promise<unknown>; discuss: Discuss }): JSX.Element {
  const count = held === null ? null : held.count === 0 ? 'No passkey is registered.' : `${held.count} ${held.count === 1 ? 'passkey' : 'passkeys'} registered`
  return (
    <Panel id="passkeys" label="Passkeys" title="Passkeys" style={CARD} loading={held === null && error === null} onDiscuss={discuss}>
      {(bubble) => (
        <>
          <Head bubble={bubble} title="PASSKEYS" side="SIGN IN WITHOUT A LINK" />
          <div style={st('margin-top: 8px')}>
            <div style={st('padding: 10px 0 14px; display: flex; flex-direction: column; gap: 12px')}>
              {count === null ? (error === null ? <SkeletonBlock label="passkeys" width={180} height={18} /> : null) : <div>{count}</div>}
              <ReadError error={error} what="passkeys" retry={retry} />
              {held?.configured === false ? (
                <div style={st('display: flex; gap: 10px; align-items: baseline; color: var(--v2-amber-text); font-weight: 600; border-top: 1px solid var(--v2-hairline); padding-top: 12px')}>
                  <Tag plain amber>NEEDS A SETTING</Tag>
                  <span>This hub has no <span style={st(`font-family: ${MONO}; font-size: 12px`)}>hub.origin</span>, so a passkey cannot be registered until one is set.</span>
                </div>
              ) : null}
              {held?.configured === false ? <OriginSetting /> : null}
              <div style={st('display: flex; flex-wrap: wrap; gap: 14px; align-items: center')}>
                <Act kind="pill" task={async () => { await registerPasskey(); await reload() }} busyText="REGISTERING…" disabled={held === null || !held.configured} title={held?.configured === false ? 'Set hub.origin first' : undefined}>Register a passkey</Act>
                <span style={st('font-size: 12px; color: var(--v2-muted)')}>A registered passkey signs this browser in at the hub's <span style={st(`font-family: ${MONO}`)}>hub.origin</span> address.</span>
              </div>
            </div>
          </div>
        </>
      )}
    </Panel>
  )
}

export function SessionsCard({ sessions, error, retry, revoke, discuss }: { sessions: HubSession[] | null; error: string | null; retry: () => void; revoke: (id: string) => Promise<unknown>; discuss: Discuss }): JSX.Element {
  const now = new Date(browserNow()).toISOString()
  return (
    <Panel id="browsers" label="Signed-in browsers" title="Signed-in browsers" style={CARD} loading={sessions === null && error === null} onDiscuss={discuss}>
      {(bubble) => (
        <>
          <Head bubble={bubble} title="SIGNED-IN BROWSERS" side={sessions === null ? undefined : `${sessions.length} ${sessions.length === 1 ? 'SESSION' : 'SESSIONS'}`} />
          <div style={st('margin-top: 8px')}>
            <ReadError error={error} what="browsers" retry={retry} />
            {sessions === null ? (error === null ? <Skeleton label="browsers" rows={2} rowHeight={20} gap={20} /> : null) : sessions.length === 0 ? <div style={st(`${NOTE}`)}>No browser holds a session. A browser signed in before sessions were listed keeps working until its cookie expires and does not appear here.</div> : sessions.map((s, i) => {
              const name = browserName(s.userAgent)
              return (
                <Row key={s.id} first={i === 0} title={<><span title={s.userAgent === '' ? undefined : s.userAgent}>{name}</span>{s.current ? <span style={st('margin-left: 6px')}><Tag on>THIS BROWSER</Tag></span> : null}</>} note={`signed in with ${s.method} ${ago(s.createdAt, now)}; last seen ${ago(s.lastSeenAt, now)}`}>
                  <Act task={() => revoke(s.id)} busyText="SIGNING OUT…" label={`Revoke ${name}`}>Sign out</Act>
                </Row>
              )
            })}
          </div>
        </>
      )}
    </Panel>
  )
}

/** #3373: the named API tokens a script presents as `DOCKETSHIP_API_TOKEN`. The hub's answer to a create holds the token text once; this card keeps it in its own state until the page reloads or another token is created. */
export function ApiTokensCard({ tokens, error, retry, create, revoke, discuss }: { tokens: HubApiToken[] | null; error: string | null; retry: () => void; create: (name: string, scope: HubApiTokenScope) => Promise<HubApiToken & { token: string }>; revoke: (id: string) => Promise<unknown>; discuss: Discuss }): JSX.Element {
  const ids = useId()
  const now = new Date(browserNow()).toISOString()
  const [name, setName] = useState('')
  const [scope, setScope] = useState<HubApiTokenScope>('read')
  const [made, setMade] = useState<Array<{ id: string; name: string; token: string }>>([])
  const trimmed = name.trim()
  if (tokens === null) {
    return (
      <Panel id="api-tokens" label="API tokens" title="API tokens" style={CARD} loading={error === null} onDiscuss={discuss}>
        {(bubble) => (
          <>
            <Head bubble={bubble} title="API TOKENS" />
            <div style={st('margin-top: 8px')}>
              <ReadError error={error} what="API tokens" retry={retry} />
              {error === null ? <Skeleton label="API tokens" rows={2} rowHeight={20} gap={20} /> : null}
            </div>
          </>
        )}
      </Panel>
    )
  }
  return (
    <Panel id="api-tokens" label="API tokens" title="API tokens" style={CARD} onDiscuss={discuss}>
      {(bubble) => (
        <>
          <Head bubble={bubble} title="API TOKENS" side={`${tokens.length} ${tokens.length === 1 ? 'TOKEN' : 'TOKENS'}`} />
          <div style={st('margin-top: 8px')}>
            <div style={st(NOTE)}>A script or CLI presents a token as <span style={st(`font-family: ${MONO}; font-size: 12px`)}>DOCKETSHIP_API_TOKEN</span>. A read token reaches the GET routes; a write token also reaches the verbs and writes.</div>
            {tokens.length === 0 ? <div style={st(NOTE)}>No API token exists.</div> : tokens.map((t, i) => (
              <Row key={t.id} first={i === 0} title={<>{t.name}<span style={st('margin-left: 6px')}><Tag on={t.scope === 'write'}>{t.scope.toUpperCase()}</Tag></span></>} note={`created ${ago(t.createdAt, now)}`}>
                <Act task={async () => { await revoke(t.id); setMade((held) => held.filter((m) => m.id !== t.id)) }} busyText="REVOKING…" label={`Revoke ${t.name}`}>Revoke</Act>
              </Row>
            ))}
            <Row first={tokens.length === 0} title="New token" control={`${ids}-token-name`} noteId={`${ids}-token-note`} note="The name says what the token is for.">
              <input id={`${ids}-token-name`} aria-describedby={`${ids}-token-note`} className="v2-set-in" type="text" aria-label="Token name" value={name} maxLength={80} placeholder="ci script" data-set={trimmed === '' ? 'no' : 'yes'} onChange={(e) => setName(e.target.value)} style={st('width: 160px; text-align: left')} />
              <Sel label="Token scope" value={scope} onChange={(next) => setScope(next === 'write' ? 'write' : 'read')} width={96}>
                <option value="read">Read</option>
                <option value="write">Write</option>
              </Sel>
              <Act kind="pill" disabled={trimmed === ''} busyText="CREATING…" task={async () => { const created = await create(trimmed, scope); setMade((held) => [...held, { id: created.id, name: created.name, token: created.token }]); setName('') }}>Create token</Act>
            </Row>
            {made.length === 0 ? null : (
              <div style={st('padding: 12px 0 14px; border-top: 1px solid var(--v2-hairline); display: flex; flex-direction: column; gap: 12px')}>
                <Warn>Copy this now. The hub keeps only a digest, so the token text is not shown again.</Warn>
                {made.map((m) => (
                  <div key={m.id} data-testid="v2-new-api-token" role="group" aria-label={`New token ${m.name}`} style={st('display: flex; flex-direction: column; gap: 8px')}>
                    <div style={st('display: flex; flex-wrap: wrap; gap: 14px; align-items: center')}>
                      <code data-sensitive style={st(`font-family: ${MONO}; font-size: 12px; max-width: 100%; overflow-wrap: anywhere; user-select: all`)}>{`DOCKETSHIP_API_TOKEN=${m.token}`}</code>
                      <Act task={() => copyText(`DOCKETSHIP_API_TOKEN=${m.token}`)} busyText="COPYING…" doneText="Copied" label="Copy the env line">Copy</Act>
                      <button type="button" className="v2-ghost" onClick={() => setMade((held) => held.filter((h) => h.id !== m.id))}>Hide token</button>
                    </div>
                  </div>
                ))}
                <span style={st('font-size: 12px; color: var(--v2-muted)')}>Paste the line into <span style={st(`font-family: ${MONO}`)}>~/.config/docketship/env</span>.</span>
              </div>
            )}
          </div>
        </>
      )}
    </Panel>
  )
}

export function DebugLogCard({ discuss }: { discuss: Discuss }): JSX.Element {
  // The log grows while the page stays open, so the count is read again each second.
  const [events, setEvents] = useState(() => pickerLog().length)
  useEffect(() => {
    const timer = setInterval(() => setEvents(pickerLog().length), 1_000)
    return () => clearInterval(timer)
  }, [])
  return (
    <Panel id="debug" label="Debug log" title="Debug log" style={CARD} onDiscuss={discuss}>
      {(bubble) => (
        <>
          <Head bubble={bubble} title="DEBUG LOG" />
          <div style={st('margin-top: 8px')}>
            <Row first title="Copy the page's event log" note={`Holds ${events} events from this page load: requests, presses, the live feed and banners. Tokens and cookies are never logged.`}>
              <Act task={async () => { if (!(await copyDebugLog(loadedBuildId(document), location.href))) throw new Error('The browser refused the copy; run window.__pickerLog() in the console instead.') }} busyText="COPYING…" doneText="Copied">Copy debug log</Act>
            </Row>
          </div>
        </>
      )}
    </Panel>
  )
}

/** True while the viewport is at most `px` wide. Without `matchMedia` (a test document) it is false. */
function useNarrow(px: number): boolean {
  const query = `(max-width: ${px}px)`
  const [narrow, setNarrow] = useState(() => typeof window.matchMedia === 'function' && window.matchMedia(query).matches)
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return undefined
    const media = window.matchMedia(query)
    const onChange = (e: MediaQueryListEvent): void => setNarrow(e.matches)
    media.addEventListener('change', onChange)
    return () => media.removeEventListener('change', onChange)
  }, [query])
  return narrow
}

const mono12 = `font-family: ${MONO}; font-size: 12px`

/** The effective gate, with each value the ceiling changed in bold. */
function Effective({ row }: { row: PolicyCeilingView['repos'][number] }): JSX.Element {
  return <>{(['auto_merge', 'risk'] as const).map((key, i) => <span key={key}>{i === 0 ? '' : ', '}{row.declared[key] === row.effective[key] ? `${key} ${row.effective[key]}` : <>{`${key} `}<b>{String(row.effective[key])}</b></>}</span>)}</>
}

/** A ceiling row on a narrow screen: the repo and its verdict on one line, the declared and effective gates under it once opened (a capped repo starts open). */
function NarrowRow({ row, first }: { row: PolicyCeilingView['repos'][number]; first: boolean }): JSX.Element {
  const [open, setOpen] = useState(row.capped)
  return (
    <div data-testid="v2-ceiling-repo" style={st(`border-top: ${first ? '0' : '1px solid var(--v2-hairline)'}`)}>
      <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)} style={st('display: flex; align-items: center; gap: 12px; width: 100%; min-height: 44px; border: 0; background: none; padding: 0; font: inherit; color: inherit; text-align: left')}>
        <span style={st('flex: 1; min-width: 0; overflow-wrap: anywhere')}>{row.repo}</span>
        <span style={st(`font-family: ${MONO}; font-size: 10px; font-weight: 700; color: ${row.capped ? 'var(--v2-amber-text)' : 'var(--v2-faint)'}`)}>{row.capped ? `CAPPED: ${cappedKeys(row).toUpperCase()}` : 'WITHIN'}</span>
        <span aria-hidden="true" style={st('color: var(--v2-muted); width: 10px')}>{open ? '⌄' : '>'}</span>
      </button>
      {open ? (
        <div style={st('padding: 0 0 12px; display: flex; flex-direction: column; gap: 8px')}>
          <div><div className="v2-cap">DECLARED</div><div style={st(mono12)}>{gateText(row.declared)}</div></div>
          <div><div className="v2-cap">EFFECTIVE</div><div style={st(mono12)}><Effective row={row} /></div></div>
        </div>
      ) : null}
    </div>
  )
}

const CEIL_GRID = 'display: grid; grid-template-columns: minmax(0, 1fr) 220px 220px 110px; column-gap: 14px; align-items: center'

/** The workspace ceiling over each repo's `auto_merge` and `risk` (read only: the ceiling is a key of the default config). */
export function CeilingCard({ view, error, discuss }: { view: PolicyCeilingView | null; error: string | null; discuss: Discuss }): JSX.Element {
  const narrow = useNarrow(1100)
  const set = view !== null && (view.ceiling.auto_merge !== undefined || view.ceiling.risk !== undefined)
  const capped = view === null ? 0 : cappedCount(view)
  const chip = 'border: 1px solid var(--v2-hairline); border-radius: 999px; padding: 1px 9px; font-size: 12px; color: var(--v2-faint)'
  return (
    <Panel id="ceiling" label="Policy ceiling" title="Policy ceiling" style={CARD} loading={view === null && error === null} onDiscuss={discuss}>
      {(bubble) => (
        <>
          <Head bubble={bubble} title="POLICY CEILING" side={view === null ? undefined : set ? <Tag plain amber={capped > 0}>{`CAPS ${capped} ${capped === 1 ? 'REPO' : 'REPOS'}`}</Tag> : <Tag plain>NO CAP</Tag>} />
          <div style={st('margin-top: 8px')}>
            <Fail text={error} />
            {view === null ? (error === null ? <Skeleton label="policy ceiling" rows={2} rowHeight={20} gap={14} /> : null) : (
              <>
                {set ? (
                  <div style={st('display: flex; flex-wrap: wrap; gap: 8px; margin: 6px 0 4px')}>
                    {view.ceiling.auto_merge === undefined ? null : <span data-chip style={st(chip)}>auto_merge max: <b>{String(view.ceiling.auto_merge)}</b></span>}
                    {view.ceiling.risk === undefined ? null : <span data-chip style={st(chip)}>risk at least: <b>{view.ceiling.risk}</b></span>}
                  </div>
                ) : <div style={st(NOTE)}>No ceiling is set: each repo runs on what it declares.</div>}
                {view.repos.length === 0 ? <div style={st(NOTE)}>No repo is registered, so the ceiling caps nothing yet. <a href="#repos">Add a repo in the Repos card</a>.</div> : narrow ? view.repos.map((row, i) => <NarrowRow key={row.repo} row={row} first={i === 0} />) : (
                  <>
                    <div style={st(`${CEIL_GRID}; height: 30px; align-items: end; padding-bottom: 6px; font-size: 10px; letter-spacing: 0.05em; color: var(--v2-faint)`)}>
                      <span>REPO</span><span>DECLARED</span><span>EFFECTIVE</span><span>CEILING</span>
                    </div>
                    {view.repos.map((row) => (
                      <div key={row.repo} data-testid="v2-ceiling-repo" style={st(`${CEIL_GRID}; min-height: 38px; border-top: 1px solid var(--v2-hairline)`)}>
                        <a className="v2-ell" href={`/scorecard?repo=${encodeURIComponent(row.repo)}`} style={st('text-decoration: underline; text-underline-offset: 3px; text-decoration-color: var(--v2-hairline)')}>{row.repo}</a>
                        <span style={st(mono12)}>{gateText(row.declared)}</span>
                        <span style={st(mono12)}><Effective row={row} /></span>
                        <span style={st(`font-family: ${MONO}; font-size: 10px; font-weight: 700; color: ${row.capped ? 'var(--v2-amber-text)' : 'var(--v2-faint)'}`)}>{row.capped ? `CAPPED: ${cappedKeys(row).toUpperCase()}` : 'WITHIN'}</span>
                      </div>
                    ))}
                  </>
                )}
                <div style={st(`${NOTE}; margin: 8px 0 12px`)}>The ceiling caps every layer. Raise it in the ceiling key of the file that defaultConfigPath names in ~/.config/docketship/config.json. The hub reads the default config on each request.</div>
              </>
            )}
          </div>
        </>
      )}
    </Panel>
  )
}
