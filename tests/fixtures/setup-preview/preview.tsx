// docketship#333: the browser entry of the /setup visual harness. Mounts `SetupV2` on the unit tests' fixture data with no hub. `tests/browser/setup-layout.test.ts` bundles it.
import { createRoot } from 'react-dom/client'
import { SetupV2, type SetupV2Props } from '../../../src/page/v2/setup-v2.js'
import { hubView, PROVIDERS, stepsData, TABLE } from '../v2-setup.js'

const hub = {
  setup: async () => hubView(),
  limits: async () => ({
    limits: {},
    forMachine: 'Studio',
    effective: { machineMaxThreads: 4, totalMaxThreads: null, machineAutostartsPerHour: 20, totalAutostartsPerHour: null, autostartPausedAt: null, reserveSlots: 2 },
    usage: { running: 0, autostartsLastHour: 0 },
    peer: { url: null, state: 'none' as const },
    problems: [],
    file: 'x',
  }),
  storyBudget: async () => ({ limits: { launches: 8, turns: 50, hours: 72 }, defaults: { launches: 8, turns: 50, hours: 72 }, overridden: false, problems: [] }),
  modelSelect: async () => ({ threshold: 70, overridden: false, table: TABLE, providers: PROVIDERS }),
  saveLimits: async () => undefined,
  saveStoryBudget: async () => undefined,
  resetStoryBudget: async () => undefined,
  saveModelSelect: async () => ({ warnings: [] }),
  setupPair: async (hubUrl: string) => ({ code: 'dsp1.abc', expiresAt: '2026-12-02T15:05:00', command: `npx docketship join dsp1.abc (${hubUrl})` }),
  revokeMachine: async () => undefined,
  setupGo: async () => undefined,
}
const steps = {
  load: async () => stepsData(),
  applyRepos: async () => undefined,
  applyRepoSetup: async () => ({ results: [] }),
  declineApp: async () => undefined,
  untrack: async () => undefined,
  signIn: async () => ({ verificationUri: 'https://github.com/login/device', userCode: 'ABCD-1234' }),
  openFirstView: async () => ({ view: 'needs-me' as const, url: '/needs' }),
}
const root = document.getElementById('app')
if (root !== null) {
  const props = { hub, steps, navigate: () => undefined, copy: () => undefined, hubUrl: 'https://hub.example.test:8977' } as unknown as SetupV2Props
  createRoot(root).render(<SetupV2 {...props} />)
}
