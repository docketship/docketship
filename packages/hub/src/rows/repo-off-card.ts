// docketship#4304: the needs card of an autostart repo that is switched off. A repo in `autostart:repos` that `repos:disabled` also lists starts no story and reads no rows, and nothing else says so
// (one press on the unreadable-repo banner switched docketship/docketship off for about a day). The card names the repo and when it went off, and "Turn back on" switches it on again. Its key is
// `env:<repo>@repo-off`; the card is not an issue, so no GitHub read follows it, and it leaves needs-you at the next derive after the repo is on.
import type { Presentation } from '../../../../src/core/model.ts'
import type { PageRow } from '../../../../src/core/page-rows-types.ts'

/** One autostart repo that is switched off, and when it went off (ISO), or null for a switch made before the hub kept the instant. */
export interface RepoOffFact {
  repo: string
  offAt: string | null
}

const REPO_OFF_KEY_SUFFIX = '@repo-off'

/** The row key of a repo's card. */
const repoOffKey = (repo: string): string => `env:${repo.toLowerCase()}${REPO_OFF_KEY_SUFFIX}`

/** The repo a card key names, or undefined when the key is not a repo-off card's. */
export function repoOfRepoOffKey(key: string): string | undefined {
  return key.startsWith('env:') && key.endsWith(REPO_OFF_KEY_SUFFIX) ? key.slice('env:'.length, -REPO_OFF_KEY_SUFFIX.length) : undefined
}

const whenText = (offAt: string | null): string => (offAt === null ? 'at a time the hub did not record' : `at ${offAt.replace('T', ' ').slice(0, 16)} UTC`)

/** The cards for the repos in `facts`, in repo order. */
export function repoOffRows(facts: readonly RepoOffFact[]): PageRow[] {
  return [...facts].sort((a, b) => a.repo.localeCompare(b.repo)).map(({ repo, offAt }) => {
    const when = whenText(offAt)
    const presentation: Presentation = {
      section: 'needs-you',
      need: 'stopped',
      label: `Switched off ${when}`,
      primary: 'turn-on',
      actions: [{ op: 'turn-on' }],
      decision: {
        question: `Turn ${repo} back on?`,
        why: `${repo} is on the autostart list but switched off (${when}), so docketship reads none of its rows and starts none of its stories.`,
        options: [{ op: 'turn-on', label: 'Turn back on', outcome: `Reads ${repo} and autostarts its stories again, on every bridge and the hub` }],
        pick: 'turn-on',
      },
    }
    return {
      key: repoOffKey(repo),
      kind: 'env',
      repo,
      title: `${repo} is switched off`,
      url: `https://github.com/${repo}`,
      state: { kind: 'idle', facts: { kind: 'needs-owner', need: 'stopped', detail: `${repo} is switched off` }, t3: 'ok' },
      presentation,
      annotations: { snoozed: null, goalMissed: false, stale: null, new: false, inReviewHidden: false },
      hidden: false,
      project: '',
      number: 0,
      epic: null,
      blockedBy: [],
      filedAt: offAt,
      updatedAt: null,
      labels: [],
      labelColors: {},
      ladderId: null,
      epicCode: null,
      about: null,
      goal: null,
      why: null,
      reviewScreenshotUrl: null,
      closes: [],
      waitingOn: null,
      fixNote: null,
      threadUrl: null,
      threadMachine: null,
      threadNote: null,
      threadStartedAt: null,
      launchEnvironmentId: null,
      lagging: false,
      questions: [],
      children: [],
      headSha: null,
    }
  })
}
