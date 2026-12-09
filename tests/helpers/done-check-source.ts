// docketship#3290: the one fake for the GraphQL read `done-check` makes of each body it takes `cmd:` items from (`readSource` in src/done-check/done-check.ts).
// A fake `gh` that serves a closing issue's body answers this call with `sourceReply`, so no test hand-writes the response shape.

export interface SourceFixture {
  body: string
  /** The body's author. Default: the repo owner (`OWNER`). `null`: a deleted account. */
  author?: { login: string; association: string; type?: string } | null
  /** The body's edit history, in any order. Default: none. `diff` is the body as that edit left it (what GitHub's `userContentEdits.diff` holds); default: the fixture's body. `null`: GitHub sent no snapshot. `recordedAt` is the record's `createdAt` when it differs from `at` (the edit's `editedAt`): GitHub's creation entry is recorded at the first edit. */
  edits?: Array<{ login: string | null; at: string; type?: string; diff?: string | null; recordedAt?: string }>
  /** GitHub holds older edits than the ones in `edits`. */
  moreEdits?: boolean
}

const OWNER_AUTHOR = { login: 'the-owner', association: 'OWNER', type: 'User' }

/** docketship#4278: what `gh api repos/<repo>/commits/<sha>/status -q '[...select(.context == "<name>")][0] // empty'` prints, from `<context>\t<state>\t<description>` lines. */
export function statusReply(args: readonly string[], lines: readonly string[]): string {
  const held = lines.map((line) => line.split('\t')).find(([context]) => args.some((arg) => arg.includes(`"${context}"`)))
  return held === undefined ? '' : JSON.stringify({ state: held[1], description: held[2] })
}

/** The number in a `-F number=N` argument of the done-check source read, or null when `args` is not that read. */
function sourceNumber(args: readonly string[]): number | null {
  if (args[0] !== 'api' || args[1] !== 'graphql') return null
  const field = args.find((arg) => arg.startsWith('number='))
  return field === undefined ? null : Number(field.slice('number='.length))
}

/** The stdout `gh api graphql` prints for the source read, or null when `args` is some other call. A number with no fixture answers a body that is null (no such issue). */
export function sourceReply(args: readonly string[], sources: Readonly<Record<number, SourceFixture | string>>): string | null {
  const number = sourceNumber(args)
  if (number === null) return null
  const raw = sources[number]
  if (raw === undefined) return JSON.stringify({ data: { repository: { issueOrPullRequest: null } } })
  const source = typeof raw === 'string' ? { body: raw } : raw
  const author = source.author === undefined ? OWNER_AUTHOR : source.author
  return JSON.stringify({
    data: {
      repository: {
        issueOrPullRequest: {
          body: source.body,
          author: author === null ? null : { login: author.login, __typename: author.type ?? 'User' },
          authorAssociation: author === null ? 'NONE' : author.association,
          userContentEdits: {
            pageInfo: { hasNextPage: source.moreEdits ?? false },
            nodes: (source.edits ?? []).map((edit) => ({
              createdAt: edit.recordedAt ?? edit.at,
              editedAt: edit.at,
              editor: edit.login === null ? null : { login: edit.login, __typename: edit.type ?? 'User' },
              diff: edit.diff === undefined ? source.body : edit.diff,
            })),
          },
        },
      },
    },
  })
}
