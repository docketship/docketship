// LIVE-7 (#138): X-Hub-Signature-256 check. HMAC-SHA256 of the raw body, compared in constant time.

const encoder = new TextEncoder()

/** True when `header` is `sha256=<hex>` and the hex equals HMAC-SHA256(secret, body). */
export async function verifySignature(secret: string, body: ArrayBuffer, header: string | undefined): Promise<boolean> {
  if (header === undefined || !header.startsWith('sha256=')) return false
  const given = hexToBytes(header.slice('sha256='.length))
  if (given === null) return false
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const expected = new Uint8Array(await crypto.subtle.sign('HMAC', key, body))
  return timingSafeEqual(expected, given)
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(text))
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

function hexToBytes(hex: string): Uint8Array | null {
  if (!/^(?:[0-9a-f]{2})+$/i.test(hex)) return null
  return Uint8Array.from(hex.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16))
}

function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  let difference = 0
  for (let index = 0; index < a.length; index += 1) difference |= (a[index] ?? 0) ^ (b[index] ?? 0)
  return difference === 0
}
