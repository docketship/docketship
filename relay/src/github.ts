// LIVE-7 (#138): the relay's calls to GitHub: whether a user token belongs to this App and who it names, and which
// repos it can see. Each call answers `ok`, `unauthorized` (GitHub rejected the credential) or `failed` (GitHub could
// not answer, or answered something the relay does not read as a rejection). The relay never refreshes a user token:
// the bridge holds the only copy of its single-use refresh token (see `relay-session.ts`).

import { z } from 'zod'

export type GithubResult<T> = { kind: 'ok'; value: T } | { kind: 'unauthorized' } | { kind: 'failed'; detail: string }

const PAGE_SIZE = 100
const USER_AGENT = 'docketship-relay'

const CheckedToken = z.object({ user: z.object({ id: z.number(), login: z.string() }) })
const Installations = z.object({ installations: z.array(z.object({ id: z.number() })) })
const InstallationRepos = z.object({ repositories: z.array(z.object({ full_name: z.string() })) })
export interface GithubUser {
  id: number
  login: string
}

/**
 * Asks GitHub whether `token` was issued to this App and whose it is.
 * https://docs.github.com/en/rest/apps/oauth-applications#check-a-token lists 200, 404 and 422; a 404 or 422 means another App's token.
 */
export async function checkToken(
  credentials: { clientId: string; clientSecret: string },
  token: string,
): Promise<GithubResult<GithubUser>> {
  const path = `/applications/${encodeURIComponent(credentials.clientId)}/token`
  let response: Response
  try {
    response = await fetch(`https://api.github.com${path}`, {
      method: 'POST',
      headers: {
        authorization: `Basic ${btoa(`${credentials.clientId}:${credentials.clientSecret}`)}`,
        'content-type': 'application/json',
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': USER_AGENT,
      },
      body: JSON.stringify({ access_token: token }),
    })
  } catch (error) {
    return { kind: 'failed', detail: `check-a-token request failed: ${String(error)}` }
  }
  if (response.status === 404 || response.status === 422) return { kind: 'unauthorized' }
  if (response.status !== 200) return { kind: 'failed', detail: `check-a-token answered ${response.status}` }
  const parsed = CheckedToken.safeParse(await response.json().catch(() => null))
  if (!parsed.success) return { kind: 'failed', detail: 'check-a-token sent no user' }
  return { kind: 'ok', value: parsed.data.user }
}

/** Every `owner/name` in the installations `GET /user/installations` returns for the token's user. */
export async function listRepos(token: string): Promise<GithubResult<string[]>> {
  const installations = await getPages('/user/installations', token, Installations, (page) => page.installations.map(({ id }) => id))
  if (installations.kind !== 'ok') return installations
  const repos: string[] = []
  for (const id of installations.value) {
    const page = await getPages(`/user/installations/${id}/repositories`, token, InstallationRepos, (reply) =>
      reply.repositories.map(({ full_name }) => full_name),
    )
    if (page.kind !== 'ok') return page
    repos.push(...page.value)
  }
  return { kind: 'ok', value: [...new Set(repos)] }
}

async function getJson<S extends z.ZodType>(pathAndQuery: string, token: string, schema: S): Promise<GithubResult<z.output<S>>> {
  let response: Response
  try {
    response = await fetch(`https://api.github.com${pathAndQuery}`, {
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': USER_AGENT,
      },
    })
  } catch (error) {
    return { kind: 'failed', detail: String(error) }
  }
  if (response.status === 401) return { kind: 'unauthorized' }
  if (!response.ok) return { kind: 'failed', detail: `${pathAndQuery} answered ${response.status}` }
  const parsed = schema.safeParse(await response.json().catch(() => null))
  if (!parsed.success) return { kind: 'failed', detail: `${pathAndQuery} sent an unreadable reply` }
  return { kind: 'ok', value: parsed.data }
}

/** Walks `?per_page=100&page=N` until a page holds fewer than 100 items. */
async function getPages<S extends z.ZodType, Item>(
  path: string,
  token: string,
  schema: S,
  items: (page: z.output<S>) => Item[],
): Promise<GithubResult<Item[]>> {
  const all: Item[] = []
  for (let page = 1; ; page += 1) {
    const reply = await getJson(`${path}?per_page=${PAGE_SIZE}&page=${page}`, token, schema)
    if (reply.kind !== 'ok') return reply
    const batch = items(reply.value)
    all.push(...batch)
    if (batch.length < PAGE_SIZE) return { kind: 'ok', value: all }
  }
}
