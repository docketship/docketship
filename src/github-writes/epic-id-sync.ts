// docketship#1494: an epic with no `id:` line in its body gets its short code from its title on every read (#1481), so a title edit changes the code.
// In a repo the registry lets the picker write to (`write_epic_ids`), the bridge stores the derived code as the body's `id:` line the first time it
// sees the epic, and `epicPrefixOf` reads it from the body from then on. A repo without the key keeps the derived code and receives no write.
// #897 keeps the bridge off issue bodies because GitHub's issue PATCH takes no `If-Match`. This write is the one exception: it re-reads the live
// body right before the PATCH and skips an epic whose live body already has an `id:` line, which leaves a window of one round trip.
import { z } from 'zod'
import { isEpic } from '../producer/issue-graph/classify.js'
import type { GitHubPort } from '../ports/index.js'
import { epicCodes, graphEpicPrefix } from '../producer/issue-graph/ladder-id.js'
import type { Graph } from '../producer/issue-graph/schema.js'
import { parseFrontmatter } from '../producer/picker/frontmatter.js'
import { errorMessage } from '../util/errors.js'

const LiveSchema = z.object({ body: z.string().nullable(), state: z.enum(['open', 'closed']) })

/** `body` with `id: <code>` as a line of its leading ```yaml block; a body with no such block gets one. */
function withIdLine(body: string, code: string): string {
  const text = body.trimStart()
  if (parseFrontmatter(text).id === undefined && text.split('\n')[0]?.trim() === '```yaml') {
    const [fence = '', ...rest] = text.split('\n')
    return [fence, `id: ${code}`, ...rest].join('\n')
  }
  return `\`\`\`yaml\nid: ${code}\n\`\`\`\n\n${text}`
}

interface EpicIdSyncDeps {
  /** The issue graphs the bridge holds, one per tracked repo. */
  graphs: () => ReadonlyArray<Graph>
  /** True for a repo whose registry entry sets `write_epic_ids`. */
  writable: (repo: string) => boolean
  /** Epic issue number to prefix from the repo's docs/goals, as the readers take it; undefined when the repo has none. */
  known?: (repo: string) => ReadonlyMap<number, string> | undefined
  gh: Pick<GitHubPort, 'run'>
  /** docketship#5381: the runner for the body PATCH, which names its repo in `opts.repo`; the hub passes `tokenWriteGh`, so the write posts as the App. Absent: the PATCH runs on `gh` and names no repo. */
  writeGh?: Pick<GitHubPort, 'run'>
  warn?: (message: string) => void
}

interface EpicIdSync {
  /** Stores the derived code of each open epic in a writable repo that has none. Never throws. */
  reconcile(): Promise<void>
}

export function createEpicIdSync(deps: EpicIdSyncDeps): EpicIdSync {
  const warn = deps.warn ?? ((message: string) => console.warn(message))
  // An epic looked at, written, or failed stays quiet until the graph shows a newer version of its issue.
  const handled = new Set<string>()
  let running: Promise<void> | null = null
  let again = false

  const pass = async (): Promise<void> => {
    for (const graph of deps.graphs()) {
      if (!deps.writable(graph.repo)) continue
      const known = deps.known?.(graph.repo)
      const prefixOf = graphEpicPrefix(graph, known)
      const codes = epicCodes(graph, known)
      for (const epic of graph.issues) {
        if (epic.state !== 'OPEN' || !isEpic(epic.labels)) continue
        const code = codes.get(epic.number)
        if (code === undefined || code === `E${epic.number}` || prefixOf(epic.number).source !== 'fallback') continue
        if (parseFrontmatter(epic.body.trimStart()).id !== undefined) continue
        const id = `${graph.repo}#${epic.number}`
        const key = `${id.toLowerCase()}@${epic.updatedAt}`
        if (handled.has(key)) continue
        handled.add(key)
        try {
          const live = LiveSchema.parse(JSON.parse((await deps.gh.run(['api', `repos/${graph.repo}/issues/${epic.number}`, '--jq', '{body,state}'])).stdout))
          const body = live.body ?? ''
          if (live.state !== 'open' || parseFrontmatter(body.trimStart()).id !== undefined) continue
          const patch = ['api', `repos/${graph.repo}/issues/${epic.number}`, '-X', 'PATCH', '-f', `body=${withIdLine(body, code)}`]
          // `gh` may route a call that names its repo to a read-only runner (`createMergerGh`), so only `writeGh` gets the repo.
          await (deps.writeGh === undefined ? deps.gh.run(patch) : deps.writeGh.run(patch, { repo: graph.repo }))
        } catch (error) {
          warn(`epic id not stored on ${id}: ${errorMessage(error)}`)
        }
      }
    }
  }

  return {
    reconcile() {
      // One pass at a time; a call that lands during a pass makes it run once more, so the change it saw is read.
      if (running !== null) {
        again = true
        return running
      }
      running = (async () => {
        try {
          do {
            again = false
            await pass()
          } while (again)
        } catch (error) {
          warn(`epic id sync failed: ${errorMessage(error)}`)
        } finally {
          running = null
        }
      })()
      return running
    },
  }
}
