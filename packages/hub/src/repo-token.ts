import { z } from 'zod'

/** The App installation token the hub hands a caller for one registered repo. */
export const RepoTokenSchema = z.object({ token: z.string().min(1), expiresAt: z.string() })
