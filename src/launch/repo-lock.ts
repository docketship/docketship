/**
 * reqts/row-lifecycle.md §5.1: one lock per repo serializes every launch decision for that repo's subjects, so a story and the
 * PR that closes it cannot both admit a launch. The lock is held only through admit and insert, never through the T3 call.
 */
export interface RepoLock {
  run<T>(repo: string, work: () => Promise<T>): Promise<T>
}

export function createRepoLock(): RepoLock {
  const tails = new Map<string, Promise<unknown>>()
  return {
    run(repo, work) {
      const previous = tails.get(repo) ?? Promise.resolve()
      const result = previous.then(work, work)
      const tail = result.catch(() => undefined)
      tails.set(repo, tail)
      void tail.then(() => {
        if (tails.get(repo) === tail) tails.delete(repo)
      })
      return result
    },
  }
}
