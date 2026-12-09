import { ports } from '../ports/index.js'
import { parseThreadUrl } from './thread-index.js'

/** #483: the T3 app Open targets; `T3_APP_NAME` overrides the Nightly default. */
export const t3AppName = (): string => ports().env.get('T3_APP_NAME') ?? 'T3 Code (Nightly)'

export interface OpenThreadDeps {
  appName: string
  run(command: string, args: string[]): Promise<void>
}

/**
 * PICKER-58: brings a thread up in T3 by opening its `t3code://threads/<environmentId>/<threadId>` link with the named app
 * (pingdotgg/t3code#18454 routes it). `-a` keeps a second installed T3 build, which may not route the link, from taking it.
 * The link is checked first: it reaches `open` as an argument.
 */
export async function openThreadLink(threadUrl: string, deps: OpenThreadDeps): Promise<void> {
  if (parseThreadUrl(threadUrl) === null) throw new Error(`not a T3 thread link: ${threadUrl}`)
  await deps.run('open', ['-a', deps.appName, threadUrl])
}
