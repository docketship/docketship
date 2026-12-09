// The per-repo lock a row verb holds through its admission and its reads and writes of shared state, and not across a send to an agent. A verb runs `underRepoLock`; the agent link functions it is given go through
// `offLock`, which hands the lock back before the first send and does not take it again: a verb holds the lock through its admission and its reads and writes up to that send. Taking it
// again after the send would deadlock a launch against the launch slot, which a press holds across its send while a second press holds the repo lock and waits for the slot.
import { AsyncLocalStorage } from 'node:async_hooks'
import type { RepoLock } from '../../../src/launch/repo-lock.ts'

interface Held {
  /** Releases the lock (once), then runs `send`. */
  off<T>(send: () => Promise<T>): Promise<T>
}

const scope = new AsyncLocalStorage<Held>()

/** Takes the repo's lock; the returned function gives it back. */
function acquire(lock: RepoLock, repo: string): Promise<() => void> {
  return new Promise((held) => {
    void lock.run(repo, () => new Promise<void>((release) => held(release)))
  })
}

export async function underRepoLock<T>(lock: RepoLock, repo: string, work: () => Promise<T>): Promise<T> {
  const release = await acquire(lock, repo)
  let released = false
  const give = (): void => {
    if (released) return
    released = true
    release()
  }
  const held: Held = {
    off: (send) => {
      give()
      return send()
    },
  }
  try {
    return await scope.run(held, work)
  } finally {
    give()
  }
}

/** Runs one send to an agent outside the repo lock of the verb that calls it; a call outside any verb just runs. */
export function offLock<T>(send: () => Promise<T>): Promise<T> {
  const held = scope.getStore()
  return held === undefined ? send() : held.off(send)
}
