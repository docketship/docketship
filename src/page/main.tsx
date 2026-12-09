import { createRoot } from 'react-dom/client'
import { settingsApi } from './settings-api.js'
import { V2App, v2PageAt } from './v2/router.js'
import { askWhy, loadEnv, rerunRelease } from './env-api.js'
import { loadRunway } from './runway-api.js'
import { loadScorecard, loadScorecardDrill, loadRecurring } from './scorecard-api.js'
import { mergeLaneApi } from './merge-lane-api.js'
import { bugApi } from './bug-api.js'
import { priorityApi } from './priority-api.js'
import { statsApi } from './stats-api.js'
import { lessonsApi } from './lessons-api.js'
import { pageHubSettings } from './hub-settings.js'
import { setupApi } from './setup-api.js'
import { api } from './api.js'
import { withStartEnvironment } from './launch-environment.js'
import { defaultStorage } from './page-state.js'
import { viewsApi } from './views-api.js'
import { loadedBuildId } from './live-reload.js'
import { initSentry, shellHubServed, shellSentryDsn } from './sentry.js'
import { installPickerLog, logEvent } from './picker-log.js'
import './styles.css'

// The hub names its DSN in the shell (`sentryDsn`, set from SENTRY_DSN at runtime); a DSN baked at build time is the fallback.
initSentry(shellSentryDsn(document) || (typeof __SENTRY_DSN__ === 'string' ? __SENTRY_DSN__ : ''), loadedBuildId(document), shellHubServed(document))
installPickerLog()
// docketship#3293: every page entry learns the owner's name from `/api/env`, so a string that names the owner reads it. A page the hub does not answer keeps "the owner".
void loadEnv().catch(() => undefined)
logEvent('page-load', { build: loadedBuildId(document), url: location.href })
import './header.css'
import './row.css'
import './band.css'
import './expand.css'
import './cells.css'
import './dag.css'
import './env-panel.css'
import './home.css'
import './story-path.css'
import './flow-view.css'

const root = document.getElementById('app')
if (root !== null && v2PageAt(location.pathname) !== null) {
  // reqts/v2-setup.md: /setup reads the hub the shell names.
  const v2SetupHub = pageHubSettings()
  // ENV-4 (#744): a Start from the home's Stalled list or the Priority row menu, and an Answer or Review from Needs, run on the environment Rows saved for the repo.
  const launchAct = withStartEnvironment((key, op, args) => api.act(key, op, args), { loadProviders: api.loadProviders, storage: defaultStorage() })
  const servedRepos = async (): Promise<string[]> => (await settingsApi.repos()).map((r) => r.repo)
  // The pages share one document (reqts/v2-navigation.md): `V2App` renders HOME, ROWS or PRIORITY for the address, and a nav click
  // swaps the page with `history.pushState` instead of loading this shell again. The Rows page starts its own presence, prefs storage,
  // stream and cached first paint when it first shows.
  createRoot(root).render(
    <V2App
      home={{ loadEnv, priority: priorityApi, askWhy, loadRunway, loadScorecard, mergeLane: mergeLaneApi, kickstart: { act: (key, op, args) => launchAct(key as Parameters<typeof launchAct>[0], op, args), rerunRelease } }}
      rows={{ api: { ...api, act: launchAct }, viewsApi }}
      priority={priorityApi}
      stats={{ api: statsApi, repos: priorityApi.repos }}
      {...(v2SetupHub === null ? {} : { setup: { hub: v2SetupHub, steps: setupApi, navigate: (url: string) => location.assign(url) } })}
      lessons={{ api: lessonsApi, repos: priorityApi.repos }}
      mergeLane={{ api: mergeLaneApi, repos: priorityApi.repos }}
      scorecard={{ load: loadScorecardDrill, loadAll: loadScorecard, loadRecurring, repos: priorityApi.repos, servedRepos }}
      needs={{ priority: priorityApi, bugs: bugApi, act: (key, op, args) => launchAct(key, op, args) }}
      settings={{ api: settingsApi, repos: priorityApi.repos }}
    />,
  )
}
