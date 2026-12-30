// GitHub's refresh tokens are single-use. A refreshed record that cannot be saved leaves the spent token on disk, so the renewal has to say so.
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { renewRelaySession } from '../../../src/github-app/relay-session.js'
import { userTokenPathFor } from '../../../src/github-app/user-token-store.js'
import { realTmpDir } from '../../helpers/tmp.js'

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

describe('renewRelaySession when the refreshed token cannot be saved', () => {
  it('logs the token file and the fix, and still renews the session', async () => {
    const dir = realTmpDir('relay-session-token-save-')
    const sessionPath = path.join(dir, 'relay-session')
    const tokenPath = userTokenPathFor(sessionPath)
    fs.writeFileSync(tokenPath, JSON.stringify({ accessToken: 'ghu_old', refreshToken: 'ghr_old', expiresAt: 1_000 }))
    // `writeJson` opens `<path>.<pid>.tmp`; a directory at that name makes the save throw on every platform and for every user.
    fs.mkdirSync(`${tokenPath}.${process.pid}.tmp`)
    const logs: string[] = []
    const fetch = (async (url: string | URL | Request) =>
      String(url).includes('login/oauth/access_token')
        ? json(200, { access_token: 'ghu_new', refresh_token: 'ghr_new', expires_in: 28_800 })
        : json(201, { session: 'sess-new', login: 'octocat' })) as typeof globalThis.fetch

    const session = await renewRelaySession({ relayUrl: 'https://relay.example.com', clientId: 'Iv1.test', sessionPath, log: (m) => logs.push(m), fetch, now: () => 5_000 })

    expect(session).toBe('sess-new')
    expect(JSON.parse(fs.readFileSync(tokenPath, 'utf8')).refreshToken).toBe('ghr_old')
    const saveLine = logs.find((line) => line.includes('github-user-token.json'))
    expect(saveLine).toMatch(/cannot save the refreshed GitHub user token/)
    expect(saveLine).toMatch(/relay-login/)
  })
})
