// docketship#2346: a pairing code is `dsp1.<hub URL, base64url>.<secret>`. The URL lets `npx docketship join <code>` reach the hub with no second argument, whether it sits on a LAN, a tailnet or public HTTPS.

const PREFIX = 'dsp1'
/** Where a refused code sends the user: the `/v2/setup` page's This machine section. */
export const NEW_CODE_HINT = "Open the hub's setup page, go to the This machine section and press Issue a code for a new code."

type PairingCodeParse = { ok: true; hubUrl: string; secret: string } | { ok: false; message: string }

/** Joins a hub URL (a trailing slash dropped) and a secret into a code. */
export function encodePairingCode(hubUrl: string, secret: string): string {
  return `${PREFIX}.${Buffer.from(hubUrl.replace(/\/+$/, ''), 'utf8').toString('base64url')}.${secret}`
}

/** True for an absolute `http:` or `https:` URL. */
export function isHubUrl(value: string): boolean {
  try {
    const { protocol } = new URL(value)
    return protocol === 'http:' || protocol === 'https:'
  } catch {
    return false
  }
}

/** Splits a code into its hub URL and secret; a code that does not parse answers the message to show. */
export function decodePairingCode(code: string): PairingCodeParse {
  const bad = (why: string): PairingCodeParse => ({ ok: false, message: `${why} ${NEW_CODE_HINT}` })
  const [prefix, encodedUrl, secret, ...rest] = code.trim().split('.')
  if (prefix !== PREFIX || encodedUrl === undefined || secret === undefined || secret === '' || rest.length > 0) return bad('That is not a docketship pairing code.')
  const hubUrl = Buffer.from(encodedUrl, 'base64url').toString('utf8')
  if (!isHubUrl(hubUrl)) return bad('The pairing code does not name an http or https hub URL.')
  return { ok: true, hubUrl, secret }
}
