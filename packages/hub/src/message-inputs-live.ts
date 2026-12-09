// docketship#2428: the message-class inputs `hub serve` supplies from this machine's config. The pending-request report and the wake receipt read are the agent link's (`serve.ts`).
import { createTemplateSource } from '../../../src/templates/template-source.js'
import { createWakeText } from '../../../src/t3/wake.js'
import type { GitHubPort } from '../../../src/ports/index.js'
import type { MessageInputs } from './automation-message.ts'

/**
 * `wakeText` is the bridge's `createWakeText` over the personal layer (`<personalDir>/wake.md`) and the PR repo's committed layer (gh). The hub holds no action-target rows at this point,
 * so the Wake names its story by the subject key and the PR title rather than the ladder id.
 *
 * `endingNudges` is false: the bridge's `endingNudges` option is set by no production caller (`src/server/options.ts`, read in `wire-automation.ts` as `=== true`), so no bridge sends
 * an ending nudge, and the hub marks one `dropped` without sending it (docketship#4416). A nudge with its own text (the limit, brief and rebase messages) is sent regardless.
 */
export function messageInputsOf(deps: { personalDir: string; gh: Pick<GitHubPort, 'run'>; warn: (message: string) => void }): Pick<MessageInputs, 'wakeText' | 'endingNudges'> {
  return {
    wakeText: createWakeText({ optionFor: () => undefined, templates: createTemplateSource({ personalDir: deps.personalDir, gh: deps.gh, warn: deps.warn }), warn: deps.warn }),
    endingNudges: false,
  }
}
