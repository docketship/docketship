import { aliasSubject } from '../core/repo-alias.js'

/**
 * reqts/row-lifecycle.md §3.4: docketship assigns every launched thread an id of the form
 * `dk.<base64url(subjectKey)>.<uuid>`. The characters are URL-safe, so the id survives a
 * `t3code://` link and `location.hash` unchanged, and the subject can be read back from it.
 */
const PREFIX = 'dk.'
const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}'
const DK_ID = new RegExp(`^dk\\.([A-Za-z0-9_-]+)\\.(${UUID})$`, 'i')

export function threadIdFor(subjectKey: string, uuid: string): string {
  return `${PREFIX}${Buffer.from(subjectKey, 'utf8').toString('base64url')}.${uuid}`
}

/** True when `threadId` has the shape of an id docketship assigned. */
export function isLaunchThreadId(threadId: string): boolean {
  return DK_ID.test(threadId)
}

/** The subject key a `dk.` thread id names, or `null` for any other id. */
export function subjectOf(threadId: string): string | null {
  const encoded = DK_ID.exec(threadId)?.[1]
  return encoded === undefined ? null : aliasSubject(Buffer.from(encoded, 'base64url').toString('utf8'))
}
