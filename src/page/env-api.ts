import { browserFetch } from '../adapters/browser.js'
import { setOwner } from '../core/owner.js'
import type { EnvView } from '../../packages/hub/src/env-service.ts'
import { failureText } from './hub-writes.js'
import { bearerHeaders, readHubConfig } from './hub-reads.js'

/** docketship#2951: `GET /api/env` from the hub the page shell names, or from the page's own origin when the shell names none. Throws when the hub does not answer ok. */
export async function loadEnv(repos?: string | null): Promise<EnvView> {
  const hub = readHubConfig(document)
  // The owner's repo choice (2026-11-13): a comma list narrows the repo-bound numbers on the hub; null or absent reads every repo.
  const path = `/api/env${repos === undefined || repos === null ? '' : `?repos=${encodeURIComponent(repos)}`}`
  const res = hub === null ? await browserFetch(path) : await browserFetch(`${hub.url}${path}`, { headers: bearerHeaders(hub) })
  if (!res.ok) throw new Error(`GET /api/env answered ${res.status}`)
  const env = (await res.json()) as EnvView
  // docketship#3293: the page strings name the owner the hub names.
  if (env.owner !== undefined) setOwner(env.owner)
  return env
}

/** The repo whose develop head the live build is compared with: the picker's own. */



/**
 * docketship#2984: `POST /api/env:ask-why`, the Ask-why thread of a tapped orange pace chip, answering the id of the thread the default machine started and the T3 link that opens it (docketship#5321). Throws the hub's message when it does not answer ok.
 * One press is one launch, so a failed post is not retried.
 */
export async function askWhy(brief: string): Promise<{ threadId: string; threadUrl: string | null }> {
  const hub = readHubConfig(document)
  const init = { method: 'POST', headers: { 'content-type': 'application/json', ...(hub === null ? {} : bearerHeaders(hub)) }, body: JSON.stringify({ brief }) }
  const res = await browserFetch(hub === null ? '/api/env:ask-why' : `${hub.url}/api/env:ask-why`, init)
  if (!res.ok) throw new Error(failureText(await res.json().catch(() => null)) ?? `POST /api/env:ask-why answered ${res.status}`)
  return (await res.json()) as { threadId: string; threadUrl: string | null }
}

/**
 * docketship#5083: `POST /api/env:rerun-release`, the Stalled panel's Rerun smoke and its Retry CI on a held release: the hub reruns develop's smoke run, or its failed CI jobs, behind the viewer's role.
 * Throws the hub's message when it does not answer ok (403 for a viewer below the role, 409 when the release is no longer held by that check). One press is one rerun, so a failed post is not retried.
 */
export async function rerunRelease(repo: string, check: 'ci' | 'smoke'): Promise<{ repo: string; kind: 'ci' | 'smoke'; reran: number }> {
  const hub = readHubConfig(document)
  const init = { method: 'POST', headers: { 'content-type': 'application/json', ...(hub === null ? {} : bearerHeaders(hub)) }, body: JSON.stringify({ repo, kind: check }) }
  const res = await browserFetch(hub === null ? '/api/env:rerun-release' : `${hub.url}/api/env:rerun-release`, init)
  if (!res.ok) throw new Error(failureText(await res.json().catch(() => null)) ?? `POST /api/env:rerun-release answered ${res.status}`)
  return (await res.json()) as { repo: string; kind: 'ci' | 'smoke'; reran: number }
}
