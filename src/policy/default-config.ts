import { z } from 'zod'
import { readJson, writeJson } from '../state/json-file.js'
import { SavedViewSchema, type SavedView } from '../config/saved-view.js'
import { CeilingSchema, type Ceiling } from './ceiling.js'
import { PolicySchema, type PolicyValues } from './keys.js'

/**
 * CONFIG-1 (#148): the workspace default config, a JSON file in the workspace's config repo. `policy` holds the
 * repo-policy defaults; `views` holds shared saved views (VIEWS-2). TEAM-1 (#42): `members` lists the workspace's
 * people by GitHub login with a role.
 */
const MemberSchema = z.object({ login: z.string().min(1), role: z.enum(['maintainer', 'member']) }).strict()
export type Member = z.infer<typeof MemberSchema>

const DefaultConfigSchema = z
  .object({ policy: PolicySchema.default({}), views: z.array(SavedViewSchema).default([]), members: z.array(MemberSchema).default([]), ceiling: CeilingSchema.optional() })
  .strict()
export interface DefaultConfig {
  policy: PolicyValues
  /** VIEWS-2 (#40): views a workspace admin published; every member's picker lists them. */
  views: SavedView[]
  /** TEAM-1 (#42): the workspace's people. A login not listed here is a guest. */
  members: Member[]
  /** docketship#4088: the highest `auto_merge` and `risk` any repo's policy may take. Absent: no cap. */
  ceiling?: Ceiling
}

export const EMPTY_DEFAULT_CONFIG: DefaultConfig = { policy: {}, views: [], members: [] }

export function loadDefaultConfig(path: string): DefaultConfig {
  return readJson(path, DefaultConfigSchema, 'default config')
}

/** VIEWS-2 (#40): rewrites the default config with `views` replaced and the policy kept. */
export function saveDefaultViews(path: string, views: SavedView[]): void {
  writeJson(path, { ...loadDefaultConfig(path), views })
}
