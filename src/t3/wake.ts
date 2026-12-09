import type { ActionTarget } from '../../packages/hub/src/rows/action-target.js'
import type { TemplateSource } from '../templates/template-source.js'
import { FULL_PROFILE, type ProviderProfile } from '../core/provider-profile.js'
import { DEFAULT_TEMPLATE_DIR, renderAction, retargetNode, ruleVars, type TemplateOverride, type VariableRecorder } from '../templates/templates.js'

/** BRIEF-7: the Wake turn's text for `option`. BRIEF-3 (#105) shares it with the settings preview, which passes a sample `event`. */
export function wakeMessage(
  option: Pick<ActionTarget, 'id' | 'ladderId' | 'title'>,
  event: string,
  prUrl: string,
  layers: readonly TemplateOverride[],
  dir: string = DEFAULT_TEMPLATE_DIR,
  warn: (message: string) => void = console.warn,
  profile: ProviderProfile = FULL_PROFILE,
  record?: VariableRecorder,
): string {
  // docketship#1076: the shared rules in a Wake follow the capabilities of the provider the waiting thread runs on.
  const vars = { event, prUrl, id: option.ladderId ?? option.id, title: option.title, ...ruleVars(dir, false, profile) }
  return renderAction('wake', 'wake', vars, layers, { dir, warn, record })
}

export interface WakeTextDeps {
  /** The option behind a subject key (`story:o/r#1`, `pr:o/r#7`), or undefined when the store no longer lists it. */
  optionFor: (subject: string) => Pick<ActionTarget, 'id' | 'ladderId' | 'title'> | undefined
  /** BRIEF-2 (#104): the personal copy and the PR repo's committed template that replace the Wake default; absent means the default. */
  templates?: TemplateSource
  templateDir?: string
  warn: (message: string) => void
  /** docketship#2977: the host `retargetNode` swaps for `node` in a remote thread's wake. Absent: this process's `execPath` and `cli.js`. A test passes a host whose execPath differs. */
  host?: Parameters<typeof retargetNode>[1]
}

/**
 * #818: puts `Merge: <verdict>` on the second line of a rendered Wake, so a personal or repo template that has no variable for it still carries it.
 * The ask-gate (`src/hooks/ask-gate.ts`) reads the newest `Merge:` line in the transcript.
 */
function withMergeLine(text: string, merge: string | undefined): string {
  if (merge === undefined) return text
  const line = `Merge: ${merge}`
  const newline = text.indexOf('\n')
  return newline < 0 ? `${text}\n${line}` : `${text.slice(0, newline)}\n${line}${text.slice(newline)}`
}

/**
 * BRIEF-7: renders the Wake turn for a thread waiting on `pr`, through the personal and repo template layers. `merge` is the PR's merge verdict text (#818).
 * docketship#3686: `cliPath` is the `cli.js` the remote machine's agent reported; the commands then name it after `node`.
 * docketship#2977: `remote` is true when the thread runs on another machine than this process. Its picker commands then name `node`, which the thread's shell resolves on its own PATH, in place of this process's `execPath` (`retargetNode`, as #2937 does for a launch brief).
 */
export function createWakeText(deps: WakeTextDeps): (input: { subject: string; pr: { repo: string; url: string }; event: string; title: string; merge?: string; profile?: ProviderProfile; remote?: boolean; cliPath?: string }) => Promise<string> {
  return async ({ subject, pr, event, title, merge, profile, remote, cliPath }) => {
    const layers = (await deps.templates?.('wake', pr.repo)) ?? []
    const option = deps.optionFor(subject) ?? { id: subject, title }
    const text = withMergeLine(wakeMessage(option, event, pr.url, layers, deps.templateDir ?? DEFAULT_TEMPLATE_DIR, deps.warn, profile), merge)
    return remote === true ? retargetNode(text, cliPath === undefined ? deps.host : { ...deps.host, cliPath }) : text
  }
}
