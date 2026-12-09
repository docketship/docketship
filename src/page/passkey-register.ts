// #3370: the browser half of the #3299 registration routes. The hub sends WebAuthn options as JSON with base64url fields; `navigator.credentials.create` wants bytes, and the hub wants the answer back as base64url.

/** Where the ceremony posts: `POST /account/passkey/options` then `POST /account/passkey`. A non-2xx answer throws with the hub's own text. */
interface PasskeyRoutes {
  post(path: string, body: unknown): Promise<unknown>
}

interface CreationOptionsJson {
  challenge: string
  rp: PublicKeyCredentialRpEntity
  pubKeyCredParams: PublicKeyCredentialParameters[]
  user: { id: string; name: string; displayName: string }
  excludeCredentials?: Array<{ id: string; type: 'public-key'; transports?: string[] }>
  [field: string]: unknown
}

const fromB64 = (text: string): Uint8Array<ArrayBuffer> => {
  const standard = text.replace(/-/g, '+').replace(/_/g, '/')
  return Uint8Array.from(atob(standard.padEnd(Math.ceil(standard.length / 4) * 4, '=')), (c) => c.charCodeAt(0))
}

const toB64 = (buffer: ArrayBuffer): string => btoa(String.fromCharCode(...new Uint8Array(buffer))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

/** Runs the registration ceremony. Rejects with the hub's text when a route refuses, and with the browser's error name when the prompt does not finish. */
export async function registerPasskey(routes: PasskeyRoutes): Promise<void> {
  const options = (await routes.post('/account/passkey/options', {})) as CreationOptionsJson
  const create = globalThis.navigator?.credentials?.create?.bind(globalThis.navigator.credentials)
  if (create === undefined) throw new Error('This browser cannot create a passkey here; open the hub over HTTPS at its hub.origin address.')
  let credential: Credential | null
  try {
    credential = await create({
      publicKey: {
        ...options,
        challenge: fromB64(options.challenge),
        user: { ...options.user, id: fromB64(options.user.id) },
        excludeCredentials: (options.excludeCredentials ?? []).map((c) => ({ ...c, id: fromB64(c.id) })) as PublicKeyCredentialDescriptor[],
      } as PublicKeyCredentialCreationOptions,
    })
  } catch (error) {
    throw new Error(`The passkey prompt did not finish: ${error instanceof Error && error.name !== '' ? error.name : 'error'}`)
  }
  if (credential === null) throw new Error('The passkey prompt did not finish: no credential')
  const created = credential as PublicKeyCredential
  const answer = created.response as AuthenticatorAttestationResponse
  await routes.post('/account/passkey', {
    response: {
      id: created.id,
      rawId: toB64(created.rawId),
      type: created.type,
      authenticatorAttachment: created.authenticatorAttachment ?? undefined,
      clientExtensionResults: created.getClientExtensionResults(),
      response: { clientDataJSON: toB64(answer.clientDataJSON), attestationObject: toB64(answer.attestationObject), transports: answer.getTransports?.() ?? [] },
    },
  })
}
