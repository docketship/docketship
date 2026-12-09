// LIVE-4a (#121): reqts/github-app-read-token.md. The App JWT GitHub exchanges for installation tokens.

import { createPrivateKey, sign } from 'node:crypto'

const b64url = (value: string | Buffer): string => Buffer.from(value).toString('base64url')

/**
 * Signs an RS256 JWT for GitHub App `appId`. `iat` is 60 s early to absorb clock drift; `exp` is 9 minutes
 * after `nowSec`, inside GitHub's 10-minute ceiling.
 */
export function appJwt(appId: number, privateKeyPem: string, nowSec: number): string {
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
  const payload = b64url(JSON.stringify({ iat: nowSec - 60, exp: nowSec + 540, iss: String(appId) }))
  const signature = sign('RSA-SHA256', Buffer.from(`${header}.${payload}`), createPrivateKey(privateKeyPem))
  return `${header}.${payload}.${b64url(signature)}`
}
