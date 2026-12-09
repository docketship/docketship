// The saved-views reads and writes, without a web framework: the bridge's `/api/views` routes (`view-routes.ts`) and the hub's `views` service (docketship#2360) both call them.
import { z } from 'zod'
import { loadLocalConfig, saveLocalViews } from '../config/local-config.js'
import { commitDefaultConfig, ConfigRepoConflictError, syncDefaultConfig } from '../policy/config-repo.js'
import { loadDefaultConfig, saveDefaultViews } from '../policy/default-config.js'
import type { ViewerAccess } from '../policy/viewer.js'
import { SavedViewSchema, upsertView, type ListedView } from '../config/saved-view.js'
import { errorMessage } from '../util/errors.js'

/** Where the two layers live. Both files are read fresh on every call, so an edit or a second machine's publish shows at once. */
export interface ViewOpsDeps {
  /** The personal layer (`local.json`). Saves land here. */
  localConfigPath: string
  /** The workspace default config. Absent: no shared views are listed and nothing can be published. */
  defaultConfigPath?: string
  /** VIEWS-352 (#352): who is publishing. A publish or a shared delete needs the `maintainer` role. Absent: the role is not checked. */
  viewer?(): Promise<ViewerAccess>
}

/** A refusal with the HTTP status the bridge route answers it with. */
export class ViewOpError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 500,
    message: string,
  ) {
    super(message)
  }
}

const ViewBodySchema = SavedViewSchema.omit({ name: true })

/** A rebase conflict in the config repo is the caller's to resolve (409); anything else is a server fault (500). */
const fail = (error: unknown): ViewOpError => (error instanceof ViewOpError ? error : new ViewOpError(error instanceof ConfigRepoConflictError ? 409 : 500, errorMessage(error)))

export interface ViewOps {
  list(): ListedView[]
  /** Saves the personal view `name`; `body` is a snapshot without its name. Throws a 400 `ViewOpError` for an invalid one. */
  save(name: string, body: unknown): void
  remove(name: string, source: string): Promise<void>
  publish(name: string): Promise<void>
}

export function createViewOps(deps: ViewOpsDeps): ViewOps {
  const requireMaintainer = async (what: string): Promise<void> => {
    if (deps.viewer === undefined) return
    const viewer = await deps.viewer()
    if (viewer.role !== 'maintainer') throw new ViewOpError(403, `${what} needs the maintainer role; ${viewer.login ?? 'this viewer'} is ${viewer.role}`)
  }
  return {
    list() {
      try {
        const personal = loadLocalConfig(deps.localConfigPath).views.map((v): ListedView => ({ ...v, source: 'personal' }))
        const shared = deps.defaultConfigPath === undefined ? [] : loadDefaultConfig(deps.defaultConfigPath).views.map((v): ListedView => ({ ...v, source: 'shared' }))
        return [...personal, ...shared]
      } catch (error) {
        throw fail(error)
      }
    },
    save(name, body) {
      const parsed = ViewBodySchema.safeParse(body)
      if (!parsed.success) throw new ViewOpError(400, z.prettifyError(parsed.error))
      const view = SavedViewSchema.safeParse({ ...parsed.data, name })
      if (!view.success) throw new ViewOpError(400, z.prettifyError(view.error))
      try {
        saveLocalViews(deps.localConfigPath, upsertView(loadLocalConfig(deps.localConfigPath).views, view.data))
      } catch (error) {
        throw fail(error)
      }
    },
    async remove(name, source) {
      if (source !== 'personal' && source !== 'shared') throw new ViewOpError(400, `unknown source ${source}`)
      try {
        if (source === 'shared') {
          if (deps.defaultConfigPath === undefined) throw new ViewOpError(409, 'this bridge has no default config to delete from')
          await requireMaintainer('deleting a shared view')
          await syncDefaultConfig(deps.defaultConfigPath)
          const shared = loadDefaultConfig(deps.defaultConfigPath).views
          if (!shared.some((v) => v.name === name)) throw new ViewOpError(404, `no shared view named ${name}`)
          saveDefaultViews(deps.defaultConfigPath, shared.filter((v) => v.name !== name))
          await commitDefaultConfig(deps.defaultConfigPath, `feat(views): remove ${name} from the default config`)
        } else {
          saveLocalViews(deps.localConfigPath, loadLocalConfig(deps.localConfigPath).views.filter((v) => v.name !== name))
        }
      } catch (error) {
        throw fail(error)
      }
    },
    async publish(name) {
      if (deps.defaultConfigPath === undefined) throw new ViewOpError(409, 'this bridge has no default config to publish into')
      try {
        await requireMaintainer('publishing a view')
        const view = loadLocalConfig(deps.localConfigPath).views.find((v) => v.name === name)
        if (view === undefined) throw new ViewOpError(404, `no saved view named ${name}`)
        await syncDefaultConfig(deps.defaultConfigPath)
        saveDefaultViews(deps.defaultConfigPath, upsertView(loadDefaultConfig(deps.defaultConfigPath).views, view))
        await commitDefaultConfig(deps.defaultConfigPath, `feat(views): publish ${name} to the default config`)
      } catch (error) {
        throw fail(error)
      }
    },
  }
}
