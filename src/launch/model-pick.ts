// docketship#2292: the model rule of a launch, shared by the bridge's starter (src/launch/start.ts pickModel) and the hub's launch verbs (packages/hub/src/row-launch-verbs.ts).
// Request override > repo policy > config default; an Auto press (or an autostart) asks the selector and launches only a pick the provider catalog lists.
import { validateModelSelection, type ProviderInstance } from '../config/config.js'
import type { ModelPolicyResult } from '../config/model-policy.js'
import { selectionLine, type SelectedModel, type Selection } from '../model-select/index.js'
import type { AutoModelSelect, StartOverrides } from './start.js'

const AUTO_URL = /^https:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/(?:issues|pull)\/(\d+)(?:[?#].*)?$/

type ModelSource = 'override' | 'policy' | 'config' | 'auto'

export interface ModelPickInput {
  /** The model the config names for the repo. */
  base: SelectedModel
  overrides: Pick<StartOverrides, 'modelSelection' | 'autostart' | 'modelMode' | 'quotaRerun'>
  /** The repo policy's answer, read beside the other launch reads; undefined when no policy is wired or the request names its own model. */
  policyRead: Promise<ModelPolicyResult> | undefined
  modelSelect: AutoModelSelect | undefined
  /** The provider catalog, read only when an Auto pick has to be checked against it. */
  providers: () => readonly ProviderInstance[]
  option: { id: string; title: string; url?: string | undefined }
  /** The op's branch prefix; `fix` asks the selector for the daily tier. */
  branchPrefix: string
  /** True when the caller reports `policyMiss` itself (the bridge's Start), so no warn line is written here. */
  reportsMiss?: boolean
  warn(line: string): void
  info(line: string): void
  /** Set, a selector that throws is reported here and the launch goes on with the model it had; unset, the error propagates (the bridge's Start fails). */
  onSelectorError?: (error: unknown) => void
}

export interface ModelPick {
  modelSelection: SelectedModel
  source: ModelSource
  policyMiss?: string
  autoSelection?: Selection
  /** The model before Auto replaced it: what a launch T3 refuses for a disabled instance falls back to. */
  defaultSelection: SelectedModel
}

export async function pickLaunchModel(input: ModelPickInput): Promise<ModelPick> {
  const { overrides, option, branchPrefix } = input
  let modelSelection = input.base
  let source: ModelSource = 'config'
  let policyMiss: string | undefined
  let autoSelection: Selection | undefined
  if (overrides.modelSelection !== undefined) {
    modelSelection = overrides.modelSelection
    source = 'override'
  } else if (input.policyRead !== undefined) {
    const policy = await input.policyRead
    if ('modelSelection' in policy) {
      modelSelection = policy.modelSelection
      source = 'policy'
    } else policyMiss = policy.reason
  }
  // #145: only Start reports `policyMiss` to the page; the other launches log it here.
  if (policyMiss !== undefined && input.reportsMiss !== true) {
    input.warn(`${branchPrefix} ${option.id}: model=${modelSelection.model} instance=${modelSelection.instanceId} source=${source} policy=${policyMiss}`)
  }
  const defaultSelection: SelectedModel = modelSelection
  if ((overrides.autostart === true || overrides.modelMode === 'auto') && overrides.modelSelection === undefined && input.modelSelect !== undefined) {
    // #804: a Fix row's url is its PR; the selector reads it like an issue (an unreadable body only adds a note).
    const issue = AUTO_URL.exec(option.url ?? '')
    if (issue?.[1] !== undefined && issue[2] !== undefined) {
      let picked: Selection | undefined
      try {
        picked = await input.modelSelect({ repo: issue[1], number: Number(issue[2]), title: option.title, ...(branchPrefix === 'fix' ? { tier: 'daily' as const, kind: 'coding' as const } : {}), ...(overrides.quotaRerun === true ? { rerun: true as const } : {}) })
      } catch (error) {
        if (input.onSelectorError === undefined) throw error
        input.onSelectorError(error)
      }
      if (picked !== undefined) {
        input.info(selectionLine(option.id, picked))
        // #804: autostart and a clicked Auto launch only a pick the provider catalog lists, level included; else the repo-policy model (already in `modelSelection`, else the config default) stands.
        const problem = validateModelSelection([...input.providers()], picked.modelSelection)
        if (problem === null) {
          autoSelection = picked
          modelSelection = picked.modelSelection
          source = overrides.autostart === true ? 'config' : 'auto'
        } else input.warn(`${branchPrefix} ${option.id}: auto pick ${picked.modelSelection.model} (tier=${picked.tier} lane=${picked.lane}) not used: ${problem}; launching ${modelSelection.model} source=${source}`)
      }
    }
  }
  return { modelSelection, source, ...(policyMiss === undefined ? {} : { policyMiss }), ...(autoSelection === undefined ? {} : { autoSelection }), defaultSelection }
}
