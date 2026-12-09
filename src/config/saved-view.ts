import { z } from 'zod'
import { isViewId, type ViewId } from '../page/view-ids.js'

/**
 * VIEWS-2 (#40): a named snapshot of the page's view state: the built-in view and its One epic, the group-by,
 * the column sort and the filter text. It lives in `local.json` (personal) or the default config (shared).
 */
const ViewIdSchema = z.string().refine((value): value is ViewId => isViewId(value), 'not a built-in view id')

export const SavedViewSchema = z
  .object({
    name: z.string().trim().min(1),
    view: ViewIdSchema.nullable(),
    viewEpic: z.string().nullable(),
    groupBy: z.enum(['state', 'epic', 'deps']),
    sort: z.object({ key: z.enum(['id', 'age', 'state']), dir: z.enum(['asc', 'desc']) }).strict().nullable(),
    filter: z.string(),
    // docketship#5473: the Rows page's Needs me toggle and sort order; a view saved before has neither.
    needsMe: z.boolean().optional(),
    oldestFirst: z.boolean().optional(),
  })
  .strict()
export type SavedView = z.infer<typeof SavedViewSchema>

/** The page's list entry: a saved view and the layer it came from. */
export type ListedView = SavedView & { source: 'personal' | 'shared' }

/** `views` with `view` replacing any entry of the same name. */
export function upsertView(views: readonly SavedView[], view: SavedView): SavedView[] {
  return [...views.filter((v) => v.name !== view.name), view]
}
