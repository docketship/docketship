/** The password every test owner signs in with. */
export const TEST_PASSWORD = 'correct horse battery staple'

/**
 * #3371: signs in to the hub at `base` the way the owner does now that `POST /login` takes no `token` field: the bearer `token` sets the owner's
 * password (`POST /account/password`), then the login form posts that password. A wrong `token` leaves the password unset, so the login answers 401.
 * Returns the login's answer; `headers` adds the browser's own (a user agent, the proxy's forwarded protocol) to the login.
 */
export async function hubLogin(base: string, token: string, headers: Record<string, string> = {}, password = TEST_PASSWORD): Promise<Response> {
  await setHubPassword(base, token)
  return fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: base, ...headers }, body: new URLSearchParams({ password }) })
}

/** Sets the owner's password to `TEST_PASSWORD` with the bearer `token`. A wrong `token` changes nothing. */
export const setHubPassword = (base: string, token: string): Promise<Response> =>
  fetch(`${base}/account/password`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ password: TEST_PASSWORD }) })
