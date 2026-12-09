import { createHash, timingSafeEqual } from 'node:crypto'

const digest = (value: string): Buffer => createHash('sha256').update(value).digest()

/** True when `presented` equals `token`; compares equal-length digests in constant time. An empty `presented` never matches. */
export const tokenMatches = (presented: string, token: string): boolean => timingSafeEqual(digest(presented), digest(token)) && presented !== ''

/** True when the Authorization header is `Bearer <token>`. */
export const hasToken = (header: string | undefined, token: string): boolean => tokenMatches(header?.startsWith('Bearer ') ? header.slice('Bearer '.length) : '', token)
