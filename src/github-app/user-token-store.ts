// LIVE-159 (#159): where the bridge keeps its user's device-flow token and refresh token. `relay-login` writes the file
// beside the relay session; the user-token broker (`token-broker.ts`) reads it and rewrites it after a refresh.

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import type { UserTokenRecord, UserTokenStore } from './token-broker.js'
import { writeJson } from '../state/json-file.js'

const RecordSchema = z.object({
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1).optional(),
  expiresAt: z.number().optional(),
})

/** The token file for a relay session saved at `sessionPath`: the same directory, named `github-user-token.json`. */
export function userTokenPathFor(sessionPath: string): string {
  return join(dirname(sessionPath), 'github-user-token.json')
}

/** A token file at `path`. `read` answers `null` for a missing or malformed file; `write` goes through a temporary file at mode 600. */
export function userTokenFile(path: string): UserTokenStore {
  return {
    read() {
      try {
        const parsed = RecordSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')))
        return parsed.success ? parsed.data : null
      } catch {
        return null
      }
    },
    write(record: UserTokenRecord) {
      writeJson(path, record, { mode: 0o600 })
    },
  }
}
