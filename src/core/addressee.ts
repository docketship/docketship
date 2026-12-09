// TEAM-2 (#43): who a Needs-you row is for. `addresseeOf` reads the rules in the story; `forViewer` moves a row that is for someone else
// out of Needs you. Pure: the page-row builder passes in the facts and the viewer.
import type { IssueFacts, PrSnapshot, Row, ThreadRecord } from './model.js'

/** What `viewer.ts` resolves for the person looking: their GitHub login and role. A guest is on no member list. */
export interface Viewer {
  login: string | null
  role: 'maintainer' | 'member' | 'guest'
}

/** Logins a row waits on, and whether any maintainer can answer it too. */
export interface Addressee {
  logins: string[]
  maintainers: boolean
}

const sameLogin = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()

/**
 * Who a row in Needs you waits on; null when the rules do not address the row, so every viewer keeps it.
 *
 * - A running thread's row (state `busy`) is on this machine, so it stays with the machine's viewer.
 * - An environment, and an epic in `verify`, wait on a maintainer.
 * - A story or epic waits on its assignees, or on a maintainer when it has none.
 * - A PR in `review` or `merge` waits on its requested reviewers, and on a maintainer when its author is a bot or nobody is asked.
 * - A PR in `fix` waits on its author, or on a maintainer when the author is a bot or unknown.
 */
export function addresseeOf(row: Row, issue: IssueFacts | undefined, pr: PrSnapshot | undefined): Addressee | null {
  // #1075: a thread that reported `waitsOn: <login>` (a typed `docketship_report` person wait) addresses the row to that login, so it lands in their inbox.
  const wait = row.state.kind === 'busy' && row.state.work.kind === 'ended' && row.state.work.ending.kind === 'waiting-on' ? row.state.work.ending.wait : null
  if (wait !== null && wait.kind === 'person') return { logins: [wait.login], maintainers: false }
  if (row.presentation.section !== 'needs-you' || row.state.kind === 'busy') return null
  const need = row.presentation.need
  switch (row.kind) {
    case 'env':
    // docketship#4075: a Promote row opens a PR in a repo, so it waits on a maintainer.
    case 'lesson':
      return { logins: [], maintainers: true }
    case 'epic':
      if (need === 'verify') return { logins: [], maintainers: true }
      return assigneesOf(issue)
    case 'story':
      return assigneesOf(issue)
    case 'pr': {
      if (pr === undefined) return null
      const author = pr.author ?? null
      const botAuthored = pr.authorIsBot === true
      if (need === 'fix') {
        const human = !botAuthored && author !== null
        return { logins: human ? [author] : [], maintainers: !human }
      }
      if (need === 'review' || need === 'merge') {
        const reviewers = pr.requestedReviewers ?? []
        return { logins: [...reviewers], maintainers: botAuthored || reviewers.length === 0 }
      }
      return null
    }
  }
}

function assigneesOf(issue: IssueFacts | undefined): Addressee | null {
  if (issue === undefined) return null
  const assignees = issue.assignees ?? []
  return { logins: [...assignees], maintainers: assignees.length === 0 }
}

/** True when `viewer` is among the people the row waits on. */
export function isAddressedTo(addressee: Addressee, viewer: Viewer): boolean {
  if (addressee.maintainers && viewer.role === 'maintainer') return true
  return viewer.login !== null && addressee.logins.some((login) => sameLogin(login, viewer.login as string))
}

/** `dana-dev`, `a maintainer`, or `dana-dev or a maintainer`. */
export function waitingOnLabel(addressee: Addressee): string {
  const names = [...addressee.logins, ...(addressee.maintainers ? ['a maintainer'] : [])]
  return `Waiting on ${names.join(' or ')}`
}

/** The row as `viewer` sees it: unchanged when it is theirs, else moved to Waiting with no need and no primary button. */
export function forViewer(row: Row, addressee: Addressee | null, viewer: Viewer): Row {
  if (addressee === null || isAddressedTo(addressee, viewer)) return row
  const { need: _need, primary: _primary, ...rest } = row.presentation
  return { ...row, presentation: { ...rest, section: 'waiting', label: waitingOnLabel(addressee) } }
}

/**
 * TEAM-3 (#44): the login whose thread is on a row that has no thread on this machine, or null. A story's or PR's published thread records name the
 * owners; the viewer's own login is skipped, since it may be the viewer's thread on another machine, or a record a crashed bridge left.
 */
export function threadOwnerOf(row: Row, records: readonly ThreadRecord[], viewer: Viewer): string | null {
  if (row.state.kind === 'busy' || row.presentation.section === 'done') return null
  const record = records.find((r) => viewer.login === null || !sameLogin(r.login, viewer.login))
  return record?.login ?? null
}

/** The row as a viewer sees it when `owner`'s thread is on it: in Waiting with a note, with no need and no primary button. */
export function withThreadOwner(row: Row, owner: string): Row {
  const { need: _need, primary: _primary, ...rest } = row.presentation
  return { ...row, presentation: { ...rest, section: 'waiting', label: `${owner}'s thread is on this` } }
}
