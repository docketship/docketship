// #3299: the markup and browser script of the sign-in page and of `/account`, where the owner registers a passkey or sets a password. Server-rendered, with one inline script, so neither needs the page bundle.
import { brandHead } from '../../../src/page/brand-head.ts'

const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

const STYLE = ':root{color-scheme:light dark}body{font:16px/1.4 system-ui,sans-serif;max-width:22rem;margin:20vh auto;padding:0 16px}input,button{font:inherit;width:100%;box-sizing:border-box;padding:10px;margin-top:8px}details{margin-top:16px}h1{font-size:1.1rem}'

/** Browser helpers: base64url to bytes and back, and the two WebAuthn ceremonies. The server sends options as JSON with base64url fields. */
const SCRIPT = `
const fromB64 = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(s.length / 4) * 4, '=')), (c) => c.charCodeAt(0))
const toB64 = (buffer) => btoa(String.fromCharCode(...new Uint8Array(buffer))).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '')
const say = (text) => { const out = document.getElementById('status'); if (out) out.textContent = text }
const postJson = async (path, body) => fetch(path, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
const signInWithPasskey = async () => {
  try {
    const optionsResponse = await postJson('/login/passkey/options', {})
    if (!optionsResponse.ok) return say('No passkey is registered on this hub yet.')
    const options = await optionsResponse.json()
    const credential = await navigator.credentials.get({ publicKey: { ...options, challenge: fromB64(options.challenge), allowCredentials: (options.allowCredentials || []).map((c) => ({ ...c, id: fromB64(c.id) })) } })
    const r = credential.response
    const answer = await postJson('/login/passkey', { response: { id: credential.id, rawId: toB64(credential.rawId), type: credential.type, authenticatorAttachment: credential.authenticatorAttachment || undefined, clientExtensionResults: credential.getClientExtensionResults(), response: { clientDataJSON: toB64(r.clientDataJSON), authenticatorData: toB64(r.authenticatorData), signature: toB64(r.signature), userHandle: r.userHandle ? toB64(r.userHandle) : undefined } } })
    if (answer.ok) location.assign('/')
    else say(answer.status === 429 ? 'Too many failed sign-ins; wait a minute.' : 'That passkey did not sign in.')
  } catch (error) { say('The passkey prompt did not finish: ' + (error && error.name ? error.name : 'error')) }
}
const registerPasskey = async () => {
  try {
    const optionsResponse = await postJson('/account/passkey/options', {})
    if (!optionsResponse.ok) return say('This hub cannot register a passkey (' + optionsResponse.status + ').')
    const options = await optionsResponse.json()
    const credential = await navigator.credentials.create({ publicKey: { ...options, challenge: fromB64(options.challenge), user: { ...options.user, id: fromB64(options.user.id) }, excludeCredentials: (options.excludeCredentials || []).map((c) => ({ ...c, id: fromB64(c.id) })) } })
    const r = credential.response
    const answer = await postJson('/account/passkey', { response: { id: credential.id, rawId: toB64(credential.rawId), type: credential.type, authenticatorAttachment: credential.authenticatorAttachment || undefined, clientExtensionResults: credential.getClientExtensionResults(), response: { clientDataJSON: toB64(r.clientDataJSON), attestationObject: toB64(r.attestationObject), transports: r.getTransports ? r.getTransports() : [] } } })
    say(answer.ok ? 'Passkey registered. It signs in from now on.' : 'The hub did not accept that passkey (' + answer.status + ').')
  } catch (error) { say('The passkey prompt did not finish: ' + (error && error.name ? error.name : 'error')) }
}
const setPassword = async (event) => {
  event.preventDefault()
  const field = document.getElementById('password')
  const answer = await postJson('/account/password', { password: field.value })
  field.value = ''
  say(answer.status === 204 ? 'Password saved.' : 'The hub did not accept that password (' + answer.status + ').')
}
`

export interface LoginPageOptions {
  /** True when a password sign-in just failed. */
  failed: boolean
  /** True when the page was reached at the host of `hub.origin`, the only place a passkey can sign in. */
  passkey: boolean
  /** `hub.origin`, for the link preview image. */
  origin?: string | undefined
}

/** The sign-in page: a passkey button when one can work here, and the password form. */
export const loginHtml = ({ failed, passkey, origin }: LoginPageOptions): string => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${brandHead('Sign in · docketship', origin ?? null)}
<style>${STYLE}</style>
</head>
<body>
${passkey ? '<button id="passkey" type="button">Sign in with a passkey</button>\n' : ''}<form method="post" action="/login">
<label for="password">Password</label>
<input id="password" name="password" type="password" autocomplete="current-password"${passkey ? '' : ' autofocus'} required>
${failed ? `<p role="alert">${escapeHtml('That password is not valid.')}</p>\n` : ''}<button type="submit">Sign in</button>
</form>
<p id="status" role="status"></p>
${passkey ? `<script>${SCRIPT}\ndocument.getElementById('passkey').addEventListener('click', signInWithPasskey)</script>\n` : ''}</body>
</html>`

export interface AccountPageOptions {
  /** True when this page's host is the host of `hub.origin`, so a passkey can be registered here. */
  passkey: boolean
  passkeyCount: number
  passwordSet: boolean
  /** `hub.origin`, for the link preview image. */
  origin?: string | undefined
}

/** `/account`: register a passkey on this device and set the password. */
export const accountHtml = ({ passkey, passkeyCount, passwordSet, origin }: AccountPageOptions): string => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${brandHead('Sign-in methods · docketship', origin ?? null)}
<style>${STYLE}</style>
</head>
<body>
<h1>Passkeys</h1>
<p>${passkeyCount === 0 ? 'No passkey is registered.' : `${passkeyCount} passkey${passkeyCount === 1 ? ' is' : 's are'} registered.`}</p>
${passkey ? '<button id="register" type="button">Register a passkey on this device</button>' : '<p>A passkey registers only at the hub\'s configured origin (<code>hub.origin</code>); open this page there.</p>'}
<h1>Password</h1>
<form id="password-form">
<label for="password">${passwordSet ? 'New password' : 'Password'} (at least 12 characters)</label>
<input id="password" type="password" autocomplete="new-password" minlength="12" required>
<button type="submit">${passwordSet ? 'Replace the password' : 'Set the password'}</button>
</form>
<p id="status" role="status"></p>
<p><a href="/">Back to the picker</a></p>
<script>${SCRIPT}
document.getElementById('password-form').addEventListener('submit', setPassword)
const registerButton = document.getElementById('register')
if (registerButton) registerButton.addEventListener('click', registerPasskey)</script>
</body>
</html>`
