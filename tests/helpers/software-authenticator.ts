// #3299: a WebAuthn authenticator in software, so a test can register a passkey and sign in with it against the hub with no browser. It signs with ES256 and attests with `none`.
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { isoBase64URL, isoCBOR } from '@simplewebauthn/server/helpers'

const sha256 = (data: Uint8Array): Buffer => createHash('sha256').update(data).digest()
/** base64url of `data`, copied into a plain ArrayBuffer-backed array as the library's types require. */
const b64 = (data: Uint8Array): string => isoBase64URL.fromBuffer(new Uint8Array(data))
const counterBytes = (n: number): Buffer => {
  const out = Buffer.alloc(4)
  out.writeUInt32BE(n)
  return out
}

/** The `challenge` field of the options the hub answered. */
interface ChallengeOptions {
  challenge: string
}

export interface SoftwareAuthenticator {
  /** The credential id, base64url. */
  credentialId: string
  /** The answer to `navigator.credentials.create`, made for a page on `origin`. */
  register(options: ChallengeOptions, origin: string): unknown
  /** The answer to `navigator.credentials.get`, made for a page on `origin`. */
  assert(options: ChallengeOptions, origin: string): unknown
}

/** An authenticator whose relying party is `rpId`. `origin` on each call is the origin the browser reports, so a test can say a page on another origin. */
export const createSoftwareAuthenticator = (rpId: string): SoftwareAuthenticator => {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const credentialId = randomBytes(16)
  const jwk = publicKey.export({ format: 'jwk' })
  if (jwk.x === undefined || jwk.y === undefined) throw new Error('the generated key has no coordinates')
  const cose = new Map<number, number | Uint8Array>([
    [1, 2],
    [3, -7],
    [-1, 1],
    [-2, isoBase64URL.toBuffer(jwk.x)],
    [-3, isoBase64URL.toBuffer(jwk.y)],
  ])
  const rpIdHash = sha256(Buffer.from(rpId))
  let counter = 0
  const clientData = (type: string, challenge: string, origin: string): Buffer => Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }))
  const id = b64(credentialId)
  return {
    credentialId: id,
    register(options, origin) {
      counter += 1
      const credentialData = Buffer.concat([Buffer.alloc(16), Buffer.from([credentialId.length >> 8, credentialId.length & 0xff]), credentialId, Buffer.from(isoCBOR.encode(cose))])
      const authData = Buffer.concat([rpIdHash, Buffer.from([0x45]), counterBytes(counter), credentialData])
      const attestationObject = isoCBOR.encode(new Map<string, unknown>([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]]) as never)
      return {
        id,
        rawId: id,
        type: 'public-key',
        clientExtensionResults: {},
        response: { clientDataJSON: b64(clientData('webauthn.create', options.challenge, origin)), attestationObject: b64(attestationObject), transports: ['internal'] },
      }
    },
    assert(options, origin) {
      counter += 1
      const authData = Buffer.concat([rpIdHash, Buffer.from([0x05]), counterBytes(counter)])
      const clientDataJSON = clientData('webauthn.get', options.challenge, origin)
      const signature = sign('sha256', Buffer.concat([authData, sha256(clientDataJSON)]), privateKey)
      return {
        id,
        rawId: id,
        type: 'public-key',
        clientExtensionResults: {},
        response: { clientDataJSON: b64(clientDataJSON), authenticatorData: b64(authData), signature: b64(signature) },
      }
    },
  }
}
