import type { Detection, RepoApplyResult, StepId } from '../onboard/types.js'

// docketship#5082: the `/setup` page's step data and steps API (`setup-api.ts`, `v2/setup-v2.tsx`). They lived in the retired v1 `setup-page.tsx`.

interface SetupStepView {
  id: StepId
  title: string
  runsIn: 'cli' | 'page'
  detection: Detection<unknown>
}

export interface SetupData {
  steps: SetupStepView[]
  resumeAt: StepId | null
  tiers: Record<string, number>
  signIn: { pending: boolean; error: string | null }
}

interface PlanRow {
  repo: string
  label: boolean
  epic?: { doneWhen: string }
}

export interface SetupApi {
  load(): Promise<SetupData>
  applyRepos(repos: string[]): Promise<void>
  applyRepoSetup(rows: PlanRow[]): Promise<{ results: RepoApplyResult[] }>
  declineApp(repo: string): Promise<void>
  untrack(repo: string): Promise<void>
  signIn(): Promise<{ verificationUri: string; userCode: string }>
  openFirstView(): Promise<{ view: 'needs-me'; url: string }>
}
